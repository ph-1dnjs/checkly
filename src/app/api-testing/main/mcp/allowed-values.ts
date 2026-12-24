import { derefSpec, parameterSchemas, specRefResolver, type RefResolver } from "../ai-context";
import { scenarioStepLabel, type Scenario } from "../../shared/scenario";
import type { ApiCatalog } from "../../shared/workspace";

const maxWarnings = 20;
const shownValues = 20;

/** Reports the path of every written value the schema does not allow. Runtime values ({{…}}) are unknown until the run. */
function findDisallowed(schema: unknown, value: unknown, resolve: RefResolver, path: string, report: (path: string, allowed: unknown[]) => void, depth = 0): void {
  if (value === null || value === undefined || depth > 12 || (typeof value === "string" && value.includes("{{"))) return;
  const rule = derefSpec(schema, resolve);
  if (!rule) return;
  // Query, path and form values are written as text, so 1 and "1" are the same value here.
  if (Array.isArray(rule.enum) && typeof value !== "object" && !rule.enum.some(allowed => String(allowed) === String(value))) return report(path, rule.enum);
  const child = (next: unknown, item: unknown, key?: string | number) => findDisallowed(next, item, resolve, key === undefined ? path : `${path}/${key}`, report, depth + 1);
  // oneOf/anyOf are left out: which alternative the author meant is not certain.
  for (const part of Array.isArray(rule.allOf) ? rule.allOf : []) child(part, value);
  if (Array.isArray(value)) value.forEach((item, index) => child(rule.items, item, index));
  else if (typeof value === "object" && rule.properties && typeof rule.properties === "object")
    for (const [key, item] of Object.entries(value)) if (Object.hasOwn(rule.properties, key)) child((rule.properties as Record<string, unknown>)[key], item, key);
}

/**
 * Request values outside the spec's allowed values (enum), as notes for the AI. Failure-case tests send such
 * values on purpose, so these never block saving or running. Steps whose API is not in the spec are skipped:
 * validation already reports them. `catalogOf` returns undefined for a server that is not in the project.
 */
export async function allowedValueWarnings(scenario: Scenario, catalogOf: (serverId: string) => Promise<ApiCatalog | null | undefined>): Promise<string[]> {
  const catalogs = new Map<string, ApiCatalog | null | undefined>();
  const warnings = new Set<string>();
  for (const [index, step] of scenario.steps.entries()) {
    if (!catalogs.has(step.server)) catalogs.set(step.server, await catalogOf(step.server));
    const catalog = catalogs.get(step.server), api = step.api;
    const operation = catalog?.operations.find(item => "operationId" in api ? item.operationId === api.operationId : item.method === api.method && item.path === api.path);
    if (!catalog || !operation) continue;
    const resolve = specRefResolver(catalog.spec);
    const report = (path: string, allowed: unknown[]) => {
      const values = allowed.slice(0, shownValues).map(String).join(", ");
      warnings.add(`${index + 1}단계 · ${scenarioStepLabel(step)}: ${path} 값이 명세의 허용 값(${values}${allowed.length > shownValues ? ` 외 ${allowed.length - shownValues}개` : ""})에 없습니다`);
    };
    const schemas = parameterSchemas(catalog.spec, operation);
    const { pathParams, query, headers, cookies, body, multipart } = step.request;
    for (const [location, values] of [["path", pathParams], ["query", query], ["header", headers], ["cookie", cookies]] as const)
      for (const [name, value] of Object.entries(values ?? {})) {
        const parameter = operation.parameters.find(item => item.location === location && (location === "header" ? item.name.toLowerCase() === name.toLowerCase() : item.name === name));
        if (parameter) findDisallowed(schemas.get(`${location}:${parameter.name}`), value, resolve, `${location}/${name}`, report);
      }
    if (body !== undefined) findDisallowed(operation.bodySchema, body, resolve, "body", report);
    const fields = derefSpec(operation.bodySchema, resolve)?.properties as Record<string, unknown> | undefined;
    for (const field of multipart ?? []) if (field.kind === "text" && fields && Object.hasOwn(fields, field.name)) {
      const schema = derefSpec(fields[field.name], resolve);
      // A list field is sent as one part per item.
      findDisallowed(schema?.type === "array" ? schema.items : schema, field.value, resolve, `multipart/${field.name}`, report);
    }
  }
  return [...warnings].slice(0, maxWarnings);
}
