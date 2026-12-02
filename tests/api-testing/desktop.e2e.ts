import { _electron as electron, expect } from "@playwright/test";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, realpath, rm, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { ApiTestingBridge } from "../../src/app/api-testing/shared/workspace";

async function main() {
  const dir = await mkdtemp(path.join(tmpdir(), "checkly-desktop-"));
  const docsAuth = `Basic ${Buffer.from("docs-user:docs-test-password").toString("base64")}`;
  let leakedAuth = false;
  let failSpecRefresh = false;
  let lastApiAuth: string | undefined;
  const loginInputs: string[] = [];
  const decimalInputs: unknown[] = [];
  // Version 2 of the spec renames /items/{id}, as a backend refactor might.
  let itemsPath = "/items/{id}";
  let itemsTitle = "상품 상세 조회";
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/openapi.json" && failSpecRefresh) { res.statusCode = 503; res.end("{}"); return; }
    if (req.url === "/openapi.json" && req.headers.authorization !== docsAuth) { res.statusCode = 401; res.end('{}'); return; }
    if (req.url !== "/openapi.json" && req.headers.authorization === docsAuth) leakedAuth = true;
    if (req.url !== "/openapi.json") lastApiAuth = req.headers.authorization;
    if (req.url === "/login") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      // The AI's first login scenario uses a value the backend refuses (fixed with AI로 고치기).
      if (input.loginId === "fail-me") { res.statusCode = 400; res.end(JSON.stringify({ message: "주소 필수", accessToken: "login-secret-token" })); return; }
      loginInputs.push(input.loginId);
      if (Object.hasOwn(input, "amount")) decimalInputs.push(input.amount);
      res.setHeader("set-cookie", "SESSION=desktop-session; Path=/; HttpOnly");
      res.end(JSON.stringify({ accessToken: "login-secret-token", id: 7 }));
      return;
    }
    if (req.url === "/openapi.json") res.end(JSON.stringify({ openapi: "3.0.3", info: { title: "로컬 상품 API", version: "1.0" }, paths: { "/login": { post: { summary: "로그인", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["loginId"], properties: { loginId: { type: "string" } } } } } }, responses: { "200": { description: "성공", content: { "application/json": { schema: { type: "object", properties: { accessToken: { type: "string" }, id: { type: "integer" } } } } } } } } }, [itemsPath]: { get: { summary: itemsTitle, description: "상품 번호로 이름과 가격을 확인합니다.", parameters: [{ name: "id", in: "path", required: true, description: "조회할 상품 번호", schema: { type: "integer" } }], responses: { "200": { description: "조회 성공", content: { "application/json": { schema: { type: "object", properties: { id: { type: "integer" }, name: { type: "string" }, price: { type: "integer" } } } } } } } } } } }));
    else res.end(JSON.stringify({ id: 7, name: "테스트 상품", price: 12000, accessToken: "hidden-secret", cookie: req.headers.cookie ?? "" }));
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // What the user's own AI would print in chat: prose around one fenced YAML block.
  const aiOutput = (itemApi: string) => "시나리오입니다.\n```yaml\n" + [
    "group: AI/인증\nname: AI 로그인\nserver: 기본 API\nsteps:\n  - name: 로그인\n    api: POST /login\n    body: { loginId: tester }\n    extract: [{ pointer: /accessToken, target: globals.accessToken, sensitive: true }]\n",
    `name: AI 상품 조회\nserver: 기본 API\nsteps:\n  - name: 상품 조회\n    api: '${itemApi}'\n    pathParams: { id: 7 }\n`,
    "suite: { name: AI 상점 흐름, group: AI, scenarios: [AI 로그인, AI 상품 조회] }\n",
  ].join("---\n") + "```\n";
  // A fake interactive Claude Code for the in-app terminal: asks first; a request writes a result with a
  // missing API, Checkly's pasted problem list makes it write the fixed result (both into its working folder).
  const fakeClaude = path.join(dir, "fake-claude.mjs");
  const aiCliCallsFile = path.join(dir, "ai-cli-calls.jsonl");
  const aiPromptsFile = path.join(dir, "ai-prompts.jsonl");
  await writeFile(fakeClaude, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv.includes("--version")) { process.stdout.write("Claude Code 1.0.0\\n"); process.exit(0); }
appendFileSync(${JSON.stringify(aiCliCallsFile)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
const result = (api, name = "대화 로그인", loginId = "tester") => "name: " + name + "\\nserver: 기본 API\\nsteps:\\n  - { name: 로그인, api: " + api + ", body: { loginId: " + loginId + " } }\\n";
// 바로 만들기 (headless): the prompt comes on stdin and events go out as JSON lines; the first result has a
// missing API, the problem list Checkly sends back on its own gets the fixed one.
if (process.argv.includes("-p")) {
  let prompt = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => { prompt += chunk; });
  process.stdin.on("end", () => {
    const say = event => process.stdout.write(JSON.stringify(event) + "\\n");
    say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/backend/LoginController.java" } }] } });
    appendFileSync(${JSON.stringify(aiPromptsFile)}, JSON.stringify(prompt) + "\\n");
    // AI로 고치기 (a failed run) gets the value the backend accepts.
    const failedRun = prompt.includes("실행했더니 실패");
    const fixing = prompt.includes("Checkly 검사");
    writeFileSync("scenarios.yaml", failedRun ? result("POST /login", "빠른 로그인") : result(fixing ? "POST /login" : "GET /missing", "빠른 로그인", "fail-me"));
    say({ type: "result", is_error: false, result: failedRun ? "로그인 값을 고쳤습니다." : fixing ? "API 경로를 고쳤습니다." : "로그인 시나리오를 만들었습니다." });
  });
} else {
process.stdout.write(process.argv.includes("--resume") ? "이전 대화를 이어갑니다\\r\\n" : "무엇을 테스트할까요?\\r\\n");
let line = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  line += chunk;
  // A pasted block (bracketed paste) arrives line by line; act once it is complete.
  if (line.includes("\\u001b[200~") && !line.includes("\\u001b[201~")) return;
  if (!/[\\r\\n]$/.test(line)) return;
  const said = line; line = "";
  if (said.includes("Checkly 검사")) { writeFileSync("scenarios.yaml", result("POST /login")); process.stdout.write("고쳐서 다시 저장했습니다\\r\\n"); }
  else if (said.includes("로그인")) { writeFileSync("scenarios.yaml", result("GET /missing")); process.stdout.write("작성했습니다\\r\\n"); }
});
}
`);
  await chmod(fakeClaude, 0o755);
  // These flows are the local (no sign-in) mode: an empty value keeps .env's team server switched off.
  const env = { ...process.env, CHECKLY_AI_CLI_PATH: fakeClaude, CHECKLY_SUPABASE_URL: "", CHECKLY_SUPABASE_ANON_KEY: "" };
  delete env.ELECTRON_RUN_AS_NODE;
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
  try {
    app = await electron.launch({ args: [".", `--user-data-dir=${dir}`], env });
    const page = await app.firstWindow();
    // Library-mode Playwright has no default timeout; fail instead of hanging.
    page.setDefaultTimeout(15_000);
    // CHECKLY_E2E_SHOTS=<dir> saves screenshots of key screens for visual review.
    // Drags a sortable row by its handle. A short first move lets the browser start the drag
    // (dragstart) before the long move, which otherwise sometimes races past it.
    const startDrag = async (handle: ReturnType<typeof page.locator>, target: ReturnType<typeof page.locator>) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const from = await handle.boundingBox();
        if (!from) throw new Error("Drag handle is not visible");
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 - 6, { steps: 3 });
        const started = await page.locator(".api-sortable-item.is-dragging").waitFor({ timeout: 1_000 }).then(() => true, () => false);
        if (started) {
          const box = await target.boundingBox();
          if (!box) throw new Error("Drop target is not visible");
          await page.mouse.move(box.x + box.width / 2, box.y + 4, { steps: 12 });
          return;
        }
        await page.mouse.up();
      }
      throw new Error("Drag did not start");
    };
    const shot = async (name: string) => { if (process.env.CHECKLY_E2E_SHOTS) await page.screenshot({ path: path.join(process.env.CHECKLY_E2E_SHOTS, `${name}.png`) }); };
    page.on("dialog", dialog => { void (dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss()).catch(() => undefined); });
    // One project per sign-in: servers and environments come from the shared settings (here, made directly).
    await page.evaluate(async url => {
      const serverId = crypto.randomUUID();
      await (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting
        .saveProject({ id: crypto.randomUUID(), name: "쇼핑몰 QA", servers: [{ id: serverId, name: "기본 API" }], environments: [{ id: crypto.randomUUID(), name: "dev", baseUrls: { [serverId]: url } }] });
    }, url);
    await page.getByRole("button", { name: "API 테스트", exact: true }).click();
    await expect(page.getByLabel("API 프로젝트", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "프로젝트 설정", exact: true })).toHaveCount(0);
    await page.getByRole("tab", { name: /^API 문서/ }).click();
    // API 문서 is where the spec is imported.
    await expect(page.getByRole("tab", { name: /^API 문서/ })).toHaveAttribute("aria-selected", "true");
    // With one server the header lists no servers (step tags only appear with two or more).
    await expect(page.getByLabel("프로젝트 서버", { exact: true })).toHaveCount(0);
    const workspaceContext = page.locator(".page-layout-header").getByRole("region", { name: "API 서버·환경 및 문서" });
    await expect(workspaceContext).toBeVisible();
    const headerBounds = await page.locator(".page-layout-header").boundingBox();
    const contextBounds = await workspaceContext.boundingBox();
    if (!headerBounds || !contextBounds || contextBounds.x + contextBounds.width > headerBounds.x + headerBounds.width + 1 || contextBounds.y < headerBounds.y || contextBounds.y + contextBounds.height > headerBounds.y + headerBounds.height + 1) throw new Error("Common API scope must fit within the existing header row");
    await expect(workspaceContext.getByLabel("API 서버", { exact: true })).toHaveValue(await page.getByLabel("API 서버", { exact: true }).inputValue());
    await expect(workspaceContext).toContainText("등록 필요");
    await expect(workspaceContext.getByRole("button", { name: "API 문서 등록", exact: true })).toBeVisible();
    await expect(workspaceContext.getByRole("button", { name: "API 문서 등록", exact: true }).getByRole("status")).toContainText("등록 필요");
    const scopeControlHeights = await Promise.all([workspaceContext.getByLabel("API 서버", { exact: true }), workspaceContext.getByRole("button", { name: "API 환경", exact: true }), workspaceContext.getByRole("button", { name: "API 문서 등록", exact: true })].map(control => control.evaluate(element => element.getBoundingClientRect().height)));
    if (Math.max(...scopeControlHeights) - Math.min(...scopeControlHeights) > 2) throw new Error("Scope selectors and spec refresh must have matching heights");
    // Registration from the scenario tab opens the selected server/environment's API document form.
    await page.getByRole("tab", { name: "시나리오", exact: true }).click();
    await workspaceContext.getByRole("button", { name: "API 문서 등록", exact: true }).click();
    await expect(page.getByRole("tab", { name: /^API 문서/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByLabel("OpenAPI URL", { exact: true })).toBeVisible();
    // No spec yet: the import form is open by itself.
    const specSource = page.getByRole("region", { name: "API 문서 가져오기" });
    const importButton = specSource.getByRole("button", { name: "이 URL로 가져오기", exact: true });
    await page.getByLabel("OpenAPI URL").fill(`${url}/openapi.json`);
    await importButton.click();
    // The failure shows inside the spec panel, next to the account fields.
    await expect(page.getByRole("region", { name: "API 문서 가져오기" }).getByRole("alert")).toContainText("명세 인증 실패: HTTP 401");
    await page.getByLabel("Swagger 인증 방식").selectOption("basic");
    await page.getByLabel("Swagger 아이디", { exact: true }).fill("docs-user");
    await page.getByLabel("Swagger 비밀번호", { exact: true }).fill("docs-test-password");
    const canRemember = await page.getByLabel("이 기기에 계정 기억", { exact: true }).isEnabled();
    if (canRemember) await page.getByLabel("이 기기에 계정 기억", { exact: true }).check();
    await importButton.click();
    // Imported: the form folds into one summary line.
    await expect(specSource).toContainText("최근 동기화 성공");
    await expect(page.getByLabel("OpenAPI URL")).toHaveCount(0);
    // Tags start folded (open operations slow Swagger typing); searching opens the matching tags.
    await expect(page.getByRole("button", { name: /GET.*items/ })).not.toBeVisible();
    await page.getByLabel("API 문서 검색", { exact: true }).fill("items");
    await expect(page.getByRole("button", { name: /GET.*items/ })).toBeVisible();
    await page.getByLabel("API 문서 검색", { exact: true }).fill("");
    await page.getByRole("button", { name: "태그 모두 접기", exact: true }).click();
    await expect(page.getByRole("button", { name: /GET.*items/ })).not.toBeVisible();
    await page.getByRole("button", { name: "태그 모두 펼치기", exact: true }).click();
    await page.getByRole("button", { name: /GET.*items/ }).click();
    await expect(page.getByText("상품 번호로 이름과 가격을 확인합니다.")).toBeVisible();
    await expect(page.getByRole("region", { name: "Responses 응답 명세" })).toContainText("200");
    await shot("docs");
    await page.getByRole("button", { name: "Try it out", exact: true }).click();
    await page.getByLabel("path id", { exact: true }).fill("7");
    await page.getByRole("button", { name: "선택한 API 테스트 실행", exact: true }).click();
    await expect(page.getByRole("region", { name: "API 응답" })).toContainText("200");
    await expect(page.getByRole("region", { name: "API 응답" })).toContainText("테스트 상품");
    await expect(page.getByRole("region", { name: "API 응답" })).toContainText("hidden-secret");
    if (leakedAuth) throw new Error("Documentation credentials forwarded to API");
    await page.getByRole("button", { name: "Authorize", exact: true }).click();
    // With no string globals yet, the panel starts on entering a new token.
    await page.getByLabel("새 API 인증 토큰", { exact: true }).fill("desktop-api-token");
    await page.getByRole("button", { name: "저장 후 연결", exact: true }).click();
    const authDialog = page.getByRole("dialog", { name: "API 요청 인증", exact: true });
    await expect(authDialog.getByRole("status")).toContainText("연결됨 · docsToken");
    await expect(page.getByLabel("새 API 인증 토큰", { exact: true })).toHaveCount(0);
    const authVariable = await page.getByLabel("API 인증 전역변수", { exact: true }).inputValue();
    await authDialog.getByRole("button", { name: "연결 해제", exact: true }).click();
    await expect(authDialog.getByRole("status")).toContainText("연결된 토큰 없음");
    await expect(authDialog.getByRole("button", { name: "연결 해제", exact: true })).toHaveCount(0);
    await page.getByLabel("API 인증 전역변수", { exact: true }).selectOption(authVariable);
    await authDialog.getByRole("button", { name: "연결", exact: true }).click();
    await expect(authDialog.getByRole("status")).toContainText(`연결됨 · ${authVariable}`);
    await shot("api-auth");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "선택한 API 테스트 실행", exact: true }).click();
    await expect(page.getByRole("region", { name: "API 응답" })).toContainText("200");
    await expect.poll(() => lastApiAuth).toBe("Bearer desktop-api-token");
    await page.getByRole("button", { name: "Authorize", exact: true }).click();
    await page.getByRole("button", { name: "연결 해제", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "API 요청 인증", exact: true }).getByRole("status")).toContainText("연결된 토큰 없음");
    await page.keyboard.press("Escape");
    for (const file of await readdir(path.join(dir, "api-testing"))) {
      const data = await readFile(path.join(dir, "api-testing", file), "utf8");
      if (data.includes("docs-test-password") || data.includes(docsAuth) || data.includes("desktop-api-token")) throw new Error("Credentials persisted");
    }
    await page.getByRole("button", { name: "{ } 전역변수", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "{ } 전역변수", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "{ } 전역변수", exact: true })).not.toBeVisible();
    await expect(page.getByRole("button", { name: "{ } 전역변수", exact: true })).toBeFocused();
    // Globals: "+ 변수 추가" opens the form in a modal over the list.
    const globals = page.getByRole("dialog", { name: "{ } 전역변수", exact: true });
    await page.getByRole("button", { name: "{ } 전역변수", exact: true }).click();
    await globals.getByRole("button", { name: "+ 변수 추가", exact: true }).click();
    // A new variable starts at its name (the focus waits a frame, and must not move once the user is typing).
    await expect(page.getByLabel("전역변수 이름", { exact: true })).toBeFocused();
    await page.getByLabel("전역변수 이름", { exact: true }).fill("sampleId");
    await page.getByLabel("전역변수 형식", { exact: true }).selectOption("json");
    await page.getByLabel("전역변수 값", { exact: true }).fill("7");
    await page.getByRole("button", { name: "전역변수 저장", exact: true }).click();
    // A refused save says why in the failure, instead of only "row not found".
    await expect(globals.locator(".api-global-row").filter({ hasText: "sampleId" })).toBeVisible()
      .catch(async (error: Error) => { throw new Error(`${error.message}\n전역변수 창: ${await globals.innerText().catch(() => "(닫힘)")}\n입력값: ${JSON.stringify(await globals.locator("input, select").evaluateAll(fields => fields.map(field => [field.getAttribute("aria-label"), (field as HTMLInputElement).value])).catch(() => []))}`); });
    await expect(globals.getByRole("region", { name: "세션 쿠키" })).toContainText("세션 쿠키 0개");
    await expect(globals.getByRole("button", { name: "쿠키 비우기", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");

    // AI authoring: copy the prompt for the user's own AI, check what it wrote, save scenarios and suite.
    await page.getByRole("tab", { name: "AI 작성 도우미", exact: true }).click();
    await expect(page.locator(".page-layout-header").getByRole("button", { name: "API 문서 갱신", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "AI 시나리오 작성" }).getByRole("button", { name: "API 문서 갱신", exact: true })).toHaveCount(0);
    await expect(page.getByText("명세를 다시 가져오세요")).toHaveCount(0);
    // Three ways as tabs; without a backend folder MCP opens and the chat tab lists what it needs.
    await expect(page.getByRole("tab", { name: "MCP로 연결", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("switch", { name: "MCP 연결", exact: true })).toHaveAttribute("aria-checked", "false");
    await expect(page.getByRole("button", { name: "AI 가이드 복사", exact: true })).toHaveCount(0);
    await page.getByRole("tab", { name: "가이드 복사", exact: true }).click();
    await expect(page.getByRole("button", { name: "AI 가이드 복사", exact: true })).toBeVisible();
    await expect(page.getByRole("switch", { name: "MCP 연결", exact: true })).toHaveCount(0);
    await page.getByRole("tab", { name: "앱에서 AI와 대화", exact: true }).click();
    const chatWay = page.getByRole("region", { name: "앱에서 AI와 대화 준비", exact: true });
    await expect(chatWay).toContainText("AIClaude");
    await expect(chatWay).toContainText("백엔드 코드 폴더없음");
    await shot("ai-invite");
    // Backend folders are set right here in the chat tab and saved as they are added.
    const backend = path.join(dir, "backend");
    await mkdir(backend, { recursive: true });
    await chatWay.getByLabel(/폴더 경로$/).first().fill(backend);
    await shot("ai-settings");
    await chatWay.getByRole("button", { name: "추가", exact: true }).first().click();
    await expect(chatWay).toHaveCount(0);
    // A second environment exercises the same project's one chat across environment changes.
    // (Environments are added in the shared settings; here directly, then the page is opened again.)
    await page.evaluate(async url => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      const project = (await api.listProjects())[0];
      await api.saveProject({ ...project, environments: [...project.environments, { id: crypto.randomUUID(), name: "stage", baseUrls: { [project.servers[0].id]: url } }] });
    }, url);
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await page.getByRole("button", { name: "API 테스트", exact: true }).click();
    const aiProject = await page.evaluate(async ({ url }) => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      const project = (await api.listProjects()).find(item => item.name === "쇼핑몰 QA")!;
      const stage = project.environments.find(item => item.name === "stage")!;
      await api.importSpec({ projectId: project.id, serverId: project.servers[0].id, environmentId: stage.id }, {
        kind: "url", url: `${url}/openapi.json`, auth: { kind: "basic", username: "docs-user", password: "docs-test-password" },
      });
      return { id: project.id, serverId: project.servers[0].id, devId: project.environments.find(item => item.name === "dev")!.id, stageId: stage.id };
    }, { url });
    const readAiCliCalls = async () => (await readFile(aiCliCallsFile, "utf8")).trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as { args: string[]; cwd: string });
    const sessionOf = (call: { args: string[] }) => call.args[call.args.indexOf("--session-id") + 1];
    // With the folder set the chat tab shows the terminal panel.
    await expect(chatWay).toHaveCount(0);
    // One AI installed: no choice is shown.
    await expect(page.getByRole("region", { name: "AI 실행 설정", exact: true })).toHaveCount(0);
    // 바로 만들기 is the default: one request, the AI makes it headless in its own folder, Checkly's problems go
    // back to it on their own, and only the AI's memo and the checked result are shown.
    const quickPane = page.getByRole("region", { name: "바로 만들기", exact: true });
    await shot("ai-quick-empty");
    await quickPane.getByLabel("무엇을 테스트할까요?", { exact: true }).fill("로그인 확인");
    await quickPane.getByRole("button", { name: "만들기", exact: true }).click();
    await expect(quickPane.getByLabel("AI 메모", { exact: true })).toContainText("API 경로를 고쳤습니다.", { timeout: 15_000 });
    // The conversation stays on the left; the result opens on its own over the right side.
    await expect(quickPane.getByLabel("대화", { exact: true })).toContainText("로그인 확인");
    await expect(quickPane.getByRole("complementary", { name: "AI 결과", exact: true }).getByRole("region", { name: "AI 작성 결과", exact: true })).toContainText("바로 실행 가능");
    await shot("ai-quick");
    const quickCalls = await readAiCliCalls();
    expect(quickCalls).toHaveLength(2);
    expect(quickCalls[0].args.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
    expect(quickCalls[0].args).toContain(`Edit(/${backend}/**)`);
    expect(quickCalls[1].args).toContain("--resume");
    expect(await realpath(quickCalls[0].cwd)).toBe(await realpath(path.join(dir, "api-testing", "ai", aiProject.id, "quick")));
    await quickPane.getByRole("button", { name: "선택한 것 저장", exact: true }).click();
    await expect(quickPane.getByRole("status").filter({ hasText: "저장했습니다" })).toBeVisible();
    await expect(quickPane.getByLabel("내용 바꾸기", { exact: true })).toHaveCount(0);
    // Testing happens where scenarios run; a failed run goes back to the AI with only where it failed.
    await quickPane.getByRole("button", { name: "시나리오 보기·실행", exact: true }).click();
    await page.getByRole("button", { name: "실행", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "최근 실행" })).toContainText("1단계 · 로그인");
    await shot("ai-fix-button");
    await page.getByRole("button", { name: "AI로 고치기", exact: true }).click();
    const fixForm = page.getByRole("dialog", { name: "빠른 로그인", exact: true });
    await expect(fixForm).toContainText("1단계 '로그인' 실패 · HTTP 오류 상태 · HTTP 400");
    await fixForm.getByLabel("AI에게 할 말", { exact: true }).fill("로그인 아이디를 고쳐 주세요");
    await expect(fixForm.getByRole("checkbox", { name: "최근 실행 실패 내용 포함" })).toBeChecked();
    await expect(fixForm.getByRole("radio", { name: /터미널 대화에 이어서/ })).toBeDisabled();
    await expect(fixForm.getByRole("radio", { name: /외부 AI에 수정 프롬프트 복사/ })).toBeChecked();
    await fixForm.getByRole("checkbox", { name: "실패한 단계의 응답 내용도 보내기" }).check();
    await shot("ai-fix");
    await fixForm.getByRole("button", { name: "수정 프롬프트 복사", exact: true }).click();
    await expect(fixForm).toContainText("수정 프롬프트를 복사했습니다.");
    const copiedFixPrompt = await app.evaluate(({ clipboard }) => clipboard.readText());
    expect(copiedFixPrompt).toContain("## 목표");
    expect(copiedFixPrompt).toContain("추가 요청: 로그인 아이디를 고쳐 주세요");
    expect(copiedFixPrompt).toContain("앞 단계에서 준비하는 데이터와 시나리오 실행 순서");
    expect(copiedFixPrompt).toContain("백엔드 소스 코드와 테스트는 수정하지 말고, 시나리오도 실행하지 마세요.");
    expect(copiedFixPrompt).toContain("주소 필수");
    expect(copiedFixPrompt).toContain('"accessToken": "***"');
    expect(copiedFixPrompt).not.toContain("login-secret-token");
    expect(copiedFixPrompt).not.toContain("loginId: fail-me");
    await fixForm.getByRole("button", { name: "취소", exact: true }).click();
    await page.getByRole("button", { name: "AI로 고치기", exact: true }).click();
    const appFixForm = page.getByRole("dialog", { name: "빠른 로그인", exact: true });
    await appFixForm.getByLabel("AI에게 할 말", { exact: true }).fill("로그인 아이디를 고쳐 주세요");
    await expect(appFixForm.getByRole("checkbox", { name: "최근 실행 실패 내용 포함" })).toBeChecked();
    await appFixForm.getByRole("checkbox", { name: "실패한 단계의 응답 내용도 보내기" }).check();
    await appFixForm.getByRole("radio", { name: /앱에서 AI와 대화/ }).check();
    await expect(appFixForm.getByRole("radio", { name: /앱에서 AI와 대화/ })).toBeChecked();
    await appFixForm.getByRole("button", { name: "AI에 보내기", exact: true }).click();
    await expect(quickPane.getByLabel("AI 메모", { exact: true })).toContainText("로그인 값을 고쳤습니다.", { timeout: 15_000 });
    await expect(quickPane).toContainText("‘빠른 로그인’ 고치기 · 로그인 아이디를 고쳐 주세요");
    await expect(quickPane.getByLabel("빠른 로그인 저장 방식", { exact: true })).toHaveValue("update");
    const fixPrompt = (await readFile(aiPromptsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as string).at(-1)!;
    expect(fixPrompt).toContain("loginId: fail-me");
    expect(fixPrompt).toContain("주소 필수");
    expect(fixPrompt).not.toContain("login-secret-token");
    expect(fixPrompt).not.toMatch(/^id: /m);
    await quickPane.getByRole("button", { name: "선택한 것 저장", exact: true }).click();
    await expect(quickPane.getByRole("status").filter({ hasText: "저장했습니다" })).toBeVisible();
    const fixedSource = await page.evaluate(async projectId => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      return (await api.listScenarios(projectId)).filter(item => item.name === "빠른 로그인").map(item => item.source);
    }, aiProject.id);
    expect(fixedSource).toHaveLength(1);
    expect(fixedSource[0]).toContain("loginId: tester");
    // The terminal is the other style, for those who want the conversation.
    await page.getByRole("button", { name: "터미널로 보기", exact: true }).click();
    await shot("ai-chat-empty");
    // 대화 시작 runs the CLI in a terminal inside the app; it reads the guide file and asks first.
    await page.getByRole("button", { name: "대화 시작", exact: true }).click();
    const terminalPane = page.getByRole("region", { name: "AI 터미널", exact: true });
    const screen = terminalPane.locator(".xterm-rows");
    await expect(screen).toContainText("무엇을 테스트할까요?");
    await expect(terminalPane).toContainText("Claude 대화dev · 실행 중");
    // Every terminal row fits inside its frame: the last line (the CLI's status bar) is not cut off.
    const fits = await terminalPane.evaluate(pane => {
      const frame = pane.querySelector(".api-ai-terminal-screen")!.getBoundingClientRect();
      const rows = pane.querySelector(".xterm-screen")!.getBoundingClientRect();
      return rows.bottom <= frame.bottom + 0.5 && rows.right <= frame.right + 0.5;
    });
    if (!fits) throw new Error("Terminal rows overflow their frame");
    await expect(terminalPane.getByRole("complementary", { name: "AI 결과", exact: true })).toHaveCount(0);
    await expect(terminalPane.getByRole("button", { name: "결과 열기", exact: true })).toBeVisible();
    const firstCall = (await readAiCliCalls())[3];
    for (const flag of ["--session-id", "--restricted", "--strict-mcp-config", "--permission-mode", "acceptEdits"]) expect(firstCall.args).toContain(flag);
    expect(firstCall.args).toContain(backend);
    expect(firstCall.args).toContain(`Edit(/${backend}/**)`);
    const chatDir = path.join(dir, "api-testing", "ai", aiProject.id, "chat");
    expect(await realpath(firstCall.cwd)).toBe(await realpath(chatDir));
    expect(firstCall.args.at(-1)).toContain(path.join(chatDir, "guide.md"));
    await expect.poll(() => readFile(path.join(chatDir, "guide.md"), "utf8").then(text => text.includes("Checkly가 저장을 감지해 바로 검사"))).toBe(true);
    // The terminal has the keyboard as soon as it opens (no click needed); its saved result is checked
    // right away and problems go back with one click.
    await expect(terminalPane.locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.type("로그인 확인");
    await page.keyboard.press("Enter");
    // The results column is closed until the AI saves a result, then opens on its own.
    const check = terminalPane.getByRole("region", { name: "AI 결과 검사", exact: true });
    await expect(check).toContainText("수정 필요");
    await expect(terminalPane.getByRole("button", { name: "결과 닫기", exact: true })).toBeVisible();
    await shot("ai-terminal");
    await check.getByRole("button", { name: "문제를 AI에 보내기", exact: true }).click();
    // Closed meanwhile: its button says a result waits to be saved, and the fixed result opens it again.
    await terminalPane.getByRole("button", { name: "결과 닫기", exact: true }).click();
    await expect(check).toHaveCount(0);
    await expect(terminalPane.getByRole("button", { name: "결과 열기 (저장 전)", exact: true })).toBeVisible();
    await expect(screen).toContainText("고쳐서 다시 저장했습니다");
    await expect(check).toContainText("바로 실행 가능");
    await check.getByRole("button", { name: "선택한 것 저장", exact: true }).click();
    await expect(check.getByRole("status").filter({ hasText: "저장했습니다" })).toBeVisible();
    // Saved: closing leaves no "저장 전" mark.
    await terminalPane.getByRole("button", { name: "결과 닫기", exact: true }).click();
    await expect(terminalPane.getByRole("button", { name: "결과 열기", exact: true })).toBeVisible();
    await terminalPane.getByRole("button", { name: "결과 열기", exact: true }).click();
    await expect.poll(() => page.evaluate(async projectId => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      return (await api.listScenarios(projectId)).some(item => item.name === "대화 로그인");
    }, aiProject.id)).toBe(true);
    // The terminal keeps running across tabs and environments; checks and saves stay in the session's environment.
    await page.getByRole("tab", { name: "가이드 복사", exact: true }).click();
    await expect(page.getByRole("button", { name: "AI 가이드 복사", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "시나리오", exact: true }).click();
    await page.getByRole("tab", { name: "AI 작성 도우미", exact: true }).click();
    await page.getByRole("tab", { name: "앱에서 AI와 대화", exact: true }).click();
    await expect(screen).toContainText("고쳐서 다시 저장했습니다");
    await page.getByRole("button", { name: "API 환경", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^stage/ }).click();
    await expect(terminalPane).toContainText("이 대화는 dev에서 시작했습니다");
    await page.getByRole("button", { name: "API 환경", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^dev/ }).click();
    // 대화 초기화 stops the CLI and goes back to 대화 시작; the next start is a new session. Saved scenarios stay.
    await terminalPane.getByRole("button", { name: "대화 초기화", exact: true }).click();
    await expect(terminalPane.getByRole("button", { name: "대화 시작", exact: true })).toBeVisible();
    await expect(check).toHaveCount(0);
    await terminalPane.getByRole("button", { name: "대화 시작", exact: true }).click();
    await expect(screen).toContainText("무엇을 테스트할까요?");
    const secondCall = (await readAiCliCalls())[4];
    expect(sessionOf(secondCall)).not.toBe(sessionOf(firstCall));
    const preserved = await page.evaluate(async projectId => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      return { scenarios: (await api.listScenarios(projectId)).map(item => item.name), settings: await api.getAiChatSettings(projectId) };
    }, aiProject.id);
    expect(preserved.scenarios).toContain("대화 로그인");
    expect(preserved.settings.folders[aiProject.serverId]).toEqual([backend]);
    // Folders can't change mid-conversation; after 대화 초기화 they are edited below the chat.
    await terminalPane.getByRole("button", { name: "대화 초기화", exact: true }).click();
    await page.getByText("백엔드 코드 폴더 · 1개", { exact: true }).click();
    await page.getByRole("button", { name: `기본 API 폴더 ${backend} 제거`, exact: true }).click();
    // Without a backend folder the chat tab lists what it needs; the guide is the other tab.
    await expect(page.getByRole("region", { name: "앱에서 AI와 대화 준비", exact: true })).toContainText("백엔드 코드 폴더없음");
    await page.getByRole("tab", { name: "가이드 복사", exact: true }).click();
    await page.getByRole("button", { name: "가이드 보기", exact: true }).click();
    await expect(page.getByLabel("AI 가이드 내용", { exact: true })).toContainText("먼저 사용자에게 무엇을 테스트할지 물어보세요");
    await page.getByRole("button", { name: "가이드 닫기", exact: true }).click();
    await expect(page.getByLabel("AI 가이드 내용", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "AI 가이드 복사", exact: true }).click();
    await expect(page.getByRole("region", { name: "AI 시나리오 작성" })).toContainText("복사했습니다.");
    const prompt = await app.evaluate(({ clipboard }) => clipboard.readText());
    const resultFile = /결과를 파일 (.+?) 에 저장합니다/.exec(prompt)?.[1];
    if (!resultFile || !prompt.includes("api-catalog.json") || prompt.includes(url)) throw new Error("AI guide misses the result or schema file, or leaks the base URL");
    await page.getByRole("button", { name: "AI 결과 불러오기", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("아직 AI 결과가 없습니다");
    // Pasting what the AI printed in chat works too.
    await page.getByText("또는 YAML 직접 붙여넣기·파일 가져오기", { exact: true }).click();
    await page.getByLabel("AI가 만든 YAML", { exact: true }).fill(aiOutput("GET /missing"));
    await page.getByRole("button", { name: "검사", exact: true }).click();
    const aiResult = page.getByRole("region", { name: "AI 작성 결과" });
    await expect(aiResult).toContainText("수정 필요");
    await expect(aiResult.getByRole("button", { name: "문제 복사", exact: true })).toBeVisible();
    // What goes back to the AI: the scenario as it wrote it, the problem, and where valid APIs are listed.
    await aiResult.getByRole("button", { name: "문제 복사", exact: true }).click();
    // The copy is asynchronous: wait until the clipboard holds the report instead of the guide.
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText())).toContain("Checkly 검사에서 아래 문제가 나왔습니다");
    const problems = await app.evaluate(({ clipboard }) => clipboard.readText());
    if (!problems.includes("### 2번째 시나리오 · AI 상품 조회") || !problems.includes("GET /missing는 명세에 없는 API입니다") || !problems.includes("api-catalog.json") || /scenario-[0-9a-f]{8}/.test(problems)) throw new Error(`Unexpected problem report:\n${problems}`);
    // The fixed result comes from the file the AI writes.
    await writeFile(resultFile, aiOutput("GET /items/{id}"));
    await page.getByRole("button", { name: "AI 결과 불러오기", exact: true }).click();
    await expect(aiResult).toContainText("AI 로그인");
    await expect(aiResult).toContainText("AI 상품 조회");
    await expect(aiResult.getByText("바로 실행 가능")).toHaveCount(2);
    await expect(aiResult.getByRole("button", { name: "문제 복사", exact: true })).toHaveCount(0);
    await shot("ai-result");
    await page.getByRole("button", { name: "선택한 것 저장", exact: true }).click();
    await expect(page.getByRole("tab", { name: "시나리오", exact: true })).toHaveAttribute("aria-selected", "true");
    // The first saved scenario opens, so its folder (the AI's group AI › 인증) is expanded.
    await expect(page.getByRole("heading", { name: "AI 로그인", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /AI 로그인/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /AI 상점 흐름/ })).toBeVisible();
    await page.getByRole("tab", { name: /^API 문서/ }).click();
    await page.getByRole("tab", { name: "시나리오", exact: true }).click();
    await expect(page.getByRole("heading", { name: "AI 로그인", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await page.getByRole("button", { name: "API 테스트", exact: true }).click();
    await expect(page.getByRole("heading", { name: "AI 로그인", exact: true })).toBeVisible();
    // A later result with the same name is a new version: it updates the saved scenario by default.
    // Not saving it makes the suite fall back to the saved one, so the suite still saves.
    await writeFile(resultFile, "name: AI 로그인\nserver: 기본 API\nsteps:\n  - { name: 로그인, api: POST /login, body: { loginId: tester } }\n---\nsuite: { name: AI 재사용 흐름, scenarios: [AI 로그인, AI 상품 조회] }\n");
    await page.getByRole("tab", { name: "AI 작성 도우미", exact: true }).click();
    await page.getByRole("button", { name: "AI 결과 불러오기", exact: true }).click();
    await expect(aiResult.getByLabel("AI 로그인 저장", { exact: true })).toBeChecked();
    await expect(aiResult.getByLabel("AI 로그인 저장 방식", { exact: true })).toHaveValue("update");
    await expect(aiResult.locator(".api-ai-author-suite li")).toHaveText(["AI 로그인 · 기존 시나리오 업데이트", "AI 상품 조회 · 기존 시나리오"]);
    await aiResult.getByLabel("AI 로그인 저장", { exact: true }).uncheck();
    await expect(aiResult.locator(".api-ai-author-suite li")).toHaveText(["AI 로그인 · 기존 시나리오 사용", "AI 상품 조회 · 기존 시나리오"]);
    await aiResult.getByRole("button", { name: "선택한 것 저장", exact: true }).click();
    await page.getByRole("button", { name: /AI 재사용 흐름/ }).click();
    await expect(page.getByRole("region", { name: "스위트 구성" })).toContainText("AI 로그인");
    await expect(page.getByRole("region", { name: "스위트 구성" })).toContainText("AI 상품 조회");

    // Compose: login → item detail, linking the login response id into the path.
    await page.getByRole("tab", { name: "시나리오", exact: true }).click();
    await page.getByRole("button", { name: "+ 새 시나리오", exact: true }).click();
    // The composer toolbar replaces the locked header: tabs hide, environment and values stay.
    await expect(page.getByRole("tab", { name: "시나리오", exact: true })).toBeHidden();
    await expect(page.getByRole("button", { name: "시나리오 전체 호출 환경" })).toBeVisible();
    await expect(page.getByRole("button", { name: "{ } 전역변수", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "시나리오에 API 추가", exact: true }).nth(0).click();
    await page.getByRole("button", { name: "시나리오에 API 추가", exact: true }).nth(1).click();
    // Step 1 docs are for reading and adding: no Try it out that would silently rewrite step values.
    await page.locator(".api-selected-content").first().click();
    await expect(page.locator(".api-swagger-renderer .opblock.is-open")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Try it out", exact: true })).toHaveCount(0);
    // Reorder by dragging the whole row, then back with the keyboard.
    const selectedRows = page.locator(".api-selected-row");
    await expect(selectedRows.nth(0)).toContainText("/login");
    await startDrag(page.getByRole("button", { name: /^2단계 .* 순서 변경$/ }), selectedRows.nth(0));
    await expect(page.locator(".api-sortable-item.is-dragging")).toHaveCount(1);
    // Holding still before the drop must not lose it.
    await page.waitForTimeout(300);
    await shot("dragging");
    const previewTop = await selectedRows.filter({ hasText: "/items/{id}" }).evaluate(row => row.getBoundingClientRect().top);
    await page.mouse.up();
    // The dropped row stays where the preview showed it instead of jumping back first.
    const droppedTop = await selectedRows.filter({ hasText: "/items/{id}" }).evaluate(row => new Promise<number>(resolve => requestAnimationFrame(() => resolve(row.getBoundingClientRect().top))));
    if (Math.abs(droppedTop - previewTop) > 2) throw new Error(`Dropped row jumped from ${previewTop} to ${droppedTop}`);
    await expect(selectedRows.nth(0)).toContainText("/items/{id}");
    await shot("reordered");
    await page.getByRole("button", { name: /^1단계 .* 순서 변경$/ }).press("ArrowDown");
    await expect(selectedRows.nth(0)).toContainText("/login");
    await expect(page.getByRole("button", { name: /^2단계 .* 순서 변경$/ })).toBeFocused();
    await page.getByRole("button", { name: "선택 및 순서 설정 완료", exact: true }).click();
    await page.locator('details[aria-label="편집 단계 1"] > summary').click();
    await page.locator('details[aria-label="편집 단계 2"] > summary').click();
    await page.getByLabel("시나리오 이름", { exact: true }).fill("로그인 후 상품 조회");
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await expect(page.getByLabel("시나리오 이름", { exact: true })).toHaveValue("로그인 후 상품 조회");
    // The description is prose: the same font as the name, not the monospace of JSON fields.
    const fontOf = (label: string) => page.getByLabel(label, { exact: true }).evaluate(element => getComputedStyle(element).fontFamily);
    if (await fontOf("시나리오 설명") !== await fontOf("시나리오 이름")) throw new Error("Description is not in the UI font");
    // File editor creates fixtures, embeds selected bytes and removes fields before returning to JSON.
    const bodyMode = page.getByLabel("요청 본문 방식", { exact: true }).first();
    await bodyMode.selectOption("multipart");
    await page.getByLabel("생성 파일 형식", { exact: true }).selectOption("csv");
    await page.getByLabel("생성 파일 크기", { exact: true }).fill("100");
    await page.getByRole("button", { name: "테스트 파일 생성·추가", exact: true }).click();
    await expect(page.getByLabel("multipart 파일 및 텍스트")).toContainText("sample.csv (100 bytes · 생성)");
    await page.getByLabel("업로드 파일 선택", { exact: true }).setInputFiles({ name: "hello.txt", mimeType: "text/plain", buffer: Buffer.from("desktop-upload") });
    await expect(page.getByLabel("multipart 파일 및 텍스트")).toContainText("hello.txt (첨부)");
    await page.getByLabel("multipart 필드명", { exact: true }).fill("title");
    await page.getByLabel("multipart 텍스트 값", { exact: true }).fill("첨부 테스트");
    await page.getByRole("button", { name: "텍스트 필드 추가", exact: true }).click();
    await expect(page.getByLabel("multipart 파일 및 텍스트")).toContainText("title: 첨부 테스트");
    await page.getByRole("button", { name: "1번 multipart 필드 삭제", exact: true }).click();
    await expect(page.getByLabel("multipart 파일 및 텍스트")).not.toContainText("sample.csv");
    await bodyMode.selectOption("json");
    const longDescription = "640x200 PNG 목데이터 이미지를 업로드하고 반환된 URL을 PC·모바일 배너에 공통 사용합니다. " + "전체 API를 테스트하며 중간 실패 시 수동 정리가 필요합니다. ".repeat(12) + "마지막 주의사항까지 표시합니다.";
    await page.getByLabel("시나리오 설명", { exact: true }).fill(longDescription);
    // loginId is typed while the scenario runs (runtime input), not stored in the scenario.
    await page.getByRole("button", { name: "1단계 loginId 키 값 연결", exact: true }).click();
    await page.getByRole("button", { name: /^실행 중 입력으로 받기/ }).click();
    await page.getByRole("button", { name: "완료", exact: true }).click();
    // The body shows what will be asked (not {{vars.…}}); the badge opens the input settings.
    const inputBadge = page.getByRole("button", { name: "1단계 loginId 실행 중 입력 설정", exact: true });
    await expect(inputBadge).toHaveText("실행 중 입력 · loginId 입력");
    await expect(page.locator('details[aria-label="편집 단계 1"]')).not.toContainText("{{vars.");
    await inputBadge.click();
    await expect(page.getByRole("dialog", { name: "loginId 실행 중 입력 설정", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "완료", exact: true }).click();
    // The settings summary labels each request part instead of showing "body" as a JSON key.
    const firstSummaryArea = page.locator(".api-summary-request-area").first();
    await expect(firstSummaryArea.locator(".api-summary-area-label")).toHaveText("본문");
    await expect(firstSummaryArea).toContainText("loginId");
    await expect(firstSummaryArea).not.toContainText('"body"');
    await page.getByRole("button", { name: "/accessToken 키 선택", exact: true }).first().click();
    await page.getByRole("button", { name: /^전역변수로 저장/ }).click();
    await page.getByLabel("응답 전역변수 이름", { exact: true }).fill("accessToken");
    await page.getByRole("button", { name: "저장 설정 적용", exact: true }).click();
    await page.keyboard.press("Escape");
    // Verifying the same field again edits it instead of adding a duplicate.
    await page.getByRole("button", { name: "/accessToken 키 선택", exact: true }).first().click();
    await page.getByRole("button", { name: /^이 값 검증/ }).click();
    await page.getByRole("button", { name: "검증 추가", exact: true }).click();
    await page.getByRole("button", { name: "/accessToken 키 선택", exact: true }).first().click();
    await page.getByRole("button", { name: /^이 값 검증/ }).click();
    await expect(page.getByRole("button", { name: "검증 수정", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "+ HTTP 상태 검증", exact: true }).first().click();
    // A new status check has no preset code; its value field opens focused.
    await expect(page.getByPlaceholder("예: 201 또는 404")).toBeFocused();
    await page.getByPlaceholder("예: 201 또는 404").fill("200");
    await expect(page.locator('details[aria-label="편집 단계 1"] > summary')).toContainText("검증 2");
    await page.getByRole("button", { name: "값 연결", exact: true }).click();
    await page.getByRole("button", { name: /^이전 단계 값 선택/ }).click();
    await page.getByRole("button", { name: "/id integer 값 선택", exact: true }).click();
    await page.getByRole("button", { name: "이 값으로 연결", exact: true }).click();
    // A check can compare with an earlier step's value: step 2's /id must equal step 1's response id.
    const secondStep = page.locator('details[aria-label="편집 단계 2"]');
    await secondStep.getByRole("button", { name: "/id 키 선택", exact: true }).click();
    await page.getByRole("button", { name: /^이 값 검증/ }).click();
    await page.getByRole("button", { name: "검증 추가", exact: true }).click();
    await secondStep.locator("details.api-verification-item > summary").click();
    // A wrapping label names the select with its chosen option too ("검증 방식 존재하는지").
    await secondStep.getByRole("combobox", { name: /^검증 방식/ }).selectOption("equals");
    await secondStep.getByRole("button", { name: "앞 단계 값", exact: true }).click();
    const expectLink = page.getByRole("dialog", { name: "/id 값 연결", exact: true });
    await expect(expectLink).toContainText("2단계 · 검증 /id 기대값");
    // Request values: only runtime inputs, globals and links can be picked (a fixed value would just be typed).
    await expect(expectLink.getByRole("button", { name: "/loginId string 값 선택", exact: true })).toBeEnabled();
    await expect(expectLink.getByRole("button", { name: "/loginId string 값 선택", exact: true })).toHaveText('"loginId"');
    await expectLink.getByRole("tab", { name: "응답값", exact: true }).click();
    await expectLink.getByRole("button", { name: "/id integer 값 선택", exact: true }).click();
    await expectLink.getByRole("button", { name: "이 값으로 연결", exact: true }).click();
    await expect(secondStep.locator(".api-expect-linked-value")).toContainText("1단계 응답 id");
    await expect(secondStep.locator("details.api-verification-item > summary")).toContainText("기대값과 같은지 [1단계 응답 id]");
    await shot("compose");
    // The header's 저장 submits the same check-and-save as the editor's button.
    await page.locator(".page-layout-header").getByRole("button", { name: "저장", exact: true }).click();
    await expect(page.getByText("시나리오를 저장했습니다. 이 화면에서 계속 수정할 수 있습니다.", { exact: true })).toBeVisible();
    await expect(page.getByText("시나리오 수정 · 로그인 후 상품 조회", { exact: true })).toBeVisible();

    // Run the saved scenario.
    await page.getByRole("button", { name: "시나리오 목록으로", exact: true }).click();
    await page.getByRole("button", { name: /로그인 후 상품 조회/ }).click();
    await page.getByRole("button", { name: "실행", exact: true }).click();
    const inputDialog = page.getByRole("dialog", { name: "loginId 입력", exact: true });
    await expect(inputDialog).toContainText("1/2단계");
    // Cancel while the API is waiting for input, then start a fresh request through the real IPC.
    const inputScope = await page.evaluate(async () => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      const project = (await api.listProjects()).find(item => item.name === "쇼핑몰 QA")!;
      return { projectId: project.id, environmentId: project.environments[0].id };
    });
    const pendingInput = () => page.evaluate(scope => (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting.getPendingScenarioInput(scope), inputScope);
    const firstInput = await pendingInput();
    if (!firstInput) throw new Error("First input request is missing");
    await page.evaluate(async scope => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      const project = (await api.listProjects()).find(item => item.id === scope.projectId)!;
      await api.cancel({ ...scope, serverId: project.servers[0].id }, crypto.randomUUID());
    }, inputScope);
    expect((await pendingInput())?.requestId).toBe(firstInput.requestId);
    const loginCallsBefore = loginInputs.length;
    await inputDialog.getByRole("textbox").fill("abandoned-input");
    await inputDialog.getByRole("button", { name: "실행 중단", exact: true }).click();
    await expect(inputDialog).not.toBeVisible();
    await expect(page.getByRole("button", { name: "실행", exact: true })).toBeEnabled();
    expect(await pendingInput()).toBeNull();
    expect(loginInputs).toHaveLength(loginCallsBefore);
    await page.getByRole("button", { name: "실행", exact: true }).click();
    await expect(inputDialog).toBeVisible();
    await expect(inputDialog.getByRole("textbox")).toHaveValue("");
    const nextInput = await pendingInput();
    if (!nextInput) throw new Error("Retry input request is missing");
    expect(nextInput.requestId).not.toBe(firstInput.requestId);
    expect(nextInput.runId).not.toBe(firstInput.runId);
    const lateSubmission = await page.evaluate(async ({ scope, request }) => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      try {
        await api.submitScenarioInput(scope, { requestId: request.requestId, runId: request.runId, stepId: request.stepId, name: request.name, value: "late-old-input" });
        return "accepted";
      } catch (error) { return (error as Error).message; }
    }, { scope: inputScope, request: firstInput });
    expect(lateSubmission).toContain("실행 중인 입력 요청이 아닙니다");
    expect((await pendingInput())?.requestId).toBe(nextInput.requestId);
    expect(loginInputs).toHaveLength(loginCallsBefore);
    await inputDialog.getByRole("textbox").fill("tester");
    await inputDialog.getByRole("button", { name: "입력 완료 · 계속", exact: true }).click();
    const result = page.getByRole("region", { name: "시나리오 단계" });
    await expect(result).toContainText("통과");
    expect(loginInputs).toHaveLength(loginCallsBefore + 1);
    expect(loginInputs.at(-1)).toBe("tester");
    expect(await pendingInput()).toBeNull();
    // Each check is reported: step 1 has its two checks, step 2 only the automatic 2xx.
    await expect(result.locator(".api-run-checks").nth(0)).toContainText("2개 모두 통과");
    await expect(result.locator(".api-run-checks").nth(1)).toContainText("2xx (자동 확인)");
    await expect(result.locator(".api-run-checks").nth(1)).toContainText("/id기대값과 같은지 [1단계 응답 id]");
    await shot("run-result");
    // The session cookie from login reaches the next request.
    await expect(result).toContainText("SESSION=desktop-session");
    // Like Swagger, results show values as they are (no masking toggle any more).
    await expect(page.getByRole("switch", { name: "민감값 숨기기" })).toHaveCount(0);
    const tokenText = result.locator("span", { hasText: "login-secret-token" }).last();
    if (await tokenText.evaluate(node => getComputedStyle(node).webkitTextSecurity) === "disc") throw new Error("Result values are masked");

    // The extracted token and the session cookie are shared by the project.
    await page.getByRole("button", { name: "{ } 전역변수", exact: true }).click();
    await shot("globals");
    await globals.getByRole("button", { name: "수정", exact: true }).first().click();
    await shot("globals-edit");
    await page.keyboard.press("Escape");
    await expect(globals.getByRole("dialog", { name: /수정$/ })).toHaveCount(0);
    await expect(globals).toBeVisible();
    const tokenRow = globals.locator(".api-global-row").filter({ hasText: "accessToken" });
    await expect(tokenRow).toBeVisible();
    // Values in the globals panel start hidden; [값 보기] shows them.
    const tokenValue = tokenRow.locator(".api-global-value");
    await expect(tokenValue).toHaveText("login-secret-token");
    await expect(tokenValue).toHaveCSS("-webkit-text-security", "disc");
    await globals.getByRole("button", { name: "값 보기", exact: true }).click();
    await expect(tokenValue).toHaveCSS("-webkit-text-security", "none");
    await globals.getByRole("button", { name: "값 숨기기", exact: true }).click();
    await expect(globals.getByRole("region", { name: "세션 쿠키" })).toContainText("SESSION");
    await expect(globals.getByRole("region", { name: "세션 쿠키" })).not.toContainText("desktop-session");
    await page.keyboard.press("Escape");
    // After a run, picking a response value shows what that run returned next to each field.
    await page.getByRole("button", { name: "수정", exact: true }).click();
    await page.locator(".api-compose-steps button").nth(1).click();
    const linkedCheck = page.locator('details[aria-label="편집 단계 2"] details.api-verification-item');
    await page.locator('details[aria-label="편집 단계 2"] > summary').click();
    await linkedCheck.locator("> summary").click();
    await linkedCheck.getByRole("button", { name: "바꾸기", exact: true }).click();
    const runValues = page.getByRole("dialog", { name: "/id 값 연결", exact: true });
    await runValues.getByRole("tab", { name: "응답값", exact: true }).click();
    await expect(runValues).toContainText("값은 최근 실행 결과입니다 (HTTP 200).");
    await expect(runValues.locator(".api-value-json-line").filter({ has: page.getByRole("button", { name: "/id integer 값 선택", exact: true }) })).toContainText(": 7");
    await runValues.getByRole("button", { name: "취소", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 목록으로", exact: true }).click();
    await page.getByRole("button", { name: /로그인 후 상품 조회/ }).click();
    // The steps list the checks with the editor's labels, next to the latest result.
    const flow = page.getByRole("region", { name: "시나리오 단계" });
    await flow.getByRole("button", { name: "모두 펼치기", exact: true }).click();
    await expect(flow).toContainText("HTTP 상태");
    await expect(flow).toContainText("존재하는지");
    const description = page.locator(".api-scn-desc");
    await expect(description).toHaveText(longDescription);
    const descriptionLayout = await description.evaluate(element => ({ height: element.clientHeight, scrollHeight: element.scrollHeight, lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight) }));
    if (descriptionLayout.height < descriptionLayout.lineHeight * 3 || descriptionLayout.scrollHeight > descriptionLayout.height + 1) throw new Error("Long scenario description is truncated");
    // A copy opens in place and is deleted from its detail view.
    await page.getByRole("button", { name: "더 보기", exact: true }).click();
    const scenarioMenu = page.getByRole("menu");
    const copyBounds = await scenarioMenu.getByRole("menuitem", { name: "복제", exact: true }).boundingBox();
    const deleteBounds = await scenarioMenu.getByRole("button", { name: "시나리오 삭제", exact: true }).boundingBox();
    if (!copyBounds || !deleteBounds || Math.abs(copyBounds.x - deleteBounds.x) > 1 || Math.abs(copyBounds.width - deleteBounds.width) > 1) throw new Error("Scenario menu delete action is not aligned with other items");
    await page.getByRole("menuitem", { name: "복제", exact: true }).click();
    await expect(page.getByRole("heading", { name: "로그인 후 상품 조회 사본", exact: true })).toBeVisible();
    // Copying again (even a copy) numbers the name instead of repeating it.
    await page.getByRole("button", { name: "더 보기", exact: true }).click();
    await page.getByRole("menuitem", { name: "복제", exact: true }).click();
    await expect(page.getByRole("heading", { name: "로그인 후 상품 조회 사본 2", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "더 보기", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 삭제", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 삭제 확인", exact: true }).click();
    await page.getByRole("button", { name: "로그인 후 상품 조회 사본", exact: true }).click();
    await expect(page.getByRole("heading", { name: "로그인 후 상품 조회 사본", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "더 보기", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 삭제", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 삭제 확인", exact: true }).click();
    await expect(page.getByRole("button", { name: /로그인 후 상품 조회 사본/ })).toHaveCount(0);
    // Suites keep their run action in the header, like scenarios.
    await page.getByRole("button", { name: /AI 상점 흐름/ }).click();
    await expect(page.getByRole("button", { name: "실행", exact: true })).toBeEnabled();
    await shot("suite");
    // A saved suite opens as a view; its order is edited after [수정], and an unsaved order blocks running.
    await expect(page.getByRole("region", { name: "스위트 구성" })).toContainText("AI 로그인");
    await page.getByRole("button", { name: "수정", exact: true }).click();
    await page.getByRole("button", { name: /^1번째 AI 로그인 순서 변경$/ }).press("ArrowDown");
    await expect(page.locator(".api-suite-order").nth(0)).toContainText("AI 상품 조회");
    await expect(page.getByRole("button", { name: "실행", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: /^2번째 AI 로그인 순서 변경$/ }).press("ArrowUp");
    await expect(page.getByRole("button", { name: "실행", exact: true })).toBeEnabled();
    // And the same mouse drag as the selected APIs.
    const suiteRows = page.locator(".api-suite-order");
    await startDrag(page.getByRole("button", { name: /^2번째 AI 상품 조회 순서 변경$/ }), suiteRows.nth(0));
    await page.mouse.up();
    await expect(suiteRows.nth(0)).toContainText("AI 상품 조회");
    await page.getByRole("button", { name: /^2번째 AI 로그인 순서 변경$/ }).press("ArrowUp");
    await expect(suiteRows.nth(0)).toContainText("AI 로그인");
    // Suite results list each check too.
    await page.getByRole("button", { name: "실행", exact: true }).click();
    const suiteResult = page.getByRole("region", { name: "스위트 실행 결과" });
    await expect(suiteResult).toContainText("실행 결과 · 통과");
    await expect(page.getByRole("region", { name: "스위트 구성" }).getByRole("region", { name: "스위트 실행 결과" })).toBeVisible();
    await expect(suiteResult.locator(".api-suite-view-list > li")).toHaveCount(2);
    await suiteResult.locator("summary").first().click();
    await expect(suiteResult).toContainText("✓ HTTP 상태 2xx (자동 확인)");
    // Save through the actual native report IPC and check the file, not just the render helper.
    const suiteReportFile = path.join(dir, "suite-report.html");
    await app.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: target })) as unknown as typeof dialog.showSaveDialog;
    }, suiteReportFile);
    await suiteResult.getByRole("button", { name: "HTML 리포트 받기", exact: true }).click();
    await expect.poll(() => readFile(suiteReportFile, "utf8").catch(() => "")).toContain("<!doctype html>");
    await page.getByRole("button", { name: /AI 재사용 흐름/ }).click();
    await expect(page.getByRole("region", { name: "스위트 실행 결과" })).toHaveCount(0);
    await page.getByRole("button", { name: /AI 상점 흐름/ }).click();
    await expect(page.getByRole("region", { name: "스위트 실행 결과" })).toContainText("실행 결과 · 통과");
    const suiteReportHtml = await readFile(suiteReportFile, "utf8");
    expect(suiteReportHtml).toContain("AI 상점 흐름");
    expect(suiteReportHtml).toContain("POST /login");
    expect(suiteReportHtml).toContain("GET /items/{id}");
    expect(suiteReportHtml).not.toMatch(/login-secret-token|hidden-secret|desktop-session|desktop-api-token|Authorization|Bearer/);
    // A suite made in the app: the same scenario twice, saved, then deleted back to another suite.
    await page.getByRole("button", { name: "+ 새 스위트", exact: true }).click();
    await page.getByLabel("스위트 이름", { exact: true }).fill("화면에서 만든 스위트");
    // One AI 로그인 to pick: the earlier same-name draft was not saved.
    await expect(page.getByRole("combobox", { name: /시나리오 추가/ }).locator("option", { hasText: "AI 로그인" })).toHaveCount(1);
    await page.getByRole("combobox", { name: /시나리오 추가/ }).selectOption({ label: "AI 로그인" });
    await page.getByRole("combobox", { name: /시나리오 추가/ }).selectOption({ label: "AI 로그인" });
    await expect(page.locator(".api-suite-order")).toHaveText([/^1AI 로그인/, /^2AI 로그인/]);
    await page.getByRole("button", { name: "스위트 저장", exact: true }).click();
    await expect(page.getByRole("region", { name: "스위트 구성" })).toContainText("2개 시나리오");
    await page.getByRole("button", { name: "스위트 삭제", exact: true }).click();
    await page.getByRole("button", { name: "스위트 삭제 확인", exact: true }).click();
    await expect(page.getByRole("button", { name: /화면에서 만든 스위트/ })).toHaveCount(0);
    // It shows another suite, not an empty new-suite form.
    await expect(page.getByRole("region", { name: "스위트 구성" })).toBeVisible();
    await expect(page.getByLabel("스위트 이름", { exact: true })).toHaveCount(0);
    // Scenarios are deleted from their detail view. File mode shows no authorship line.
    await page.getByRole("button", { name: "AI 상품 조회", exact: true }).click();
    await expect(page.getByLabel("작성 정보", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "더 보기", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 삭제", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 삭제 확인", exact: true }).click();
    await expect(page.getByRole("button", { name: "AI 상품 조회", exact: true })).toHaveCount(0);
    // Decimal input goes through the form, real IPC and HTTP body as a number, not a string.
    await page.evaluate(async scope => {
      const api = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      await api.saveScenario(scope, [
        "id: decimal-input",
        "name: 소수 실행 입력",
        "server: 기본 API",
        "steps:",
        "  - name: 소수 전달",
        "    api: POST /login",
        "    auth: none",
        "    inputs: [{ name: decimalAmount, label: 금액 입력, type: number }]",
        "    body: { loginId: tester, amount: '{{inputs.decimalAmount}}' }",
      ].join("\n"), {});
    }, inputScope);
    await page.reload();
    await page.getByRole("button", { name: "API 테스트", exact: true }).click();
    await page.getByRole("tab", { name: "시나리오", exact: true }).click();
    await page.getByRole("button", { name: "소수 실행 입력", exact: true }).click();
    await page.getByRole("button", { name: "실행", exact: true }).click();
    const decimalDialog = page.getByRole("dialog", { name: "금액 입력", exact: true });
    await decimalDialog.getByRole("spinbutton", { name: "금액 입력", exact: true }).fill("1.5");
    await decimalDialog.getByRole("button", { name: "입력 완료 · 계속", exact: true }).click();
    await expect(decimalDialog).not.toBeVisible();
    await expect(page.getByRole("region", { name: "시나리오 단계" })).toContainText("통과");
    expect(decimalInputs).toEqual([1.5]);
    expect(await pendingInput()).toBeNull();
    await page.getByRole("button", { name: "더 보기", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 삭제", exact: true }).click();
    await page.getByRole("button", { name: "시나리오 삭제 확인", exact: true }).click();
    await expect(page.getByRole("button", { name: "소수 실행 입력", exact: true })).toHaveCount(0);
    await shot("final");
    await app.close();
    app = await electron.launch({ args: [".", `--user-data-dir=${dir}`], env });
    const restored = await app.firstWindow();
    restored.setDefaultTimeout(15_000);
    await restored.getByRole("button", { name: "API 테스트", exact: true }).click();
    await expect(restored.locator(".api-team-project")).toContainText("쇼핑몰 QA");
    await restored.getByRole("button", { name: "API 문서 설정", exact: true }).click();
    await expect(restored.getByLabel("OpenAPI URL", { exact: true })).toHaveValue(`${url}/openapi.json`);
    // Clicking the environment already chosen keeps the URL (nothing loads it again).
    await restored.getByRole("button", { name: "API 환경", exact: true }).click();
    await restored.getByRole("menuitemradio", { checked: true }).click();
    await expect(restored.getByLabel("OpenAPI URL", { exact: true })).toHaveValue(`${url}/openapi.json`);
    if (canRemember) {
      await expect(restored.getByLabel("Swagger 비밀번호", { exact: true })).toHaveValue("");
      await restored.getByRole("tab", { name: "시나리오", exact: true }).click();
      const commonScope = restored.locator(".page-layout-header").getByRole("region", { name: "API 서버·환경 및 문서" });
      await expect(commonScope).toBeVisible();
      failSpecRefresh = true;
      await commonScope.getByRole("button", { name: "API 문서 갱신", exact: true }).click();
      await expect(commonScope).toContainText("갱신 실패");
      await expect(commonScope).toContainText("이전 문서 사용 중");
      await expect(restored.getByRole("tab", { name: "시나리오", exact: true })).toHaveAttribute("aria-selected", "true");
      failSpecRefresh = false;
      await commonScope.getByRole("button", { name: "API 문서 갱신", exact: true }).click();
      await expect(commonScope).not.toContainText("갱신 실패");
      await expect(commonScope).toContainText("동기화");
      await restored.getByRole("tab", { name: /^API 문서/ }).click();
      await restored.getByRole("button", { name: "API 문서 갱신", exact: true }).click();
      await expect(restored.getByText(/최근 동기화 성공/)).toBeVisible();
      await restored.getByRole("button", { name: "API 문서 설정", exact: true }).click();
      await restored.getByRole("button", { name: "저장된 계정 삭제", exact: true }).click();
      await expect(restored.getByRole("button", { name: "저장된 계정 삭제", exact: true })).not.toBeVisible();
      // Without a remembered account, refreshing asks for the password instead of failing with 401.
      await restored.getByRole("button", { name: "API 문서 갱신", exact: true }).click();
      await expect(restored.getByText("계정을 기억하지 않아 비밀번호를 다시 입력해야 합니다", { exact: false })).toBeVisible();
      await expect(restored.getByLabel("Swagger 비밀번호", { exact: true })).toBeFocused();
    }
    await restored.getByRole("button", { name: "태그 모두 펼치기", exact: true }).click();
    await expect(restored.getByRole("button", { name: /GET.*items/ })).toBeVisible();
    // "Try it out" values from the previous run come back after a restart, and can be forgotten.
    await restored.getByRole("button", { name: /GET.*items/ }).click();
    await restored.getByRole("button", { name: "Try it out", exact: true }).click();
    await expect(restored.getByLabel("path id", { exact: true })).toHaveValue("7");
    await expect(restored.getByRole("status").filter({ hasText: "마지막으로 실행한 값을 채웠습니다" })).toBeVisible();
    await restored.getByRole("button", { name: "기억한 값 지우기", exact: true }).click();
    await expect(restored.getByLabel("path id", { exact: true })).toHaveValue("");
    await expect(restored.getByText("마지막으로 실행한 값을 채웠습니다", { exact: false })).toHaveCount(0);
    await restored.getByRole("button", { name: "Cancel", exact: true }).click();
    await restored.getByRole("button", { name: /GET.*items/ }).click();
    await restored.getByRole("tab", { name: "시나리오", exact: true }).click();
    await expect(restored.getByRole("button", { name: /로그인 후 상품 조회/ })).toBeVisible();
    await expect(restored.getByRole("button", { name: "AI 상품 조회", exact: true })).toHaveCount(0);
    await restored.getByRole("button", { name: "{ } 전역변수", exact: true }).click();
    await expect(restored.getByText("저장된 변수가 없습니다.", { exact: true })).toBeVisible();
    await restored.keyboard.press("Escape");
    // Refreshing a spec whose title changed offers to rename steps still named after the old title.
    itemsTitle = "상품 정보 조회";
    await restored.getByRole("tab", { name: /^API 문서/ }).click();
    const refreshedSource = restored.getByRole("region", { name: "API 문서 가져오기" });
    const refreshSpec = async () => {
      if (!(await restored.getByLabel("OpenAPI URL").isVisible())) await restored.getByRole("button", { name: "API 문서 설정", exact: true }).click();
      await restored.getByLabel("Swagger 인증 방식").selectOption("basic");
      await restored.getByLabel("Swagger 아이디", { exact: true }).fill("docs-user");
      await restored.getByLabel("Swagger 비밀번호", { exact: true }).fill("docs-test-password");
      await refreshedSource.getByRole("button", { name: "이 URL로 가져오기", exact: true }).click();
    };
    await refreshSpec();
    await expect(refreshedSource).toContainText("API 제목이 바뀌었습니다 · 시나리오 1개의 단계 1개가 이전 제목을 이름으로 씁니다.");
    // "이대로 두기" keeps the old name and hides the suggestion; a later, different title asks again.
    await refreshedSource.getByText("바뀔 내용 보기", { exact: true }).click();
    if (process.env.CHECKLY_E2E_SHOTS) await restored.screenshot({ path: path.join(process.env.CHECKLY_E2E_SHOTS, "rename-offer.png") });
    await refreshedSource.getByRole("button", { name: "로그인 후 상품 조회 이름 그대로 두기", exact: true }).click();
    await expect(refreshedSource).not.toContainText("API 제목이 바뀌었습니다");
    itemsTitle = "상품 상세 정보 조회";
    await refreshSpec();
    await expect(refreshedSource).toContainText("API 제목이 바뀌었습니다 · 시나리오 1개의 단계 1개가 이전 제목을 이름으로 씁니다.");
    await refreshedSource.getByRole("button", { name: "새 제목으로 바꾸기", exact: true }).click();
    await expect(refreshedSource).toContainText("시나리오 1개의 단계 이름을 새 제목으로 바꿨습니다.");
    await expect(refreshedSource).not.toContainText("API 제목이 바뀌었습니다");
    // A refreshed spec that drops a path a saved scenario uses is flagged right away.
    itemsPath = "/products/{id}";
    await refreshSpec();
    await expect(refreshedSource.getByRole("alert")).toContainText("시나리오 1개가 API 문서에 없는 API를 씁니다");
    await refreshedSource.getByRole("alert").locator("summary").click();
    await expect(refreshedSource.getByRole("alert")).toContainText("로그인 후 상품 조회 · 상품 상세 정보 조회 (GET /items/{id})");
    // The scenario name in the warning opens it in the editor.
    await refreshedSource.getByRole("button", { name: "로그인 후 상품 조회", exact: true }).click();
    await expect(restored.getByText("시나리오 수정 · 로그인 후 상품 조회", { exact: true })).toBeVisible();
    // The scenario list marks it too.
    await restored.getByRole("button", { name: "시나리오 목록으로", exact: true }).click();
    const warnedEntry = restored.locator(".api-sidebar-entry").filter({ hasText: "로그인 후 상품 조회" });
    await expect(warnedEntry.locator(".api-sidebar-warning")).toHaveCount(1);
    // "API 바꾸기" points the step at the renamed path, keeping its values; saving clears the warning.
    await warnedEntry.click();
    await restored.getByRole("button", { name: "수정", exact: true }).click();
    await restored.locator(".api-compose-steps button").nth(1).click();
    // The step whose API left the spec opens by itself.
    await expect(restored.locator('details[aria-label="편집 단계 2"]')).toHaveAttribute("open", "");
    await expect(restored.locator('details[aria-label="편집 단계 2"] .api-step-missing')).toHaveText("명세에 없음");
    await expect(restored.getByText("명세에 없는 API입니다", { exact: false })).toBeVisible();
    await restored.getByRole("button", { name: "2단계 API 바꾸기", exact: true }).click();
    const replaceDialog = restored.getByRole("dialog", { name: "2단계 API 바꾸기" });
    // Shared modal: content interaction stays open; backdrop, Escape and close dismiss it.
    await replaceDialog.getByLabel("바꿀 API 검색").click();
    await expect(replaceDialog).toBeVisible();
    await restored.locator(".api-value-modal-backdrop").click({ position: { x: 2, y: 2 } });
    await expect(replaceDialog).toHaveCount(0);
    await restored.getByRole("button", { name: "2단계 API 바꾸기", exact: true }).click();
    await restored.keyboard.press("Escape");
    await expect(replaceDialog).toHaveCount(0);
    await restored.getByRole("button", { name: "2단계 API 바꾸기", exact: true }).click();
    await replaceDialog.getByRole("button", { name: "API 바꾸기 닫기", exact: true }).click();
    await expect(replaceDialog).toHaveCount(0);
    await restored.getByRole("button", { name: "2단계 API 바꾸기", exact: true }).click();
    await replaceDialog.getByLabel("바꿀 API 검색").fill("products");
    await replaceDialog.getByRole("button", { name: /\/products\/\{id\}/ }).click();
    await expect(restored.getByText("명세에 없는 API입니다", { exact: false })).toHaveCount(0);
    await expect(restored.locator('details[aria-label="편집 단계 2"]')).toContainText("값 연결");
    await restored.getByRole("button", { name: "시나리오 검사·저장", exact: true }).click();
    await expect(restored.getByText("시나리오를 저장했습니다. 이 화면에서 계속 수정할 수 있습니다.", { exact: true })).toBeVisible();
    await restored.getByRole("button", { name: "시나리오 목록으로", exact: true }).click();
    await expect(warnedEntry.locator(".api-sidebar-warning")).toHaveCount(0);
    // Moving a step with a body to an API without one lists the whole body so it can be removed.
    await warnedEntry.click();
    await restored.getByRole("button", { name: "수정", exact: true }).click();
    await restored.locator(".api-compose-steps button").nth(1).click();
    await restored.locator('details[aria-label="편집 단계 1"] > summary').click();
    await restored.getByRole("button", { name: "1단계 API 바꾸기", exact: true }).click();
    const replaceFirst = restored.getByRole("dialog", { name: "1단계 API 바꾸기" });
    await replaceFirst.getByLabel("바꿀 API 검색").fill("products");
    await replaceFirst.getByRole("button", { name: /\/products\/\{id\}/ }).click();
    const staleBody = restored.locator('details[aria-label="편집 단계 1"] .api-extra-fields');
    await expect(staleBody).toContainText("body (요청 본문 전체)");
    if (process.env.CHECKLY_E2E_SHOTS) { await staleBody.scrollIntoViewIfNeeded(); await restored.screenshot({ path: path.join(process.env.CHECKLY_E2E_SHOTS, "stale-body.png") }); }
    await staleBody.getByRole("button", { name: "제거", exact: true }).click();
    await expect(staleBody).toHaveCount(0);
    // Closing the window with unsaved edits asks first; "계속 수정" keeps the window and the edits.
    await app.evaluate(({ dialog }) => {
      const state = globalThis as unknown as { unloadAsks: number };
      state.unloadAsks = 0;
      dialog.showMessageBoxSync = (() => { state.unloadAsks++; return 0; }) as typeof dialog.showMessageBoxSync;
    });
    // The main process answers the beforeunload itself; stop Playwright from also trying to (it throws).
    restored.on("dialog", () => undefined);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect.poll(() => app!.evaluate(() => (globalThis as unknown as { unloadAsks: number }).unloadAsks)).toBe(1);
    await expect(staleBody).toHaveCount(0);
    await expect(restored.getByText("저장 안 됨", { exact: false })).toBeVisible();
    // Leave without saving so the app closes cleanly.
    await restored.getByRole("button", { name: "시나리오 목록으로", exact: true }).click();
    await restored.getByRole("button", { name: "변경사항 버리고 닫기", exact: true }).click();
    await expect(warnedEntry).toBeVisible();
    await warnedEntry.click();
    await expect(restored.getByRole("heading", { name: "로그인 후 상품 조회", exact: true })).toBeVisible();
    await restored.evaluate(async () => {
      const bridge = (window as unknown as { electronAPI: { apiTesting: ApiTestingBridge } }).electronAPI.apiTesting;
      const project = (await bridge.listProjects())[0];
      const current = (await bridge.listScenarios(project.id)).find(item => item.name === "로그인 후 상품 조회");
      if (!current) throw new Error("Saved scenario was not found for the refresh check");
      const source = current.source.replace(/^name:\s*.*$/m, "name: 외부에서 수정한 시나리오");
      await bridge.saveScenario({ projectId: project.id, environmentId: project.environments[0].id }, source, current.bindings, current.updatedAt, { groupPath: current.groupPath ?? [] });
    });
    await restored.getByRole("tab", { name: "시나리오", exact: true }).click();
    await expect(restored.getByRole("button", { name: "외부에서 수정한 시나리오", exact: true })).toBeVisible();
    await expect(restored.getByRole("heading", { name: "외부에서 수정한 시나리오", exact: true })).toBeVisible();
  } finally {
    try {
      const electronProcess = app?.process();
      if (electronProcess && electronProcess.exitCode === null) {
        // SIGTERM alone can be refused by a beforeunload prompt (unsaved editor), leaving a window open.
        electronProcess.kill();
        await Promise.race([new Promise(resolve => electronProcess.once("exit", resolve)), new Promise(resolve => setTimeout(resolve, 3_000))]);
        if (electronProcess.exitCode === null && electronProcess.signalCode === null) electronProcess.kill("SIGKILL");
      }
    } catch (error) { console.error(`Electron cleanup failed: ${(error as Error).message}`); }
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
}
void main()
  .then(() => console.log("desktop e2e passed"))
  .catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit());
