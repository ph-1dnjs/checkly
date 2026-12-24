import { parseDocument } from "yaml";
import { z } from "zod";
import { ApiBusyError, ApiRejectedError } from "../errors";
import { ScenarioFormatError } from "../../shared/scenario";
import type { ApiScenarioPreview } from "../../shared/workspace";

/** Only deliberately selected metadata reaches clients; never return raw runtime exception messages. */
export class McpProblem extends Error {
  readonly detail: { errorCode: string; stage: string; nextAction: string };
  constructor(errorCode: string, stage: string, nextAction: string) {
    super(nextAction);
    this.detail = { errorCode, stage, nextAction };
  }
}
export function preflight(preview: ApiScenarioPreview): void {
  if (preview.issues.length) throw new McpProblem("INVALID_SCENARIO", "validation", "validate_scenario로 형식·명세 오류를 확인하세요.");
  if (preview.executionIssues?.length) throw new McpProblem("ENVIRONMENT_NOT_READY", "configuration", "validate_scenario의 executionIssues에서 주소·전역변수·인증 설정을 확인하세요.");
}
const busy = {
  RUN_BUSY: { errorCode: "RUN_BUSY", stage: "scheduling", nextAction: "앱의 프로젝트 실행이 끝난 뒤 다시 요청하세요." },
  PROJECT_BUSY: { errorCode: "PROJECT_BUSY", stage: "scheduling", nextAction: "프로젝트 변경이 끝난 뒤 다시 요청하세요." },
} as const;
/** Sending the same request again fails again, so each says what to change first. */
const rejected = {
  INVALID_SCENARIO: { errorCode: "INVALID_SCENARIO", stage: "validation", nextAction: "issues를 고치고 validate_scenario로 확인한 뒤 다시 요청하세요." },
  SCENARIO_NOT_FOUND: { errorCode: "SCENARIO_NOT_FOUND", stage: "lookup", nextAction: "issues의 시나리오 ID는 없거나 초안입니다. list_scenarios에서 저장된 시나리오를 확인한 뒤 다시 요청하세요." },
  VERSION_CONFLICT: { errorCode: "VERSION_CONFLICT", stage: "validation", nextAction: "그 사이 저장된 내용이 바뀌었습니다. get_scenario 또는 get_suite로 최신 내용을 확인해 반영하고, 그 updatedAt을 expectedUpdatedAt으로 전달하세요." },
  VERSION_REQUIRED: { errorCode: "VERSION_REQUIRED", stage: "validation", nextAction: "같은 ID가 이미 있습니다. 수정하려면 get_scenario 또는 get_suite의 updatedAt을 expectedUpdatedAt으로 전달하고, 새로 만들려면 id를 빼고 요청하세요." },
} as const;
export function runProblem(error: unknown, cancelled = false) {
  if (cancelled) return { errorCode: "CANCELLED", stage: "execution", nextAction: "사용자가 실행을 취소했습니다." };
  if (error instanceof McpProblem) return error.detail;
  if (error instanceof ApiBusyError) return busy[error.code];
  if (error instanceof ApiRejectedError) return { ...rejected[error.code], ...(error.issues.length ? { issues: error.issues.slice(0, 20) } : {}) };
  if (error instanceof Error && error.message === "dependency") return { errorCode: "DEPENDENCY_FAILED", stage: "dependency", nextAction: "앞 시나리오의 전역변수 생성 실패를 해결하세요." };
  return { errorCode: "RUN_UNAVAILABLE", stage: "execution", nextAction: "validate_scenario를 확인하고 앱의 최근 실행에서 상세 원인을 확인하세요." };
}

/** Tool-level failures have their own fallback; known problems keep their actionable codes. */
export function requestProblem(error: unknown) {
  const problem = runProblem(error);
  return problem.errorCode !== "RUN_UNAVAILABLE" ? problem : {
    errorCode: "REQUEST_FAILED", stage: "request", nextAction: "앱의 연결 상태를 확인한 뒤 다시 요청하세요.",
  };
}

/**
 * Explains why submitted YAML failed to parse so the AI can fix it.
 * Schema and format messages are written by Checkly; YAML syntax errors are reduced to position and kind
 * because the parser's own message quotes source lines.
 */
export function scenarioSourceIssues(error: unknown, source: string): string[] {
  if (error instanceof z.ZodError) return error.issues.slice(0, 20).map(issue => `${issue.path.join(".") || "시나리오"}: ${issue.message}`);
  if (error instanceof ScenarioFormatError) return error.message.split("\n").filter(Boolean);
  const syntax = parseDocument(source, { uniqueKeys: true }).errors.slice(0, 5)
    .map(item => `${item.linePos ? `${item.linePos[0].line}행 ${item.linePos[0].col}열` : "위치 미상"}: YAML 문법 오류(${item.code}). 들여쓰기·괄호·따옴표·중복 키를 확인하세요`);
  return syntax.length ? syntax : ["YAML 문법·필수 필드와 앞선 단계 참조를 확인하세요."];
}
