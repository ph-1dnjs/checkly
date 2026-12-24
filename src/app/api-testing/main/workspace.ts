import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { projectSchema, teamProjectSchema, type ApiTeamSettings, type ApiStorageInfo, type ApiAiChatSettings, type ApiCatalog, type ApiCookie, type ApiProject, type ApiScope, type ApiResponse, type ApiProjectScope, type ApiEnvironmentScope, type ApiGlobal, type SavedApiScenario, type SavedApiSuite, type ApiSidebarMetadata, type ApiScenarioPreview, type ApiScenarioResult, type ApiRequestTrace, type ApiAiImportResult, type ApiAiDraft, type ApiMissingApi, type ApiTitleRename, type ApiSpecImpact } from "../shared/workspace";
import { z } from "zod";
import { ApiRunner, resolveRequestUrl } from "./execution";
import { resolve } from "./variables";
import { docInputFromRequest, docInputWithoutSecrets, type ApiDocInput } from "../shared/doc-inputs";
import { bindingUseLocations, pruneUnusedBrokenBindings, stringifyScenario, parseScenario, ScenarioFormatError, scenarioSchema, scenarioStepInputs, scenarioStepLabel, type Json, type Scenario, type ScenarioInputRequest } from "../shared/scenario";
import { readOpenApi } from "./openapi";
import { CookieJar } from "./cookies";
import { groupMissingGlobals, stepNumbersText } from "../shared/preflight-issues";
import { aiCatalogDetails, createAuthorPrompt, splitAiBundle, withGeneratedId, type AiBundle } from "./ai-context";
import { FileStore, type ApiStore, type ScenarioRename } from "./store";
import { TeamStore, type ApiTeamContext, type TeamSpecAccount } from "./team-store";
import { ApiBusyError, ApiRejectedError } from "./errors";

export const scopeSchema = z.object({ projectId: z.string().uuid(), serverId: z.string().uuid(), environmentId: z.string().uuid() }).strict();
const projectScopeSchema = z.object({ projectId: z.string().uuid() }).strict();
const environmentScopeSchema = scopeSchema.partial({ serverId: true });
const variableName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).refine(v => !["constructor", "prototype"].includes(v));
const bindingSchema = z.record(z.string(), z.string().uuid());
const sidebarMetadataSchema = z.object({
  groupPath: z.array(z.string().trim().min(1).max(80).refine(segment => !segment.includes("/"), "폴더 이름에는 /를 사용할 수 없습니다")).max(10).optional().refine(value => !value || value.join("/").length <= 200, "그룹 경로는 200자 이하로 입력하세요").transform(value => value?.length ? value : undefined),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).optional().transform(values => values?.length ? [...new Map(values.map(value => [value.toLocaleLowerCase(), value])).values()] : undefined),
}).strict();
const suiteSchema = z.object({ id: z.string().uuid(), name: z.string().trim().min(1).max(100), description: z.string().max(5000).optional(), scenarioIds: z.array(z.string().min(1).max(1000)).min(1).max(100), onFailure: z.enum(["stop", "continue"]) }).extend(sidebarMetadataSchema.shape).strict();
/** Who made / changed a suite as the team database stamped it (nicknames). Never taken from the renderer. */
const suiteAuthorshipShape = { createdAt: z.string().datetime({ offset: true }).optional(), createdBy: z.string().optional(), updatedBy: z.string().optional() };
/** Drops the stored-only authorship fields (a suite read back and saved again carries them). */
const withoutAuthorship = <T extends object>(item: T) => {
  const { createdAt: _createdAt, createdBy: _createdBy, updatedBy: _updatedBy, ...rest } = item as T & Record<"createdAt" | "createdBy" | "updatedBy", unknown>;
  return rest;
};
/** Which in-app AI folder: the terminal's ("chat") or 바로 만들기's ("quick"). */
export type AiRunKind = "chat" | "quick";
const keptTitle = (item: SavedApiScenario, from: string, to: string) => Boolean(item.keptTitles?.some(kept => kept.from === from && kept.to === to));
function migrateSidebarMetadata<T extends Record<string, unknown>>(item: T): T & Partial<ApiSidebarMetadata> {
  const { group: legacyGroup, ...rest } = item;
  const rawPath = Array.isArray(item.groupPath)
    ? item.groupPath
    : typeof legacyGroup === "string" ? legacyGroup.split("/") : undefined;
  const metadata = sidebarMetadataSchema.parse({
    ...(rawPath !== undefined ? { groupPath: rawPath } : {}),
    ...(Array.isArray(item.tags) ? { tags: item.tags } : {}),
  });
  return { ...rest, ...metadata } as T & Partial<ApiSidebarMetadata>;
}
const aiChatSettingsSchema = z.object({
  folders: z.record(z.string().uuid(), z.array(z.string().trim().min(1).max(4096).refine(value => path.isAbsolute(value), "폴더는 절대 경로로 입력하세요")).max(20)),
  tool: z.enum(["claude", "codex"]).optional(),
});
const aiGuideRequestSchema = z.object({
  scope: environmentScopeSchema, tags: z.array(z.string().max(200)).max(100).optional(),
  operations: z.array(z.string().max(400)).max(2000).optional(),
}).strict();
/** "회원/인증" → ["회원", "인증"], checked with the same rules as the sidebar folders. */
function aiGroupPath(group?: string): { path?: string[]; error?: string } {
  if (!group) return {};
  const parsed = sidebarMetadataSchema.safeParse({ groupPath: group.split("/").map(part => part.trim()).filter(Boolean) });
  return parsed.success ? { path: parsed.data.groupPath } : { error: `그룹 '${group}'을 쓸 수 없습니다: ${parsed.error.issues[0]?.message ?? "형식 오류"}` };
}
const invalidScenario = (issues: string[]) => new ApiRejectedError("INVALID_SCENARIO", issues.join("\n"), issues);
export type ApiScenarioRunOptions = {
  signal?: AbortSignal;
  runId?: string;
  requestInput?: (request: ScenarioInputRequest) => Promise<Json | undefined>;
};

export class ApiWorkspace {
  private queue: Promise<unknown> = Promise.resolve();
  private runner = new ApiRunner();
  private active = new Map<string, AbortController>();
  private requestAuth = new Map<string, { variable: string; baseUrl: string }>();
  /** This computer's files: the local caches (specs, globals, AI files), and the projects in test/development mode. */
  private files: FileStore;
  private team?: { key: string; store: TeamStore };
  /**
   * `teamContext`: the signed-in team project, or null when nobody is signed in.
   * `localStore`: without a sign-in keep projects in `directory`. Only for tests and development (no Supabase
   * configured); the app keeps API testing behind sign-in like the web scenarios.
   */
  constructor(private directory: string, private teamContext: () => ApiTeamContext | null = () => null, private localStore = true) {
    this.files = new FileStore(directory);
  }
  /** The team project's store while signed in, else null. A different sign-in drops what the last one left in memory. */
  private teamStore(): TeamStore | null {
    const context = this.teamContext();
    const key = context ? `${context.userId}:${context.projectId}` : "";
    if ((this.team?.key ?? "") !== key) {
      const previous = this.team?.store.context.projectId;
      if (previous) { this.runner.globals.clear(previous); this.cookieJars.delete(previous); }
      this.requestAuth.clear(); this.catalogCache.clear();
      this.team = context ? { key, store: new TeamStore(context) } : undefined;
    }
    return this.team?.store ?? null;
  }
  private store(): ApiStore {
    const team = this.teamStore();
    if (team) return team;
    if (!this.localStore) throw new Error("API 테스트를 사용하려면 팀 프로젝트에 로그인하세요");
    return this.files;
  }
  /** Call when the sign-in changes, so its in-memory state goes now rather than on the next request. */
  syncSession() { this.teamStore(); }
  /** Internal reads may reuse a team project read a moment ago; files are always read again. */
  private projects() { return this.store().listProjects(3_000); }
  private async requireProject(projectId: string) {
    if (!(await this.projects()).some(project => project.id === projectId)) throw new Error("프로젝트를 찾을 수 없습니다");
  }
  private maintenance = new Set<string>();
  private syncing = new Map<string, number>();
  private catalogCache = new Map<string, ApiCatalog | null>();
  // Session cookies are shared by every run in a project, like globals, and never persisted.
  private cookieJars = new Map<string, CookieJar>();
  private cookieJar(projectId: string): CookieJar {
    let jar = this.cookieJars.get(projectId);
    if (!jar) { jar = new CookieJar(); this.cookieJars.set(projectId, jar); }
    return jar;
  }
  beginSpecSync(input: ApiScope) {
    const { projectId } = scopeSchema.parse(input);
    this.assertAvailable(projectId);
    this.syncing.set(projectId, (this.syncing.get(projectId) ?? 0) + 1);
    return () => { const count = (this.syncing.get(projectId) ?? 1) - 1; if (count) this.syncing.set(projectId, count); else this.syncing.delete(projectId); };
  }
  private assertAvailable(projectId: string) {
    if (this.maintenance.has(projectId)) throw new ApiBusyError("PROJECT_BUSY", "프로젝트 변경 중입니다. 잠시 후 다시 시도하세요");
  }
  private async mutate<T>(projectId: string, action: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(async () => {
      if (this.syncing.has(projectId) || [...this.active.keys()].some(k => k.startsWith(`${projectId}:`))) throw new ApiBusyError(this.syncing.has(projectId) ? "PROJECT_BUSY" : "RUN_BUSY", "실행·명세 동기화 중에는 삭제하거나 설정을 변경할 수 없습니다");
      this.maintenance.add(projectId);
      try { return await action(); } finally { this.maintenance.delete(projectId); }
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }
  private async clearScope(scope: ApiScope) {
    await this.files.remove(this.filename(scope));
    await this.files.remove(`spec-source-${scope.projectId}-${scope.environmentId}-${scope.serverId}.json`);
    this.requestAuth.delete(this.authKey(scope));
    this.catalogCache.delete(this.filename(scope));
  }
  /**
   * "team": the signed-in team project. "file": no Supabase configured (tests and development only).
   * "signed-out": Supabase is configured but nobody is signed in, so there is no project to use.
   */
  async getStorage(): Promise<ApiStorageInfo> {
    const team = this.teamStore();
    if (team) return { mode: "team", projectCode: team.context.projectCode };
    return this.localStore ? { mode: "file" } : { mode: "signed-out" };
  }

  /** "비밀값도 팀에 공유" of the team project; null without sign-in. */
  async getTeamSettings(): Promise<ApiTeamSettings | null> {
    const team = this.teamStore();
    if (!team) return null;
    const settings = await team.settings();
    const by = settings.updatedBy ? (await team.nicknames()).get(settings.updatedBy) : undefined;
    return { shareSecrets: settings.shareSecrets, ...(settings.updatedAt ? { updatedAt: settings.updatedAt } : {}), ...(by ? { updatedBy: by } : {}) };
  }

  /**
   * Turns sharing secrets on or off for the whole team. Off also takes back what was shared: the
   * docs accounts and the secret values in remembered docs inputs (stripped like file mode does).
   */
  async setShareSecrets(rawOn: unknown): Promise<ApiTeamSettings> {
    const on = z.boolean().parse(rawOn);
    const team = this.teamStore();
    if (!team) throw new Error("팀 프로젝트에 로그인한 뒤 바꿀 수 있습니다");
    await team.setShareSecrets(on);
    if (!on) {
      await team.deleteSpecAccounts();
      const action = this.queue.then(async () => {
        for (const [key, input] of Object.entries(await team.docInputs())) {
          const stripped = docInputWithoutSecrets(input);
          if (JSON.stringify(stripped) !== JSON.stringify(input)) await team.setDocInput(team.context.projectId, key, stripped);
        }
      });
      this.queue = action.catch(() => undefined);
      await action;
    }
    return (await this.getTeamSettings())!;
  }

  /** Team mode: whether secrets are shared and the scope's shared docs account; undefined without sign-in. */
  async sharedSpecAccount(input: ApiScope): Promise<{ sharing: boolean; account: TeamSpecAccount | null } | undefined> {
    const team = this.teamStore();
    if (!team) return undefined;
    const { scope } = await this.scope(input);
    const sharing = await team.sharesSecrets();
    return { sharing, account: sharing ? await team.specAccount(scope.environmentId, scope.serverId) : null };
  }
  async shareSpecAccount(input: ApiScope, account: TeamSpecAccount): Promise<void> {
    const team = this.teamStore();
    if (!team) return;
    const { scope } = await this.scope(input);
    await team.setSpecAccount(scope.environmentId, scope.serverId, account);
  }
  async forgetSharedSpecAccount(input: ApiScope): Promise<void> {
    const team = this.teamStore();
    if (!team) return;
    const { scope } = await this.scope(input);
    await team.deleteSpecAccounts(scope.environmentId, scope.serverId);
  }

  /** The team's spec URL of the scope (null when unset); undefined without sign-in, where SpecSync keeps it locally. */
  async sharedSpecUrl(input: ApiScope): Promise<string | null | undefined> {
    const team = this.teamStore();
    if (!team) return undefined;
    const { scope } = await this.scope(input);
    return team.specUrl(scope.environmentId, scope.serverId);
  }
  /** Team mode: a spec URL that imported fine becomes the team's for that server·environment. */
  async shareSpecUrl(input: ApiScope, url: string): Promise<void> {
    const team = this.teamStore();
    if (!team) return;
    const { scope } = await this.scope(input);
    await team.setSpecUrl(scope.environmentId, scope.serverId, url);
  }

  async deleteCatalog(input: ApiScope): Promise<void> {
    const scope = scopeSchema.parse(input);
    return this.mutate(scope.projectId, async () => {
      const project = (await this.projects()).find(p => p.id === scope.projectId);
      if (!project?.servers.some(s => s.id === scope.serverId) || !project.environments.some(e => e.id === scope.environmentId)) throw new Error("프로젝트·서버·환경을 선택하세요");
      await this.clearScope(scope);
    });
  }
  async deleteScenario(rawProjectId: string, rawId: string, revision: string): Promise<void> {
    const projectId = z.string().uuid().parse(rawProjectId);
    const id = z.string().min(1).max(1000).parse(rawId);
    return this.mutate(projectId, async () => {
      await this.requireProject(projectId);
      if (!await this.store().deleteScenario(projectId, id, revision)) throw new ApiRejectedError("VERSION_CONFLICT", "시나리오가 변경되었습니다. 최신 목록에서 다시 선택하세요");
    });
  }

  private authKey(scope: ApiScope) { return `${scope.projectId}:${scope.environmentId}:${scope.serverId}`; }
  async getRequestAuth(input: ApiScope): Promise<string | null> {
    const { scope, baseUrl } = await this.scope(input);
    const auth = this.requestAuth.get(this.authKey(scope));
    return auth?.baseUrl === baseUrl ? auth.variable : null;
  }
  async setRequestAuth(input: ApiScope, rawVariable: string | null): Promise<void> {
    const { scope, baseUrl } = await this.scope(input);
    if (this.projectIsActive(scope.projectId)) throw new Error("실행 중에는 인증 설정을 변경할 수 없습니다");
    if (rawVariable === null) { this.requestAuth.delete(this.authKey(scope)); return; }
    const variable = variableName.parse(rawVariable);
    this.authToken(scope, variable);
    this.requestAuth.set(this.authKey(scope), { variable, baseUrl });
  }
  private authToken(scope: ApiScope, variable: string): string {
    const token = this.runner.globals.snapshot(scope.projectId)[variable];
    if (typeof token !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error("인증 변수에 유효한 토큰 문자열이 없습니다. Bearer 접두사 없이 토큰을 저장하세요");
    return token;
  }

  /** `operations` are "<serverId> <METHOD path>"; with neither filter every API is offered. */
  private async aiServers(scope: ApiEnvironmentScope, project: ApiProject, tags?: string[], picked?: string[]) {
    const servers = [];
    for (const server of project.servers) {
      const catalog = await this.getCatalog({ ...scope, serverId: server.id });
      const operations = (catalog?.operations ?? [])
        .filter(operation => !operation.warnings.length)
        .filter(operation => (!tags?.length && !picked?.length)
          || Boolean(tags?.some(tag => operation.tag === tag || operation.tags?.includes(tag)))
          || Boolean(picked?.includes(`${server.id} ${operation.key}`)));
      if (operations.length) servers.push({ serverName: server.name, operations, spec: catalog?.spec });
    }
    if (!servers.length) throw new Error("현재 환경에 AI가 사용할 API 명세가 없습니다. API 문서 탭에서 명세를 가져오세요");
    return servers;
  }

  /** Masks string global values (tokens etc.) that a spec description or example might repeat. */
  private aiRedact(projectId: string): (text: string) => string {
    const secrets = Object.values(this.runner.globals.snapshot(projectId))
      .filter((value): value is string => typeof value === "string" && value.length >= 6)
      .sort((a, b) => b.length - a.length);
    return text => secrets.reduce((masked, secret) => masked.split(secret).join("***"), text);
  }

  /** Text going to the in-app AI (a failed run's response) with the values Checkly holds masked. */
  aiMask(projectId: string, text: string): string { return this.aiRedact(z.string().uuid().parse(projectId))(text); }

  /** A saved scenario for AI로 고치기: its name and YAML without the id (the AI writes the same name to update it). */
  async aiFixScenario(projectId: string, scenarioId: string): Promise<{ name: string; yaml: string }> {
    const item = (await this.listScenarios(projectId)).find(scenario => scenario.id === scenarioId);
    if (!item) throw new Error("고칠 시나리오를 찾지 못했습니다");
    return { name: item.name, yaml: this.aiRedact(projectId)(item.source.replace(/^id: .*\n/m, "")) };
  }

  /** Per-project exchange folder with the user's AI: the schema file it reads and the result file it writes. */
  private aiFiles(projectId: string) {
    const dir = path.join(this.directory, "ai", projectId);
    return { dir, catalog: path.join(dir, "api-catalog.json"), state: path.join(dir, "project-state.json"), result: path.join(dir, "scenarios.yaml") };
  }

  /** The in-app terminal has its own inputs; copying a filtered guide must not replace them. */
  /** The in-app AI's files: "chat" for the terminal, "quick" for 바로 만들기 (its own folder, so Codex's resume --last never mixes them). */
  private aiChatFiles(projectId: string, kind: AiRunKind = "chat") {
    const dir = path.join(this.aiFiles(projectId).dir, kind);
    return { dir, catalog: path.join(dir, "api-catalog.json"), state: path.join(dir, "project-state.json"), guide: path.join(dir, "guide.md"), result: path.join(dir, "scenarios.yaml") };
  }

  private async writeAiFile(file: string, text: string): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = path.join(path.dirname(file), `${randomUUID()}.tmp`);
    try {
      await writeFile(temp, text, { mode: 0o600 });
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
  }

  /** What the guide tells the AI about saved work: globals with producers/consumers, groups, scenarios. */
  async aiProjectSummary(projectId: string) {
    const saved = await this.listScenarios(projectId);
    const suites = await this.listSuites(projectId);
    const summary = new Map<string, { type?: string; producers: string[]; consumers: string[] }>();
    const entry = (name: string) => { let item = summary.get(name); if (!item) summary.set(name, item = { producers: [], consumers: [] }); return item; };
    for (const global of await this.listGlobals({ projectId })) entry(global.name).type = global.type;
    for (const item of saved) {
      let produced: string[] = [];
      try { produced = parseScenario(item.source).steps.flatMap(step => step.extract.map(extract => extract.target)).filter(target => target.startsWith("globals.")).map(target => target.slice(8)); } catch { /* broken drafts only list their uses */ }
      for (const name of new Set(produced)) entry(name).producers.push(item.name);
      const used = new Set([...item.source.matchAll(/\{\{\s*globals\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}|auth:\s*['"]?globals\.([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1] ?? match[2]));
      for (const name of used) entry(name).consumers.push(item.name);
    }
    const groupOf = (path?: string[]) => (path ?? []).join("/");
    return {
      globals: [...summary.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, item]) => ({ name, ...item })),
      groups: [...new Set([...saved, ...suites].map(item => groupOf(item.groupPath)).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ko")),
      existing: saved.map(item => ({ name: item.name, group: groupOf(item.groupPath) })),
    };
  }

  /**
   * Writes what is saved in the project for the AI to read (no global values): scenarios with
   * their YAML, suites in run order, groups, and who makes and uses each global. The in-app terminal
   * rewrites it at start and after each save, so a long session still sees what was saved meanwhile.
   */
  async writeAiState(rawProjectId: unknown): Promise<string> {
    const projectId = z.string().uuid().parse(rawProjectId);
    const files = this.aiFiles(projectId);
    await this.writeAiProjectState(projectId, files.state);
    return files.state;
  }

  private async writeAiProjectState(projectId: string, file: string): Promise<void> {
    const scenarios = await this.listScenarios(projectId), suites = await this.listSuites(projectId);
    const summary = await this.aiProjectSummary(projectId);
    const nameOf = new Map(scenarios.map(item => [item.id, item.name]));
    const group = (groupPath?: string[]) => groupPath?.length ? { group: groupPath.join("/") } : {};
    const state = {
      updatedAt: new Date().toISOString(),
      scenarios: scenarios.map(item => ({ name: item.name, ...group(item.groupPath), ...(item.draft ? { draft: true } : {}), yaml: item.source.replace(/^id: .*\r?\n/m, "") })),
      suites: suites.map(item => ({ name: item.name, ...group(item.groupPath), scenarios: item.scenarioIds.map(id => nameOf.get(id) ?? "(삭제된 시나리오)") })),
      groups: summary.groups,
      globals: summary.globals,
    };
    await this.writeAiFile(file, this.aiRedact(projectId)(JSON.stringify(state, null, 1)));
  }

  /**
   * Guide the user pastes into their own AI (Claude Code, Codex…) in the backend project.
   * Writes the current detailed schemas next to the result file so the prompt stays short.
   */
  async buildAiPrompt(raw: unknown): Promise<string> {
    const request = aiGuideRequestSchema.parse(raw);
    const { scope, project } = await this.environment(request.scope);
    const servers = await this.aiServers(scope, project, request.tags, request.operations);
    const redact = this.aiRedact(scope.projectId);
    const files = this.aiFiles(scope.projectId);
    await mkdir(files.dir, { recursive: true });
    await writeFile(files.catalog, redact(JSON.stringify(aiCatalogDetails(servers), null, 1)), { mode: 0o600 });
    const prompt = redact(createAuthorPrompt({
      servers, catalogFile: files.catalog, stateFile: await this.writeAiState(scope.projectId), resultFile: files.result,
    }));
    if (Buffer.byteLength(prompt) > 1_000_000) throw new Error("API가 너무 많습니다. 태그로 범위를 좁히세요");
    return prompt;
  }

  private async readAiChatSettingsFile(): Promise<Record<string, ApiAiChatSettings>> {
    const parsed = z.record(z.string(), aiChatSettingsSchema).safeParse(await this.files.read("ai-chat-settings.json"));
    return parsed.success ? parsed.data : {};
  }

  /** In-app chat settings on this PC (backend folders per server, AI CLI); kept out of the shareable project. */
  async getAiChatSettings(rawProjectId: unknown): Promise<ApiAiChatSettings> {
    const projectId = z.string().uuid().parse(rawProjectId);
    const settings = (await this.readAiChatSettingsFile())[projectId] ?? { folders: {} };
    // Folders of servers removed since they were set no longer count (settings are edited apart from the project now).
    const servers = new Set((await this.listProjects()).find(item => item.id === projectId)?.servers.map(server => server.id) ?? []);
    return { ...settings, folders: Object.fromEntries(Object.entries(settings.folders).filter(([serverId]) => servers.has(serverId))) };
  }

  async saveAiChatSettings(rawProjectId: unknown, raw: unknown): Promise<ApiAiChatSettings> {
    const projectId = z.string().uuid().parse(rawProjectId);
    const project = (await this.listProjects()).find(item => item.id === projectId);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다");
    const parsed = aiChatSettingsSchema.parse(raw);
    const settings: ApiAiChatSettings = {
      folders: Object.fromEntries(Object.entries(parsed.folders)
        .filter(([serverId, paths]) => project.servers.some(server => server.id === serverId) && paths.length)
        .map(([serverId, paths]) => [serverId, [...new Set(paths.map(item => path.resolve(item)))]])),
      ...(parsed.tool ? { tool: parsed.tool } : {})
    };
    const all = await this.readAiChatSettingsFile();
    if (Object.keys(settings.folders).length || settings.tool) all[projectId] = settings; else delete all[projectId];
    await this.files.save("ai-chat-settings.json", all);
    return settings;
  }



  /**
   * Everything the in-app AI needs to open a new session: the guide written to a file (the CLI is
   * told to read it), the folder the CLI runs in (writable: only the result goes there) and the backend
   * folders it reads. An old result is removed so it is not checked as this session's answer.
   */
  async aiTerminalSetup(rawScope: unknown, resume = false, kind: AiRunKind = "chat"): Promise<{ cwd: string; guideFile: string; resultFile: string; backendFolders: string[]; apiCount: number }> {
    const { scope, project } = await this.environment(environmentScopeSchema.parse(rawScope));
    const servers = await this.aiServers(scope, project);
    const configured = (await this.getAiChatSettings(scope.projectId)).folders;
    const byServer = project.servers.map(server => ({ server: server.name, folders: configured[server.id] ?? [] })).filter(item => item.folders.length);
    const backendFolders = [...new Set(byServer.flatMap(item => item.folders))];
    if (!backendFolders.length) throw new Error("백엔드 코드 폴더를 먼저 설정하세요");
    for (const folder of backendFolders) {
      if (!(await stat(folder).then(info => info.isDirectory(), () => false))) throw new Error(`백엔드 폴더를 찾을 수 없습니다: ${folder}`);
    }
    const files = this.aiChatFiles(scope.projectId, kind);
    await this.writeAiRunFiles(scope, servers, kind);
    const guide = this.aiRedact(scope.projectId)(createAuthorPrompt({ servers, catalogFile: files.catalog, stateFile: files.state, resultFile: files.result, backendFolders: byServer, mode: kind === "quick" ? "quick" : "terminal" }));
    await this.writeAiFile(files.guide, guide);
    // A resumed session keeps its last result; a new one starts without it.
    if (!resume) await rm(files.result, { force: true });
    return { cwd: files.dir, guideFile: files.guide, resultFile: files.result, backendFolders, apiCount: servers.reduce((count, server) => count + server.operations.length, 0) };
  }

  /** The session's result file, checked like a pasted answer; null until the AI writes it. */
  async checkAiTerminalResult(rawScope: unknown, kind: AiRunKind = "chat"): Promise<{ modifiedAt: string; result: ApiAiImportResult } | null> {
    const scope = environmentScopeSchema.parse(rawScope);
    const file = this.aiChatFiles(scope.projectId, kind).result;
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return null;
    if (info.size > 2_000_000) throw new Error("AI 결과 파일은 2MB 이하만 불러올 수 있습니다");
    return { modifiedAt: info.mtime.toISOString(), result: await this.checkAiScenarios(scope, await readFile(file, "utf8")) };
  }

  /** Where the session's result file lives (watched for changes). */
  aiTerminalResultFile(projectId: string, kind: AiRunKind = "chat"): string { return this.aiChatFiles(z.string().uuid().parse(projectId), kind).result; }

  /** Rewrites the in-app AI's full catalog and saved state in its environment (at start and after saves). */
  async refreshAiChatFiles(rawScope: unknown): Promise<void> {
    const { scope, project } = await this.environment(environmentScopeSchema.parse(rawScope));
    const servers = await this.aiServers(scope, project);
    for (const kind of ["chat", "quick"] as const) {
      // Only folders already in use: the other way may never have been opened.
      if (kind === "quick" && !(await stat(this.aiChatFiles(scope.projectId, kind).dir).then(() => true, () => false))) continue;
      await this.writeAiRunFiles(scope, servers, kind);
    }
  }

  private async writeAiRunFiles(scope: { projectId: string }, servers: Awaited<ReturnType<ApiWorkspace["aiServers"]>>, kind: AiRunKind): Promise<void> {
    const files = this.aiChatFiles(scope.projectId, kind);
    await this.writeAiFile(files.catalog, this.aiRedact(scope.projectId)(JSON.stringify(aiCatalogDetails(servers), null, 1)));
    await this.writeAiProjectState(scope.projectId, files.state);
  }

  /** The terminal session to resume after a restart (AI, session id, environment); never the conversation. */
  async readAiTerminal(projectId: string): Promise<unknown> { return this.files.read(`ai-terminal-${z.string().uuid().parse(projectId)}.json`); }
  async writeAiTerminal(projectId: string, session: unknown): Promise<void> { await this.files.save(`ai-terminal-${z.string().uuid().parse(projectId)}.json`, session); }
  async removeAiTerminalResult(projectId: string, kind: AiRunKind = "chat"): Promise<void> { await rm(this.aiTerminalResultFile(projectId, kind), { force: true }); }
  async removeAiTerminal(projectId: string): Promise<void> { await this.files.remove(`ai-terminal-${z.string().uuid().parse(projectId)}.json`); }

  /** What the user's AI last wrote to the result file; null when there is none yet. */
  async readAiResult(rawScope: unknown): Promise<{ path: string; text: string; modifiedAt: string } | null> {
    const { scope } = await this.environment(environmentScopeSchema.parse(rawScope));
    const file = this.aiFiles(scope.projectId).result;
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return null;
    if (info.size > 2_000_000) throw new Error("AI 결과 파일은 2MB 이하만 불러올 수 있습니다");
    return { path: file, text: await readFile(file, "utf8"), modifiedAt: info.mtime.toISOString() };
  }

  /**
   * Checks what the user's AI wrote (scenarios separated by ---, optional suite
   * document, markdown fences allowed) with Checkly's own validation. Nothing is saved.
   */
  async checkAiScenarios(rawScope: unknown, rawText: unknown): Promise<ApiAiImportResult> {
    const { scope } = await this.environment(environmentScopeSchema.parse(rawScope));
    const bundle = splitAiBundle(z.string().max(2_000_000).parse(rawText));
    if (!bundle.scenarios.length) throw new Error("시나리오 YAML을 찾지 못했습니다. AI가 출력한 YAML을 그대로 붙여넣으세요");
    if (bundle.scenarios.length > 30) throw new Error("시나리오는 한 번에 30개까지 가져올 수 있습니다");
    return this.checkAiAnswer(scope, bundle, (await this.listScenarios(scope.projectId)).map(({ id, name, draft }) => ({ id, name, ...(draft ? { draft } : {}) })));
  }

  private async checkAiAnswer(scope: ApiEnvironmentScope, answer: AiBundle, existing: Array<{ id: string; name: string; draft?: boolean }>): Promise<ApiAiImportResult> {
    const existingIds = new Set(existing.map(item => item.id)), existingNames = new Set(existing.map(item => item.name));
    const drafts: ApiAiDraft[] = [];
    // Who makes each global: saved scenarios, and scenarios in this same result.
    const producers = new Map((await this.aiProjectSummary(scope.projectId)).globals.map(item => [item.name, [...item.producers]]));
    for (const written of answer.scenarios) {
      const name = aiScenarioName(written.yaml);
      if (!name) continue;
      for (const match of written.yaml.matchAll(/target:\s*['"]?globals\.([A-Za-z][A-Za-z0-9_]*)/g)) producers.set(match[1], [...(producers.get(match[1]) ?? []), name]);
    }
    // One line per missing global ("1·2단계: …") naming what makes it, instead of the same message for every step.
    const describeIssues = (issues: string[]) => {
      const { globals, others } = groupMissingGlobals(issues);
      return [...globals.map(({ name, steps }) => {
        const from = producers.get(name)?.[0];
        return `${steps.length ? `${stepNumbersText(steps)}단계: ` : ""}전역변수 '${name}' 값이 없습니다. ${from ? `'${from}'을(를) 먼저 실행하면 만들어집니다` : "전역변수에서 설정하세요"}`;
      }), ...others];
    };
    for (const [index, written] of answer.scenarios.entries()) {
      // One saved scenario with the same name: this result is a new version of it, so it keeps that id
      // (saving updates it). The user can still choose to add it as a new scenario.
      const writtenName = aiScenarioName(written.yaml);
      const sameSaved = writtenName ? existing.filter(item => item.name === writtenName) : [];
      // Only the first draft of that name may take it (a second one in the same result stays new).
      const replaceable = sameSaved.length === 1 && !drafts.some(draft => draft.replaces === sameSaved[0].id) ? sameSaved[0].id : undefined;
      const yaml = withGeneratedId(written.yaml, replaceable);
      let id = `ai-draft-${index + 1}`, name = `AI 시나리오 ${index + 1}`, stepCount = 0;
      const issues: string[] = [], notices: string[] = [];
      let executionIssues: string[] = [];
      try {
        const preview = await this.previewScenario(scope, yaml, {});
        ({ id, name } = preview.scenario);
        stepCount = preview.scenario.steps.length;
        issues.push(...preview.issues);
        executionIssues = describeIssues(preview.executionIssues ?? []);
      } catch (error) {
        issues.push(`YAML 오류: ${(error as Error).message}`);
        // Keep the written name so the list and the suite still recognise this scenario.
        name = aiScenarioName(written.yaml) ?? name;
      }
      const replaces = replaceable !== undefined && id === replaceable ? replaceable : undefined;
      if (existingIds.has(id) && !replaces) issues.push(`id '${id}'가 기존 시나리오와 겹칩니다. id를 지우면 Checkly가 새로 붙입니다`);
      if (drafts.some(draft => draft.id === id)) issues.push(`id '${id}'가 이번 결과의 다른 시나리오와 겹칩니다`);
      if (drafts.some(draft => draft.name === name)) issues.push(`이름 '${name}'이 이번 결과의 다른 시나리오와 겹칩니다. 스위트 순서를 알 수 없습니다`);
      const sameName = existingNames.has(name);
      if (sameName) notices.push(replaces ? "같은 이름의 기존 시나리오가 있습니다. 저장하면 그 시나리오를 이 내용으로 업데이트합니다" : "같은 이름의 시나리오가 이미 있습니다. 저장하면 같은 이름이 하나 더 생깁니다");
      const group = aiGroupPath(written.group);
      if (group.error) issues.push(group.error);
      drafts.push({ id, name, yaml, stepCount, issues, notices, executionIssues, ...(group.path ? { groupPath: group.path } : {}), ...(sameName ? { sameName: true as const } : {}), ...(replaces ? { replaces } : {}) });
    }
    let suite: ApiAiImportResult["suite"] = null;
    if (answer.suite) {
      const problems: string[] = [];
      // Scenarios are referenced by name; an explicit id also works. Saved scenarios (e.g. a login that
      // makes the token) can be reused by their name, as the guide asks.
      // Only saved, runnable scenarios can join a suite; drafts are refused by saveSuite.
      const runnableSaved = (name: string) => existing.filter(item => item.name === name && !item.draft);
      const reused: Record<string, string> = {}, fallbacks: Record<string, string> = {};
      const scenarioIds = answer.suite.scenarios.map(ref => {
        const draft = drafts.find(item => item.name === ref) ?? drafts.find(item => item.id === ref);
        if (draft) {
          // A same-name draft starts unselected; if it isn't saved, the suite keeps the existing one.
          const same = draft.sameName ? runnableSaved(draft.name) : [];
          if (same.length === 1) { fallbacks[draft.id] = same[0].id; reused[same[0].id] = same[0].name; }
          return draft.id;
        }
        const named = existing.filter(item => item.name === ref), saved = runnableSaved(ref);
        if (saved.length === 1) { reused[saved[0].id] = saved[0].name; return saved[0].id; }
        problems.push(saved.length ? `스위트의 '${ref}'와 이름이 같은 기존 시나리오가 여러 개입니다` : named.length ? `스위트의 '${ref}'는 실행할 수 없는 초안이라 넣을 수 없습니다` : `스위트의 '${ref}'가 이번 결과와 기존 시나리오 이름에 없습니다`);
        return ref;
      });
      if (!scenarioIds.length) problems.push("스위트에 시나리오가 없습니다");
      const group = aiGroupPath(answer.suite.group);
      if (group.error) problems.push(group.error);
      const name = answer.suite.name.trim() || "AI 스위트";
      // Like a scenario: one saved suite with this name means this result is a new version of it.
      const sameSuites = (await this.listSuites(scope.projectId)).filter(item => item.name === name);
      const replaces = sameSuites.length === 1 ? { id: sameSuites[0].id, updatedAt: sameSuites[0].updatedAt, onFailure: sameSuites[0].onFailure } : undefined;
      suite = { name, scenarioIds, problems, ...(group.path ? { groupPath: group.path } : {}), ...(Object.keys(reused).length ? { saved: reused } : {}), ...(Object.keys(fallbacks).length ? { fallbacks } : {}), ...(replaces ? { replaces } : {}) };
    }
    return { drafts, suite };
  }

  /** Last "Try it out" values per API of the scope's server (secret-looking names are never stored). */
  async getDocInputs(input: ApiScope): Promise<Record<string, ApiDocInput>> {
    const { scope } = await this.scope(input);
    const prefix = `${scope.serverId} `;
    // Keyed by "<serverId> <METHOD path>"; project-wide like globals, so every environment shares them.
    return Object.fromEntries(Object.entries(await this.store().docInputs(scope.projectId)).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value]));
  }

  async forgetDocInput(input: ApiScope, rawKey: string): Promise<void> {
    const { scope } = await this.scope(input);
    const key = `${scope.serverId} ${z.string().min(1).max(2000).parse(rawKey)}`;
    await this.setDocInput(scope.projectId, key, undefined);
  }

  private setDocInput(projectId: string, key: string, input: ApiDocInput | undefined): Promise<void> {
    const action = this.queue.then(() => this.store().setDocInput(projectId, key, input));
    this.queue = action.catch(() => undefined);
    return action;
  }

  /** Without sign-in: this computer's projects. Signed in: only the team project (it may lack servers or environments yet). */
  async listProjects(): Promise<ApiProject[]> {
    return this.store().listProjects();
  }
  async saveProject(input: unknown): Promise<ApiProject> {
    const team = this.teamStore();
    const project = team ? parseTeamProject(input) : projectSchema.parse(input);
    if (team && project.id !== team.context.projectId) throw new Error("팀 프로젝트에 로그인한 동안에는 API 프로젝트를 새로 만들 수 없습니다");
    return this.mutate(project.id, async () => {
      const store = this.store();
      const previous = (await store.listProjects()).find(p => p.id === project.id);
      const { renames, removed } = previous ? await this.projectChange(previous, project) : { renames: [], removed: [] };
      for (const scope of removed) await this.clearScope(scope);
      await store.saveProject(project, previous, renames);
      // The team project comes back with its new revision.
      return team ? (await store.listProjects())[0] : project;
    });
  }
  /**
   * Saves the team project's settings from the settings screen (`save`). A server or environment a scenario
   * still uses cannot be removed; afterwards scenarios follow renamed servers and environments, and removed
   * ones' local files go. Without sign-in this only runs `save`.
   */
  async saveTeamSettings<T>(next: Pick<ApiProject, "servers"> & { environments: Array<{ id: string; name: string }> }, save: () => Promise<T>): Promise<T> {
    const team = this.teamStore();
    if (!team) return save();
    const read = async () => {
      const [previous] = await team.listProjects();
      return { previous, project: { ...previous, servers: next.servers, environments: next.environments.map(environment => ({ ...environment, baseUrls: {} })) } };
    };
    const same = <R extends { id: string; name: string }>(a: R[], b: R[]) => a.every(old => b.some(item => item.id === old.id && item.name === old.name));
    const first = await read();
    // Only addresses or web endpoints changed: nothing in API testing to check or rewrite.
    if (same(first.previous.servers, first.project.servers) && same(first.previous.environments, first.project.environments)) return save();
    return this.mutate(team.context.projectId, async () => {
      const { previous, project } = await read();
      const { renames, removed } = await this.projectChange(previous, project);
      const result = await save();
      await team.renameScenarios(renames);
      for (const scope of removed) await this.clearScope(scope);
      return result;
    });
  }
  /**
   * Scenario rewrites for renamed servers and environments, and the local scopes of removed ones.
   * Throws while a removed server is used by a step or a removed environment is listed in `environments`.
   */
  private async projectChange(previous: ApiProject, project: ApiProject): Promise<{ renames: ScenarioRename[]; removed: ApiScope[] }> {
    const removedServers = previous.servers.filter(server => !project.servers.some(next => next.id === server.id));
    const removedEnvironments = previous.environments.filter(environment => !project.environments.some(next => next.id === environment.id));
    const renamed = <R extends { id: string; name: string }>(before: R[], after: R[]) => before.some(old => after.some(next => next.id === old.id && next.name !== old.name));
    const renames: ScenarioRename[] = [];
    const affected: string[] = [];
    if (removedServers.length || removedEnvironments.length || renamed(previous.servers, project.servers) || renamed(previous.environments, project.environments)) {
      for (const item of await this.listScenarios(project.id)) {
        let scenario: Scenario;
        try { scenario = this.parseSource(item.source); } catch { continue; }
        const serverOf = (step: Scenario["steps"][number]) => {
          const key = item.bindings[step.server] ?? step.server;
          return previous.servers.find(server => server.id === key) ?? previous.servers.find(server => server.name === key);
        };
        if (scenario.steps.some(step => removedServers.some(server => server.id === serverOf(step)?.id))
          || scenario.environments?.some(name => removedEnvironments.some(environment => environment.name === name))) {
          affected.push(item.name);
          continue;
        }
        let changed = false;
        const steps = scenario.steps.map(step => {
          const old = serverOf(step);
          const next = old && project.servers.find(server => server.id === old.id);
          if (!next || step.server === next.name) return step;
          changed = true;
          return { ...step, server: next.name };
        });
        const environments = scenario.environments?.map(name => {
          const old = previous.environments.find(environment => environment.name === name);
          const next = old && project.environments.find(environment => environment.id === old.id);
          if (!next || next.name === name) return name;
          changed = true;
          return next.name;
        });
        if (changed) renames.push({ before: item, after: { ...item, source: stringifyScenario({ ...scenario, steps, ...(environments ? { environments } : {}) }, true), bindings: {}, updatedAt: new Date(Math.max(Date.now(), Date.parse(item.updatedAt) + 1)).toISOString() } });
      }
    }
    if (affected.length) throw new Error(`시나리오 참조를 먼저 정리하세요: ${affected.join(", ")}`);
    const removed = previous.environments.flatMap(environment => previous.servers
      .filter(server => removedEnvironments.some(e => e.id === environment.id) || removedServers.some(s => s.id === server.id))
      .map(server => ({ projectId: project.id, environmentId: environment.id, serverId: server.id })));
    return { renames, removed };
  }
  private async scope(input: ApiScope) {
    const s = scopeSchema.parse(input);
    const project = (await this.projects()).find(p => p.id === s.projectId);
    this.assertAvailable(s.projectId);
    const environment = project?.environments.find(e => e.id === s.environmentId);
    const server = project?.servers.find(v => v.id === s.serverId);
    if (!environment || !server) throw new Error("프로젝트·서버·환경을 선택하세요");
    // "" only in a team project, whose addresses may be left unset for now.
    return { scope: s, baseUrl: environment.baseUrls[s.serverId] ?? "", server, environment };
  }
  private filename(s: ApiScope) { return `catalog-${s.projectId}-${s.environmentId}-${s.serverId}.json`; }
  private async readCatalog(scope: ApiScope): Promise<ApiCatalog | null> {
    const filename = this.filename(scope);
    if (this.catalogCache.has(filename)) return this.catalogCache.get(filename)!;
    const catalog = await this.files.read(filename) as ApiCatalog | null;
    let current = catalog;
    // Catalogs persist the source spec as well as the derived operations. Rebuild
    // derived metadata when an older app version left stale support warnings.
    if (catalog?.spec && catalog.operations?.some(operation => operation.warnings.length > 0)) {
      try {
        const refreshed = readOpenApi(JSON.stringify(catalog.spec));
        current = { ...catalog, title: refreshed.title, version: refreshed.version, operations: refreshed.operations, tags: refreshed.tags };
      } catch {
        // Keep the saved catalog if its legacy spec cannot be parsed by the current reader.
      }
    }
    this.catalogCache.set(filename, current);
    return current;
  }
  async getCatalog(input: ApiScope): Promise<ApiCatalog | null> {
    const { scope } = await this.scope(input);
    return this.readCatalog(scope);
  }
  async importSpec(input: ApiScope, source: string): Promise<ApiCatalog> {
    const release = this.beginSpecSync(input);
    try {
      const { scope } = await this.scope(input);
      const previous = await this.readCatalog(scope).catch(() => null);
      const catalog: ApiCatalog = readOpenApi(source);
      // Remember titles that changed since the last import, so steps named after the old
      // title can be offered the new one. Pending older titles are kept until renamed.
      const titleChanges: NonNullable<ApiCatalog["titleChanges"]> = {};
      for (const operation of catalog.operations) {
        const before = previous?.operations.find(candidate => candidate.key === operation.key);
        const pending = previous?.titleChanges?.[operation.key]?.from ?? [];
        const from = [...new Set([...pending, ...(before && before.summary !== operation.summary && before.summary ? [before.summary] : [])])].filter(title => title !== operation.summary);
        if (from.length) titleChanges[operation.key] = { from, to: operation.summary };
      }
      if (Object.keys(titleChanges).length) catalog.titleChanges = titleChanges;
      await this.files.save(this.filename(scope), catalog);
      this.catalogCache.set(this.filename(scope), catalog);
      return catalog;
    } finally { release(); }
  }

  private async environment(input: ApiEnvironmentScope) {
    const scope = environmentScopeSchema.parse(input);
    const project = (await this.projects()).find(p => p.id === scope.projectId);
    this.assertAvailable(scope.projectId);
    const environment = project?.environments.find(e => e.id === scope.environmentId);
    if (!project || !environment) throw new Error("프로젝트·환경을 선택하세요");
    return { scope, project, environment };
  }

  private async project(input: ApiProjectScope) {
    const scope = projectScopeSchema.parse(input);
    const project = (await this.projects()).find(p => p.id === scope.projectId);
    this.assertAvailable(scope.projectId);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다");
    return { scope, project };
  }

  private projectIsActive(projectId: string) {
    return [...this.active.keys()].some(key => key.startsWith(`${projectId}:`));
  }

  async listGlobals(input: ApiProjectScope): Promise<ApiGlobal[]> {
    const { scope } = await this.project(input);
    return Object.entries(this.runner.globals.snapshot(scope.projectId)).map(([name, value]) => ({
      name, type: value === null ? "null" : Array.isArray(value) ? "array" : typeof value, displayValue: typeof value === "string" ? value : JSON.stringify(value),
    }));
  }

  async setGlobal(input: ApiProjectScope, rawName: string, rawValue: Json) {
    const { scope } = await this.project(input);
    const name = variableName.parse(rawName);
    const value = z.json().parse(rawValue);
    if (JSON.stringify(value).length > 100_000) throw new Error("변수는 100KB 이하만 저장할 수 있습니다");
    if (this.projectIsActive(scope.projectId)) throw new Error("실행 중에는 전역변수를 변경할 수 없습니다");
    this.runner.globals.commit(scope.projectId, { [name]: value });
  }

  async deleteGlobal(input: ApiProjectScope, rawName: string) {
    const { scope } = await this.project(input);
    const name = variableName.parse(rawName);
    if (this.projectIsActive(scope.projectId)) throw new Error("실행 중에는 전역변수를 변경할 수 없습니다");
    this.runner.globals.delete(scope.projectId, name);
  }

  async listCookies(input: ApiProjectScope): Promise<ApiCookie[]> {
    const { scope } = await this.project(input);
    return this.cookieJars.get(scope.projectId)?.list() ?? [];
  }

  async clearCookies(input: ApiProjectScope): Promise<void> {
    const { scope } = await this.project(input);
    if (this.projectIsActive(scope.projectId)) throw new Error("실행 중에는 쿠키를 비울 수 없습니다");
    this.cookieJars.get(scope.projectId)?.clear();
  }

  async listScenarios(rawProjectId: string): Promise<SavedApiScenario[]> {
    const projectId = z.string().uuid().parse(rawProjectId);
    await this.requireProject(projectId);
    return (await this.store().listScenarios(projectId)).map(item => migrateSidebarMetadata(item) as unknown as SavedApiScenario);
  }

  async listSuites(rawProjectId: string): Promise<SavedApiSuite[]> {
    const projectId = z.string().uuid().parse(rawProjectId);
    await this.requireProject(projectId);
    // Team rows carry the database time (with offset and microseconds); it goes back as is when saving.
    return z.array(suiteSchema.extend({ updatedAt: z.string().datetime({ offset: true }), ...suiteAuthorshipShape })).parse((await this.store().listSuites(projectId)).map(migrateSidebarMetadata));
  }

  async saveSuite(rawProjectId: string, rawSuite: Omit<SavedApiSuite, "updatedAt">, expectedUpdatedAt?: string, signal?: AbortSignal): Promise<SavedApiSuite> {
    const projectId = z.string().uuid().parse(rawProjectId);
    const suite = suiteSchema.parse(rawSuite && typeof rawSuite === "object" ? withoutAuthorship(rawSuite) : rawSuite);
    const action = this.queue.then(async () => {
      signal?.throwIfAborted();
      const scenarios = await this.listScenarios(projectId);
      const unavailable = suite.scenarioIds.filter(id => !scenarios.some(item => item.id === id && !item.draft));
      if (unavailable.length) throw new ApiRejectedError("SCENARIO_NOT_FOUND", "저장된 실행 가능 시나리오만 묶음에 추가하세요", unavailable);
      const previous = (await this.listSuites(projectId)).find(item => item.id === suite.id);
      // Authorship is the team database's to stamp; file mode keeps none.
      const item: SavedApiSuite = { ...suite, updatedAt: new Date(Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)).toISOString() };
      signal?.throwIfAborted();
      const stored = await this.store().putSuite(projectId, item, expectedUpdatedAt);
      if (!stored) throw new ApiRejectedError(expectedUpdatedAt ? "VERSION_CONFLICT" : "VERSION_REQUIRED", "묶음이 변경되었습니다. 최신 목록에서 다시 선택하세요");
      return stored;
    });
    this.queue = action.catch(() => undefined);
    return action;
  }

  async deleteSuite(rawProjectId: string, rawId: string, expectedUpdatedAt: string): Promise<void> {
    const projectId = z.string().uuid().parse(rawProjectId);
    const id = z.string().uuid().parse(rawId);
    const action = this.queue.then(async () => {
      await this.requireProject(projectId);
      if (!await this.store().deleteSuite(projectId, id, expectedUpdatedAt)) throw new ApiRejectedError("VERSION_CONFLICT", "묶음이 변경되었습니다. 최신 목록에서 다시 선택하세요");
    });
    this.queue = action.catch(() => undefined);
    return action;
  }

  private parseSource(source: string): Scenario {
    if (typeof source !== "string" || Buffer.byteLength(source) > 1_000_000) throw invalidScenario(["시나리오 YAML은 1MB 이하로 입력하세요"]);
    try { return pruneUnusedBrokenBindings(parseScenario(source)); }
    catch (e) {
      if (e instanceof z.ZodError) throw invalidScenario(e.issues.map(i => `${i.path.join(".") || "시나리오"}: ${i.message}`));
      // Retired syntax, undefined inputs, future step references: the message says how to fix it.
      if (e instanceof ScenarioFormatError) throw invalidScenario(e.message.split("\n"));
      throw invalidScenario(["YAML 문법이 올바르지 않습니다. 들여쓰기와 중복 키를 확인하세요"]);
    }
  }

  /**
   * How the current environment's specs affect saved scenarios: steps whose API is gone
   * (e.g. a renamed path) and steps still named after a title the spec has since changed.
   * Reads each server's catalog once for all scenarios.
   */
  async checkScenarioSpecs(input: ApiEnvironmentScope): Promise<ApiSpecImpact> {
    const { scope, project } = await this.environment(input);
    const catalogs = new Map<string, ApiCatalog | null>();
    for (const server of project.servers) catalogs.set(server.id, await this.readCatalog({ ...scope, serverId: server.id }));
    const missing: ApiMissingApi[] = [];
    const renamed: ApiTitleRename[] = [];
    for (const item of await this.listScenarios(scope.projectId)) {
      let scenario: Scenario;
      try { scenario = this.parseSource(item.source); } catch { continue; }
      const gone: string[] = [];
      const titles: Array<{ from: string; to: string }> = [];
      for (const step of scenario.steps) {
        const key = item.bindings[step.server] ?? step.server;
        const server = project.servers.find(candidate => candidate.id === key) ?? project.servers.find(candidate => candidate.name === key);
        const catalog = server ? catalogs.get(server.id) : undefined;
        if (!catalog) continue; // No spec for that server is a different problem, reported elsewhere.
        const api = step.api;
        const matches = catalog.operations.filter(o => "operationId" in api ? o.operationId === api.operationId : o.method === api.method && o.path === api.path);
        if (matches.length !== 1) { gone.push(`${scenarioStepLabel(step)} (${"operationId" in api ? api.operationId : `${api.method} ${api.path}`})`); continue; }
        const change = catalog.titleChanges?.[matches[0].key];
        if (step.name && change && change.from.includes(step.name) && step.name !== change.to && !keptTitle(item, step.name, change.to)) titles.push({ from: step.name, to: change.to });
      }
      if (gone.length) missing.push({ scenarioId: item.id, scenario: item.name, steps: gone });
      if (titles.length) renamed.push({ scenarioId: item.id, scenario: item.name, steps: titles });
    }
    return { missing, renamed };
  }

  /** Renames steps still named after an old spec title; each scenario is saved as before (draft stays draft). */
  async applyTitleRenames(input: ApiEnvironmentScope): Promise<{ updated: string[]; skipped: string[] }> {
    const { scope, project } = await this.environment(input);
    const { renamed } = await this.checkScenarioSpecs(scope);
    const updated: string[] = [], skipped: string[] = [];
    const saved = await this.listScenarios(scope.projectId);
    const catalogs = new Map<string, ApiCatalog | null>();
    if (renamed.length) for (const server of project.servers) catalogs.set(server.id, await this.readCatalog({ ...scope, serverId: server.id }));
    for (const target of renamed) {
      const item = saved.find(candidate => candidate.id === target.scenarioId);
      if (!item) continue;
      try {
        const scenario = this.parseSource(item.source);
        for (const step of scenario.steps) {
          const key = item.bindings[step.server] ?? step.server;
          const server = project.servers.find(candidate => candidate.id === key) ?? project.servers.find(candidate => candidate.name === key);
          const api = step.api;
          const operation = server && catalogs.get(server.id)?.operations.find(o => "operationId" in api ? o.operationId === api.operationId : o.method === api.method && o.path === api.path);
          const change = operation ? catalogs.get(server!.id)?.titleChanges?.[operation.key] : undefined;
          if (step.name && change?.from.includes(step.name) && !keptTitle(item, step.name, change.to)) step.name = change.to;
        }
        // Only names change, so problems the scenario already had (e.g. an API gone from the spec)
        // do not block it; a scenario edited elsewhere meanwhile is still skipped.
        await this.persistScenario(scope, stringifyScenario(scenario, true), item.bindings, item.updatedAt, item.draft ?? false, undefined, true);
        updated.push(item.name);
      } catch { skipped.push(item.name); }
    }
    return { updated, skipped };
  }

  /** Stops suggesting the scenario's current title renames; the names stay as they are. */
  async keepTitles(input: ApiEnvironmentScope, rawScenarioId: string): Promise<void> {
    const scenarioId = z.string().min(1).max(1000).parse(rawScenarioId);
    const pending = (await this.checkScenarioSpecs(input)).renamed.find(item => item.scenarioId === scenarioId)?.steps ?? [];
    if (!pending.length) return;
    const action = this.queue.then(async () => {
      const item = (await this.listScenarios(input.projectId)).find(candidate => candidate.id === scenarioId);
      // Metadata only: updatedAt stays, so an editor open on this scenario can still save.
      const keptTitles = [...(item?.keptTitles ?? []).filter(kept => !pending.some(step => step.from === kept.from)), ...pending];
      if (!item || !await this.store().keepTitles(input.projectId, scenarioId, keptTitles)) throw new Error("시나리오를 찾을 수 없습니다");
    });
    this.queue = action.catch(() => undefined);
    return action;
  }

  async previewScenario(input: ApiEnvironmentScope, source: string, rawBindings: Record<string, string>): Promise<ApiScenarioPreview> {
    const { scope, project, environment } = await this.environment(input);
    const scenario = this.parseSource(source);
    const bindings = bindingSchema.parse(rawBindings);
    // Resolve names only for this preview/run; persisted YAML uses the current name.
    scenario.steps = scenario.steps.map(step => {
      const key = bindings[step.server] ?? step.server;
      const server = project.servers.find(server => server.id === key) ?? project.servers.find(server => server.name === key);
      return server ? { ...step, server: server.id } : step;
    });
    const issues: string[] = [];
    const executionIssues: string[] = [];
    const availableGlobals = new Set(Object.entries(this.runner.globals.snapshot(scope.projectId)).filter(([, value]) => value !== null && value !== "").map(([name]) => name));
    const producedGlobals = new Set<string>();
    if (scenario.environments && !scenario.environments.includes(environment.name)) issues.push(`지원 환경: ${scenario.environments.join(", ")} · 현재 환경: ${environment.name}`);
    const catalogs = new Map<string, ApiCatalog | null>();
    const variables = new Set(Object.keys(scenario.vars));
    const stepIndexes = new Map(scenario.steps.map((step, index) => [step.id, index]));
    const bindingNames = new Map<string, number>();
    const variableUses = new Map<string, number[]>();
    const collectVariableUses = (value: unknown, index: number) => {
      if (typeof value === "string") {
        for (const match of value.matchAll(/\{\{(vars)\.([A-Za-z][A-Za-z0-9_]*)\}\}/g)) {
          const uses = variableUses.get(match[2]) ?? [];
          uses.push(index); variableUses.set(match[2], uses);
        }
      } else if (Array.isArray(value)) value.forEach(item => collectVariableUses(item, index));
      else if (value && typeof value === "object") Object.values(value).forEach(item => collectVariableUses(item, index));
    };
    scenario.steps.forEach((step, index) => { collectVariableUses(step.request, index); collectVariableUses(step.expect, index); });
    for (const binding of scenario.valueBindings) {
      const sourceIndex = stepIndexes.get(binding.step);
      if (sourceIndex === undefined) {
        issues.push(`${bindingUseLocations(scenario, binding.name).join(", ")}의 연결 출처가 삭제되었습니다. 해당 값 연결에서 출처를 다시 선택하세요.`);
        continue;
      }
      if (bindingNames.has(binding.name) || Object.hasOwn(scenario.vars, binding.name) || scenario.steps.some(step => step.extract.some(extract => extract.target === `vars.${binding.name}`))) {
        issues.push(`값 변수 '${binding.name}'가 이미 사용 중입니다`);
      }
      bindingNames.set(binding.name, sourceIndex);
      for (const useIndex of variableUses.get(binding.name) ?? []) {
        if (sourceIndex >= useIndex) issues.push(`값 순서 오류: '${binding.name}'의 출처 단계(${sourceIndex + 1})가 사용 단계(${useIndex + 1})보다 앞서야 합니다`);
      }
    }
    for (const [index, step] of scenario.steps.entries()) {
      const stepName = scenarioStepLabel(step);
      const executionLabel = `${index + 1}단계 · ${stepName}`;
      const auth = step.auth === "none" ? undefined : step.auth ?? scenario.auth;
      if (auth) {
        const variable = auth.slice("globals.".length);
        if (Object.keys(step.request.headers ?? {}).some(name => name.toLowerCase() === "authorization")) issues.push(`${executionLabel}: 단계 인증과 Authorization 헤더가 중복됩니다`);
        if (!availableGlobals.has(variable)) executionIssues.push(`${executionLabel}: 인증 전역변수 '${variable}' 값이 없습니다. 전역변수에서 설정하세요`);
        else if (!producedGlobals.has(variable)) {
          const token = this.runner.globals.snapshot(scope.projectId)[variable];
          if (typeof token !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) executionIssues.push(`${executionLabel}: 인증 전역변수 '${variable}'는 Bearer 접두사 없는 토큰 문자열이어야 합니다`);
        }
      }
      for (const binding of scenario.valueBindings) {
        const sourceIndex = stepIndexes.get(binding.step);
        if (sourceIndex !== undefined && sourceIndex < index) variables.add(binding.name);
      }
      const serverId = bindings[step.server] ?? step.server;
      if (!environment.baseUrls[serverId]) executionIssues.push(`${executionLabel}: ${project.servers.some(s => s.id === serverId) ? unsetAddress(project.servers.find(s => s.id === serverId)!.name, environment.name) : "서버 기본 URL을 환경 설정에서 지정하세요"}`);
      if (!project.servers.some(s => s.id === serverId)) issues.push(`${stepName}: 서버 '${step.server}'를 연결하세요`);
      else {
        if (!catalogs.has(serverId)) catalogs.set(serverId, await this.getCatalog({ ...scope, serverId }));
        const api = step.api;
        const matches = catalogs.get(serverId)?.operations.filter(o => "operationId" in api ? o.operationId === api.operationId : o.method === api.method && o.path === api.path) ?? [];
        // No spec in this environment at all: one line for the server, not "API not in spec" for every step.
        if (!catalogs.get(serverId)) issues.push(`${project.servers.find(s => s.id === serverId)?.name ?? "서버"}: ${environment.name} 환경에 가져온 명세가 없습니다. API 문서 탭에서 명세를 가져오세요`);
        else if (matches.length !== 1) issues.push(`${stepName}: ${"operationId" in api ? api.operationId : `${api.method} ${api.path}`}${matches.length ? "는 명세에 같은 API가 여러 개 있습니다" : "는 명세에 없는 API입니다"}`);
        else {
          const op = matches[0];
          issues.push(...op.warnings.map(w => `${stepName}: ${w}`));
          for (const p of op.parameters.filter(p => p.required)) {
            const values = p.location === "path" ? step.request.pathParams : p.location === "query" ? step.request.query : p.location === "cookie" ? step.request.cookies : step.request.headers;
            // Cookies can be issued by an earlier response (or by this first request),
            // so an empty cookie is resolved by the runner's session jar at runtime.
            if (p.location !== "cookie" && !(p.location === "header" && p.name.toLowerCase() === "authorization" && auth) && !Object.entries(values ?? {}).some(([k, v]) => (p.location === "header" ? k.toLowerCase() === p.name.toLowerCase() : k === p.name) && v !== "")) issues.push(`${stepName}: 필수 입력 '${p.name}'이 없습니다`);
          }
          if (op.bodyRequired && step.request.body === undefined && step.request.multipart === undefined) issues.push(`${stepName}: 요청 본문이 필요합니다`);
        }
      }
      scenarioStepInputs(step).forEach(input => variables.add(input.name));
      const check = (v: unknown) => {
        if (typeof v === "string") {
          for (const match of v.matchAll(/\{\{globals\.([A-Za-z][A-Za-z0-9_]*)\}\}/g)) {
            if (!availableGlobals.has(match[1])) executionIssues.push(`${executionLabel}: 전역변수 '${match[1]}' 값이 없습니다. 전역변수에서 설정하세요`);
          }
          for (const match of v.matchAll(/\{\{(vars|inputs)\.([A-Za-z][A-Za-z0-9_]*)\}\}/g)) {
            const declaredByBinding = match[1] === "vars" && bindingNames.has(match[2]);
            if (match[1] === "vars" ? !variables.has(match[2]) && !declaredByBinding : !Object.hasOwn(scenario.inputs, match[2])) issues.push(`${stepName}: ${match[1]}.${match[2]}는 이 단계 전에 정의되지 않았습니다`);
          }
        } else if (v && typeof v === "object") Object.values(v).forEach(check);
      };
      check(step.request); check(step.expect);
      // Earlier extractions replace stored values; validate their tokens when the request runs.
      step.extract.filter(e => e.target.startsWith("globals.")).forEach(e => {
        const name = e.target.slice(8);
        availableGlobals.add(name);
        producedGlobals.add(name);
      });
      step.extract.filter(e => e.target.startsWith("vars.")).forEach(e => variables.add(e.target.slice(5)));
    }
    return { scenario, issues: [...new Set(issues)], executionIssues: [...new Set(executionIssues)] };
  }

  /** `signal` cancels a save still waiting in the queue; once the store write starts it completes. */
  async saveScenario(input: ApiEnvironmentScope, source: string, bindings: Record<string, string>, expectedUpdatedAt?: string, metadata?: ApiSidebarMetadata, signal?: AbortSignal): Promise<SavedApiScenario> {
    return this.persistScenario(input, source, bindings, expectedUpdatedAt, false, metadata, false, signal);
  }

  async saveScenarioDraft(input: ApiEnvironmentScope, source: string, bindings: Record<string, string>, expectedUpdatedAt?: string, metadata?: ApiSidebarMetadata): Promise<SavedApiScenario> {
    return this.persistScenario(input, source, bindings, expectedUpdatedAt, true, metadata);
  }

  private async persistScenario(input: ApiEnvironmentScope, source: string, bindings: Record<string, string>, expectedUpdatedAt: string | undefined, draft: boolean, rawMetadata?: ApiSidebarMetadata, allowIssues = false, signal?: AbortSignal): Promise<SavedApiScenario> {
    const metadata = rawMetadata === undefined ? undefined : sidebarMetadataSchema.parse(rawMetadata);
    const action = this.queue.then(async () => {
      signal?.throwIfAborted();
      // Validate inside the queue so project/server changes queued earlier are already applied
      // and ones queued later see this scenario when checking references.
      const preview = await this.previewScenario(input, source, bindings);
      if (!draft && !allowIssues && preview.issues.length) throw invalidScenario(preview.issues);
      const { project } = await this.environment(input);
      const previous = (await this.listScenarios(input.projectId)).find(s => s.id === preview.scenario.id);
      const named = { ...preview.scenario, steps: preview.scenario.steps.map(step => ({ ...step, server: project.servers.find(server => server.id === step.server)?.name ?? step.server })) };
      const item: SavedApiScenario = {
        id: preview.scenario.id, name: preview.scenario.name, source: stringifyScenario(named, true), bindings: {}, updatedAt: new Date().toISOString(), draft,
        ...(metadata?.groupPath !== undefined ? { groupPath: metadata.groupPath } : metadata === undefined && previous?.groupPath ? { groupPath: previous.groupPath } : {}),
        ...(metadata?.tags !== undefined ? { tags: metadata.tags } : previous?.tags ? { tags: previous.tags } : {}),
        ...(previous?.keptTitles ? { keptTitles: previous.keptTitles } : {}),
      };
      signal?.throwIfAborted();
      const stored = await this.store().putScenario(input.projectId, item, expectedUpdatedAt);
      // With the version that was read: it changed meanwhile (a teammate or another screen saved first).
      if (!stored) throw expectedUpdatedAt
        ? new ApiRejectedError("VERSION_CONFLICT", "그 사이 다른 곳(팀원·다른 화면)에서 이 시나리오를 저장했습니다. 목록에서 최신 시나리오를 열어 다시 수정하세요")
        : new ApiRejectedError("VERSION_REQUIRED", "같은 ID의 시나리오가 있습니다. 목록에서 최신 시나리오를 열어 수정하세요");
      return stored;
    });
    this.queue = action.catch(() => undefined);
    return action;
  }

  async recordBlockedScenario(input: ApiEnvironmentScope, id: string, name: string): Promise<void> {
    const scope = environmentScopeSchema.parse(input);
    const scenarioId = z.string().min(1).max(1000).parse(id);
    const scenarioName = z.string().min(1).max(1000).parse(name);
    const team = this.teamStore();
    if (!team) {
      if (!this.localStore) throw new Error("API 테스트를 사용하려면 팀 프로젝트에 로그인하세요");
      return;
    }
    if (team.context.projectId !== scope.projectId) throw new Error("프로젝트를 찾을 수 없습니다");
    const now = new Date().toISOString();
    await team.saveDashboardRun({ id: randomUUID(), environmentId: scope.environmentId, scenarioId, name: scenarioName, status: "blocked", startedAt: now, endedAt: now });
  }

  async runScenario(input: ApiEnvironmentScope, source: string, bindings: Record<string, string>, rawInputs: Record<string, Json>, options: ApiScenarioRunOptions = {}): Promise<ApiScenarioResult> {
    const { scope, environment } = await this.environment(input);
    const preview = await this.previewScenario(scope, source, bindings);
    if (preview.issues.length || preview.executionIssues?.length) throw new Error([...preview.issues, ...(preview.executionIssues ?? [])].join("\n"));
    const inputs = z.record(z.string(), z.json()).parse(rawInputs);
    const scenario = preview.scenario;
    const servers = Object.fromEntries([...new Set(scenario.steps.map(s => s.server))].map(key => [key, { baseUrl: environment.baseUrls[bindings[key] ?? key] }]));
    const catalogs = new Map<string, ApiCatalog | null>();
    for (const key of Object.keys(servers)) catalogs.set(key, await this.getCatalog({ ...scope, serverId: bindings[key] ?? key }));
    const runKey = `${scope.projectId}:${scope.environmentId}`;
    this.assertAvailable(scope.projectId);
    if (this.projectIsActive(scope.projectId)) throw new ApiBusyError("RUN_BUSY", "이 프로젝트에서 이미 실행 중입니다");
    const controller = new AbortController();
    options.signal?.throwIfAborted();
    const abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    this.active.set(runKey, controller);
    // Results carry raw values; the renderer's "민감값 숨기기" toggle decides visibility.
    const details = new Map<string, { request?: ApiRequestTrace; response?: { headers: Record<string, string>; body: Json } }>();
    let variables: Record<string, Json> = {};
    const team = this.teamStore();
    const startedAt = new Date().toISOString();
    const runId = options.runId ?? randomUUID();
    try {
      const result = await this.runner.run(scenario, {
        projectId: scope.projectId, environment: scope.environmentId, inputs, servers, cookies: this.cookieJar(scope.projectId), signal: controller.signal, runId,
        requestInput: async request => options.requestInput?.(request),
        resolveOperation: (server, api) => {
          const matches = catalogs.get(server)?.operations.filter(operation => "operationId" in api ? operation.operationId === api.operationId : operation.method === api.method && operation.path === api.path) ?? [];
          if (matches.length !== 1) throw new Error("API 명세가 변경되었습니다");
          return matches[0];
        },
        onRequest: (request, id) => {
          const detail = details.get(id) ?? {};
          detail.request = request;
          details.set(id, detail);
        },
        onResponse: (response, id) => {
          const detail = details.get(id) ?? {};
          detail.response = response;
          details.set(id, detail);
        },
        onVariables: value => { variables = value; },
      });
      let historyWarning: string | undefined;
      if (team) {
        try {
          if (this.teamStore() !== team) throw new Error("로그인 세션이 변경되었습니다.");
          await team.saveDashboardRun({ id: randomUUID(), environmentId: scope.environmentId, scenarioId: scenario.id, name: scenario.name, status: result.status, startedAt, endedAt: new Date().toISOString() });
        } catch { historyWarning = "실행은 완료됐지만 대시보드 기록을 저장하지 못했습니다."; }
      }
      return { status: result.status, variables, ...(historyWarning ? { historyWarning } : {}), steps: result.steps.map(step => {
        const detail = details.get(step.id);
        return {
          ...step,
          ...(detail?.request ? { request: detail.request } : {}),
          ...(detail?.response ? {
            headers: detail.response.headers,
            body: detail.response.body,
          } : {}),
        };
      }) };
    } finally { options.signal?.removeEventListener("abort", abort); this.active.delete(runKey); }
  }
  cancel(input: ApiScope) {
    const s = scopeSchema.parse(input);
    this.active.get(`${s.projectId}:${s.environmentId}`)?.abort();
  }
  async execute(input: ApiScope, key: string, request: unknown): Promise<ApiResponse> {
    const { scope, baseUrl, server, environment } = await this.scope(input);
    if (!baseUrl) throw new Error(unsetAddress(server.name, environment.name));
    // Scope is already validated; do not read and validate projects.json twice per request.
    const catalog = await this.readCatalog(scope);
    const operation = catalog?.operations.find(o => o.key === key);
    if (!operation) throw new Error("명세에서 API를 다시 선택하세요");
    if (operation.warnings.length) throw new Error(operation.warnings.join("\n"));
    const scenario = scenarioSchema.parse({ version: 1, id: "single", name: operation.summary, steps: [{ id: "request", name: operation.summary, server: scope.serverId, api: operation.operationId ? { operationId: operation.operationId } : { method: operation.method, path: operation.path }, request }] });
    const req = scenario.steps[0].request;
    // Remember what was typed before any check below can fail; never let storage break the request.
    // Secrets are kept only for a team that shares them (read now: a teammate may have just turned it off).
    const keepSecrets = await this.teamStore()?.sharesSecrets().catch(() => false) ?? false;
    const remembered = docInputFromRequest(req, { keepSecrets });
    await this.setDocInput(scope.projectId, `${scope.serverId} ${key}`, remembered).catch(() => undefined);
    const auth = this.requestAuth.get(this.authKey(scope));
    if (auth) {
      if (auth.baseUrl !== baseUrl) throw new Error("서버 주소가 변경되었습니다. API 인증 설정을 다시 연결하거나 해제하세요");
      if (Object.entries(req.headers ?? {}).some(([name, value]) => name.toLowerCase() === "authorization" && value !== "")) throw new Error("개별 Authorization 헤더와 공통 인증이 중복됩니다. 하나를 해제하세요");
      req.headers = { ...Object.fromEntries(Object.entries(req.headers ?? {}).filter(([name]) => name.toLowerCase() !== "authorization")), Authorization: `Bearer ${this.authToken(scope, auth.variable)}` };
    }
    for (const p of operation.parameters.filter(p => p.required && p.location !== "cookie")) {
      const values = p.location === "path" ? req.pathParams : p.location === "query" ? req.query : req.headers;
      const found = Object.entries(values ?? {}).find(([k]) => p.location === "header" ? k.toLowerCase() === p.name.toLowerCase() : k === p.name)?.[1];
      if (found === undefined || found === "") throw new Error(`필수 입력: ${p.name}`);
    }
    const requiredCookies = operation.parameters.filter(p => p.required && p.location === "cookie");
    if (requiredCookies.length) {
      const pathParams = resolve(req.pathParams ?? {}, { inputs: {}, vars: scenario.vars, globals: this.runner.globals.snapshot(scope.projectId) }) as Record<string, Json>;
      const url = resolveRequestUrl(baseUrl, operation.path, pathParams);
      const cookies = { ...this.cookieJar(scope.projectId).forUrl(url), ...req.cookies };
      for (const p of requiredCookies) {
        const found = Object.hasOwn(cookies, p.name) ? cookies[p.name] : undefined;
        if (found === undefined || found === "") throw new Error(`필수 입력: ${p.name}`);
      }
    }
    if (operation.bodyRequired && req.body === undefined) throw new Error("요청 본문이 필요합니다");
    this.assertAvailable(scope.projectId);
    const runKey = `${scope.projectId}:${scope.environmentId}`;
    if (this.projectIsActive(scope.projectId)) throw new Error("이 프로젝트에서 이미 요청을 실행 중입니다");
    const controller = new AbortController();
    this.active.set(runKey, controller);
    let detail: { request?: ApiRequestTrace; response?: { headers: Record<string, string>; body: Json } } | undefined;
    try {
      const result = await this.runner.run(scenario, { projectId: scope.projectId, environment: scope.environmentId, cookies: this.cookieJar(scope.projectId), servers: { [scope.serverId]: { baseUrl } }, signal: controller.signal, resolveOperation: () => operation, onRequest: request => {
        detail = { ...(detail ?? {}), request };
      }, onResponse: response => {
        detail = { ...(detail ?? {}), response };
      } });
      const step = result.steps[0];
      return { status: step.status, httpStatus: step.httpStatus, durationMs: step.durationMs, error: step.error, ...(detail?.request ? { request: detail.request } : {}), ...(detail?.response ? detail.response : {}) };
    } finally { this.active.delete(runKey); }
  }
}

/** A team project may leave a server·environment address unset ("미설정"); calls there say so. */
const unsetAddress = (server: string, environment: string) => `${environment} 환경에 ${server} 서버 주소가 설정되지 않았습니다(미설정). 프로젝트 설정에서 주소를 입력하세요`;

/** Team project as typed in the form; the first problem in words instead of a schema dump. */
function parseTeamProject(input: unknown): ApiProject {
  const parsed = teamProjectSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "프로젝트 설정을 확인하세요");
  return parsed.data;
}

/** The top-level `name:` of a scenario document, readable even when the rest does not parse. */
function aiScenarioName(yaml: string): string | undefined {
  const value = /^name:[ \t]*(.+?)[ \t]*$/m.exec(yaml)?.[1];
  return value?.replace(/^(['"])(.*)\1$/, "$2").trim() || undefined;
}
