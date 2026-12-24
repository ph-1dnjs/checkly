import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, writeFileSync, linkSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { mcpInstructions, authoringGuide, guideTopics } from "./instructions";
import { McpProblem, requestProblem, runProblem, preflight, scenarioSourceIssues } from "./diagnostics";
import { releaseStaleDiscovery } from "./discovery";
import { allowedValueWarnings } from "./allowed-values";
import { restoreFileContents, withoutFileContents } from "./files";
import { briefRun, summarize, type RunSummary, type SuiteRow } from "./run-summary";
import type { ApiWorkspace } from "../workspace";
import { ApiRejectedError } from "../errors";
import { aiCatalogDetails, withGeneratedId } from "../ai-context";
import type { ApiEnvironmentScope, ApiMcpRunEvent, ApiMcpStatus, SavedApiScenario } from "../../shared/workspace";
import { scenarioStepInputs, parseScenario, resolveScenarioDateTimeInputs, type Json, type Scenario } from "../../shared/scenario";
import { producedGlobalNames, usesInvalidatedGlobal } from "../../shared/suite-report";

const connectionSchema = z.object({ projectId: z.string().uuid(), environmentId: z.string().uuid(), permission: z.enum(["read", "write", "execute"]).default("write") }).strict();
const sourceSchema = { source: z.string().min(1).max(200_000), bindings: z.record(z.string(), z.string().uuid()).default({}).describe("YAML의 서버 이름 → get_context의 servers[].id. 이름이 같으면 생략") };
const groupPathArg = z.array(z.string().trim().min(1).max(80).refine(value => !value.includes("/"))).max(10).refine(value => value.join("/").length <= 200).optional().describe("그룹 경로 배열. 생략하면 기존 그룹 유지, 빈 배열은 미분류");
/** The scenario already passed preflight; only the AI's datetime values can fail here, so name the input. */
function resolveMcpInputs(source: string, values: Record<string, Json>): Record<string, Json> {
  const scenario = parseScenario(source);
  for (const input of scenario.steps.flatMap(step => scenarioStepInputs(step)))
    if (input.type === "datetime" && Object.hasOwn(values, input.name)) {
      try { resolveScenarioDateTimeInputs(scenario, { [input.name]: values[input.name] }); }
      catch { throw new McpProblem("INPUT_INVALID", "input", `날짜·시간 입력 '${input.name}'은 ISO 8601 문자열 또는 now, now+3d, now-2h 형식으로 전달하세요.`); }
    }
  return resolveScenarioDateTimeInputs(scenario, values);
}
const accessRank = { read: 0, write: 1, execute: 2 } as const;
type Access = keyof typeof accessRank;
const accessDenied: Record<Exclude<Access, "read">, string> = {
  write: "이 연결은 조회만 허용됩니다. 저장·삭제하려면 사용자에게 앱에서 MCP 허용 범위를 '조회·작성' 이상으로 바꿔 다시 연결하도록 요청하세요.",
  execute: "이 연결은 실행을 허용하지 않습니다. 실행하려면 사용자에게 앱에서 MCP 허용 범위를 '조회·작성·실행'으로 바꿔 다시 연결하도록 요청하세요.",
};
type Run = { controller: AbortController; state: string; result?: RunSummary };
/** Asks the person at the app, never the AI client. Resolves false when declined, timed out or aborted. */
export type ApiMcpConfirm = (request: { title: string; detail: string; signal: AbortSignal }) => Promise<boolean>;
export type ApiMcpHooks = { confirm?: ApiMcpConfirm; onRun?: (event: ApiMcpRunEvent) => void };
// Tests shorten the wait so a real dialog is on screen only briefly.
const CONFIRM_TIMEOUT_MS = Number(process.env.CHECKLY_MCP_CONFIRM_TIMEOUT_MS) || 45_000;
/** Longer results are read in parts. AI clients drop or offload big ones themselves (Claude Code: over 50,000 characters). */
const MAX_RESULT_CHARS = 40_000;

/** One explicit project/environment grant for this app session. Discovery credentials exist only while enabled. */
export class ApiMcpService {
  private server?: Server;
  private connection?: ApiMcpStatus & { enabled: true };
  private runs = new Map<string, Run>();
  private results = new Map<string, string>();
  private changing = false;
  private confirming = false;
  private generation = 0;
  /** Aborted when the grant ends so queued work started through it cannot complete afterwards. */
  private grant?: AbortController;
  constructor(private workspace: ApiWorkspace, private discoveryFile?: string, private hooks: ApiMcpHooks = {}) {}
  status(): ApiMcpStatus { return this.connection ? { ...this.connection } : { enabled: false }; }

  async start(raw: unknown): Promise<ApiMcpStatus> {
    if (this.changing) throw new Error("MCP 연결을 변경하는 중입니다");
    this.changing = true;
    const generation = ++this.generation;
    try {
      const { permission, ...scope } = connectionSchema.parse(raw);
      if (this.connection && this.connection.projectId !== scope.projectId) throw new Error("다른 프로젝트에서 사용 중인 MCP 연결을 먼저 끄세요");
      const project = (await this.workspace.listProjects()).find(p => p.id === scope.projectId);
      if (!project?.environments.some(e => e.id === scope.environmentId)) throw new Error("저장된 프로젝트와 환경을 선택하세요");
      if (generation !== this.generation) throw new Error("MCP 연결이 취소되었습니다");
      await this.close();
      const token = randomBytes(32).toString("hex");
      const server = createServer((req, res) => { void this.handle(req, res, token, scope).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
      server.requestTimeout = 15_000;
      server.headersTimeout = 10_000;
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
      if (generation !== this.generation) { server.close(); throw new Error("MCP 연결이 취소되었습니다"); }
      this.server = server;
      const port = (server.address() as { port: number }).port;
      this.connection = { enabled: true, ...scope, permission, url: `http://127.0.0.1:${port}/mcp`, token };
      this.grant = new AbortController();
      try {
        if (this.discoveryFile) {
          mkdirSync(path.dirname(this.discoveryFile), { recursive: true, mode: 0o700 });
          await releaseStaleDiscovery(this.discoveryFile, () => {
            if (generation !== this.generation) throw new Error("MCP 연결이 취소되었습니다");
          });
          if (generation !== this.generation) throw new Error("MCP 연결이 취소되었습니다");
          const temporary = `${this.discoveryFile}.${randomUUID()}.tmp`;
          writeFileSync(temporary, JSON.stringify({ url: this.connection.url, token, pid: process.pid }), { mode: 0o600, flag: "wx" });
          try { linkSync(temporary, this.discoveryFile); } finally { rmSync(temporary, { force: true }); }
        }
      } catch (error) { await this.close(); throw error; }
      return this.status();
    } finally { this.changing = false; }
  }
  async stop(): Promise<ApiMcpStatus> {
    this.generation++;
    return this.close();
  }
  private async close(): Promise<ApiMcpStatus> {
    const token = this.connection?.token;
    this.connection = undefined;
    this.grant?.abort();
    this.grant = undefined;
    if (this.discoveryFile && token) {
      try {
        if (JSON.parse(readFileSync(this.discoveryFile, "utf8")).token === token) rmSync(this.discoveryFile, { force: true });
      } catch { /* A removed/replaced discovery file must not prevent cancelling runs and closing sockets. */ }
    }
    for (const run of this.runs.values()) run.controller.abort();
    this.runs.clear();
    this.results.clear();
    const server = this.server; this.server = undefined;
    if (server) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    return this.status();
  }

  private async handle(req: IncomingMessage, res: ServerResponse, token: string, scope: ApiEnvironmentScope) {
    const deny = (status: number) => { res.writeHead(status); res.end(); };
    if (!this.connection || this.connection.token !== token) return deny(403);
    if (req.url !== "/mcp") return deny(404);
    // Reject browser cross-origin requests and DNS rebinding before parsing any body.
    if (req.headers.host !== new URL(this.connection.url).host || req.headers.origin) return deny(403);
    const actual = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return deny(401);
    if (req.method !== "POST") return deny(405);
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") return deny(415);
    let bytes = 0; const chunks: Buffer[] = [];
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 256_000) return deny(413);
      chunks.push(Buffer.from(chunk));
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return deny(400); }
    if (Array.isArray(body)) return deny(400);
    const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
    const mcp = await this.createMcp(scope, token);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  private async createMcp(scope: ApiEnvironmentScope, token: string) {
    const permission = this.connection?.permission ?? "read";
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const server = new McpServer({ name: "checkly-api-testing", version: "1.0.0" }, {
      instructions: mcpInstructions,
    });
    const guard = () => { if (this.connection?.token !== token) throw new McpProblem("CONNECTION_CLOSED", "connection", "MCP 연결이 종료되었습니다"); };
    const grant = this.connection?.token === token ? this.grant?.signal : undefined;
    if (!grant) throw new McpProblem("CONNECTION_CLOSED", "connection", "MCP 연결이 종료되었습니다");
    // Each tool declares the access it needs; this is the only place that compares it with the connection.
    const tool = (name: string, description: string, schema: z.ZodRawShape, access: Access, action: (args: any) => Promise<unknown>) => {
      server.registerTool(name, { description, inputSchema: schema, annotations: { readOnlyHint: access === "read", destructiveHint: access !== "read", openWorldHint: true } }, async args => {
        try {
          guard();
          if (access !== "read" && accessRank[access] > accessRank[permission]) throw new McpProblem("PERMISSION_DENIED", "permission", accessDenied[access]);
          const result = await action(args);
          guard();
          const text = JSON.stringify(result);
          if (text.length > MAX_RESULT_CHARS) {
            while (this.results.size >= 10) this.results.delete(this.results.keys().next().value!);
            const resultId = randomUUID();
            this.results.set(resultId, text);
            return { content: [{ type: "text" as const, text: JSON.stringify({ resultId, length: text.length, nextOffset: 0, message: "응답이 커서 나누어 읽어야 합니다. read_result로 nextOffset이 없을 때까지 읽어 순서대로 연결하거나, 조회 대상을 줄여 다시 요청하세요. 현재 연결에서 최근 10개 결과만 보관합니다." }) }] };
          }
          return { content: [{ type: "text" as const, text }] };
        } catch (error) {
          return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(requestProblem(error)) }] };
        }
      });
    };
    tool("get_authoring_guide", "시나리오 작성 전 필요한 주제의 상세 규칙 조회. topics를 생략하면 주제 인덱스만 반환합니다.", { topics: z.array(z.enum(guideTopics)).min(1).max(5).optional() }, "read", async ({ topics }) => authoringGuide(topics));
    tool("read_result", "큰 조회 결과의 JSON 문자열을 분할 조회. chunks를 offset 순서로 연결한 후 JSON으로 해석하세요.", { resultId: z.string().uuid(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(20_000).default(20_000) }, "read", async ({ resultId, offset, limit }) => {
      const value = this.results.get(resultId);
      if (!value) throw new McpProblem("RESULT_EXPIRED", "lookup", "원래 조회 도구를 다시 호출하세요.");
      return { resultId, offset, length: value.length, chunk: value.slice(offset, offset + limit), ...(offset + limit < value.length ? { nextOffset: offset + limit } : {}) };
    });
    const pagination = { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(30) };
    const page = <T>(items: T[], offset: number, limit: number) => ({ total: items.length, offset, items: items.slice(offset, offset + limit), ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}) });
    tool("get_context", "허용된 프로젝트·환경·서버와 전역변수 이름/타입·값 존재 여부(hasValue), 그 전역변수를 만드는(extract) 시나리오 이름(producers)과 쓰는 시나리오 수(consumerCount) 조회. 쓰는 시나리오는 list_scenarios의 query에 globals.이름을 넣어 찾습니다. 실제 변수 값은 반환하지 않습니다. offset/limit는 전역변수 목록, serverOffset/serverLimit는 서버 목록에 적용합니다.", { ...pagination, serverOffset: z.number().int().min(0).default(0), serverLimit: z.number().int().min(1).max(100).default(100) }, "read", async ({ offset, limit, serverOffset, serverLimit }) => {
      const project = (await this.workspace.listProjects()).find(p => p.id === scope.projectId);
      if (!project) throw new McpProblem("PROJECT_NOT_FOUND", "lookup", "프로젝트를 찾을 수 없습니다");
      // Globals only extracted by a scenario have no stored entry yet; list them so the AI reuses the producer.
      // hasValue tells the AI to run a producer (with the user's OK) before scenarios that need it; values never leave the app.
      const globals = (await this.workspace.aiProjectSummary(scope.projectId)).globals.map(({ consumers, ...item }) => ({ ...item, consumerCount: consumers.length, hasValue: item.type !== undefined }));
      const environment = project.environments.find(e => e.id === scope.environmentId)!;
      const globalsPage = page(globals, offset, limit), serversPage = page(project.servers, serverOffset, serverLimit);
      return { permission, project: { id: project.id, name: project.name, servers: serversPage.items, environment: { id: environment.id, name: environment.name } }, globals: globalsPage.items, globalsPage: { ...globalsPage, items: undefined }, serversPage: { ...serversPage, items: undefined } };
    });
    /** serverId may be omitted when the project has a single server. */
    const resolveServer = async (serverId?: string) => {
      const servers = (await this.workspace.listProjects()).find(p => p.id === scope.projectId)?.servers ?? [];
      const server = serverId ? servers.find(item => item.id === serverId) : servers.length === 1 ? servers[0] : undefined;
      if (!server) throw new McpProblem("SERVER_REQUIRED", "lookup", "get_context의 servers[].id를 serverId로 지정하세요.");
      const catalog = await this.workspace.getCatalog({ ...scope, serverId: server.id });
      if (!catalog) throw new McpProblem("SPEC_NOT_FOUND", "lookup", "사용자에게 앱에서 API 명세를 가져오도록 요청하세요.");
      return { serverId: server.id, serverName: server.name, catalog };
    };
    const apiName = (operation: { method: string; path: string }) => `${operation.method.toUpperCase()} ${operation.path}`;
    const serverIdArg = z.string().uuid().optional().describe("서버가 하나면 생략");
    tool("list_apis", "API 목록(메서드·경로·태그·요약만). 조건 없이 호출하면 앞부분과 전체 태그 목록(tags)을 주므로, tag나 query로 좁혀 다시 조회하세요. query는 경로·요약·태그에 대한 공백 구분 키워드(모두 포함), tag는 태그 정확히 일치. 상세 스키마는 get_api_spec으로 조회합니다.", { serverId: serverIdArg, query: z.string().max(200).optional(), tag: z.string().max(200).optional(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).default(50) }, "read", async ({ serverId, query, tag, offset, limit }) => {
      const server = await resolveServer(serverId);
      const words: string[] = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const operations = server.catalog.operations.filter(o => (!tag || o.tag === tag) && words.every(word => `${apiName(o)} ${o.summary} ${o.tag}`.toLowerCase().includes(word)));
      const page = operations.slice(offset, offset + limit);
      // Tags let the AI narrow a large spec without paging through every API; later pages need not repeat them.
      const counts = new Map<string, number>();
      if (!tag && !words.length && !offset) for (const o of server.catalog.operations) counts.set(o.tag, (counts.get(o.tag) ?? 0) + 1);
      const tags = counts.size ? [...counts].map(([name, count]) => ({ name, count })) : undefined;
      return { serverId: server.serverId, serverName: server.serverName, total: operations.length, offset, ...(offset + page.length < operations.length ? { nextOffset: offset + page.length } : {}), ...(tags ? { tags } : {}), apis: page.map(o => ({ api: apiName(o), tag: o.tag, summary: o.summary })) };
    });
    tool("get_api_spec", "지정한 API(최대 10개)의 파라미터·요청/응답 스키마·허용 값(enum)·설명 조회. api 값은 list_apis의 'METHOD /path' 그대로 씁니다.", { serverId: serverIdArg, apis: z.array(z.string().min(1)).min(1).max(10) }, "read", async ({ serverId, apis }) => {
      const server = await resolveServer(serverId);
      const wanted: string[] = apis.map((api: string) => api.trim().replace(/^(\S+)\s+/, (_, method: string) => `${method.toUpperCase()} `));
      const byName = new Map(server.catalog.operations.map(o => [apiName(o), o]));
      const operations = [...new Set(wanted)].flatMap(api => byName.get(api) ?? []);
      const notFound = wanted.filter(api => !byName.has(api));
      return { serverId: server.serverId, serverName: server.serverName, ...(notFound.length ? { notFound, hint: "list_apis의 api 값을 그대로 쓰세요" } : {}), apis: aiCatalogDetails([{ serverName: server.serverName, operations, spec: server.catalog.spec }])[0].apis };
    });
    tool("list_scenarios", "저장된 시나리오 목록. 본문 대신 설명·단계 수·사용 API·만드는 전역변수 요약을 줍니다. query는 이름·설명·API에 대한 공백 구분 키워드(모두 포함)로, 비슷한 시나리오가 이미 있는지 찾을 때 씁니다. globals.이름을 넣으면 그 전역변수를 만들거나 쓰는 시나리오를 찾습니다.", { query: z.string().max(200).optional(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(30) }, "read", async ({ query, offset, limit }) => {
      const words: string[] = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const globals = words.filter(word => word.startsWith("globals.")), keywords = words.filter(word => !word.startsWith("globals."));
      const items = (await this.workspace.listScenarios(scope.projectId))
        .filter(item => globals.every(name => mentionsGlobal(item.source, name))).map(scenarioSummary)
        .filter(item => keywords.every(word => [item.name, item.description ?? "", ...(item.apis ?? [])].join(" ").toLowerCase().includes(word)));
      return page(items, offset, limit);
    });
    const findScenario = async (id: string) => {
      const item = (await this.workspace.listScenarios(scope.projectId)).find(s => s.id === id);
      if (!item) throw new McpProblem("SCENARIO_NOT_FOUND", "lookup", "시나리오를 찾을 수 없습니다");
      return item;
    };
    tool("get_scenario", "시나리오 YAML과 수정 버전 조회. 저장된 본문에는 직접 입력한 값이 포함될 수 있습니다. 첨부 파일 내용은 checkly-file: 값으로 줄여서 주며, 저장할 때 그대로 두면 원래 파일이 유지됩니다.", { id: z.string() }, "read", async ({ id }) => {
      const item = await findScenario(id);
      return { ...item, source: withoutFileContents(item.source) };
    });
    /** The AI never holds attached file contents; put them back before the scenario is checked or stored. */
    const restoreFiles = (source: string) => restoreFileContents(source, () => this.workspace.listScenarios(scope.projectId));
    tool("validate_scenario", "YAML과 명세 연결 및 실행 준비 상태 검사. 저장/실행하지 않습니다. warnings는 명세의 허용 값(enum)에 없는 요청 값으로, 저장·실행을 막지 않으니 실패 케이스로 일부러 넣은 값이 아니면 고치세요.", sourceSchema, "read", async ({ source, bindings }) => {
      const restored = await restoreFiles(source);
      if (restored.issues.length) return { valid: false, readyToRun: false, issues: restored.issues, executionIssues: [] };
      let normalized: string;
      // Say what is wrong so the AI can fix it; YAML syntax errors are reported by position, never by quoting source.
      try { normalized = withGeneratedId(restored.source); parseScenario(normalized); } catch (error) {
        return { valid: false, readyToRun: false, issues: scenarioSourceIssues(error, source), executionIssues: [] };
      }
      // Storage/configuration failures are tool errors, not evidence that the submitted YAML is invalid.
      const preview = await this.workspace.previewScenario(scope, normalized, bindings);
      const servers = (await this.workspace.listProjects()).find(p => p.id === scope.projectId)?.servers ?? [];
      const warnings = await allowedValueWarnings(preview.scenario, async serverId => servers.some(server => server.id === serverId) ? this.workspace.getCatalog({ ...scope, serverId }) : undefined);
      return { valid: !preview.issues.length, readyToRun: !preview.issues.length && !preview.executionIssues?.length, requiredInputs: preview.scenario.steps.flatMap((step, index) => scenarioStepInputs(step).filter(input => input.required).map(input => ({ step: index + 1, name: input.name, type: input.type, hasDefault: input.default !== undefined }))), issues: preview.issues, executionIssues: preview.executionIssues ?? [], warnings };
    });
    tool("list_groups", "프로젝트 그룹 경로 페이지 조회. 기존 그룹을 우선 사용하세요.", pagination, "read", async ({ offset, limit }) => {
      const [scenarios, suites] = await Promise.all([this.workspace.listScenarios(scope.projectId), this.workspace.listSuites(scope.projectId)]);
      const groups = new Map<string, string[]>();
      for (const item of [...scenarios, ...suites]) for (let depth = 1; depth <= (item.groupPath?.length ?? 0); depth++) {
        const path = item.groupPath!.slice(0, depth); groups.set(JSON.stringify(path), path);
      }
      const result = page([...groups.values()].sort((a, b) => a.join("/").localeCompare(b.join("/"), "ko")), offset, limit);
      return { ...result, groups: result.items, items: undefined };
    });
    tool("save_scenario", "시나리오 생성/수정. groupPath 배열로 분류·이동, 생략하면 기존 그룹 유지, 빈 배열은 미분류. 새 YAML에는 id 생략 가능. 수정은 id와 expectedUpdatedAt 필요. 실제 값 대신 globals/inputs를 사용하세요.", { ...sourceSchema, expectedUpdatedAt: z.string().optional(), groupPath: groupPathArg }, "write", async ({ source, bindings, expectedUpdatedAt, groupPath }) => {
      const restored = await restoreFiles(source);
      if (restored.issues.length) throw new ApiRejectedError("INVALID_SCENARIO", restored.issues.join("\n"), restored.issues);
      guard();
      const item = await this.workspace.saveScenario(scope, withGeneratedId(restored.source), bindings, expectedUpdatedAt, groupPath === undefined ? undefined : { groupPath }, grant);
      return { id: item.id, name: item.name, updatedAt: item.updatedAt, groupPath: item.groupPath ?? [] };
    });
    tool("list_suites", "스위트 목록 검색·페이지 조회. 실행 순서 상세는 get_suite로 조회하세요.", { ...pagination, query: z.string().max(200).optional() }, "read", async ({ offset, limit, query }) => {
      const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const items = (await this.workspace.listSuites(scope.projectId)).filter(item => words.every(word => `${item.name} ${item.description ?? ""}`.toLowerCase().includes(word))).map(({ scenarioIds, ...item }) => ({ ...item, scenarioCount: scenarioIds.length }));
      return page(items, offset, limit);
    });
    const findSuite = async (id: string) => {
      const item = (await this.workspace.listSuites(scope.projectId)).find(s => s.id === id);
      if (!item) throw new McpProblem("SUITE_NOT_FOUND", "lookup", "스위트를 찾을 수 없습니다");
      return item;
    };
    tool("get_suite", "스위트의 시나리오 순서·실패 정책·그룹·수정 버전 조회", { id: z.string().uuid() }, "read", async ({ id }) => findSuite(id));
    tool("save_suite", "스위트 생성/수정. scenarioIds 순서대로 실행하며 onFailure는 stop 또는 continue. 수정은 id와 최신 expectedUpdatedAt 필요. groupPath 생략 시 기존 그룹 유지, 빈 배열은 미분류.", { id: z.string().uuid().optional(), name: z.string().trim().min(1).max(100), scenarioIds: z.array(z.string().min(1).max(1000)).min(1).max(100), onFailure: z.enum(["stop", "continue"]), groupPath: groupPathArg, expectedUpdatedAt: z.string().optional() }, "write", async ({ id, name, scenarioIds, onFailure, groupPath, expectedUpdatedAt }) => {
      const previous = id ? (await this.workspace.listSuites(scope.projectId)).find(item => item.id === id) : undefined;
      guard();
      return this.workspace.saveSuite(scope.projectId, { id: id ?? randomUUID(), name, scenarioIds, onFailure, ...(previous?.description !== undefined ? { description: previous.description } : {}), ...(groupPath !== undefined ? { groupPath } : previous?.groupPath ? { groupPath: previous.groupPath } : {}), ...(previous?.tags ? { tags: previous.tags } : {}) }, expectedUpdatedAt, grant);
    });
    tool("delete_suite", "스위트 삭제. Checkly 앱에서 사용자 확인 후 삭제하며, get_suite·list_suites의 최신 updatedAt을 expectedUpdatedAt으로 전달하세요. 취소되면 다시 요청하지 마세요.", { id: z.string().uuid(), expectedUpdatedAt: z.string() }, "write", async ({ id, expectedUpdatedAt }) => {
      if (!this.hooks.confirm) throw new McpProblem("CONFIRMATION_UNAVAILABLE", "confirmation", "이 앱에서는 삭제 확인을 받을 수 없어 MCP로 삭제할 수 없습니다. 사용자에게 앱에서 직접 삭제하도록 안내하세요");
      if (this.confirming) throw new McpProblem("CONFIRMATION_BUSY", "confirmation", "다른 삭제 확인이 진행 중입니다. 사용자의 응답 후 다시 요청하세요");
      const item = await findSuite(id);
      if (item.updatedAt !== expectedUpdatedAt) throw new McpProblem("VERSION_CONFLICT", "validation", "그 사이 스위트가 바뀌었습니다. get_suite로 최신 내용을 확인한 뒤 다시 요청하세요");
      this.confirming = true;
      let approved: boolean;
      try {
        approved = await this.hooks.confirm({
          title: `스위트 '${item.name}'을(를) 삭제할까요?`,
          detail: `외부 AI가 MCP로 삭제를 요청했습니다. 삭제하면 되돌릴 수 없습니다.${item.groupPath?.length ? `\n그룹: ${item.groupPath.join(" / ")}` : ""}`,
          signal: AbortSignal.any([grant, AbortSignal.timeout(CONFIRM_TIMEOUT_MS)]),
        });
      } finally { this.confirming = false; }
      guard();
      if (!approved) return { id, deleted: false, message: "사용자가 삭제하지 않았습니다(취소 또는 응답 시간 초과). 다시 요청하지 말고 사용자에게 확인하세요" };
      await this.workspace.deleteSuite(scope.projectId, id, expectedUpdatedAt);
      return { id, deleted: true };
    });
    tool("delete_scenario", "시나리오 삭제. Checkly 앱에 사용자 확인 창이 뜨고, 사용자가 삭제를 누른 경우에만 지웁니다. 45초 안에 응답이 없거나 취소하면 지우지 않습니다. expectedUpdatedAt은 get_scenario·list_scenarios의 updatedAt입니다.", { id: z.string(), expectedUpdatedAt: z.string() }, "write", async ({ id, expectedUpdatedAt }) => {
      if (!this.hooks.confirm) throw new McpProblem("CONFIRMATION_UNAVAILABLE", "confirmation", "이 앱에서는 삭제 확인을 받을 수 없어 MCP로 삭제할 수 없습니다. 사용자에게 앱에서 직접 삭제하도록 안내하세요");
      if (this.confirming) throw new McpProblem("CONFIRMATION_BUSY", "confirmation", "다른 삭제 확인이 진행 중입니다. 사용자의 응답 후 다시 요청하세요");
      const item = await findScenario(id);
      if (item.updatedAt !== expectedUpdatedAt) throw new McpProblem("VERSION_CONFLICT", "validation", "그 사이 시나리오가 바뀌었습니다. get_scenario로 최신 내용을 확인한 뒤 다시 요청하세요");
      this.confirming = true;
      let approved: boolean;
      try {
        approved = await this.hooks.confirm({
          title: `시나리오 '${item.name}'을(를) 삭제할까요?`,
          detail: `외부 AI가 MCP로 삭제를 요청했습니다. 삭제하면 되돌릴 수 없습니다.${item.groupPath?.length ? `\n그룹: ${item.groupPath.join(" / ")}` : ""}`,
          signal: AbortSignal.any([grant, AbortSignal.timeout(CONFIRM_TIMEOUT_MS)]),
        });
      } finally { this.confirming = false; }
      guard();
      if (!approved) return { id, deleted: false, message: "사용자가 삭제하지 않았습니다(취소 또는 응답 시간 초과). 다시 요청하지 말고 사용자에게 확인하세요" };
      await this.workspace.deleteScenario(scope.projectId, id, expectedUpdatedAt);
      return { id, deleted: true };
    });
    tool("run_scenario", "저장된 시나리오 실행. 실행 권한과 get_context의 프로젝트·환경 ID가 필요합니다. inputs로 실행 입력을 전달하며 runId를 즉시 반환합니다. 실제 데이터가 변경될 수 있습니다.", { id: z.string(), projectId: z.string().uuid(), environmentId: z.string().uuid(), inputs: z.record(z.string(), z.json()).default({}) }, "execute", async ({ id, projectId, environmentId, inputs }) => {
      // The stdio adapter follows the latest grant, so pin the run to the environment the AI was working against.
      if (projectId !== scope.projectId || environmentId !== scope.environmentId) throw new McpProblem("SCOPE_CHANGED", "configuration", "MCP 연결의 프로젝트·환경이 바뀌었습니다. get_context로 현재 환경을 확인하고 사용자에게 실행 여부를 다시 확인하세요");
      if ([...this.runs.values()].some(r => r.state === "running")) throw new McpProblem("RUN_BUSY", "scheduling", "현재 MCP 실행이 끝난 후 요청하세요.");
      const item = await findScenario(id); guard();
      if ([...this.runs.values()].some(r => r.state === "running")) throw new McpProblem("RUN_BUSY", "scheduling", "현재 MCP 실행이 끝난 후 요청하세요.");
      if (item.draft) throw new McpProblem("INVALID_SCENARIO", "validation", "초안 시나리오는 실행할 수 없습니다");
      while (this.runs.size >= 30) this.runs.delete(this.runs.keys().next().value!);
      // The app shows MCP runs like its own, so the person can read the trace the AI never receives.
      const preview = await this.workspace.previewScenario(scope, item.source, item.bindings); guard();
      preflight(preview);
      // Reserve after the last awaited preflight so concurrent calls cannot both start.
      if ([...this.runs.values()].some(r => r.state === "running")) throw new McpProblem("RUN_BUSY", "scheduling", "현재 MCP 실행이 끝난 후 요청하세요.");
      const runInputs = resolveMcpInputs(item.source, inputs);
      const runId = randomUUID();
      const run: Run = { controller: new AbortController(), state: "running" };
      this.runs.set(runId, run);
      const startedAt = new Date().toISOString();
      void this.workspace.runScenario(scope, item.source, item.bindings, runInputs, { runId, signal: run.controller.signal })
        .then(result => {
          run.state = result.status; run.result = summarize(result, parsedOrUndefined(item.source));
          this.hooks.onRun?.({ ...scope, scenarioId: item.id, result, preview, bindings: item.bindings, startedAt, completedAt: new Date().toISOString() });
        })
        .catch(error => { run.state = run.controller.signal.aborted ? "cancelled" : "blocked"; run.result = runProblem(error, run.controller.signal.aborted); });
      return { runId, state: run.state };
    });
    tool("run_suite", "저장된 순서·실패 정책으로 스위트 실행. 실행 권한과 get_context의 프로젝트·환경 ID가 필요합니다. inputsByScenario는 ID별 입력이며 runId를 즉시 반환합니다. 자동 정리는 보장하지 않습니다.", { id: z.string().uuid(), projectId: z.string().uuid(), environmentId: z.string().uuid(), inputsByScenario: z.record(z.string(), z.record(z.string(), z.json())).default({}) }, "execute", async ({ id, projectId, environmentId, inputsByScenario }) => {
      if (projectId !== scope.projectId || environmentId !== scope.environmentId) throw new McpProblem("SCOPE_CHANGED", "configuration", "MCP 연결의 프로젝트·환경이 바뀌었습니다. get_context로 현재 환경을 확인하고 사용자에게 실행 여부를 다시 확인하세요");
      if ([...this.runs.values()].some(r => r.state === "running")) throw new McpProblem("RUN_BUSY", "scheduling", "현재 MCP 실행이 끝난 후 요청하세요.");
      const suite = await findSuite(id);
      const scenarios = await this.workspace.listScenarios(scope.projectId); guard();
      if ([...this.runs.values()].some(r => r.state === "running")) throw new McpProblem("RUN_BUSY", "scheduling", "현재 MCP 실행이 끝난 후 요청하세요.");
      while (this.runs.size >= 30) this.runs.delete(this.runs.keys().next().value!);
      const runId = randomUUID();
      const run: Run = { controller: new AbortController(), state: "running" };
      this.runs.set(runId, run);
      void (async () => {
        const rows: SuiteRow[] = [];
        const total = suite.scenarioIds.length;
        const invalidated = new Set<string>();
        for (const scenarioId of suite.scenarioIds) {
          const item = scenarios.find(s => s.id === scenarioId);
          const name = item?.name ?? "삭제된 시나리오";
          if (run.controller.signal.aborted || (suite.onFailure === "stop" && rows.some(row => row.status !== "passed"))) {
            rows.push({ id: scenarioId, name, status: "skipped" }); continue;
          }
          if (!item || item.draft) { const historyWarning = await this.workspace.recordBlockedScenario(scope, scenarioId, name).then(() => undefined, () => "대시보드 기록을 저장하지 못했습니다."); rows.push({ id: scenarioId, name, status: "blocked", reason: "시나리오가 삭제되었거나 초안입니다.", ...(historyWarning ? { historyWarning } : {}) }); continue; }
          const parsed = parsedOrUndefined(item.source);
          const produced = parsed ? producedGlobalNames(parsed) : [];
          try {
            if (parsed && usesInvalidatedGlobal(parsed, invalidated)) throw new Error("dependency");
            const preview = await this.workspace.previewScenario(scope, item.source, item.bindings);
            preflight(preview);
            run.controller.signal.throwIfAborted();
            const startedAt = new Date().toISOString();
            const runInputs = resolveMcpInputs(item.source, inputsByScenario[scenarioId] ?? {});
            const result = await this.workspace.runScenario(scope, item.source, item.bindings, runInputs, { runId, signal: run.controller.signal });
            if (result.status === "cancelled") run.controller.abort();
            rows.push({ id: scenarioId, name, status: result.status, result: summarize(result, preview.scenario) });
            if (result.status !== "passed") produced.forEach(value => invalidated.add(value));
            else produced.forEach(value => invalidated.delete(value));
            this.hooks.onRun?.({ ...scope, scenarioId, result, preview, bindings: item.bindings, startedAt, completedAt: new Date().toISOString() });
          } catch (error) {
            produced.forEach(value => invalidated.add(value));
            const historyWarning = !run.controller.signal.aborted ? await this.workspace.recordBlockedScenario(scope, scenarioId, name).then(() => undefined, () => "대시보드 기록을 저장하지 못했습니다.") : undefined;
            rows.push({ id: scenarioId, name, status: run.controller.signal.aborted ? "cancelled" : "blocked", diagnostic: runProblem(error, run.controller.signal.aborted), reason: error instanceof Error && error.message === "dependency" ? "앞 시나리오의 전역변수 생성 실패로 이전 값을 사용하지 않았습니다." : "실행 전 설정 또는 입력을 확인하세요.", ...(historyWarning ? { historyWarning } : {}) });
          }
          run.result = { suiteId: suite.id, onFailure: suite.onFailure, total, scenarios: [...rows] };
        }
        run.result = { suiteId: suite.id, onFailure: suite.onFailure, total, scenarios: rows };
        run.state = run.controller.signal.aborted ? "cancelled" : rows.some(row => row.status === "failed") ? "failed" : rows.some(row => row.status === "blocked") ? "blocked" : "passed";
      })().catch(error => { run.state = run.controller.signal.aborted ? "cancelled" : "failed"; run.result = runProblem(error, run.controller.signal.aborted); });
      return { runId, state: run.state };
    });
    tool("get_run", "시나리오 또는 스위트 실행 상태 조회. counts는 상태별 개수, problems는 통과하지 못한 항목의 순서(order)·검증 결과입니다. 요청/응답 본문, 헤더, 변수값은 외부로 보내지 않습니다.", { runId: z.string().uuid(), detail: z.boolean().default(false).describe("true면 통과한 항목까지 모두 반환. 실행이 끝난 뒤 필요할 때만 사용") }, "read", async ({ runId, detail }) => {
      const run = this.runs.get(runId); if (!run) throw new McpProblem("RUN_NOT_FOUND", "lookup", "실행 기록이 없거나 연결이 종료되었습니다");
      return { runId, state: run.state, result: detail ? run.result : briefRun(run.result) };
    });
    tool("cancel_run", "이 MCP 연결에서 시작한 실행 중지", { runId: z.string().uuid() }, "execute", async ({ runId }) => {
      const run = this.runs.get(runId); if (!run) throw new McpProblem("RUN_NOT_FOUND", "lookup", "실행 기록이 없습니다");
      run.controller.abort(); return { runId, requested: true };
    });
    return server;
  }
}

function parsedOrUndefined(source: string): Scenario | undefined {
  try { return parseScenario(source); } catch { return undefined; }
}

/** Whether the YAML makes or uses this global ("globals.token", compared without case like the other keywords). */
function mentionsGlobal(source: string, name: string): boolean {
  return [...source.matchAll(/\bglobals\.[A-Za-z_][A-Za-z0-9_]*/g)].some(([mention]) => mention.toLowerCase() === name);
}
/** What an AI needs to spot an existing scenario without fetching every YAML body. */
function scenarioSummary({ source, bindings, ...item }: SavedApiScenario) {
  try {
    const scenario = parseScenario(source);
    const globals = producedGlobalNames(scenario);
    return {
      ...item, ...(scenario.description ? { description: scenario.description } : {}), stepCount: scenario.steps.length,
      apis: [...new Set(scenario.steps.map(step => "method" in step.api ? `${step.api.method} ${step.api.path}` : step.api.operationId))],
      ...(globals.length ? { producesGlobals: globals } : {}),
    };
  } catch { return { ...item, description: undefined, apis: undefined, summaryError: "본문을 해석하지 못했습니다. get_scenario로 확인하세요" }; }
}
