import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

type FixtureActor = Readonly<{ accountId: string; permissions: readonly string[] }>;
type FixtureDecision =
  | { expectedStatus: 401; actor: null }
  | { expectedStatus: 403 | 404; actor: FixtureActor }
  | { expectedStatus: 200; actor: FixtureActor; catalogItemId: string };

export type SellerOverlayFixtureScope = Readonly<{
  itemReference: string;
  selectedListingId: string | null;
}> &
  FixtureDecision;

type FixtureSelect = { digest: string; params: readonly string[]; offerRows?: true };

export function sellerOverlayFixturePlan(scope: SellerOverlayFixtureScope): FixtureSelect[] {
  if (!scope.actor) return [];
  const reference = {
    digest: "f875e49b69d69e05b395a630f0b224706609c2c3eb4af13de6cdb760b03e4aad",
    params: [scope.itemReference],
  };
  if (scope.expectedStatus !== 200) return [reference];
  const item = [scope.actor.accountId, scope.catalogItemId];
  const queries: FixtureSelect[] = [
    reference,
    { digest: "969ec8ba9d0926286747adf93136a2b4a2f3c98c7da477b5eb756bbbca9410e5", params: item, offerRows: true },
    { digest: "3ba77ad5d307ec72a9a44371eadf2bfd9e8717df88b7696c5e1add0a19e7bc37", params: item },
    { digest: "c2750b558fcf2562d541c4592a599e11d87a30c4327a8ab8b1f193e26d54a2d7", params: [scope.actor.accountId] },
  ];
  if (scope.selectedListingId) {
    queries.push({
      digest: "9a62e9dccfe58fd5da66e83d3c549d6c68aea2b85471c8166bcaeaaffeb50087",
      params: [scope.selectedListingId, ...item],
    });
  }
  return queries;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseFixtureOutput(line: string): unknown {
  if (Buffer.byteLength(line) >= 256 * 1024) throw new Error("Oversized seller-overlay fixture output.");
  try {
    return JSON.parse(line) as unknown;
  } catch {
    throw new Error("Invalid seller-overlay fixture output.");
  }
}

export function checkSellerOverlayFixtureSelect(plan: readonly FixtureSelect[], step: number, message: unknown) {
  const expected = plan[step];
  if (
    !expected ||
    !isRecord(message) ||
    message.kind !== "query" ||
    typeof message.sql !== "string" ||
    message.step !== step ||
    createHash("sha256").update(message.sql.replaceAll("\r\n", "\n")).digest("hex") !== expected.digest
  ) {
    throw new Error("Refused unexpected seller-overlay fixture statement or bindings.");
  }
  return { sql: message.sql, params: expected.params, offerRows: expected.offerRows };
}

export function decodeSellerOverlayOfferEpoch(row: Record<string, unknown>) {
  // node-postgres decodes int8 as text. Keep null for the native mapper to reject.
  const text = row.rank_created_at_ms;
  if (text === null) return row;
  if (typeof text !== "string" || !/^-?[0-9]+$/.test(text)) throw new Error("Invalid fixture offer rank epoch.");
  const value = Number(text);
  if (!Number.isSafeInteger(value) || Math.abs(value) > 8_640_000_000_000_000) {
    throw new Error("Invalid fixture offer rank epoch.");
  }
  return { ...row, rank_created_at_ms: value };
}

export async function compareRustSellerOverlayFixture(
  executable: string,
  read: PgQueryable,
  scope: SellerOverlayFixtureScope,
  body: unknown,
) {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute seller-overlay parity binary path.");
  const child = spawn(executable, { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(null));
  });
  child.stdin.on("error", () => {
    // The exit and complete-transcript checks report early closure.
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const plan = sellerOverlayFixturePlan(scope);
  let step = 0;
  let matched = false;
  try {
    child.stdin.write(
      JSON.stringify({
        itemReference: scope.itemReference,
        selectedListingId: scope.selectedListingId,
        actor: scope.actor,
        bindings: plan.map(({ params }) => params),
        expected: { kind: "result", status: scope.expectedStatus, body },
      }) + "\n",
    );
    for await (const line of lines) {
      const message = parseFixtureOutput(line);
      if (matched || !isRecord(message)) throw new Error("Unexpected seller-overlay fixture output.");
      if (message.kind === "matched") {
        if (step !== plan.length || Object.keys(message).length !== 1) {
          throw new Error("Incomplete seller-overlay parity transcript.");
        }
        matched = true;
        child.stdin.end();
        continue;
      }
      const query = checkSellerOverlayFixtureSelect(plan, step, message);
      step += 1;
      const { rows } = await read.query(query.sql, query.params);
      child.stdin.write(JSON.stringify(query.offerRows ? rows.map(decodeSellerOverlayOfferEpoch) : rows) + "\n");
    }
    if ((await closed) !== 0 || !matched) throw new Error("Seller-overlay parity worker did not match.");
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}
