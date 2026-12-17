// @vitest-environment jsdom

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AUTH_SESSION_STATUSES } from "../features/sessions/ui/list-filters";

const authRoot = path.resolve(import.meta.dirname, "..");
const rawValuePattern =
  /account_type|role_key|auth_methods|authentication_method|policy_key|recorded_at|withdrawn_at|updated_at|expires_at|last_used_at|[.]status/;

const expectedHitsByFile = {
  "features/agent-grants/ui/agent-grant-detail-page.tsx": 6,
  "features/agent-grants/ui/agent-grant-list-page.tsx": 1,
  "features/invitation-acceptance/ui/invitation-acceptance-page.tsx": 4,
  "features/registration/ui/guest-payment-claim-error-boundary.tsx": 5,
  "features/registration/ui/register-page.tsx": 7,
} as const;

const machineOnlyFiles = new Set([
  "features/invitation-acceptance/ui/invitation-acceptance-page.tsx",
  "features/registration/ui/register-page.tsx",
]);
const machineOnlyLine =
  /(?:===|!==|defaultValue=|\.filter\(|filters\.status|key:\s*"|HiddenInput|\.length|\.map\(|(?:error|readError)\.status)/;
const visibleLabelLine = /(?:Label\(|formatDate(?:Time)?\(|header:\s*t\(|label[=:]\s*\{?t\(|status\.filter\.)/;

type Disposition = "VISIBLE_LABEL" | "MACHINE_ONLY" | "OPERATOR_REFERENCE";
type CensusHit = Readonly<{ file: string; line: number; source: string }>;

function productionSources(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const fullPath = path.join(directory, entry);
    if (statSync(fullPath).isDirectory()) {
      return ["tests", "node_modules"].includes(entry) ? [] : productionSources(fullPath);
    }
    return entry.endsWith(".tsx") && !entry.endsWith(".test.tsx") ? [fullPath] : [];
  });
}

function census(): CensusHit[] {
  return productionSources(authRoot).flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((source, index) =>
        rawValuePattern.test(source)
          ? [
              {
                file: path.relative(authRoot, file).replaceAll("\\", "/"),
                line: index + 1,
                source: source.trim(),
              },
            ]
          : [],
      ),
  );
}

function classify(hit: CensusHit): Disposition {
  if (!(hit.file in expectedHitsByFile)) {
    throw new Error(`Unclassified Auth raw-value hit: ${hit.file}:${hit.line}`);
  }
  if (machineOnlyFiles.has(hit.file)) {
    return "MACHINE_ONLY";
  }
  if (visibleLabelLine.test(hit.source)) {
    return "VISIBLE_LABEL";
  }
  if (machineOnlyLine.test(hit.source)) {
    return "MACHINE_ONLY";
  }
  throw new Error(`Unclassified Auth raw-value hit: ${hit.file}:${hit.line}`);
}

describe("Auth human-readable values", () => {
  it("reconciles every current Identity/Auth visible-machine-value caller", () => {
    const hits = census();
    const counts = Object.fromEntries(
      Object.keys(expectedHitsByFile).map((file) => [file, hits.filter((hit) => hit.file === file).length]),
    );
    const partition = hits.map((hit) => ({ ...hit, disposition: classify(hit) }));

    expect(hits).toHaveLength(23);
    expect(counts).toEqual(expectedHitsByFile);
    expect(partition).toHaveLength(hits.length);
    expect(
      partition
        .filter((hit) => hit.file === "features/registration/ui/guest-payment-claim-error-boundary.tsx")
        .map((hit) => hit.disposition),
    ).toEqual(Array(5).fill("MACHINE_ONLY"));
    expect(
      partition.every((hit) => ["VISIBLE_LABEL", "MACHINE_ONLY", "OPERATOR_REFERENCE"].includes(hit.disposition)),
    ).toBe(true);
    expect(() =>
      classify({ file: "features/sessions/ui/session-list-page.tsx", line: 999, source: "row.status" }),
    ).toThrow(/Unclassified Auth raw-value hit/);
  });

  it("keeps operator references off customer surfaces", () => {
    const agentGrantListSource = readFileSync(
      path.join(authRoot, "features/agent-grants/ui/agent-grant-list-page.tsx"),
      "utf8",
    );
    expect(agentGrantListSource).not.toMatch(/user_id|account_id|session_id/);
  });

  it("preserves raw filter order", () => {
    expect(AUTH_SESSION_STATUSES).toEqual(["active", "revoked", "expired"]);
  });
});
