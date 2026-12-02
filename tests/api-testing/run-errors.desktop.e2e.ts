import { _electron as electron, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApiTestingBridge } from "../../src/app/api-testing/shared/workspace";

const responses = { "200": { description: "OK" } };
const spec = { openapi: "3.0.3", info: { title: "오류 표시 테스트", version: "1" }, paths: {
  "/items": { get: { responses } },
  "/object": { post: { requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses } },
  "/headers": { get: { responses } },
  "/body": { get: { responses } },
} };
const source = `name: 오류 문구 확인
server: API
onFailure: continue
steps:
  - api: GET /items
    expect:
      - {source: body, pointer: /items, select: {index: 2}, operator: exists}
      - {source: status, operator: equals, value: 200}
  - api: POST /object
    body: []
  - api: GET /headers
  - api: GET /body
`;

async function main() {
  const dir = await mkdtemp(path.join(tmpdir(), "checkly-run-errors-"));
  const calls: string[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/openapi.json") { res.end(JSON.stringify(spec)); return; }
    calls.push(req.url!);
    if (req.url === "/headers") return;
    if (req.url === "/body") { res.writeHead(200); res.write('{"items":'); return; }
    res.end('{"items":[]}');
  });
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const env = { ...process.env, CHECKLY_SUPABASE_URL: "", CHECKLY_SUPABASE_ANON_KEY: "" };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ args: [".", `--user-data-dir=${dir}`], env });
    const page = await app.firstWindow();
    page.setDefaultTimeout(15_000);
    const producer = (name: string, code: number) => `name: ${name}\nserver: API\nsteps:\n  - api: GET /items\n    extract: [{ pointer: /items, target: globals.values }]\n    expect: [{ source: status, operator: equals, value: ${code} }]`;
    await page.evaluate(async ({ url, source, failedSource, recoveredSource }) => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      const scope = { projectId: crypto.randomUUID(), environmentId: crypto.randomUUID(), serverId: crypto.randomUUID() };
      await api.saveProject({ id: scope.projectId, name: "오류 표시", servers: [{ id: scope.serverId, name: "API" }],
        environments: [{ id: scope.environmentId, name: "dev", baseUrls: { [scope.serverId]: url } }] });
      await api.importSpec(scope, { kind: "url", url: url + "/openapi.json" });
      await api.saveScenario(scope, source, {});
      const failed = await api.saveScenario(scope, failedSource, {});
      const recovered = await api.saveScenario(scope, recoveredSource, {});
      const consumer = await api.saveScenario(scope, "name: 소비자\nserver: API\nsteps:\n  - api: POST /object\n    body: { values: '{{globals.values}}' }", {});
      const slow = await api.saveScenario(scope, "name: 응답 대기\nserver: API\nsteps:\n  - api: GET /headers", {});
      await api.saveSuite(scope.projectId, { id: crypto.randomUUID(), name: "전역변수 복구", scenarioIds: [failed.id, recovered.id, consumer.id], onFailure: "continue" });
      await api.saveSuite(scope.projectId, { id: crypto.randomUUID(), name: "화면 이탈", scenarioIds: [slow.id, recovered.id], onFailure: "continue" });
    }, { url, source, failedSource: producer("첫 생산자", 404), recoveredSource: producer("재생산", 200) });
    await page.getByRole("button", { name: "API 테스트", exact: true }).click();
    await page.getByRole("tab", { name: "시나리오", exact: true }).click();
    await page.getByRole("button", { name: "오류 문구 확인", exact: true }).click();
    await page.getByRole("button", { name: "실행", exact: true }).click();

    // Results arrive together after two real, consecutive 30-second request deadlines.
    const steps = page.getByRole("region", { name: "시나리오 단계" }).locator(".api-scn-step");
    const checks = steps.nth(0).getByRole("region", { name: "검증 결과" });
    await expect(checks.getByText("응답 선별 실패: 3번째 항목이 없습니다.", { exact: true })).toBeVisible({ timeout: 80_000 });
    await expect(checks.getByText("1/2 통과", { exact: true })).toBeVisible();
    await expect(steps.nth(1).getByText("요청 본문 형식 오류: 명세는 object인데 현재 array입니다.", { exact: true })).toBeVisible();
    await expect(steps.nth(2).getByText("응답 헤더 대기 중 요청 제한 시간(30.00초)을 초과했습니다.", { exact: true })).toBeVisible();
    await expect(steps.nth(3).getByText("응답 본문 대기 중 요청 제한 시간(30.00초)을 초과했습니다.", { exact: true })).toBeVisible();
    expect(calls).toEqual(["/items", "/headers", "/body"]);
    calls.length = 0;
    await page.getByRole("button", { name: "화면 이탈", exact: true }).click();
    await page.getByRole("button", { name: "실행", exact: true }).click();
    await expect.poll(() => calls.slice()).toEqual(["/headers"]);
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await page.getByRole("button", { name: "API 테스트", exact: true }).click();
    await expect(page.getByRole("heading", { name: "화면 이탈", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "전역변수 복구", exact: true }).click();
    await page.getByRole("button", { name: "실행", exact: true }).click();
    const rows = page.getByRole("region", { name: "스위트 실행 결과" }).locator(".api-suite-view-list > li");
    await expect(rows.nth(0)).toContainText("실패");
    await expect(rows.nth(1)).toContainText("통과");
    await expect(rows.nth(2)).toContainText("통과");
    expect(calls).toEqual(["/headers", "/items", "/items", "/object"]);
  } finally {
    await app?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

main().then(() => console.log("실행 오류 문구 Electron E2E 통과")).catch(error => { console.error(error); process.exitCode = 1; });
