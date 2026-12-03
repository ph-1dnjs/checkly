import { runStatusName } from "../../../entities/api-testing";
import { useEffect, useRef, useState } from "react";
import type { ApiProject, ApiScope, ApiScenarioInputRequest, ApiScenarioResult, ApiTestingBridge, SavedApiScenario, SavedApiSuite } from "../../../../app/api-testing/shared/workspace";
import { formatDuration, producedGlobalNames, renderSuiteReport, reportFilename, reportScenario, usesInvalidatedGlobal, type SuiteReport, type SuiteReportScenario } from "../../../../app/api-testing/shared/suite-report";
import { groupMissingGlobals, issueGlobal, missingGlobalIssue, stepNumbersText } from "../../../../app/api-testing/shared/preflight-issues";
import { GlobalVariableSetupLink, readLastSuiteRun, SidebarMetadataFields, writeLastRun, writeLastSuiteRun } from "../../../entities/api-testing";
import { useGlobalVariableAccess } from "../../../features/api-testing/configure-globals";

import { AuthorshipLine, DeleteAction } from "../../../entities/api-testing";
import { SortableList } from "../../../shared/ui/SortableList";
import { RunInputModal } from "../../../features/api-testing/submit-run-input";
import { Icon } from "../../../shared/ui/Icon";

import { Button } from "../../../shared/ui/Button";
import { Input } from "../../../shared/ui/Input";
type Props = { project: ApiProject; scope: ApiScope; bridge: ApiTestingBridge; scenarios: SavedApiScenario[]; suites: SavedApiSuite[]; selectedId: string; onSuitesChange: (suites: SavedApiSuite[]) => void; /** "" opens a new suite; null leaves suites for the scenario view. */ onSelectedIdChange: (id: string | null) => void; onBusy: (busy: boolean) => void; onEditingChange?: (editing: boolean) => void; /** Opens a saved scenario to inspect its flow or last result. */ onOpenScenario?: (id: string) => void };
const message = (error: unknown) => (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
const statusName = runStatusName;
class SuiteDependencyError extends Error {}
/** Report-safe reason for a blocked scenario: the missing globals by name (never values), and a count of anything else. */
function preflightReason(issues: string[]): string {
  const names = [...new Set(issues.flatMap(issue => missingGlobal(issue) ?? []))];
  const others = issues.filter(issue => !missingGlobal(issue)).length;
  return [names.length ? `전역변수 ${names.join(", ")} 값 없음` : "", others ? `그 밖의 설정 ${others}개 확인 필요` : ""].filter(Boolean).join(" · ") || "실행 전 설정 또는 입력을 확인하세요.";
}

/** A scenario's pre-run problems, kept apart so the app can show them per scenario (never in the HTML report). */
class SuitePreflightError extends Error { constructor(readonly issues: string[]) { super(issues.join("\n")); } }
// Only "no value" issues count as missing; a malformed token is reported as written.
const missingGlobal = (issue: string) => missingGlobalIssue(issue)?.name;

/** A scenario's pre-run problems, one line per missing global ("`name` 값 없음 · 1·2단계 [설정하기]"), others as written. */
function IssueList({ issues, className, onConfigure, producers, currentId, onOpenScenario }: { issues: string[]; className?: string; onConfigure: (name: string) => void; producers: Record<string, Array<{ id: string; name: string }>>; currentId: string; onOpenScenario?: (id: string) => void }) {
  const { globals, others } = groupMissingGlobals(issues);
  return <ul className={className}>
    {globals.map(({ name, steps }) => { const candidates = (producers[name] ?? []).filter(item => item.id !== currentId); return <li key={name}><code>{name}</code> 값 없음{steps.length > 0 && ` · ${stepNumbersText(steps)}단계`} <GlobalVariableSetupLink name={name} onConfigure={onConfigure} />{candidates.length > 0 && <span className="api-global-producer-hint">값을 만드는 시나리오: {candidates.map((item, index) => <span key={item.id}>{index > 0 && ", "}{onOpenScenario ? <Button className="api-compose-link api-suite-open" onClick={() => onOpenScenario(item.id)}>{item.name} 열기</Button> : item.name}</span>)}</span>}</li>; })}
    {others.map(issue => { const name = issueGlobal(issue); return <li key={issue}>{issue}{name && <> <GlobalVariableSetupLink name={name} onConfigure={onConfigure} /></>}</li>; })}
  </ul>;
}

function SuiteResultRow({ row, index, blocked, result, scenarios, producers, onConfigure, onOpenScenario }: {
  row: SuiteReportScenario;
  index: number;
  blocked?: string[];
  result?: ApiScenarioResult;
  scenarios: SavedApiScenario[];
  producers: Record<string, Array<{ id: string; name: string }>>;
  onConfigure: (name: string) => void;
  onOpenScenario?: (id: string) => void;
}) {
  const canOpenScenario = scenarios.some(scenario => scenario.id === row.id);
  return <details open={["failed", "error", "blocked"].includes(row.status)}>
    <summary>{index + 1}. {row.name} <strong className={`api-run-result-status is-${row.status}`}>{statusName(row.status)}</strong> <small>{row.status === "skipped" ? row.reason : formatDuration(row.durationMs)}</small>{onOpenScenario && canOpenScenario && <Button className="api-compose-link api-suite-open" onClick={event => { event.preventDefault(); event.stopPropagation(); onOpenScenario(row.id); }}>시나리오 열기</Button>}</summary>
    {blocked ? <IssueList className="api-suite-blocked" issues={blocked} onConfigure={onConfigure} producers={producers} currentId={row.id} onOpenScenario={onOpenScenario} /> : row.status !== "skipped" && row.reason && <p>{row.reason}</p>}
    <ol>{row.steps.map((step, stepIndex) => <li key={stepIndex}>{step.reference} · {statusName(step.status)}{step.httpStatus !== undefined && ` · HTTP ${step.httpStatus}`}{step.reason && ` · ${step.reason}`}{!!step.checkResults?.length && <ul className="api-suite-checks">{step.checkResults.map((check, checkIndex) => <li key={checkIndex} className={check.passed ? "is-passed" : "is-failed"}>{check.passed ? "✓" : "✗"} {check.label}{!check.passed && result?.steps[stepIndex]?.checks?.[checkIndex]?.actual !== undefined && <span className="api-suite-actual"> · 실제 {result.steps[stepIndex].checks![checkIndex].actual}</span>}</li>)}</ul>}</li>)}</ol>
  </details>;
}

export function SuitePanel({ project, scope, bridge, scenarios, suites, selectedId, onSuitesChange, onSelectedIdChange, onBusy, onEditingChange, onOpenScenario }: Props) {
  const selected = suites.find(suite => suite.id === selectedId);
  const [restoredRun] = useState(() => selected ? readLastSuiteRun(project.id, scope.environmentId, selected.id, selected.updatedAt) : null);
  const [name, setName] = useState(selected?.name ?? "");
  const [description, setDescription] = useState(selected?.description ?? "");
  const [ids, setIds] = useState<string[]>(selected?.scenarioIds ?? []);
  const [groupPath, setGroupPath] = useState(selected?.groupPath ?? []);
  const [onFailure, setOnFailure] = useState<"stop" | "continue">(selected?.onFailure ?? "stop");
  // Like scenarios: a saved suite opens as a read-only view; its form shows after [수정].
  const [editing, setEditing] = useState(!selected);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [report, setReport] = useState<SuiteReport | null>(restoredRun?.report ?? null);
  const [pending, setPending] = useState<ApiScenarioInputRequest | null>(null);
  // Before running: what each scenario still needs (globals made by an earlier scenario don't count).
  const [readiness, setReadiness] = useState<Array<{ index: number; id: string; name: string; issues: string[] }>>([]);
  const [globalProducers, setGlobalProducers] = useState<Record<string, Array<{ id: string; name: string }>>>({});
  // After running: the concrete reason a scenario was blocked, by its position in the suite.
  const [blocked, setBlocked] = useState<Record<number, string[]>>(restoredRun?.blocked ?? {});
  // The raw results behind each row (by position), for actual values on failed checks — app only, never the HTML report.
  const [runResults, setRunResults] = useState<Record<number, ApiScenarioResult>>(restoredRun?.results ?? {});
  const globalAccess = useGlobalVariableAccess();
  const groupPathMap = new Map<string, string[]>();
  for (const item of [...scenarios, ...suites]) for (let depth = 1; depth <= (item.groupPath?.length ?? 0); depth++) {
    const path = item.groupPath!.slice(0, depth);
    groupPathMap.set(JSON.stringify(path), path);
  }
  const existingGroupPaths = [...groupPathMap.values()];
  const cancelRequested = useRef(false);
  const activeRunId = useRef<string | null>(null);
  const cancel = () => {
    cancelRequested.current = true;
    if (activeRunId.current) return bridge.cancel(scope, activeRunId.current);
  };
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; void cancel(); }; }, []);
  useEffect(() => {
    onEditingChange?.(editing);
    return () => onEditingChange?.(false);
  }, [editing, onEditingChange]);
  useEffect(() => {
    if (selected && report) writeLastSuiteRun(project.id, scope.environmentId, selected.id, { suiteUpdatedAt: selected.updatedAt, report, blocked, results: runResults });
  }, [selected?.id, selected?.updatedAt, project.id, scope.environmentId, report, blocked, runResults]);
  useEffect(() => {
    if (!running) { setPending(null); return; }
    let active = true;
    let timer: number | undefined;
    const poll = async () => {
      try { const next = await bridge.getPendingScenarioInput({ projectId: scope.projectId, environmentId: scope.environmentId }); if (active) setPending(next); }
      catch { /* A completed run may close the pending input simultaneously. */ }
      finally { if (active) timer = window.setTimeout(() => void poll(), 250); }
    };
    void poll();
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [bridge, running, scope.projectId, scope.environmentId]);
  useEffect(() => {
    if (!selected || editing || running) return;
    let live = true;
    void (async () => {
      const producers: Record<string, Array<{ id: string; name: string }>> = {};
      for (const candidate of scenarios) {
        if (candidate.draft) continue;
        try {
          const preview = await bridge.previewScenario({ projectId: scope.projectId, environmentId: scope.environmentId }, candidate.source, candidate.bindings);
          for (const name of producedGlobalNames(preview.scenario)) (producers[name] ??= []).push({ id: candidate.id, name: candidate.name });
        } catch { /* Scenarios that cannot be read are not setup candidates. */ }
      }
      if (live) setGlobalProducers(producers);
      const produced = new Set<string>();
      const rows: Array<{ index: number; id: string; name: string; issues: string[] }> = [];
      for (const [index, id] of selected.scenarioIds.entries()) {
        const item = scenarios.find(scenario => scenario.id === id);
        if (!item || item.draft) { rows.push({ index, id, name: item?.name ?? "삭제된 시나리오", issues: [item ? "초안이라 실행할 수 없습니다. 시나리오를 저장하세요." : "시나리오가 삭제되었습니다."] }); continue; }
        try {
          const preview = await bridge.previewScenario({ projectId: scope.projectId, environmentId: scope.environmentId }, item.source, item.bindings);
          const issues = [...preview.issues, ...(preview.executionIssues ?? []).filter(issue => { const variable = issueGlobal(issue); return !variable || !produced.has(variable); })];
          if (issues.length) rows.push({ index, id, name: item.name, issues });
          // Only a scenario that can run will create its globals; a blocked one leaves later users short too.
          else producedGlobalNames(preview.scenario).forEach(name => produced.add(name));
        } catch (err) { rows.push({ index, id, name: item.name, issues: [message(err)] }); }
      }
      if (live) setReadiness(rows);
    })();
    return () => { live = false; };
  }, [selected?.id, selected?.updatedAt, editing, running, scenarios, globalAccess.revision, scope.environmentId]);
  const save = async () => {
    setError(""); setReport(null);
    try {
      const item = await bridge.saveSuite(project.id, { id: selected?.id ?? crypto.randomUUID(), name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}), scenarioIds: ids, onFailure, groupPath, ...(selected?.tags ? { tags: selected.tags } : {}) }, selected?.updatedAt);
      onSuitesChange(await bridge.listSuites(project.id)); onSelectedIdChange(item.id); setEditing(false);
    } catch (err) { setError(message(err)); }
  };
  const remove = async () => {
    if (!selected) return;
    setError("");
    // After a delete, show another suite (or the scenario view), not an empty new-suite form.
    await bridge.deleteSuite(project.id, selected.id, selected.updatedAt); const remaining = await bridge.listSuites(project.id); onSuitesChange(remaining); onSelectedIdChange(remaining[0]?.id ?? null);
  };
  const run = async () => {
    if (!selected) return;
    setEditing(false);
    setRunning(true); onBusy(true); setError(""); setReport(null); setBlocked({}); setRunResults({}); cancelRequested.current = false;
    const startedAt = new Date().toISOString();
    const rows: SuiteReportScenario[] = [];
    const invalidatedGlobals = new Set<string>();
    try {
      // Re-read saved scenarios; a deleted or changed reference must not silently run a stale copy.
      const current = await bridge.listScenarios(project.id);
      for (const [index, id] of selected.scenarioIds.entries()) {
        const item = current.find(scenario => scenario.id === id);
        if (cancelRequested.current) { rows.push({ id, name: item?.name ?? "삭제된 시나리오", status: rows.some(row => row.status === "cancelled") ? "skipped" : "cancelled", durationMs: 0, steps: [], reason: "스위트 실행이 취소되어 호출하지 않았습니다." }); continue; }
        if (rows.some(row => row.status !== "passed") && selected.onFailure === "stop") {
          rows.push({ id, name: item?.name ?? "삭제된 시나리오", status: "skipped", durationMs: 0, steps: [], reason: "앞 시나리오가 통과하지 않아 호출하지 않았습니다." }); continue;
        }
        setProgress(`${index + 1}/${selected.scenarioIds.length} · ${item?.name ?? "삭제된 시나리오"}`);
        if (!item || item.draft) {
          try { await bridge.recordBlockedScenario({ projectId: scope.projectId, environmentId: scope.environmentId }, id, item?.name ?? "삭제된 시나리오"); }
          catch { if (live.current) setError("대시보드 기록을 저장하지 못했습니다."); }
          rows.push({ id, name: item?.name ?? "삭제된 시나리오", status: "blocked", durationMs: 0, steps: [], reason: "시나리오가 삭제되었거나 초안입니다." }); setReport({ suiteName: selected.name, projectName: project.name, environmentName: project.environments.find(env => env.id === scope.environmentId)?.name ?? "", startedAt, completedAt: new Date().toISOString(), status: "blocked", scenarios: [...rows] }); continue;
        }
        const began = performance.now();
        let producedGlobals: string[] = [];
        try {
          // Preflight is intentionally per scenario: previous scenarios may create auth globals.
          const preview = await bridge.previewScenario({ projectId: scope.projectId, environmentId: scope.environmentId }, item.source, item.bindings);
          producedGlobals = producedGlobalNames(preview.scenario);
          if (usesInvalidatedGlobal(preview.scenario, invalidatedGlobals)) throw new SuiteDependencyError("앞 시나리오에서 필요한 전역변수 생성이 실패했습니다. 이전 실행의 값은 재사용하지 않습니다.");
          if (preview.issues.length || preview.executionIssues?.length) throw new SuitePreflightError([...preview.issues, ...(preview.executionIssues ?? [])]);
          if (cancelRequested.current) throw new Error("실행 취소");
          const catalogs = Object.fromEntries(await Promise.all([...new Set(preview.scenario.steps.map(step => step.server))].map(async serverId => [serverId, await bridge.getCatalog({ projectId: scope.projectId, environmentId: scope.environmentId, serverId })] as const)));
          if (cancelRequested.current) throw new Error("실행 취소");
          const runId = crypto.randomUUID();
          activeRunId.current = runId;
          const result = await bridge.runScenario({ projectId: scope.projectId, environmentId: scope.environmentId }, item.source, item.bindings, {}, runId);
          if (result.status === "cancelled") cancelRequested.current = true;
          if (result.historyWarning && live.current) setError(result.historyWarning);
          const references = preview.scenario.steps.map(step => {
            const operation = catalogs[step.server]?.operations.find(candidate => "operationId" in step.api ? candidate.operationId === step.api.operationId : candidate.method === step.api.method && candidate.path === step.api.path);
            return { name: step.name ?? operation?.summary ?? step.id, reference: operation ? `${operation.method.toUpperCase()} ${operation.path}` : "operationId" in step.api ? step.api.operationId : `${step.api.method} ${step.api.path}` };
          });
          // Sum of the steps' API time: waiting for a typed input isn't the scenario's time.
          if (live.current) setRunResults(current => ({ ...current, [index]: result }));
          // Like a run from the scenario itself: opening it afterwards shows this result with requests and responses.
          writeLastRun(scope.projectId, scope.environmentId, id, { result, preview, bindings: item.bindings, completedAt: new Date().toISOString() });
          rows.push(reportScenario(id, item.name, result, references, result.steps.reduce((total, step) => total + step.durationMs, 0), preview.scenario));
          for (const name of producedGlobals) {
            if (result.status === "passed") invalidatedGlobals.delete(name);
            else invalidatedGlobals.add(name);
          }
        } catch (err) {
          let historyError = false;
          if (!cancelRequested.current && (err instanceof SuitePreflightError || err instanceof SuiteDependencyError)) {
            try { await bridge.recordBlockedScenario({ projectId: scope.projectId, environmentId: scope.environmentId }, id, item.name); }
            catch { historyError = true; }
          }
          // Keep the concrete preflight reason in the app (on the scenario's card), never in the exported HTML.
          if (live.current) { if (err instanceof SuitePreflightError) setBlocked(current => ({ ...current, [index]: err.issues })); else setError(`${item.name}: ${message(err)}${historyError ? " 대시보드 기록도 저장하지 못했습니다." : ""}`); if (err instanceof SuitePreflightError && historyError) setError("대시보드 기록을 저장하지 못했습니다."); }
          rows.push({ id, name: item.name, status: cancelRequested.current ? "cancelled" : "blocked", durationMs: Math.round(performance.now() - began), steps: [], reason: err instanceof SuiteDependencyError ? "앞 시나리오의 전역변수 생성 실패로 실행하지 않았습니다." : err instanceof SuitePreflightError ? preflightReason(err.issues) : "실행 전 설정 또는 입력을 확인하세요." });
          producedGlobals.forEach(name => invalidatedGlobals.add(name));
        } finally { activeRunId.current = null; }
        const status = rows.some(row => row.status === "cancelled") ? "cancelled" : rows.some(row => row.status === "failed") ? "failed" : rows.some(row => row.status === "blocked") ? "blocked" : "passed";
        if (live.current) setReport({ suiteName: selected.name, projectName: project.name, environmentName: project.environments.find(env => env.id === scope.environmentId)?.name ?? "", startedAt, completedAt: new Date().toISOString(), status, scenarios: [...rows] });
      }
      const status = rows.some(row => row.status === "cancelled") ? "cancelled" : rows.some(row => row.status === "failed") ? "failed" : rows.some(row => row.status === "blocked") ? "blocked" : "passed";
      if (live.current) setReport({ suiteName: selected.name, projectName: project.name, environmentName: project.environments.find(env => env.id === scope.environmentId)?.name ?? "", startedAt, completedAt: new Date().toISOString(), status, scenarios: rows });
    } catch (err) { if (live.current) setError(message(err)); }
    finally {
      if (live.current) { setRunning(false); setProgress(""); setPending(null); onBusy(false); }
    }
  };
  const download = async () => {
    if (!report || running) return;
    try { await bridge.saveSuiteReport(reportFilename(report.startedAt), renderSuiteReport(report)); }
    catch (err) { setError(message(err)); }
  };
  const stopEditing = () => {
    if (!selected) return;
    setName(selected.name); setDescription(selected.description ?? ""); setIds(selected.scenarioIds); setGroupPath(selected.groupPath ?? []); setOnFailure(selected.onFailure); setError(""); setEditing(false);
  };
  const unsaved = !selected || selected.name !== name.trim() || (selected.description ?? "") !== description.trim() || selected.onFailure !== onFailure || selected.scenarioIds.join("\0") !== ids.join("\0") || JSON.stringify(selected.groupPath ?? []) !== JSON.stringify(groupPath);
  return <article className="api-request-panel api-scenario-detail api-suite-panel">
      <header className="api-detail-heading"><div><p className="api-scn-group">{selected?.groupPath?.length ? `스위트 · ${selected.groupPath.join(" / ")}` : "스위트"}</p><h2>{selected?.name ?? "새 스위트"}</h2>{selected && <AuthorshipLine item={selected} />}<p className="api-description">저장된 시나리오를 정해진 순서로 실행합니다.</p></div>{selected && <div className="api-actions api-detail-actions"><span className="api-action-group" role="group" aria-label="실행"><Button variant="primary" disabled={running || unsaved} title={unsaved ? "변경사항을 저장한 뒤 실행할 수 있습니다" : undefined} onClick={() => void run()}>{running ? "실행 중…" : "실행"}</Button>{running && <Button variant="secondary" onClick={() => void cancel()}>실행 중단</Button>}</span><span className="api-action-group" role="group" aria-label="편집"><Button variant="secondary" disabled={running || editing} onClick={() => setEditing(true)}>수정</Button></span><span className="api-action-group" role="group" aria-label="관리"><DeleteAction key={selected.id} label="스위트 삭제" text="삭제" disabled={running} description={`‘${selected.name}’ 스위트를 삭제합니다. 포함된 시나리오는 유지됩니다.`} onDelete={remove} /></span></div>}</header>
      {selected && editing && unsaved && !running && <p className="api-run-notice">저장하지 않은 변경사항이 있습니다. <strong>스위트 저장</strong> 후 실행할 수 있습니다.</p>}
      {selected && !editing && <section className="api-suite-view" aria-label="스위트 구성">
        <p className="api-spec-meta">{selected.scenarioIds.length}개 시나리오 · {selected.onFailure === "stop" ? "실패하면 나머지 건너뛰기" : "실패해도 다음 시나리오 계속"}{selected.groupPath?.length ? ` · ${selected.groupPath.join(" › ")}` : ""}</p>{selected.description?.trim() && <p className="api-scn-desc api-suite-description">{selected.description}</p>}
        {report ? <div className="api-suite-results" role="region" aria-label="스위트 실행 결과">
          <header className="api-run-section-heading"><div><h3>실행 결과 · {statusName(report.status)}</h3><small>{report.scenarios.length}개 시나리오 · {new Date(report.completedAt).toLocaleString()}</small></div><Button variant="secondary" disabled={running} title="시나리오 이름·API 경로·검증 결과만 담습니다" onClick={() => void download()}><Icon name="download" size={16} />HTML 리포트 받기</Button></header>
          <ol className="api-suite-view-list">{report.scenarios.map((row, index) => <li key={`${row.id}:${index}`}><SuiteResultRow row={row} index={index} blocked={blocked[index]} result={runResults[index]} scenarios={scenarios} producers={globalProducers} onConfigure={globalAccess.open} onOpenScenario={onOpenScenario} /></li>)}</ol>
        </div> : <ol className="api-suite-view-list">{selected.scenarioIds.map((id, index) => <li key={`${id}:${index}`}>{scenarios.find(scenario => scenario.id === id)?.name ?? "삭제된 시나리오"}</li>)}</ol>}
      </section>}
      {editing && <div className="api-suite-editor"><label>스위트 이름<Input value={name} disabled={running} onChange={event => setName(event.target.value)} placeholder="예: 회원 가입부터 승인까지" /></label><label>설명<textarea className="api-prose-input" aria-label="스위트 설명" value={description} disabled={running} maxLength={5000} placeholder="실행 전 준비할 시나리오, 필요한 전역변수, 순서와 참고 링크를 적어 두세요" onChange={event => setDescription(event.target.value)} /></label><SidebarMetadataFields groupPath={groupPath} existingGroupPaths={existingGroupPaths} disabled={running} onGroupPathChange={setGroupPath} /><fieldset disabled={running}><legend>실행 순서</legend><SortableList items={ids} disabled={running} className="api-suite-orders"
        itemKey={(id, index) => `${id}:${ids.slice(0, index).filter(other => other === id).length}`}
        itemLabel={(id, index) => `${index + 1}번째 ${scenarios.find(scenario => scenario.id === id)?.name ?? "삭제된 시나리오"}`}
        itemClassName={() => "api-suite-order"}
        onMove={(from, to) => { const next = [...ids]; next.splice(to, 0, ...next.splice(from, 1)); setIds(next); }}
        renderItem={(id, index, position) => { const item = scenarios.find(scenario => scenario.id === id); return <>
          <span className="api-suite-order-number">{position + 1}</span>
          <span className="api-suite-order-name">{item?.name ?? "삭제된 시나리오"}</span>
          {item?.groupPath?.length ? <small className="api-suite-order-group" title={item.groupPath.join(" / ")}>{item.groupPath.join(" / ")}</small> : null}
          <Button variant="ghost" iconOnly className="api-suite-order-remove" title="스위트에서 빼기" aria-label={`${index + 1}번째 ${item?.name ?? "삭제된 시나리오"} 스위트에서 빼기`} onClick={() => setIds(ids.filter((_, i) => i !== index))}><Icon name="close" size={16} /></Button>
        </>; }} /><label>+ 시나리오 추가<select value="" onChange={event => { if (event.target.value) setIds([...ids, event.target.value]); }}><option value="">선택하세요</option>{scenarios.filter(item => !item.draft).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><small>같은 시나리오를 여러 번 추가할 수 있습니다. 각 항목을 순서대로 다시 실행합니다.</small></fieldset><fieldset className="api-suite-failure" disabled={running}><legend>실패 시 동작</legend><div role="radiogroup" aria-label="실패 시 동작">{([["stop", "중단하고 나머지 건너뛰기", "기본"], ["continue", "다음 시나리오 계속 실행", "결과를 모두 보고 싶을 때"]] as const).map(([value, label, meta]) => <label key={value} className={`api-suite-failure-option${onFailure === value ? " is-checked" : ""}`}><input type="radio" name="api-suite-failure" value={value} checked={onFailure === value} onChange={() => setOnFailure(value)} />{label}<small>{meta}</small></label>)}</div></fieldset><div className="api-actions">{/* Say why saving is off instead of a silent disabled button. */}{!running && (!name.trim() || !ids.length) && <small className="api-suite-save-hint">{!name.trim() && !ids.length ? "이름을 적고 시나리오를 추가하면 저장할 수 있습니다." : !name.trim() ? "스위트 이름을 적으세요." : "시나리오를 하나 이상 추가하세요."}</small>}<Button variant={unsaved ? "primary" : "secondary"}  disabled={running || !name.trim() || !ids.length || !unsaved} onClick={() => void save()}>스위트 저장</Button>{selected && <Button variant="secondary" disabled={running} onClick={stopEditing}>취소</Button>}</div></div>}
      {selected && !editing && !running && !report && readiness.length > 0 && <div role="alert" className="api-warning api-suite-readiness"><strong>실행 전 확인</strong><ul>{readiness.map(row => <li key={row.index}>{row.index + 1}. {row.name}{onOpenScenario && scenarios.some(scenario => scenario.id === row.id) && <Button className="api-compose-link api-suite-open" onClick={() => onOpenScenario(row.id)}>시나리오 열기</Button>}<IssueList issues={row.issues} onConfigure={globalAccess.open} producers={globalProducers} currentId={row.id} onOpenScenario={onOpenScenario} /></li>)}</ul><small className="api-suite-readiness-note">앞 시나리오가 만드는 변수는 제외합니다. 후보가 여러 개면 알맞은 준비 시나리오를 선택하세요.</small></div>}
      {running && <p role="status">{progress || "스위트 실행 준비 중…"}</p>}
      {pending && <RunInputModal key={pending.requestId} request={pending} scope={{ projectId: scope.projectId, environmentId: scope.environmentId }} bridge={bridge} context={progress.replace(/^\d+\/\d+ · /, "") || undefined} onSubmitted={() => setPending(null)} onCancel={() => { setPending(null); void cancel(); }} />}
      {error && <p className="api-warning" role="alert">{error}</p>}
    </article>;
}
