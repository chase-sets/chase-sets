import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgQueryResult } from "@chase-sets/event-core-postgres";
import { buildDiscoveryBuyerOfferStandingHandlers } from "./offer-standing";

const recordedAt = "2026-10-21T12:34:56.000Z";
const simpleOffer = (id: string, overrides: Record<string, unknown> = {}) => ({
  offer_id: id,
  buyer_account_id: "acc_fixture",
  catalog_catalog_item_id: "cat_fixture",
  status: "submitted",
  buyer_account_status: "active",
  buyer_offers_away: false,
  price_currency_code: "USD",
  offer_stream_version: 4,
  selected_options: [{ dimensionId: "condition", optionId: "near-mint" }],
  ...overrides,
});

type Statement = Readonly<{ sql: string; values: readonly unknown[] }>;
type Observed = { statements: Statement[]; effects: unknown[] };
type Case = Readonly<{
  suffix: "offers-disabled" | "offers-enabled";
  changed: boolean;
  pages: readonly (readonly string[])[];
  offers: Record<string, ReturnType<typeof simpleOffer>>;
}>;

const fullPage = Array.from({ length: 100 }, (_, i) => `off_fixture_${String(i + 1).padStart(3, "0")}`);
const cases: Record<string, Case> = {
  "true transition removes a submitted away offer": {
    suffix: "offers-disabled",
    changed: true,
    pages: [["off_a"]],
    offers: { off_a: simpleOffer("off_a", { buyer_offers_away: true }) },
  },
  "clear standing upserts only eligible offers": {
    suffix: "offers-enabled",
    changed: true,
    pages: [["off_a", "off_b", "off_c", "off_d", "off_e", "off_f"]],
    offers: {
      off_a: simpleOffer("off_a", { buyer_account_status: null, selected_options: { malformed: true } }),
      off_b: simpleOffer("off_b", { price_currency_code: null }),
      off_c: simpleOffer("off_c", { buyer_account_status: "suspended" }),
      off_d: simpleOffer("off_d", { offer_stream_version: 0 }),
      off_e: simpleOffer("off_e", { status: "paused" }),
    },
  },
  "no transition does not query or record offers": {
    suffix: "offers-enabled",
    changed: false,
    pages: [],
    offers: {},
  },
  "no submitted rows terminates without an effect": {
    suffix: "offers-disabled",
    changed: true,
    pages: [[]],
    offers: {},
  },
  "full page resumes from the last offer on an independent page": {
    suffix: "offers-enabled",
    changed: true,
    pages: [fullPage, ["off_fixture_101"]],
    offers: {
      off_fixture_100: simpleOffer("off_fixture_100"),
      off_fixture_101: simpleOffer("off_fixture_101"),
    },
  },
};

function fixtureEvent(suffix: Case["suffix"]) {
  return buildTransportEvent(
    `marketplace.seller-listing-availability.${suffix}`,
    { accountId: "acc_fixture" },
    {
      id: "evt_offer_standing",
      streamId: "marketplace.seller-listing-availability-acc_fixture",
      streamVersion: 7,
      globalPosition: "19",
      timing: { occurredAt: recordedAt, recordedAt },
    },
  );
}

async function incumbent(test: Case): Promise<Observed> {
  const observed: Observed = { statements: [], effects: [] };
  const pages = [...test.pages];
  const db: PgQueryable = {
    async query<Row>(sql: string, values: readonly unknown[] = []): Promise<PgQueryResult<Row>> {
      const text = sql.trim();
      let rows: unknown[];
      if (text.startsWith("WITH previous AS")) {
        observed.statements.push({ sql, values });
        rows = test.changed ? [{ account_id: "acc_fixture" }] : [];
      } else if (text.startsWith("SELECT offer_id")) {
        observed.statements.push({ sql, values });
        const page = pages.shift();
        if (!page) throw new Error("Unexpected submitted offer page");
        rows = page.map((offer_id) => ({ offer_id }));
      } else if (text.startsWith("SELECT") && text.includes("LEFT JOIN discovery_buyer_offer_standing")) {
        observed.statements.push({ sql, values });
        const offer = test.offers[String(values[0])];
        rows = offer ? [offer] : [];
      } else if (text.startsWith("INSERT INTO realtime_projection_outbox (")) {
        observed.effects.push({
          sourceGlobalPosition: values[0],
          projectionName: values[1],
          patchKey: values[2],
          recordedAt: values[5],
          patch: JSON.parse(String(values[4])),
        });
        rows = [{ outbox_id: "1" }];
      } else if (
        [
          "SELECT pg_advisory_xact_lock(",
          "DELETE FROM realtime_projection_outbox_topics",
          "DELETE FROM realtime_projection_topic_heads",
          "INSERT INTO realtime_projection_outbox_topics",
          "INSERT INTO realtime_projection_topic_heads",
          "SELECT pg_notify(",
        ].some((prefix) => text.startsWith(prefix))
      ) {
        rows = [];
      } else {
        throw new Error("Unexpected incumbent offer-standing fixture query");
      }
      return { rows: rows as Row[], rowCount: rows.length };
    },
  };
  const event = fixtureEvent(test.suffix);
  const handler = buildDiscoveryBuyerOfferStandingHandlers(db)[event.type];
  if (!handler) throw new Error("Unregistered incumbent offer-standing event");
  await handler(event);
  expect(pages).toHaveLength(0);
  return observed;
}

const binary = process.env.DISCOVERY_OFFER_STANDING_PARITY_BINARY;
const normalized = (statement: Statement) => ({ ...statement, sql: statement.sql.replace(/\s+/gu, " ").trim() });

it("does not publish when the version-fenced update returns no transition", async () => {
  const result = await incumbent(cases["no transition does not query or record offers"]!);
  expect(result.statements).toHaveLength(1);
  expect(result.statements[0]?.values).toEqual(["acc_fixture", false, 7]);
  expect(result.effects).toEqual([]);
});

it.skipIf(!binary).each(Object.entries(cases))("%s", async (_label, test) => {
  if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute offer-standing parity executable path");
  const expected = await incumbent(test);
  const actual = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify({ ...test, event: fixtureEvent(test.suffix) }),
      env: {},
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 256 * 1024,
    }),
  ) as Observed;
  expect(actual.statements.map(normalized)).toStrictEqual(expected.statements.map(normalized));
  expect(actual.effects).toStrictEqual(expected.effects);
  if (test.pages[0]?.length === 100) {
    expect(actual.statements.at(-2)?.values).toEqual(["acc_fixture", "off_fixture_100"]);
    expect(actual.effects).toHaveLength(2);
  }
});
