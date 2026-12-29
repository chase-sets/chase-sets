import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it } from "vitest";
import { compareDrawn } from "../../../tests/native-parity";
import { economicsPolicy } from "../domain/policy";
import { answerPage, reached, unreached } from "../tests/economics-answers";
import { generatePage, type EconomicsPage, type GeneratedPage } from "../tests/economics-generator";
import type { EconomicsTransactionReads } from "./services";

// The absolute path of the Economics resolver's built `pricing_economics_parity` example.
const binary = process.env.PRICING_ECONOMICS_PARITY_BINARY ?? "";
/** Enough pages to expect every outcome. */
const ENOUGH_PAGES = 5_000;
// Page n is drawn from the first seed plus n, so one page alone replays with its seed and a count of 1.
const firstSeed = Number(process.env.PRICING_ECONOMICS_PARITY_SEED ?? 1);
const pages = Number(process.env.PRICING_ECONOMICS_PARITY_PAGES ?? ENOUGH_PAGES);

/** A database whose every query finds the page's rows of the table it reads. */
function databaseOf({ evidence }: EconomicsPage): PgQueryable {
  const rowsOf = (sql: string, params: readonly unknown[]): readonly unknown[] => {
    const [key, itemId, catalogItemId] = params as [string, string, string];
    if (sql.includes("FROM pricing_inventory_acquisition_lots"))
      return (evidence.acquisitions[key] ?? []).map((row) => ({
        ...row,
        account_id: key,
        occurrence_kind: "occurred",
        occurrence_source: "seller-supplied",
      }));
    if (sql.includes("FROM pricing_market_trades"))
      return (evidence.sales[key] ?? []).map((row) => ({ ...row, seller_account_id: key, excluded: false }));
    if (sql.includes("FROM pricing_inventory_item_inputs"))
      return [evidence.stock[itemId]].filter(
        (row) => row?.seller_account_id === key && row.catalog_catalog_item_id === catalogItemId,
      );
    if (sql.includes("FROM event_subscription_checkpoints"))
      return Object.entries(evidence.checkpoints).map(([checkpoint_key, [position, updated_at]]) => ({
        checkpoint_key,
        last_global_position: String(position),
        updated_at,
      }));
    if (sql.includes("FROM commercial_terms_account_pages"))
      return [evidence.accounts[key]].flatMap((row) => (row ? { ...row, account_id: key } : []));
    if (/AS (?:schedule|agreement)_id/.test(sql))
      return (evidence.rates[key] ?? []).map((row) => ({
        ...row,
        schedule_id: row.document_id,
        agreement_id: row.document_id,
      }));
    assert(sql.includes("FROM platform_policy_documents") && key === economicsPolicy.policyKey, sql);
    return evidence.documents;
  };
  return {
    query: async (sql: string, params: readonly unknown[] = []) => ({ rows: rowsOf(sql, params) }),
  } as unknown as PgQueryable;
}

function incumbent(generated: GeneratedPage, told?: string[]) {
  const db = databaseOf(generated.page);
  const readStream = async ({ streamId }: Readonly<{ streamId: string }>) =>
    (generated.page.evidence.overrides[streamId] ?? []).map(([eventType, payload], index) => ({
      streamVersion: index + 1,
      eventType,
      payload,
    }));
  return answerPage(generated, { db, readStream } as unknown as EconomicsTransactionReads, db, told);
}

/**
 * Generated pages cut down to what each outcome takes, one to a line with its answers and what Commercial Terms said of
 * an account without terms. The native resolver's own tests answer the same lines, so neither side changes alone. After
 * an intended change, run this file with `-u`.
 */
const recordedPages = "../tests/recorded-economics.ndjson";

describe("the recorded Economics pages", () => {
  it("reach every outcome and are answered as recorded", async () => {
    const seen = new Set<string>();
    let answered = "";
    for (const line of readFileSync(new URL(recordedPages, import.meta.url), "utf8")
      .trimEnd()
      .split("\n")) {
      const { defect, page } = JSON.parse(line) as GeneratedPage;
      const told: string[] = [];
      const answers = await incumbent({ defect, page }, told);
      for (const outcome of reached(answers, { defect, page })) seen.add(outcome);
      answered += `${JSON.stringify({ defect, page, answers, told })}\n`;
    }
    expect(unreached(seen)).toEqual([]);
    await expect(answered).toMatchFileSnapshot(recordedPages);
  });
});

describe.skipIf(!binary)("the native Economics resolver", () => {
  it(`answers ${pages} generated pages as the TypeScript does`, { timeout: 3_600_000 }, async () => {
    const seen = await compareDrawn({
      binary,
      firstSeed,
      count: pages,
      draw: generatePage,
      request: ({ page }) => page,
      answer: (drawn) => incumbent(drawn),
      reached,
    });
    if (pages >= ENOUGH_PAGES) expect(unreached(seen)).toEqual([]);
  });
});
