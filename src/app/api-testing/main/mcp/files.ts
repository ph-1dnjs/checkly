import { createHash } from "node:crypto";
import { isNode, isPair, isScalar, isSeq, parseDocument, visit, type Document } from "yaml";
import type { SavedApiScenario } from "../../shared/workspace";

/** Stands for a saved file's content in the YAML an AI reads and sends back. Not valid base64, so it can never be saved as content. */
const markerPrefix = "checkly-file:";
const markerOf = (content: string) => `${markerPrefix}${createHash("sha256").update(content).digest("hex").slice(0, 16)}`;

/** Visits the content of every attached file (steps[].multipart[].file.source.base64); a returned string replaces it. */
function eachFileContent(document: Document, change: (content: string, step: number) => string | undefined): void {
  const steps = document.get("steps");
  if (!isSeq(steps)) return;
  steps.items.forEach((step, index) => {
    if (!isNode(step)) return;
    visit(step, { Pair(_position, pair, ancestors) {
      if (!isScalar(pair.key) || pair.key.value !== "base64" || !isScalar(pair.value) || typeof pair.value.value !== "string") return;
      // The same key inside a JSON body is ordinary data.
      if (ancestors.filter(isPair).map(parent => isScalar(parent.key) ? parent.key.value : "").join(".") !== "multipart.file.source") return;
      const next = change(pair.value.value.trim(), index + 1);
      if (next !== undefined) pair.value.value = next;
    } });
  });
}

/** Saved YAML for the AI: attached files keep their name and type, and a short marker instead of their content. */
export function withoutFileContents(source: string): string {
  if (!source.includes("base64")) return source;
  const document = parseDocument(source);
  if (document.errors.length) return source;
  let replaced = false;
  eachFileContent(document, content => {
    if (!content) return undefined;
    replaced = true;
    return markerOf(content);
  });
  return replaced ? document.toString({ lineWidth: 0 }) : source;
}

/**
 * Puts the original contents back before checking or saving what the AI sent. They are looked up in every scenario
 * saved in the project, so a file step can also be copied to another scenario. `issues` lists markers that match no
 * saved file; the source must not be used then.
 */
export async function restoreFileContents(source: string, savedScenarios: () => Promise<SavedApiScenario[]>): Promise<{ source: string; issues: string[] }> {
  if (!source.includes(markerPrefix)) return { source, issues: [] };
  const document = parseDocument(source);
  // Left as it is: the scenario check reports syntax errors by their position in the submitted text.
  if (document.errors.length) return { source, issues: [] };
  const contents = new Map<string, string | undefined>();
  eachFileContent(document, content => { if (content.startsWith(markerPrefix)) contents.set(content, undefined); return undefined; });
  if (!contents.size) return { source, issues: [] };
  for (const item of await savedScenarios()) {
    if (!item.source.includes("base64")) continue;
    const saved = parseDocument(item.source);
    if (!saved.errors.length) eachFileContent(saved, content => { const marker = markerOf(content); if (contents.has(marker)) contents.set(marker, content); return undefined; });
  }
  const issues: string[] = [];
  eachFileContent(document, (content, step) => {
    if (!content.startsWith(markerPrefix)) return undefined;
    const original = contents.get(content);
    if (original === undefined) issues.push(`${step}단계: '${content.slice(0, 60)}'에 해당하는 저장된 파일이 없습니다. get_scenario로 받은 최신 YAML의 값을 그대로 쓰거나, 사용자에게 앱에서 파일을 선택하도록 요청하세요`);
    return original;
  });
  return { source: document.toString({ lineWidth: 0 }), issues };
}
