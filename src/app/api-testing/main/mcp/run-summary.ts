import type { ApiScenarioResult } from "../../shared/workspace";
import { describeCheck, type Scenario } from "../../shared/scenario";
import type { runProblem } from "./diagnostics";

/** `label` words each check from the saved YAML (as the run report does); actual response values never leave the app. */
export function summarize(result: ApiScenarioResult, scenario?: Scenario) {
  return { status: result.status, ...(result.historyWarning ? { historyWarning: result.historyWarning } : {}), steps: result.steps.map(step => {
    const expectations = scenario?.steps.find(item => item.id === step.id)?.expect;
    return {
      id: step.id, name: step.name, status: step.status, httpStatus: step.httpStatus, durationMs: step.durationMs, failure: step.failure,
      ...(step.failure ? { diagnostic: {
        errorCode: step.failure.kind === "input" ? ((step.inputs ?? (step.input ? [step.input] : [])).some(input => !input.provided) ? "INPUT_REQUIRED" : "INPUT_OR_CONFIGURATION_INVALID") : `STEP_${step.failure.kind.toUpperCase()}`,
        stage: "step", nextAction: step.failure.kind === "input" ? "입력 이름·타입과 validate_scenario의 실행 설정을 확인하세요." : "실패한 검증과 HTTP 상태를 확인하세요. 상세 응답은 앱의 최근 실행에서 확인할 수 있습니다.",
      } } : {}),
      inputs: (step.inputs ?? (step.input ? [step.input] : undefined))?.map(({ name, provided }) => ({ name, provided })),
      checks: step.checks?.map(({ expect, passed }) => {
        const { target, rule } = describeCheck(expect === undefined ? undefined : expectations?.[expect], scenario);
        return { expect, ...(scenario ? { label: `${target} ${rule}` } : {}), passed };
      }),
    };
  }) };
}

type ScenarioSummary = ReturnType<typeof summarize>;
type Problem = ReturnType<typeof runProblem>;
export type SuiteRow = { id: string; name: string; status: string; result?: ScenarioSummary; reason?: string; diagnostic?: Problem; historyWarning?: string };
/** `total` counts every scenario of the suite; `scenarios` holds the finished ones while it is still running. */
export type SuiteSummary = { suiteId: string; onFailure: "stop" | "continue"; total: number; scenarios: SuiteRow[] };
export type RunSummary = ScenarioSummary | SuiteSummary | Problem;

/** Skipped items follow from an earlier failure, so like passed ones they are only counted. */
const needsDetail = (status: string) => status !== "passed" && status !== "skipped";
function countByStatus(items: Array<{ status: string }>, total = items.length): Record<string, number> {
  const counts: Record<string, number> = { total };
  for (const { status } of items) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}
const briefScenario = ({ steps, ...rest }: ScenarioSummary) => ({
  ...rest, counts: countByStatus(steps),
  problems: steps.flatMap((step, index) => needsDetail(step.status) ? [{ order: index + 1, ...step }] : []),
});

/** What a polling AI needs: how many passed, and details only of what did not. `order` is the 1-based position. */
export function briefRun(result?: RunSummary) {
  if (!result) return undefined;
  if ("steps" in result) return briefScenario(result);
  if (!("scenarios" in result)) return result;
  const { scenarios, total, ...rest } = result;
  return {
    ...rest, counts: countByStatus(scenarios, total),
    // A passed run that could not be recorded still has something to tell the user.
    problems: scenarios.flatMap((row, index) => needsDetail(row.status) || row.historyWarning || row.result?.historyWarning
      ? [{ order: index + 1, ...row, ...(row.result ? { result: briefScenario(row.result) } : {}) }] : []),
  };
}
