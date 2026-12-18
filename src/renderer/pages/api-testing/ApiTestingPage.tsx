import { useEffect, useRef, useState } from "react";
import type { ApiCatalog, ApiMcpStatus, ApiSpecImpact, ApiProject, ApiSpecSync, ApiStorageInfo, ApiTestingBridge, SavedApiScenario } from "../../../app/api-testing/shared/workspace";
import { ApiDocumentation } from "./ui/ApiDocumentation";
import { LoadingSpinner } from "../../shared/ui/LoadingSpinner";
import { Icon } from "../../shared/ui/Icon";
import { PageHeader } from "../../shared/ui/PageLayout";
import { GlobalVariableMenu } from "../../features/api-testing/configure-globals";
import { ApiTestingProviders } from "./ui/ApiTestingProviders";
import { ScenarioPanel, type ScenarioSelections } from "./ui/ScenarioPanel";
import { ScenarioEditorPanel } from "./ui/ScenarioEditorPanel";
import { EnvironmentMenu } from "../../widgets/EnvironmentMenu";
import { AiAuthorPanel, showAiChat } from "../../features/api-testing/author-scenarios";
import { SpecSourcePanel, SpecRefreshControl, isProductionEnvironment, specRefreshNeedsSettings } from "../../features/api-testing/configure-spec";
import "./ui/api-testing.css";
import type { OnRunAction } from "../../shared/model/run-action";
import { readWorkspaceUrl, workspaceUrl, type ApiTab } from "./lib/workspace-url";
import { readWorkspacePreference, resolveWorkspacePreference, writeWorkspacePreference } from "./lib/workspace-preferences";

import { Button } from "../../shared/ui/Button";
const emptyApiCatalogs: Record<string, ApiCatalog | null> = {};
/**
 * API testing works on the signed-in team project (one project, several backend servers). Its servers,
 * environments and addresses are edited in 전체 설정 → 엔드포인트 × 환경; scenarios and suites are in the team DB.
 */
export function ApiTestingPage({ selections, onDirtyChange, onRunAction, onOpenSettings, bridge = window.electronAPI?.apiTesting }: { selections?: ScenarioSelections; onDirtyChange?: (dirty: boolean) => void; onRunAction: OnRunAction; onOpenSettings?: () => void; bridge?: ApiTestingBridge }) {
  const [projects, setProjects] = useState<ApiProject[]>([]);
  // null until read: "team" signed in, "signed-out" needs a sign-in, "file" only without Supabase (tests, development).
  const [storage, setStorage] = useState<ApiStorageInfo | null>(null);
  const team = storage?.mode === "team";
  const [runSaved, setRunSaved] = useState<SavedApiScenario | null>(null);
  // Opened (not run) when the scenarios tab mounts, e.g. the first scenario the AI helper saved.
  const [openSaved, setOpenSaved] = useState<SavedApiScenario | null>(null);
  const executeSaved = (item: SavedApiScenario) => {
    setRunSaved(item);
    setScenarioDirty(false);
    setScenarioComposerOpen(false);
    setBusy(false);
    setError("");
    setTab("scenarios");
  };
  const [projectId, setProjectId] = useState("");
  const [serverId, setServerId] = useState("");
  const [environmentId, setEnvironmentId] = useState("");
  const [mcpStatus, setMcpStatus] = useState<ApiMcpStatus>({ enabled: false });
  const [catalog, setCatalog] = useState<ApiCatalog | null>(null);
  const [serverCatalogState, setServerCatalogState] = useState<{ projectId: string; environmentId: string; catalogs: Record<string, ApiCatalog | null> } | null>(null);
  const [specRevision, setSpecRevision] = useState(0);
  const [specSettingsRequest, setSpecSettingsRequest] = useState(0);
  const [refreshingSpec, setRefreshingSpec] = useState(false);
  const [sync, setSync] = useState<ApiSpecSync | null>(null);
  // Saved scenarios whose steps no longer find their API in the current environment's specs.
  const [specImpact, setSpecImpact] = useState<ApiSpecImpact>({ missing: [], renamed: [] });
  const [remember, setRemember] = useState(false);
  const [url, setUrl] = useState("");
  const [authKind, setAuthKind] = useState("none");
  const [docsUsername, setDocsUsername] = useState("");
  const [docsPassword, setDocsPassword] = useState("");
  useEffect(() => { setAuthKind("none"); setDocsUsername(""); setDocsPassword(""); setSpecError(""); setSpecSettingsRequest(0); }, [projectId, serverId, environmentId]);
  // MCP may already be on (restored at app start, or a login change closed it): read it on open and after sign-in changes.
  useEffect(() => {
    if (!bridge?.getMcpStatus) return;
    let live = true;
    const read = () => void bridge.getMcpStatus().then(status => { if (live) setMcpStatus(status); }).catch(() => {});
    read();
    const unsubscribe = window.electronAPI?.auth?.onSessionChange?.(() => setTimeout(read, 500));
    return () => { live = false; unsubscribe?.(); };
  }, [bridge]);
  // MCP follows the environment picked here; runs the AI pinned to the previous one are refused by the app.
  useEffect(() => {
    if (!bridge || !mcpStatus.enabled || mcpStatus.projectId !== projectId || !environmentId || mcpStatus.environmentId === environmentId) return;
    let live = true;
    void bridge.startMcp({ projectId, environmentId, permission: mcpStatus.permission }).then(status => { if (live) setMcpStatus(status); }).catch(() => {
      void bridge.getMcpStatus().then(status => { if (live) setMcpStatus(status); });
    });
    return () => { live = false; };
  }, [bridge, projectId, environmentId, mcpStatus.enabled && mcpStatus.projectId, mcpStatus.enabled && mcpStatus.environmentId]);
  const [error, setError] = useState("");
  // Spec import failures show inside the spec panel, next to the URL and account they are about.
  const [specError, setSpecError] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scenarioComposerOpen, setScenarioComposerOpen] = useState(false);
  const [scenarioDirty, setScenarioDirty] = useState(false);
  useEffect(() => {
    onDirtyChange?.(scenarioDirty);
    return () => onDirtyChange?.(false);
  }, [scenarioDirty, onDirtyChange]);
  const scenarioDirtyRef = useRef(false);
  const allowNextUnloadRef = useRef(false);
  const [refreshConfirmOpen, setRefreshConfirmOpen] = useState(false);
  scenarioDirtyRef.current = scenarioDirty;
  const [tab, setTab] = useState<ApiTab>(() => readWorkspaceUrl(window.location.href).tab);
  // The composer's toolbar takes the header row where the tabs and environment usually are.
  const [composeToolbarSlot, setComposeToolbarSlot] = useState<HTMLDivElement | null>(null);
  const [scenarioCreateRequest, setScenarioCreateRequest] = useState(0);
  const [scenarioRefreshRequest, setScenarioRefreshRequest] = useState(0);
  const [refreshingScenarios, setRefreshingScenarios] = useState(false);
  const [scenarioEditorScenarioId, setScenarioEditorScenarioId] = useState(() => readWorkspaceUrl(window.location.href).scenarioId || null);
  useEffect(() => {
    // Keep one handler mounted for the lifetime of the page. Some embedded
    // browsers miss the short window between the editor becoming dirty and a
    // reload, and some only honor a non-empty returnValue.
    const prevent = (event: BeforeUnloadEvent) => {
      if (!scenarioDirtyRef.current || allowNextUnloadRef.current) return;
      event.preventDefault();
      event.returnValue = "저장하지 않은 시나리오 변경사항이 있습니다.";
    };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, []);
  useEffect(() => {
    // Ctrl/Cmd+R and F5 can be cancelled before the embedded browser starts
    // navigation. The native beforeunload dialog remains the fallback for
    // toolbar reloads and closing the window.
    const preventRefresh = (event: KeyboardEvent) => {
      const refreshShortcut = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "r";
      if (!scenarioDirtyRef.current || (!refreshShortcut && event.key !== "F5")) return;
      event.preventDefault();
      event.stopPropagation();
      setRefreshConfirmOpen(true);
    };
    window.addEventListener("keydown", preventRefresh, true);
    return () => window.removeEventListener("keydown", preventRefresh, true);
  }, []);
  const changeTab = (next: ApiTab, targetScenarioId = next === "scenario-editor" ? scenarioEditorScenarioId ?? "" : "", clearHash = false) => {
    if (next === tab) return;
    if (busy || scenarioComposerOpen || refreshingSpec) {
      setError(scenarioComposerOpen ? "시나리오 작성 중에는 탭을 이동할 수 없습니다. 먼저 저장하거나 작성 화면을 닫으세요." : "작성 또는 실행 중에는 탭을 이동할 수 없습니다. 먼저 저장하거나 작업을 닫으세요.");
      return;
    }
    history.pushState(history.state, "", workspaceUrl(window.location.href, { tab: next, projectId, serverId, environmentId, scenarioId: targetScenarioId }, clearHash));
    setTab(next);
  };
  // From an empty composer to the spec import: a draft with edits stays (asking would lose it).
  const openSpecs = () => {
    if (scenarioDirty) { setError("저장하지 않은 변경사항이 있습니다. 저장하거나 ← 목록에서 변경사항을 버린 뒤 API 문서로 이동하세요."); return; }
    setScenarioComposerOpen(false); setScenarioEditorScenarioId(null); setScenarioCreateRequest(0); setError(""); setTab("api");
  };
  const backToScenarios = () => { setScenarioDirty(false); setScenarioComposerOpen(false); setScenarioEditorScenarioId(null); setScenarioCreateRequest(0); setError(""); setTab("scenarios"); };
  const openScenarioEditor = (scenarioId?: string) => {
    const target = scenarioId ?? "";
    setScenarioEditorScenarioId(target || null);
    if (!target) setScenarioCreateRequest(request => request + 1);
    changeTab("scenario-editor", target, !target);
  };
  useEffect(() => {
    if (!projectId) return;
    history.replaceState(history.state, "", workspaceUrl(window.location.href, { tab, projectId, serverId, environmentId, scenarioId: tab === "scenario-editor" ? scenarioEditorScenarioId ?? "" : "" }));
  }, [tab, projectId, serverId, environmentId, scenarioEditorScenarioId]);
  useEffect(() => {
    const restore = () => {
      if (busy || scenarioComposerOpen || refreshingSpec) {
        history.replaceState(history.state, "", workspaceUrl(window.location.href, { tab, projectId, serverId, environmentId, scenarioId: tab === "scenario-editor" ? scenarioEditorScenarioId ?? "" : "" }));
        setError(scenarioComposerOpen ? "시나리오 작성 중에는 탭을 이동할 수 없습니다. 먼저 저장하거나 작성 화면을 닫으세요." : "작성 또는 실행 중에는 탭을 이동할 수 없습니다. 먼저 저장하거나 작업을 닫으세요.");
        return;
      }
      const target = readWorkspaceUrl(window.location.href);
      const selected = projects.find(p => p.id === target.projectId) ?? projects[0];
      setTab(target.tab);
      setScenarioEditorScenarioId(target.scenarioId || null);
      if (selected) {
        const preference = resolveWorkspacePreference(selected, target, readWorkspacePreference(selected.id), mcpStatus);
        setProjectId(selected.id);
        setServerId(preference.serverId);
        setEnvironmentId(preference.environmentId);
        writeWorkspacePreference(selected.id, preference);
      }
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [busy, scenarioComposerOpen, projects, tab, projectId, serverId, environmentId, scenarioEditorScenarioId, mcpStatus]);
  const project = projects.find(p => p.id === projectId);
  const scope = { projectId, serverId, environmentId };
  // A team project may have no API server or environment yet.
  const loadProjects = (live: () => boolean) => bridge.getStorage().then(async info => {
    if (!live()) return;
    setStorage(info);
    // Signed out there is nothing to list: the page asks for a sign-in.
    const [items, savedMcpStatus] = await Promise.all([
      info.mode === "signed-out" ? Promise.resolve([] as ApiProject[]) : bridge.listProjects(),
      bridge.getMcpStatus?.().catch(() => ({ enabled: false } as ApiMcpStatus)) ?? Promise.resolve({ enabled: false } as ApiMcpStatus),
    ]);
    if (!live()) return;
    setProjects(items);
    setMcpStatus(savedMcpStatus);
    const target = readWorkspaceUrl(window.location.href);
    const selected = items.find(p => p.id === target.projectId) ?? items[0];
    if (selected) {
      const preference = resolveWorkspacePreference(selected, target, readWorkspacePreference(selected.id), savedMcpStatus);
      setProjectId(selected.id);
      setServerId(preference.serverId);
      setEnvironmentId(preference.environmentId);
      writeWorkspacePreference(selected.id, preference);
      setUrl("");
      setScenarioEditorScenarioId(target.scenarioId || null);
    } else { setProjectId(""); setServerId(""); setEnvironmentId(""); }
  }).catch(error => {
    // Team storage says why (offline, signed out…).
    const reason = (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
    if (live()) setError(`프로젝트를 읽지 못했습니다.${reason && !reason.startsWith("[") ? ` ${reason}` : ""}`);
  });
  useEffect(() => {
    let live = true;
    if (bridge) void loadProjects(() => live);
    // Another sign-in (e.g. a project change) brings another team project: read everything again.
    const unsubscribe = bridge && window.electronAPI?.auth?.onSessionChange?.(() => { setError(""); void loadProjects(() => live); });
    return () => { live = false; unsubscribe?.(); };
  }, []);
  useEffect(() => {
    let live = true;
    setCatalog(null); setSync(null); setRemember(false); setError("");
    if (projectId && serverId && environmentId && bridge) {
      setLoading(true);
      void Promise.all([bridge.getCatalog(scope), bridge.getSpecSync(scope)]).then(([value, saved]) => { if (live) { setCatalog(value); setSync(saved); setUrl(saved.url ?? ""); setDocsUsername(saved.username ?? ""); setAuthKind(saved.username ? "basic" : "none"); setRemember(saved.hasSavedAccount); } }).catch(() => { if (live) setError("저장된 명세를 읽지 못했습니다."); }).finally(() => { if (live) setLoading(false); });
    }
    return () => { live = false; };
  }, [projectId, serverId, environmentId]);
  // The AI tab needs at least one spec in this environment (any server): without one the AI has no APIs.
  // Rechecked when the shown spec changes (import, refresh, delete).
  const [aiHasSpec, setAiHasSpec] = useState(true);
  useEffect(() => {
    let live = true;
    if (!project || !environmentId || !bridge) return;
    void Promise.all(project.servers.map(server => bridge.getCatalog({ projectId: project.id, environmentId, serverId: server.id }).catch(() => null)))
      .then(catalogs => {
        if (!live) return;
        const byServer = Object.fromEntries(project.servers.map((server, index) => [server.id, catalogs[index]]));
        setServerCatalogState({ projectId: project.id, environmentId, catalogs: byServer });
        setAiHasSpec(catalogs.some(item => Boolean(item?.operations.length)));
      });
    return () => { live = false; };
  }, [bridge, project, environmentId, specRevision]);
  // Checked only on the API tab, after a spec (re)load, or on request — never blocks the sync itself.
  const [missingCheck, setMissingCheck] = useState(0);
  const [checkingMissing, setCheckingMissing] = useState(false);
  useEffect(() => {
    let live = true;
    if (tab !== "api" || !bridge || !projectId || !environmentId || !catalog) { setSpecImpact({ missing: [], renamed: [] }); return; }
    setCheckingMissing(true);
    void bridge.checkScenarioSpecs({ projectId, environmentId })
      .then(found => { if (live) setSpecImpact(found); })
      .catch(() => { if (live) setSpecImpact({ missing: [], renamed: [] }); })
      .finally(() => { if (live) setCheckingMissing(false); });
    return () => { live = false; };
  }, [tab, projectId, environmentId, catalog?.importedAt, missingCheck]);
  const importSpec = async (kind: "file" | "url", targetUrl = url): Promise<boolean> => {
    setLoading(true); setError(""); setSpecError("");
    try {
      if (targetUrl !== url) setUrl(targetUrl);
      const useSavedAuth = authKind === "basic" && remember && sync?.hasSavedAccount && sync.url === targetUrl && sync.username === docsUsername && !docsPassword;
      const next = await bridge.importSpec(scope, kind === "file" ? { kind } : { kind, url: targetUrl, ...(authKind === "basic" ? useSavedAuth ? { useSavedAuth: true } : { remember, auth: { kind: "basic" as const, username: docsUsername, password: docsPassword } } : {}) });
      if (next) {
        setCatalog(next); setSpecSettingsRequest(0); setSpecRevision(value => value + 1);
        return true;
      }
      return false;
    } catch (e) { setSpecError((e as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "")); return false; }
    finally { try { setSync(await bridge.getSpecSync(scope)); } catch { /* Keep the original import error visible. */ } setLoading(false); setDocsPassword(""); }
  };
  const refreshSpec = async () => {
    if (!catalog || specRefreshNeedsSettings(sync, authKind)) {
      changeTab("api");
      setSpecSettingsRequest(value => value + 1);
      return;
    }
    setLoading(true); setRefreshingSpec(true); setSpecError("");
    try {
      const next = await bridge.importSpec(scope, { kind: "url", url: sync!.url!, ...(sync!.username ? { useSavedAuth: true } : {}) });
      if (next) { setCatalog(next); setSpecRevision(value => value + 1); }
    } catch (cause) { setSpecError((cause as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "")); }
    finally {
      try { setSync(await bridge.getSpecSync(scope)); } catch { /* Preserve the refresh failure. */ }
      setLoading(false); setRefreshingSpec(false);
    }
  };
  if (!bridge) return <section className="api-testing-page api-swagger-shell api-layout"><PageHeader icon="data_object" title="API 테스트" /><p className="api-page-message">프로젝트 저장과 실제 API 호출은 Checkly 데스크톱 앱에서 사용할 수 있습니다.</p></section>;
  const locked = busy || scenarioComposerOpen || refreshingSpec;
  const environmentPicker = project && <EnvironmentMenu project={project} environmentId={environmentId} serverId={serverId} label={tab === "scenario-editor" ? "시나리오 전체 호출 환경" : "API 환경"} title={tab === "scenario-editor" ? "이 시나리오의 전체 API 호출 환경" : undefined} disabled={busy || loading} onSelect={id => { if (id !== environmentId) { setEnvironmentId(id); writeWorkspacePreference(projectId, { serverId, environmentId: id }); setUrl(""); } }} />;
  const valueActions = <div className="api-context-value-actions"><GlobalVariableMenu projectId={projectId} bridge={bridge} disabled={busy} /></div>;
  // One project: its name only ("팀" when it is the signed-in team project).
  const projectPicker = project && <div className="api-actions api-project-picker">
    <span className="api-team-project" title={team ? "로그인한 팀 프로젝트 · 시나리오·스위트·서버 설정을 팀원과 같이 씁니다" : undefined}>{team && <span className="api-team-project-kind">팀</span>}<strong>{project.name}</strong></span>
  </div>;
  // A team project can lack an API server or environment until someone sets them up.
  const ready = Boolean(project?.servers.length && project.environments.length);
  const serverCatalogs = serverCatalogState?.projectId === projectId && serverCatalogState.environmentId === environmentId
    ? serverCatalogState.catalogs
    : emptyApiCatalogs;
  const server = project?.servers.find(item => item.id === serverId);
  const environment = project?.environments.find(item => item.id === environmentId);
  // Tabs and the server/environment context, in the header once a project is ready.
  const workbar = project && ready ? {
    tabs: <div className="api-tabs" role="tablist" aria-label="API 작업 영역">
      <Button role="tab" aria-selected={tab === "scenarios" || tab === "scenario-editor"} aria-busy={refreshingScenarios || undefined} disabled={busy || refreshingSpec} title={tab === "scenarios" ? refreshingScenarios ? "시나리오·스위트 목록을 불러오는 중입니다" : "다시 누르면 시나리오·스위트 목록을 새로 불러옵니다" : undefined} onClick={() => {
        if (tab !== "scenario-editor") {
          if (tab === "scenarios") { setRefreshingScenarios(true); setScenarioRefreshRequest(request => request + 1); return; }
          changeTab("scenarios"); return;
        }
        if (scenarioDirty) setError("저장하지 않은 변경사항이 있습니다. 저장하거나 ← 목록에서 변경사항을 버리고 닫으세요.");
        else backToScenarios();
      }}>시나리오{refreshingScenarios && <><Icon name="refresh" size={14} className="api-tab-refresh-spinner" /><span className="api-tab-refresh-status">조회 중</span></>}</Button>
      <Button role="tab" aria-selected={tab === "api"} disabled={locked} onClick={() => changeTab("api")}>API 문서{catalog ? <small className="api-tab-count" title={`API ${catalog.operations.length}개`}>{catalog.operations.length}</small> : null}</Button>
      <Button role="tab" aria-selected={tab === "ai"} disabled={locked || (!aiHasSpec && tab !== "ai")} title={aiHasSpec ? undefined : "이 환경에 가져온 API 명세가 없습니다. API 문서에서 명세를 먼저 가져오세요"} onClick={() => changeTab("ai")}>AI 작성 도우미</Button>
    </div>,
    // Server selects the spec only; environment also selects where all scenario steps run.
    context: <div className="api-workspace-context" role="region" aria-label="API 서버·환경 및 문서">
      <label className="api-workspace-selector"><span>서버</span><span className="api-select-chip" title="명세 조회·갱신 대상 서버입니다. 시나리오는 각 단계에 지정한 서버를 사용합니다."><select aria-label="API 서버" value={serverId} disabled={locked || loading} onChange={event => { const next = event.target.value; setServerId(next); writeWorkspacePreference(projectId, { serverId: next, environmentId }); setUrl(""); }}>{project.servers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select><Icon name="expand_more" size={16} /></span></label>
      <div className={`api-workspace-selector${isProductionEnvironment(environment?.name ?? "") ? " is-production" : ""}`}><span>환경</span>{environmentPicker}</div>
      <SpecRefreshControl catalog={catalog} sync={sync} loading={loading} refreshing={refreshingSpec} error={specError} disabled={locked} scopeLabel={`${server?.name ?? ""} / ${environment?.name ?? ""}`} onRefresh={() => void refreshSpec()} />
      {valueActions}
    </div>,
  } : null;
  return <ApiTestingProviders key={projectId} projectId={projectId} bridge={bridge}><section className="api-testing-page api-swagger-shell api-layout">
    {/* One header row, like the other workspaces: which project, what to do in it (tabs, or the composer's toolbar), and where to call. */}
    <PageHeader icon="data_object" title="API 테스트" className="api-page-head">
      {projectPicker}
      {mcpStatus.enabled && mcpStatus.projectId === projectId && <span className="api-mcp-chip" role="status" title="AI 작성 도우미 → MCP로 연결에서 끌 수 있습니다"><i className="api-mcp-dot" aria-hidden="true" />MCP · {project?.environments.find(item => item.id === mcpStatus.environmentId)?.name}</span>}
      {workbar && <>
        <span className="api-head-divider" aria-hidden="true" />
        {tab === "scenario-editor" ? <div ref={setComposeToolbarSlot} className="api-head-compose" /> : <>
          {workbar.tabs}
          {workbar.context}
        </>}
      </>}
    </PageHeader>
    {error && <p className="api-warning" role="alert">{error}</p>}
    {storage?.mode === "signed-out" ? <div className="api-empty"><h2>로그인이 필요합니다</h2><p>API 테스트는 팀 프로젝트에 저장됩니다. 프로젝트에 로그인해 주세요.</p></div> : <>
      {!project ? storage && <div className="api-empty"><h2>팀 프로젝트를 불러오지 못했습니다</h2><p>네트워크·로그인 상태를 확인한 뒤 다시 시도하세요.</p><div className="api-actions"><Button variant="primary" onClick={() => { setError(""); void loadProjects(() => true); }}>다시 불러오기</Button></div></div> : !ready ? <div className="api-empty">
        <h2>API 서버·환경을 설정하세요</h2>
        <p>{project.servers.length ? "환경이 아직 없습니다." : "API 서버(백엔드)가 아직 없습니다."} 전체 설정의 엔드포인트 × 환경에서 API 엔드포인트와 환경별 주소를 정하면 API 명세를 가져와 테스트할 수 있습니다. 설정은 팀원 모두가 같이 씁니다.</p>
        {onOpenSettings && <div className="api-actions"><Button variant="primary" onClick={onOpenSettings}>전체 설정 열기</Button></div>}
      </div> : <>
        {/* Only this area scrolls; the header row above stays in place. */}
        <div className="api-page-body">
        {tab === "ai" && <AiAuthorPanel key={`${projectId}:${environmentId}`} project={project} scope={{ projectId, environmentId }} specRevision={specRevision} bridge={bridge} onBusy={setBusy} mcp={{ status: mcpStatus, onStatus: setMcpStatus }} onOpenSpecs={() => changeTab("api")} onSaved={first => { setBusy(false); setOpenSaved(first ?? null); setTab("scenarios"); }} />}
        {tab === "scenarios" && <ScenarioPanel selections={selections} key={`${projectId}:${environmentId}`} refreshRequest={scenarioRefreshRequest} onRefreshComplete={() => setRefreshingScenarios(false)} specRevision={specRevision} catalogsByServer={serverCatalogs} project={project} scope={scope} bridge={bridge} onBusy={setBusy} onRunAction={onRunAction} runSaved={runSaved} onRunSavedConsumed={() => setRunSaved(null)} openSaved={openSaved} onOpenSavedConsumed={() => setOpenSaved(null)} onOpenAi={() => changeTab("ai")} onAiAskSent={target => { showAiChat(projectId, target); changeTab("ai"); }} onCreateScenario={() => openScenarioEditor()} onEditScenario={item => openScenarioEditor(item.id)} />}
        {tab === "scenario-editor" && <ScenarioEditorPanel key={`${projectId}:${serverId}`} project={project} scope={scope} bridge={bridge} onBusy={setBusy} onRunAction={onRunAction} onBackToScenarios={backToScenarios} onOpenSpecs={openSpecs} onExecuteSaved={executeSaved} startCreateRequest={scenarioCreateRequest} editScenarioId={scenarioEditorScenarioId} onCreateConsumed={() => setScenarioCreateRequest(0)} onComposerOpenChange={setScenarioComposerOpen} onUnsavedChange={setScenarioDirty} onCreateScenario={() => openScenarioEditor()} onEditScenario={item => openScenarioEditor(item.id)} composeContext={<div className="api-compose-context">{workbar?.context}</div>} composeToolbarSlot={composeToolbarSlot} />}
        {tab === "api" && <>
        {environment && server && !environment.baseUrls[serverId] && <p className="api-warning" role="status">{environment.name} 환경에 {server.name} 서버 주소가 설정되지 않았습니다(미설정). 명세는 볼 수 있지만, API를 호출하려면 전체 설정의 엔드포인트 × 환경에서 주소를 입력하세요.</p>}
        {(catalog || sync || !loading) && <SpecSourcePanel openRequest={specSettingsRequest} onOpenRequestConsumed={() => setSpecSettingsRequest(0)} key={`${projectId}:${serverId}:${environmentId}:${catalog ? "loaded" : "empty"}`} shared={team}
          scopeLabel={`${project.servers.find(s => s.id === serverId)?.name ?? ""} · ${project.environments.find(e => e.id === environmentId)?.name ?? ""}`}
          catalog={catalog} sync={sync} disabled={busy || loading} missingApis={specImpact.missing} renamedTitles={specImpact.renamed} checkingMissing={checkingMissing} onRecheckMissing={() => setMissingCheck(count => count + 1)} onOpenScenario={openScenarioEditor}
          onApplyRenames={async () => {
            const { updated, skipped } = await bridge.applyTitleRenames({ projectId, environmentId });
            setMissingCheck(count => count + 1);
            return skipped.length ? `시나리오 ${updated.length}개의 단계 이름을 바꿨습니다. ${skipped.join(", ")}은(는) 그사이 다른 곳에서 수정되어 건너뛰었습니다. 다시 시도하세요.` : `시나리오 ${updated.length}개의 단계 이름을 새 제목으로 바꿨습니다.`;
          }}
          onKeepTitles={async scenarioId => { await bridge.keepTitles({ projectId, environmentId }, scenarioId); setMissingCheck(count => count + 1); }}
          url={url} onUrlChange={setUrl}
          authKind={authKind} onAuthKindChange={kind => { setAuthKind(kind); setDocsPassword(""); }}
          username={docsUsername} onUsernameChange={setDocsUsername}
          password={docsPassword} onPasswordChange={setDocsPassword}
          remember={remember} onRememberChange={setRemember}
          onImport={importSpec}
          error={specError}
          onDeleteCatalog={async () => {
            setLoading(true);
            try { await bridge.deleteCatalog(scope); setCatalog(null); setSync(null); setSpecRevision(value => value + 1); setUrl(""); setRemember(false); setDocsUsername(""); setDocsPassword(""); setAuthKind("none"); onRunAction(null); }
            finally { setLoading(false); }
          }}
          onDeleteSavedAccount={async () => { setLoading(true); try { await bridge.deleteSpecAccount(scope); setSync(await bridge.getSpecSync(scope)); setRemember(false); setDocsPassword(""); setDocsUsername(""); } catch { setError("저장된 계정을 삭제하지 못했습니다."); } finally { setLoading(false); } }} />}
        {loading && <LoadingSpinner label="명세를 불러오는 중…" />}
        {catalog ? <ApiDocumentation project={project} key={`${projectId}:${serverId}:${environmentId}:${catalog.importedAt}`} catalog={catalog} scope={scope} bridge={bridge} baseUrl={project.environments.find(e => e.id === environmentId)?.baseUrls[serverId] ?? ""} busy={busy} onBusy={setBusy} onRunAction={onRunAction} /> : !loading && <div className="api-empty"><h2>API 명세를 가져오세요</h2><p>선택한 서버·환경에 OpenAPI 3.0 / 3.1 명세를 등록합니다.</p></div>}
        </>}
        </div>
      </>}
    </>}
    {refreshConfirmOpen && <div className="api-confirm-dialog-backdrop">
      <section className="api-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="api-confirm-dialog-title">
        <h2 id="api-confirm-dialog-title">저장하지 않은 변경사항</h2>
        <p>현재 시나리오 수정 내용이 저장되지 않았습니다. 새로고침하면 수정 내용이 사라집니다.</p>
        <div className="api-actions">
          <Button variant="secondary" onClick={() => setRefreshConfirmOpen(false)}>새로고침 취소</Button>
          <Button variant="danger" onClick={() => { allowNextUnloadRef.current = true; setRefreshConfirmOpen(false); window.location.reload(); }}>수정사항 버리고 새로고침</Button>
        </div>
      </section>
    </div>}
  </section></ApiTestingProviders>;
}
