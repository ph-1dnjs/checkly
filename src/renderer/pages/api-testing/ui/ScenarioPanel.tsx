import { runStatusName } from "../../../entities/api-testing";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ResizeHandle, useStoredWidth } from "../../../shared/ui/ResizeHandle";
import type { ApiCatalog, ApiProject, ApiScope, ApiTestingBridge, ApiScenarioInputRequest, ApiScenarioPreview, ApiScenarioResult, SavedApiScenario, SavedApiSuite } from "../../../../app/api-testing/shared/workspace";
import { parseScenario, stringifyScenario, type Json, type Scenario } from "../../../../app/api-testing/shared/scenario";
import { groupMissingGlobals, issueGlobal } from "../../../../app/api-testing/shared/preflight-issues";
import { useRunAction } from "../../../shared/hooks/useRunAction";
import type { OnRunAction } from "../../../shared/model/run-action";
import { ApiDocumentation } from "./ApiDocumentation";
import { DeleteAction } from "../../../entities/api-testing";
import { LoadingSpinner } from "../../../shared/ui/LoadingSpinner";
import { GlobalVariableSetupLink } from "../../../entities/api-testing";
import { useGlobalVariableAccess } from "../../../features/api-testing/configure-globals";
import { AiAskButton, AiAskRequest, type AiAskTarget } from "../../../features/api-testing/author-scenarios";
import { onLastRunWritten, readLastRun, writeLastRun, type ScenarioLastRun } from "../../../entities/api-testing";
import { SuitePanel } from "./SuitePanel";
import { RunInputModal } from "../../../features/api-testing/submit-run-input";
import { globalProducerScenarioItems } from "../../../entities/api-testing";
import { AuthorshipLine, ScenarioSidebarTree } from "../../../entities/api-testing";
import { Icon } from "../../../shared/ui/Icon";
import { renderSuiteReport, reportFilename, scenarioRunReport } from "../../../../app/api-testing/shared/suite-report";
import { completedLabel, operationForStep, ScenarioSteps } from "../../../entities/api-testing";
import { YamlCode } from "../../../entities/api-testing";
import { highlightTerms, parseApiSearch, scenarioSearch, type SearchableScenario } from "../../../entities/api-testing";

import { Button } from "../../../shared/ui/Button";
import { Input } from "../../../shared/ui/Input";
const errorText = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");

/** What the sidebar search reads from a saved scenario or suite (not the id: it's not on screen). */
function sidebarSearchable(item: SavedApiScenario | SavedApiSuite): SearchableScenario {
  const searchable: SearchableScenario = { name: item.name, groupPath: item.groupPath ?? [], apis: [] };
  if (!("source" in item)) return searchable;
  try {
    const scenario = parseScenario(item.source);
    return { ...searchable, description: scenario.description, apis: [...new Set(scenario.steps.map(step => "operationId" in step.api ? step.api.operationId : `${step.api.method.toUpperCase()} ${step.api.path}`))] };
  } catch { return searchable; /* Invalid drafts are still searchable by their saved name and group. */ }
}

/** The scenario's ⋯ menu: secondary actions (AI, copy, delete) kept out of the heading. */
function MoreMenu({ disabled, children }: { disabled?: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  return <div ref={root} className="api-scn-more">
    <Button variant="ghost" iconOnly className="api-scn-icon-button" aria-label="더 보기" aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen(value => !value)}><Icon name="more_horiz" size={18} /></Button>
    {open && <div role="menu" className="api-scn-menu">{children(() => setOpen(false))}</div>}
  </div>;
}

/** One box above the steps for what needs attention: setup, the last failure, drafts. */
function ScenarioNotice({ tone, title, alert = false, children, actions }: { tone: "warn" | "fail" | "info"; title: ReactNode; alert?: boolean; children?: ReactNode; actions?: ReactNode }) {
  return <div role={alert ? "alert" : "status"} className={`api-scn-notice is-${tone}`}>
    <div className="api-scn-notice-title"><Icon name={tone === "fail" ? "error" : tone === "warn" ? "warning" : "info"} size={17} /><strong>{title}</strong></div>
    {children && <ul className="api-scn-notice-items">{children}</ul>}
    {actions && <div className="api-scn-notice-actions">{actions}</div>}
  </div>;
}

const reasonText = (reason: { description?: true; apis: string[] }) =>
  [...(reason.description ? ["설명"] : []), ...(reason.apis.length ? [`API ${reason.apis.slice(0, 2).join(", ")}${reason.apis.length > 2 ? ` 외 ${reason.apis.length - 2}개` : ""}`] : [])].join(" · ");

export type ScenarioPanelProps = {
  selections?: ScenarioSelections;
  project: ApiProject;
  /** Incremented when the selected scenario tab is clicked again. */
  refreshRequest?: number;
  onRefreshComplete?: () => void;
  specRevision?: number;
  /** Shared with the page's AI readiness check to avoid requesting every server's catalog twice. */
  catalogsByServer?: Record<string, ApiCatalog | null>;
  scope: ApiScope;
  bridge: ApiTestingBridge;
  onBusy: (busy: boolean) => void;
  onRunAction: OnRunAction;
  mode?: "run" | "editor";
  startCreateRequest?: number;
  editScenarioId?: string | null;
  onCreateConsumed?: () => void;
  onComposerOpenChange?: (open: boolean) => void;
  onUnsavedChange?: (dirty: boolean) => void;
  onCreateScenario?: () => void;
  /** Opens the AI authoring tab (a shortcut from the empty detail). */
  onOpenAi?: () => void;
  /** AI에게 요청 went to the in-app AI: show the AI tab (that style), where the answer appears. */
  onAiAskSent?: (target: AiAskTarget) => void;
  onEditScenario?: (item: SavedApiScenario) => void;
  onExecuteSaved?: (item: SavedApiScenario) => void;
  runSaved?: SavedApiScenario | null;
  onRunSavedConsumed?: () => void;
  openSaved?: SavedApiScenario | null;
  onOpenSavedConsumed?: () => void;
  onBackToScenarios?: () => void;
  /** Leaves the composer for the API 문서 tab (to import a missing spec). */
  onOpenSpecs?: () => void;
  /** Environment and value controls shown in the composer toolbar, which replaces the page header. */
  composeContext?: ReactNode;
  /** Page header element the composer's toolbar renders into (one header row, like the other workspaces). */
  composeToolbarSlot?: HTMLElement | null;
};

type SidebarSelection = { kind: "suite"; id: string } | { kind: "scenario"; id: string; revision?: string; inputs?: Record<string, string> };
export type ScenarioSelections = Map<string, SidebarSelection>;

export function ScenarioPanel({ selections, project, scope, bridge, onBusy, onRunAction, refreshRequest = 0, onRefreshComplete, specRevision = 0, catalogsByServer, mode = "run", startCreateRequest = 0, editScenarioId, onCreateConsumed, onComposerOpenChange, onUnsavedChange, onCreateScenario, onOpenAi, onAiAskSent, onEditScenario, onExecuteSaved, runSaved, onRunSavedConsumed, openSaved, onOpenSavedConsumed, onBackToScenarios, onOpenSpecs, composeContext, composeToolbarSlot }: ScenarioPanelProps) {
  const editorMode = mode === "editor";
  const globalAccess = useGlobalVariableAccess();
  const checkedGlobalRevision = useRef(globalAccess.revision);
  const [query, setQuery] = useState("");
  const [scenariosExpanded, setScenariosExpanded] = useState(true);
  const [suitesExpanded, setSuitesExpanded] = useState(true);
  const [suiteSelection, setSuiteSelection] = useState<string | null>(null);
  const [suites, setSuites] = useState<SavedApiSuite[]>([]);
  const [saved, setSaved] = useState<SavedApiScenario[]>([]);
  const [savedLoaded, setSavedLoaded] = useState(false);
  // Scenarios with steps whose API is gone from this environment's specs (a dot in the list).
  const [specWarnings, setSpecWarnings] = useState<Map<string, string>>(new Map());
  const [current, setCurrent] = useState<SavedApiScenario | null>(null);
  const [localSelections] = useState<ScenarioSelections>(() => new Map());
  const lastSelections = selections ?? localSelections;
  const selectionKey = JSON.stringify([project.id, scope.environmentId]);
  const pendingSelection = useRef(editorMode || openSaved || runSaved ? undefined : lastSelections.get(selectionKey));
  const selectSuite = (id: string | null) => {
    pendingSelection.current = undefined;
    if (id) lastSelections.set(selectionKey, { kind: "suite", id });
    else if (id === null && current) lastSelections.set(selectionKey, { kind: "scenario", id: current.id });
    else lastSelections.delete(selectionKey);
    setSuiteSelection(id);
  };
  const [source, setSource] = useState("");
  const [scenarioGroupPath, setScenarioGroupPath] = useState<string[]>([]);
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<ApiScenarioPreview | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [result, setResult] = useState<ApiScenarioResult | null>(null);
  // AI에게 요청 modal: from the header, or from the failed-run line (then with the failure); closed for each new run or scenario.
  const [aiAsk, setAiAsk] = useState<{ fromFailure: boolean } | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ stepId: string; request: number } | null>(null);
  const focusStep = (stepId: string) => setFocusRequest(previous => ({ stepId, request: (previous?.request ?? 0) + 1 }));
  const [lastRun, setLastRun] = useState<ScenarioLastRun | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [yamlOpen, setYamlOpen] = useState(false);
  const [yamlCopied, setYamlCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [checkedSource, setCheckedSource] = useState("");
  const [pendingInput, setPendingInput] = useState<ApiScenarioInputRequest | null>(null);
  const [loadedCatalogs, setLoadedCatalogs] = useState<Record<string, ApiCatalog | null>>({});
  const [composer, setComposer] = useState<{ saved?: SavedApiScenario; scenario?: Scenario } | null>(null);
  const [dirty, setDirty] = useState(false);
  const live = useRef(true);
  const activeRunId = useRef<string | null>(null);
  const cancelRun = () => activeRunId.current ? bridge.cancel(scope, activeRunId.current) : undefined;
  const handledRefreshRequest = useRef(refreshRequest);
  const suiteEditingRef = useRef(false);
  const reportSuiteEditing = useCallback((editing: boolean) => { suiteEditingRef.current = editing; }, []);
  const runButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    onComposerOpenChange?.(composer !== null || (editorMode && dirty));
    return () => onComposerOpenChange?.(false);
  }, [composer, dirty, editorMode, onComposerOpenChange]);
  useEffect(() => {
    onUnsavedChange?.(dirty);
    return () => onUnsavedChange?.(false);
  }, [dirty, onUnsavedChange]);
  useEffect(() => {
    live.current = true;
    let active = true;
    void bridge.listScenarios(project.id).then(items => {
      if (!active) return;
      setSaved(items);
      setSavedLoaded(true);
      const selection = pendingSelection.current;
      if (selection?.kind !== "scenario") return;
      pendingSelection.current = undefined;
      const item = items.find(candidate => candidate.id === selection.id);
      if (item) void load(item);
      else lastSelections.delete(selectionKey);
    }).catch(e => { if (active) setError(errorText(e)); });
    void bridge.listSuites(project.id).then(items => {
      if (!active) return;
      setSuites(items);
      const selection = pendingSelection.current;
      if (selection?.kind !== "suite") return;
      pendingSelection.current = undefined;
      if (items.some(item => item.id === selection.id)) setSuiteSelection(selection.id);
      else lastSelections.delete(selectionKey);
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; live.current = false; void cancelRun(); };
  }, []);
  useEffect(() => {
    if (editorMode) return;
    let active = true;
    if (!savedLoaded) return;
    void bridge.checkScenarioSpecs(scenarioScope).then(impact => {
      if (active) setSpecWarnings(new Map(impact.missing.map(item => [item.scenarioId, `명세에 없는 API를 쓰는 단계: ${item.steps.join(", ")}`])));
    }).catch(() => {});
    return () => { active = false; };
  }, [scope.projectId, scope.environmentId, saved, savedLoaded, specRevision]);
  useEffect(() => {
    if (editorMode || catalogsByServer !== undefined) return;
    let active = true;
    void Promise.all(project.servers.map(async server => [server.id, await bridge.getCatalog({ ...scope, serverId: server.id })] as const))
      .then(entries => { if (active) setLoadedCatalogs(Object.fromEntries(entries)); })
      .catch(() => { if (active) setLoadedCatalogs({}); });
    return () => { active = false; };
  }, [bridge, catalogsByServer, editorMode, project.servers, scope.environmentId, scope.projectId, specRevision]);
  useEffect(() => {
    if (!running) {
      setPendingInput(null);
      return;
    }
    let active = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const next = await bridge.getPendingScenarioInput({ projectId: scope.projectId, environmentId: scope.environmentId });
        if (active) setPendingInput(next);
      } catch {
        // 실행 종료와 동시에 브리지가 닫히는 경우에는 결과 오류로 덮어쓰지 않는다.
      } finally {
        if (active) timer = window.setTimeout(() => void poll(), 250);
      }
    };
    void poll();
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [bridge, running, scope.projectId, scope.environmentId]);
  const working = (v: boolean) => { setBusy(v); onBusy(v); };
  const scenarioScope = { projectId: scope.projectId, environmentId: scope.environmentId };
  const check = async (yaml = source, mapping = bindings) => {
    const data = await bridge.previewScenario(scenarioScope, yaml, mapping);
    if (live.current) { setPreview(data); setCheckedSource(yaml); }
    return data;
  };
  const openNewScenario = () => {
    if (!editorMode) {
      onCreateScenario?.();
      return;
    }
    const url = new URL(window.location.href);
    if (url.hash) { url.hash = ""; window.history.replaceState(window.history.state, "", url.href); }
    setCurrent(null); setSource(""); setScenarioGroupPath([]); setDirty(false); setPreview(null); setResult(null); setBindings({}); setInputs({}); setNotice(""); setError("");
    setComposer({});
  };
  useEffect(() => {
    if (!editorMode || !startCreateRequest) return;
    openNewScenario();
    onCreateConsumed?.();
  }, [editorMode, startCreateRequest]);
  useEffect(() => {
    // Reopened editor URL without a scenario (e.g. after a reload): start a new one.
    if (editorMode && !editScenarioId && !startCreateRequest) openNewScenario();
  }, []);
  const openComposer = (item: SavedApiScenario, data: ApiScenarioPreview, mapping = bindings) => {
    const steps = data.scenario.steps.map(step => ({ ...step, server: mapping[step.server] ?? step.server }));
    setComposer({ saved: item, scenario: { ...data.scenario, steps } });
  };
  useEffect(() => {
    if (!specRevision || editorMode || !current) return;
    let active = true;
    void bridge.previewScenario(scenarioScope, source, bindings).then(next => { if (active) setPreview(next); }).catch(cause => { if (active) setError(errorText(cause)); });
    return () => { active = false; };
  }, [specRevision]);
  const load = async (item: SavedApiScenario) => {
    const previousSelection = lastSelections.get(selectionKey);
    const restoredInputs = !editorMode && previousSelection?.kind === "scenario" && previousSelection.id === item.id && previousSelection.revision === item.updatedAt ? previousSelection.inputs ?? {} : {};
    if (!editorMode) {
      pendingSelection.current = undefined;
      lastSelections.set(selectionKey, { kind: "scenario", id: item.id, revision: item.updatedAt, inputs: restoredInputs });
      setSuiteSelection(null);
    }
    setComposer(null); setCurrent(item); setSource(item.source); setScenarioGroupPath(item.groupPath ?? []); setDirty(false); setBindings(item.bindings); setInputs(restoredInputs); setResult(null); setPreview(null); setError(""); setNotice(""); working(true);
    const previous = readLastRun(scope.projectId, scope.environmentId, item.id);
    setFocusRequest(null);
    setLastRun(previous); setResult(previous?.result ?? null);
    try {
      const data = await check(item.source, item.bindings);
      if (editorMode) openComposer(item, data, item.bindings);
    } catch (e) { setError(errorText(e)); } finally { working(false); }
  };
  useEffect(() => {
    if (refreshRequest === handledRefreshRequest.current || editorMode) return;
    handledRefreshRequest.current = refreshRequest;
    let active = true;
    const refresh = async () => {
      const startedAt = Date.now();
      working(true);
      setError("");
      try {
        const [nextScenarios, nextSuites] = await Promise.all([bridge.listScenarios(project.id), bridge.listSuites(project.id)]);
        if (!active || !live.current) return;
        setSaved(nextScenarios);
        let visibleSuites = nextSuites;
        if (suiteEditingRef.current && suiteSelection) {
          // Keep the edited suite's original revision so a concurrent save still conflicts safely.
          const editingSuite = suites.find(item => item.id === suiteSelection);
          if (editingSuite) {
            visibleSuites = nextSuites.filter(item => item.id !== suiteSelection);
            visibleSuites.splice(Math.min(suites.indexOf(editingSuite), visibleSuites.length), 0, editingSuite);
          }
        } else if (suiteSelection && !nextSuites.some(item => item.id === suiteSelection)) {
          selectSuite(null);
        }
        setSuites(visibleSuites);

        if (suiteSelection === null && current) {
          const latest = nextScenarios.find(item => item.id === current.id);
          if (!latest) {
            lastSelections.delete(selectionKey);
            setCurrent(null); setSource(""); setScenarioGroupPath([]); setPreview(null); setResult(null); setLastRun(null); setBindings({}); setInputs({}); setNotice("열어 둔 시나리오가 다른 곳에서 삭제되었습니다.");
            onRunAction(null);
          } else if (latest.source !== current.source || JSON.stringify(latest.bindings) !== JSON.stringify(current.bindings)) {
            await load(latest);
          } else {
            setCurrent(latest);
            setScenarioGroupPath(latest.groupPath ?? []);
          }
        }
      } catch (cause) {
        if (active && live.current) setError(errorText(cause));
      } finally {
        const visibleFor = Date.now() - startedAt;
        if (active && visibleFor < 400) await new Promise(resolve => window.setTimeout(resolve, 400 - visibleFor));
        if (active && live.current) { working(false); onRefreshComplete?.(); }
      }
    };
    void refresh();
    return () => { active = false; };
  }, [refreshRequest]);
  // An external AI may run the open scenario over MCP; show that run like one started here.
  useEffect(() => {
    if (!current) return;
    return onLastRunWritten(scope.projectId, scope.environmentId, current.id, () => {
      const next = readLastRun(scope.projectId, scope.environmentId, current.id);
      if (next?.source === "mcp" && !running && live.current) { setLastRun(next); setResult(next.result); setFocusRequest(null); }
    });
  }, [current?.id, scope.projectId, scope.environmentId, running]);
  const openedEditId = useRef<string | null>(null);
  useEffect(() => {
    // Wait for the first list load; an empty list still means "not found".
    if (!editorMode || !editScenarioId || !savedLoaded) return;
    if (openedEditId.current === editScenarioId) return;
    const item = saved.find(candidate => candidate.id === editScenarioId);
    if (item) { openedEditId.current = editScenarioId; void load(item); }
    else setError("수정할 시나리오를 찾지 못했습니다.");
  }, [editorMode, editScenarioId, saved, savedLoaded]);
  const canSave = Boolean(preview && checkedSource === source && preview.issues.length === 0);
  useEffect(() => {
    if (checkedGlobalRevision.current === globalAccess.revision) return;
    checkedGlobalRevision.current = globalAccess.revision;
    if (preview && !busy) void check().catch(e => setError(errorText(e)));
  }, [globalAccess.revision]);
  const canUse = Boolean(canSave && !current?.draft && !preview?.executionIssues?.length);
  const runScenario = async () => {
    if (!preview) return;
    working(true); setRunning(true); setError(""); setNotice("");
    const startedAt = new Date().toISOString();
    try {
      const parsed = Object.fromEntries(Object.entries(preview.scenario.inputs).filter(([key, definition]) => definition.required || inputs[key] !== undefined && inputs[key] !== "").map(([key, definition]) => [key, definition.type === "string" ? inputs[key] ?? "" : JSON.parse(inputs[key] ?? "")])) as Record<string, Json>;
      const runId = crypto.randomUUID();
      activeRunId.current = runId;
      const response = await bridge.runScenario(scenarioScope, source, bindings, parsed, runId);
      rememberResult(response, startedAt);
      if (response.historyWarning && live.current) setNotice(response.historyWarning);
    } catch (e) {
      if (live.current) { setResult(null); setError(e instanceof SyntaxError ? "숫자·불리언·객체·배열 입력은 JSON 형식으로 입력하세요" : errorText(e)); }
    } finally {
      activeRunId.current = null;
      if (live.current) { working(false); setRunning(false); }
    }
  };
  const rememberResult = (response: ApiScenarioResult, startedAt: string) => {
    if (!preview) return;
    const snapshot = { result: response, preview, bindings, startedAt, completedAt: new Date().toISOString() };
    writeLastRun(scope.projectId, scope.environmentId, current?.id ?? preview.scenario.id, snapshot);
    if (live.current) { setResult(response); setLastRun(snapshot); setFocusRequest(null); }
    // Runs can extract new globals (e.g. accessToken); reload them for masking.
  };
  const downloadReport = async () => {
    if (!lastRun || running) return;
    const { result: runResult, preview: runPreview, bindings: runBindings, completedAt } = lastRun;
    const steps = runPreview.scenario.steps;
    // Same projection as a suite run: API names and check outcomes only, never request/response values.
    const references = runResult.steps.map(step => {
      const authored = steps.find(candidate => candidate.id === step.id);
      const operation = authored && operationForStep(authored, catalogs, runBindings);
      return { name: authored?.name ?? operation?.summary ?? step.name, reference: operation ? `${operation.method.toUpperCase()} ${operation.path}` : !authored ? "API" : "operationId" in authored.api ? authored.api.operationId : `${authored.api.method} ${authored.api.path}` };
    });
    const startedAt = lastRun.startedAt ?? new Date(Date.parse(completedAt) - runResult.steps.reduce((total, step) => total + step.durationMs, 0)).toISOString();
    const report = scenarioRunReport({ id: runPreview.scenario.id, name: runPreview.scenario.name, projectName: project.name, environmentName: project.environments.find(environment => environment.id === scope.environmentId)?.name ?? "", startedAt, completedAt, result: runResult, references, scenario: runPreview.scenario });
    setError("");
    try { if (await bridge.saveSuiteReport(reportFilename(startedAt), renderSuiteReport(report))) setNotice("실행 리포트를 저장했습니다."); }
    catch (e) { setError(errorText(e)); }
  };
  const autoRunStarted = useRef(false);
  useEffect(() => {
    if (!editorMode && runSaved) void load(runSaved);
  }, [runSaved]);
  useEffect(() => {
    if (editorMode || !openSaved) return;
    onOpenSavedConsumed?.();
    void load(openSaved);
  }, [openSaved]);
  useEffect(() => {
    if (!runSaved || editorMode || !canUse || busy || autoRunStarted.current) return;
    autoRunStarted.current = true;
    onRunSavedConsumed?.();
    if (Object.keys(preview?.scenario.inputs ?? {}).length) {
      setNotice("실행 입력을 확인한 뒤 시나리오 실행을 누르세요.");
    } else void runScenario();
  }, [runSaved, editorMode, canUse, busy]);
  const ignoreComposerAction = useRef<OnRunAction>(() => {});
  useRunAction(composer ? ignoreComposerAction.current : onRunAction, () => runButton.current?.click(), busy || !canUse, "시나리오 실행");
  const catalogs = catalogsByServer ?? loadedCatalogs;
  const activeCatalog = catalogs[scope.serverId];
  const metadataEntries = [...saved, ...suites];
  const groupPathMap = new Map<string, string[]>();
  for (const item of metadataEntries) {
    const path = item.groupPath ?? [];
    for (let depth = 1; depth <= path.length; depth++) groupPathMap.set(JSON.stringify(path.slice(0, depth)), path.slice(0, depth));
  }
  const availableGroupPaths = [...groupPathMap.values()].sort((left, right) => left.join(" › ").localeCompare(right.join(" › "), "ko"));
  const normalizedQuery = query.trim();
  const searchables = useMemo(() => new Map([...saved, ...suites].map(item => [item, sidebarSearchable(item)] as const)), [saved, suites]);
  const environmentBaseUrls = Object.values(project.environments.find(environment => environment.id === scope.environmentId)?.baseUrls ?? {});
  const sidebarMatch = scenarioSearch(query, environmentBaseUrls);
  const sidebarReasons = new Map<string, string>();
  const matchesSidebarItem = (item: SavedApiScenario | SavedApiSuite) => {
    const reason = sidebarMatch(searchables.get(item) ?? sidebarSearchable(item));
    if (reason && normalizedQuery) { const text = reasonText(reason); if (text) sidebarReasons.set(item.id, text); }
    return reason !== null;
  };
  const sidebarScenarios = saved.filter(matchesSidebarItem);
  const sidebarSuites = suites.filter(matchesSidebarItem);
  const sidebarRef = useRef<HTMLElement>(null);
  // Mark the searched words in the listed names and folders (CSS Custom Highlight API; skipped where unsupported).
  useEffect(() => {
    const registry = (globalThis.CSS as any)?.highlights as Map<string, unknown> | undefined;
    const HighlightType = (globalThis as any).Highlight;
    if (!registry || !HighlightType) return;
    const terms = highlightTerms(parseApiSearch(query, ""));
    const ranges: Range[] = [];
    if (terms.length) for (const element of sidebarRef.current?.querySelectorAll(".api-sidebar-entry > strong, .api-sidebar-folder > summary > span") ?? []) {
      const node = element.firstChild;
      if (!node || node.nodeType !== Node.TEXT_NODE) continue;
      const text = (node.textContent ?? "").toLocaleLowerCase();
      for (const term of terms) for (let index = text.indexOf(term); index >= 0; index = text.indexOf(term, index + term.length)) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + term.length);
        ranges.push(range);
      }
    }
    if (ranges.length) registry.set("checkly-scenario-search", new HighlightType(...ranges));
    else registry.delete("checkly-scenario-search");
  });
  useEffect(() => () => { (globalThis.CSS as any)?.highlights?.delete("checkly-scenario-search"); }, []);
  const serverNames = Object.fromEntries(project.servers.map(server => [server.id, server.name]));
  if (composer) {
    const initialEdit = composer.saved && composer.scenario ? { saved: composer.saved, scenario: composer.scenario } : undefined;
    return <ApiDocumentation
      key={composer.saved?.id ?? "new"}
      mode="compose"
      initialEdit={initialEdit}
      project={project}
      catalog={activeCatalog ?? null}
      scope={scope}
      bridge={bridge}
      baseUrl={project.environments.find(environment => environment.id === scope.environmentId)?.baseUrls[scope.serverId] ?? ""}
      busy={busy}
      onBusy={onBusy}
      onRunAction={onRunAction}
      onExecuteSaved={onExecuteSaved}
      onUnsavedChange={onUnsavedChange}
      onCloseComposer={() => { setComposer(null); setDirty(false); setResult(null); onBackToScenarios?.(); }}
      onOpenSpecs={onOpenSpecs}
      sidebarGroupPath={scenarioGroupPath}
      sidebarGroupPaths={availableGroupPaths}
      onSidebarGroupPathChange={value => { setScenarioGroupPath(value); setDirty(true); }}
      onNewScenario={() => { setScenarioGroupPath([]); }}
      toolbarContext={composeContext}
      toolbarSlot={composeToolbarSlot}
      sidebarMetadata={{ groupPath: scenarioGroupPath }}
      onSaved={async item => {
        setCurrent(item);
        setSource(item.source);
        setScenarioGroupPath(item.groupPath ?? []);
        setBindings(item.bindings);
        setDirty(false);
        setError("");
        working(true);
        try { await check(item.source, item.bindings); }
        catch (e) { setError(errorText(e)); }
        finally { working(false); }
        const next = await bridge.listScenarios(project.id);
        if (live.current) setSaved(next);
      }}
    />;
  }
  if (editorMode) return <section className="api-scenario-composer-loading" aria-label="시나리오 작성">
    {error ? <><p className="api-warning" role="alert">{error}</p><Button variant="secondary" onClick={onBackToScenarios}>← 시나리오 목록</Button></> : <LoadingSpinner label="시나리오를 여는 중…" />}
  </section>;
  const duplicate = async (item: SavedApiScenario) => {
    if (!preview) return;
    working(true); setError(""); setNotice("");
    try {
      const steps = preview.scenario.steps.map(step => ({ ...step, server: bindings[step.server] ?? step.server }));
      const base = `${preview.scenario.name.replace(/ 사본(?: \d+)?$/, "")} 사본`;
      const names = new Set(saved.map(scenario => scenario.name));
      let name = base;
      for (let n = 2; names.has(name); n++) name = `${base} ${n}`;
      const copy = { ...preview.scenario, steps, id: `scenario-${crypto.randomUUID()}`, name };
      const save = item.draft || preview.issues.length ? bridge.saveScenarioDraft : bridge.saveScenario;
      const created = await save(scenarioScope, stringifyScenario(copy, true), {}, undefined, { groupPath: item.groupPath ?? [] });
      const next = await bridge.listScenarios(project.id);
      if (!live.current) return;
      setSaved(next);
      working(false);
      await load(created);
      setNotice(`‘${created.name}’으로 복제했습니다. 수정에서 이름과 값을 바꾸세요.`);
    } catch (e) { if (live.current) setError(errorText(e)); }
    finally { if (live.current) working(false); }
  };
  const columnsRef = useRef<HTMLDivElement>(null);
  const [listWidth, setListWidth] = useStoredWidth("api-testing-scenario-list");

  const failedRun = result && result.status !== "passed" && result.status !== "cancelled" ? result : undefined;
  const canAsk = Boolean(current && onAiAskSent);
  const selectedSuite = suites.find(item => item.id === suiteSelection);
  useEffect(() => { setAiAsk(null); }, [current?.id, lastRun?.completedAt]);
  return <div ref={columnsRef} className="api-columns api-scenarios api-scenario-run" style={listWidth === null ? undefined : { "--api-list-width": `${listWidth}px` } as CSSProperties}>
    <aside ref={sidebarRef} aria-label="저장된 시나리오와 스위트">
      <Input aria-label="시나리오·스위트 검색" placeholder="이름·그룹·설명·API 검색" value={query} onChange={event => setQuery(event.target.value)} />
      <section className="api-sidebar-section">
        <header><Button className="api-sidebar-section-toggle" aria-expanded={scenariosExpanded} onClick={() => setScenariosExpanded(value => !value)}><span className="api-sidebar-section-label">시나리오</span><Icon name="expand_more" size={18} className="api-sidebar-chevron" /></Button><Button variant="secondary" className="api-sidebar-add" disabled={busy} onClick={openNewScenario}>+ 새 시나리오</Button></header>
        {scenariosExpanded && <ScenarioSidebarTree kind="scenario" expandAll={Boolean(normalizedQuery)} warnings={specWarnings} reasons={sidebarReasons} items={sidebarScenarios} selectedId={suiteSelection === null ? current?.id : null} disabled={busy} onSelect={item => { void load(item); }} emptyAction={onOpenAi && <Button className="api-compose-link api-sidebar-empty-action" disabled={busy} onClick={onOpenAi}>AI 작성 도우미로 만들기 →</Button>} />}
      </section>
      <section className="api-sidebar-section api-sidebar-suite-section">
        <header><Button className="api-sidebar-section-toggle" aria-expanded={suitesExpanded} onClick={() => setSuitesExpanded(value => !value)}><span className="api-sidebar-section-label">스위트</span><Icon name="expand_more" size={18} className="api-sidebar-chevron" /></Button><Button variant="secondary" className="api-sidebar-add" disabled={busy} onClick={() => selectSuite("")}>+ 새 스위트</Button></header>
        {suitesExpanded && <ScenarioSidebarTree kind="suite" expandAll={Boolean(normalizedQuery)} reasons={sidebarReasons} items={sidebarSuites} selectedId={suiteSelection || null} disabled={busy} onSelect={item => selectSuite(item.id)} />}
      </section>
    </aside>
    {suiteSelection !== null ? <SuitePanel key={`${suiteSelection}:${selectedSuite?.updatedAt ?? "new"}`} project={project} scope={scope} bridge={bridge} scenarios={saved} suites={suites} selectedId={suiteSelection} onSuitesChange={setSuites} onSelectedIdChange={selectSuite} onBusy={working} onEditingChange={reportSuiteEditing} onOpenScenario={id => { if (busy) return; const item = saved.find(scenario => scenario.id === id); if (item) { void load(item); } }} /> : <>
    <article className="api-request-panel api-scenario-detail">
      {(current || preview) && (() => {
        const name = preview?.scenario.name ?? current?.name;
        const description = preview?.scenario.description ?? "";
        const groupPath = current?.groupPath?.filter(Boolean) ?? [];
        return <header className="api-scn-head">
          <div className="api-scn-title">
            {groupPath.length > 0 && <p className="api-scn-group">{groupPath.join(" / ")}</p>}
            <h2 title={name}>{name}</h2>
            {current && <AuthorshipLine item={current} />}
            {description && <p className="api-scn-desc" title={description}>{description}</p>}
          </div>
          {current && <div className="api-scn-actions">
            <Button variant="primary" ref={runButton} className="api-scn-run" disabled={busy || !canUse} onClick={() => void runScenario()}><Icon name="play_arrow" size={16} />{running ? "실행 중…" : "실행"}</Button>
            <Button variant="secondary" disabled={busy} onClick={() => onEditScenario?.(current)}>수정</Button>
            <MoreMenu disabled={busy}>{close => <>
              {canAsk && <Button role="menuitem" className="api-scn-menu-item" disabled={running} onClick={() => { close(); setAiAsk({ fromFailure: false }); }}><Icon name="auto_fix_high" size={16} />AI에게 요청</Button>}
              <Button role="menuitem" className="api-scn-menu-item" disabled={!preview} title="이 시나리오를 복사해 새 시나리오로 저장합니다" onClick={() => { close(); void duplicate(current); }}><Icon name="content_copy" size={16} />복제</Button>
              <DeleteAction key={current.id} label="시나리오 삭제" text={<><Icon name="delete" size={16} />시나리오 삭제</>} description={`‘${current.name}’${current.draft ? " 초안" : ""}을 프로젝트에서 삭제합니다. API 명세와 전역변수는 유지됩니다.`} onDelete={async () => {
                await bridge.deleteScenario(project.id, current.id, current.updatedAt);
                lastSelections.delete(selectionKey);
                setSaved(await bridge.listScenarios(project.id)); setCurrent(null); setSource(""); setScenarioGroupPath([]); setDirty(false); setPreview(null); setResult(null); setBindings({}); setInputs({}); setNotice("시나리오를 삭제했습니다."); onRunAction(null);
              }} />
            </>}</MoreMenu>
          </div>}
        </header>;
      })()}
      {!current && <div className="api-empty"><h3>시나리오를 고르거나 새로 만드세요</h3><p>왼쪽 목록에서 고르면 실행 흐름과 최근 결과를 여기서 봅니다.</p>
        <div className="api-actions">{onCreateScenario && <Button variant="primary" disabled={busy} onClick={onCreateScenario}>새 시나리오 만들기</Button>}{onOpenAi && <Button variant="secondary" disabled={busy} onClick={onOpenAi}>AI로 만들기</Button>}</div>
      </div>}
      {preview && <>
        <section className="api-run-summary api-scn-notices" aria-label="시나리오 실행 준비">
          {!!preview.executionIssues?.length && <ScenarioNotice tone="warn" alert title="실행 전 설정이 필요합니다" actions={<Button variant="ghost" className="api-scn-text-button" disabled={busy} onClick={() => void check().catch(e => setError(errorText(e)))}>설정 다시 확인</Button>}>{(() => {
            // One line per missing global with the steps that need it, instead of the same sentence per step.
            const { globals, others } = groupMissingGlobals(preview.executionIssues);
            return <>
              {globals.map(({ name, steps }) => {
                const producers = globalProducerScenarioItems(name, saved, preview.scenario.id, scope.environmentId);
                const shown = steps.filter(step => step <= preview.scenario.steps.length);
                return <li key={name}><code>{name}</code> 값 없음{shown.length > 0 && <> · {shown.map((step, index) => <span key={step}>{index > 0 && "·"}<Button className="api-issue-step-link" aria-label={`${step}단계로 이동`} onClick={() => focusStep(preview.scenario.steps[step - 1].id)}>{step}</Button></span>)}단계</>} <GlobalVariableSetupLink onConfigure={globalAccess.open} name={name} />{producers.length > 0 && <span className="api-scn-notice-hint"> · 이 값을 추출하는 시나리오: {producers.map((producer, index) => <span key={producer.id}>{index > 0 && ", "}<Button className="api-compose-link" disabled={busy} onClick={() => { if (busy) return; const item = saved.find(scenario => scenario.id === producer.id); if (item) void load(item); }}>{producer.name} 열기</Button></span>)}. 먼저 실행한 뒤 다시 확인하세요.</span>}</li>;
              })}
              {others.map(issue => { const name = issueGlobal(issue); return <li key={issue}>{issue}{name && <> <GlobalVariableSetupLink onConfigure={globalAccess.open} name={name} /></>}</li>; })}
            </>;
          })()}</ScenarioNotice>}
          {/* Stopped by the user: not a problem to look into. */}
          {!running && result?.status === "cancelled" && <ScenarioNotice tone="info" title={<>실행을 중단했습니다. 다시 실행하려면 <strong>실행</strong>을 누르세요.</>} />}
          {/* Only where it went wrong: each step below has its status and message. */}
          {!running && failedRun && <ScenarioNotice tone="fail" alert title={`최근 실행 ${runStatusName(failedRun.status)}`} actions={canAsk && failedRun.steps.some(step => step.error || step.status === "failed") ? <AiAskButton label="AI로 고치기" primary disabled={busy || running} onClick={() => setAiAsk({ fromFailure: true })} /> : undefined}>
            {failedRun.steps.map((step, index) => step.error && <li key={step.id}><Button className="api-result-error-link" title={step.error} onClick={() => focusStep(step.id)}>{index + 1}단계 · {step.name}</Button><span className="api-scn-notice-hint">{step.error}</span></li>)}
          </ScenarioNotice>}
          {canAsk && aiAsk && current && <AiAskRequest scope={{ projectId: scope.projectId, environmentId: scope.environmentId }} scenarioId={current.id} scenarioName={current.name} {...(failedRun ? { failedRun } : {})} includeFailure={aiAsk.fromFailure} bridge={bridge} disabled={busy} onSent={target => { setAiAsk(null); onAiAskSent!(target); }} onCancel={() => setAiAsk(null)} />}
          {preview.issues.length > 0 && <ScenarioNotice tone="warn" title={`보완이 필요한 항목 ${preview.issues.length}개`}>{preview.issues.map(issue => <li key={issue}>{issue}</li>)}</ScenarioNotice>}
          {current?.draft && <ScenarioNotice tone="info" title={preview.issues.length === 0
            ? <>현재 검사는 통과했지만 아직 초안으로 저장되어 있습니다. <strong>수정</strong>에서 <strong>저장</strong>을 누르면 실행할 수 있습니다.</>
            : <>초안은 아직 실행할 수 없습니다. <strong>수정</strong>에서 요청값과 검증을 보완한 뒤 <strong>저장</strong>을 누르세요.</>} />}
          {Object.keys(preview.scenario.inputs).length > 0 && <fieldset className="api-scn-inputs" disabled={busy}><legend>실행 입력</legend><p className="api-field-help">실행할 때만 사용하는 값입니다. 저장된 시나리오에는 원문이 남지 않습니다.</p>{Object.entries(preview.scenario.inputs).map(([key, definition]) => <label key={key}>{key}{definition.required ? " *" : ""} · {definition.type}<Input aria-label={`시나리오 입력 ${key}`} autoComplete="off" type="text" value={inputs[key] ?? ""} onChange={e => {
            const next = { ...inputs, [key]: e.target.value };
            setInputs(next);
            if (current) lastSelections.set(selectionKey, { kind: "scenario", id: current.id, revision: current.updatedAt, inputs: next });
          }} /></label>)}</fieldset>}
        </section>
        {notice && <p role="status" className="api-scn-message">{notice}</p>}{error && <p className="api-warning" role="alert">{error}</p>}
        <ScenarioSteps
          key={current?.id}
          serverNames={serverNames}
          onConfigureGlobal={globalAccess.open}
          preview={preview}
          result={running ? null : result}
          resultPreview={lastRun?.preview ?? null}
          catalogs={catalogs}
          bindings={bindings}
          focusRequest={focusRequest}
          running={running}
          onStop={() => void cancelRun()}
          meta={(() => {
            const environment = project.environments.find(e => e.id === scope.environmentId)?.name;
            if (running) return <span>{pendingInput ? `입력 대기 · ${pendingInput.index + 1}/${pendingInput.totalSteps}단계 · ${pendingInput.label ?? pendingInput.name}` : `실행 중 · API ${preview.scenario.steps.length}개를 순서대로 호출합니다`}</span>;
            if (result) {
              // The steps changed since that run: its results may not line up with every step any more.
              const stale = lastRun?.preview && JSON.stringify(lastRun.preview.scenario.steps) !== JSON.stringify(preview.scenario.steps);
              return <>{lastRun?.completedAt && <span title="이 결과는 앱을 새로고침하면 사라집니다">최근 실행 {completedLabel(lastRun.completedAt)}{lastRun.source === "mcp" ? " · 외부 AI(MCP)" : ""}</span>}<span>{environment}</span><strong className={`api-scn-result-status is-${result.status.toLowerCase()}`}>{runStatusName(result.status)}</strong>{stale && <span>· 이후 수정됨</span>}{lastRun && <Button variant="ghost" className="api-scn-text-button api-scn-report-download" title="요청·응답 원문과 변수 값은 제외한 HTML 리포트를 저장합니다" onClick={() => void downloadReport()}><Icon name="download" size={14} />리포트 받기</Button>}</>;
            }
            return <><span>{environment} · 아직 실행하지 않았습니다</span><span className={`api-run-status${current?.draft ? " is-draft" : canUse ? " is-ready" : " is-review"}`}>{current?.draft ? "초안" : canUse ? "실행 가능" : "설정 필요"}</span></>;
          })()}
        />
      </>}
      {!preview && <>{notice && <p role="status" className="api-scn-message">{notice}</p>}{error && <p className="api-warning" role="alert">{error}</p>}</>}
      {preview && <details key={current?.id} className="api-scenario-yaml api-scn-yaml" onToggle={event => setYamlOpen(event.currentTarget.open)}>
        <summary><Icon name="expand_more" size={18} className="api-scn-yaml-caret" />YAML 보기<small>읽기 전용</small></summary>
        {yamlOpen && (() => {
          const yaml = stringifyScenario(preview.scenario, false, step => operationForStep(step, catalogs, bindings), Object.fromEntries(project.servers.map(server => [server.id, server.name])));
          return <div className="api-scn-yaml-body">
            <div className="api-scenario-yaml-tools"><small>AI에게 보여주거나 공유할 때 쓰는 간단한 형태입니다.</small><Button variant="secondary" onClick={() => void navigator.clipboard.writeText(yaml).then(() => { setYamlCopied(true); window.setTimeout(() => setYamlCopied(false), 1200); })}><Icon name="content_copy" size={14} />{yamlCopied ? "복사됨" : "YAML 복사"}</Button></div>
            <YamlCode label="시나리오 YAML" source={yaml} />
          </div>;
        })()}
      </details>}
    </article>
    {pendingInput && <RunInputModal key={pendingInput.requestId} request={pendingInput} scope={scenarioScope} bridge={bridge} onSubmitted={() => setPendingInput(null)} onCancel={() => { setPendingInput(null); void cancelRun(); }} />}</>}
    <ResizeHandle label="시나리오 목록 폭" container={columnsRef} min={200} max={0.45} onChange={setListWidth} />
  </div>;
}
