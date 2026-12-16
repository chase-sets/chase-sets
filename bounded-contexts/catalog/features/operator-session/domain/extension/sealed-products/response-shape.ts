import type { z } from "zod";

// A closed, value-free description of why a provider response failed one of the
// collector's own schemas. Paths keep only this code's schema keys (array positions
// become "*"), and values are reduced to their JSON kind, so no provider text,
// identifiers or prices leave the browser.
export const sealedShapeStages = ["search", "detail"] as const;
export const sealedShapeKinds = ["missing", "null", "string", "number", "boolean", "array", "object"] as const;
export const sealedShapeIssueCodes = [
  "invalid_type",
  "too_big",
  "too_small",
  "invalid_format",
  "not_multiple_of",
  "unrecognized_keys",
  "invalid_union",
  "invalid_key",
  "invalid_element",
  "invalid_value",
  "custom",
] as const;
export const sealedShapeLimits = { maxIssues: 8, maxPathLength: 160 } as const;
export const sealedShapePathPattern = /^(?:\$|[A-Za-z0-9*?]+(?:\.[A-Za-z0-9*?]+)*)$/;

export type SealedShapeIssue = Readonly<{
  stage: (typeof sealedShapeStages)[number];
  path: string;
  issue: (typeof sealedShapeIssueCodes)[number];
  received: (typeof sealedShapeKinds)[number];
}>;

const schemaKey = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

function kindAt(body: unknown, path: readonly PropertyKey[]): SealedShapeIssue["received"] {
  let value = body;
  for (const segment of path) {
    if (typeof value !== "object" || value === null || typeof segment === "symbol" || !Object.hasOwn(value, segment))
      return "missing";
    value = (value as Record<PropertyKey, unknown>)[segment];
  }
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const kind = typeof value;
  return kind === "string" || kind === "number" || kind === "boolean" || kind === "object" ? kind : "missing";
}

export function describeSealedShape(
  stage: SealedShapeIssue["stage"],
  body: unknown,
  error: z.ZodError,
): SealedShapeIssue[] {
  const issues = new Map<string, SealedShapeIssue>();
  for (const issue of error.issues) {
    if (issues.size >= sealedShapeLimits.maxIssues) break;
    const path =
      issue.path
        .map((segment) =>
          typeof segment === "number" ? "*" : typeof segment === "string" && schemaKey.test(segment) ? segment : "?",
        )
        .join(".")
        .slice(0, sealedShapeLimits.maxPathLength)
        .replace(/\.+$/, "") || "$";
    const code = (sealedShapeIssueCodes as readonly string[]).includes(issue.code)
      ? (issue.code as SealedShapeIssue["issue"])
      : "custom";
    const entry: SealedShapeIssue = { stage, path, issue: code, received: kindAt(body, issue.path) };
    issues.set(`${entry.stage}|${entry.path}|${entry.issue}|${entry.received}`, entry);
  }
  return [...issues.values()];
}
