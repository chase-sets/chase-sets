import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  legacyPublicPresencePromoBarSeedMessages,
  promoBarLegacySeedMigrations,
  publicPresencePromoBarScenarioMessages,
  seedPublicPresencePromoBarMessages,
  type PromoBarSeedMessage,
} from "../features/promo-bar/api/seed";
import { module as publicPresenceModule } from "../index";

type Row = {
  id: string;
  title: string;
  description: string | null;
  href: string | null;
  link_label: string | null;
  tone: string;
  is_active: boolean;
  display_order: number;
  starts_at: string | null;
  ends_at: string | null;
  updated_at: string;
};

/**
 * Holds promo rows and applies the seed's own SQL: the INSERT column list and the ON CONFLICT
 * assignments are read from the statement text, so the test follows what the seed writes.
 */
function createPromoTable(initial: readonly Row[] = []) {
  const rows = new Map(initial.map((row) => [row.id, { ...row }]));
  let clock = 0;
  const now = () => `2026-12-17 00:00:${String(++clock).padStart(2, "0")}.123456+00`;
  const statements: string[] = [];
  const db: PgQueryable = {
    async query<Result>(sql: string, values: readonly unknown[] = []) {
      statements.push(sql);
      const result = (resultRows: unknown[], rowCount = resultRows.length) => ({
        rows: resultRows as Result[],
        rowCount,
      });
      if (sql.startsWith("SET LOCAL")) return result([]);
      if (sql.includes("INSERT INTO public_presence_promo_bar_messages")) {
        const columns = /\(([^)]*)\)\s*VALUES/
          .exec(sql)![1]!
          .split(",")
          .map((column) => column.trim());
        const tokens = /VALUES\s*\(([\s\S]*?)\)\s*ON CONFLICT/
          .exec(sql)![1]!
          .split(",")
          .map((token) => token.trim());
        const insert: Record<string, unknown> = { starts_at: null, ends_at: null };
        columns.forEach((column, index) => {
          const token = tokens[index]!;
          insert[column] = token.startsWith("$")
            ? values[Number(token.slice(1)) - 1]
            : token === "true"
              ? true
              : token === "now()"
                ? now()
                : token;
        });
        const existing = rows.get(String(insert.id));
        if (!existing) {
          rows.set(String(insert.id), insert as Row);
          return result([], 1);
        }
        const assignments = /DO UPDATE\s+SET([\s\S]*)$/.exec(sql)![1]!;
        for (const [, column, expression] of assignments.matchAll(/(\w+)\s*=\s*(excluded\.\w+|now\(\)|true|false)/g)) {
          (existing as Record<string, unknown>)[column!] = expression!.startsWith("excluded.")
            ? insert[expression!.slice("excluded.".length)]
            : expression === "now()"
              ? now()
              : expression === "true";
        }
        return result([], 1);
      }
      if (sql.includes("SELECT id, title") && sql.includes("FOR UPDATE")) {
        const ids = values[0] as string[];
        return result(
          [...rows.values()]
            .filter((row) => ids.includes(row.id))
            .sort((left, right) => left.id.localeCompare(right.id))
            .map(({ updated_at, ...row }) => ({ ...row, updated_at_text: updated_at })),
        );
      }
      if (sql.includes("SET is_active = false")) {
        const row = rows.get(String(values[0]));
        if (!row || !row.is_active || row.updated_at !== values[1]) return result([], 0);
        row.is_active = false;
        row.updated_at = now();
        return result([], 1);
      }
      throw new Error(`Unexpected SQL in the promo table fake: ${sql}`);
    },
  };
  return { db, rows, statements };
}

function seededRow(message: PromoBarSeedMessage): Row {
  return {
    id: message.id,
    title: message.title,
    description: message.description,
    href: message.href,
    link_label: message.linkLabel,
    tone: message.tone,
    is_active: true,
    display_order: message.displayOrder,
    starts_at: null,
    ends_at: null,
    updated_at: "2026-11-01 00:00:00.654321+00",
  };
}

const [legacyShipping, legacyFees] = legacyPublicPresencePromoBarSeedMessages as readonly [
  PromoBarSeedMessage,
  PromoBarSeedMessage,
];

async function retireLegacyClaims(db: PgQueryable) {
  const [migration] = promoBarLegacySeedMigrations;
  expect(migration?.statements).toEqual([]);
  await migration!.dataStep!(db);
}

describe("promo bar seed", () => {
  it("publishes no announcement on production-like bootstrap", async () => {
    const table = createPromoTable();

    await seedPublicPresencePromoBarMessages(table.db, {
      enabledDataProfiles: ["critical-bootstrap", "catalog-integration-bootstrap"],
      environmentName: "production",
    });

    expect(table.statements).toEqual([]);
  });

  it("seeds local fixtures that state no unpublished number and link to published articles", async () => {
    const table = createPromoTable();

    await seedPublicPresencePromoBarMessages(table.db, {
      enabledDataProfiles: ["critical-bootstrap", "scenario-seed"],
      environmentName: "local",
    });

    expect(
      [...table.rows.values()].map(({ id, href, is_active, display_order }) => ({
        id,
        href,
        is_active,
        display_order,
      })),
    ).toEqual([
      {
        id: "pbm_scenario_shipping_allowance",
        href: "/help/getting-started/frequently-asked-questions#how-does-shipping-work",
        is_active: true,
        display_order: 10,
      },
      { id: "pbm_scenario_seller_fees", href: "/sales-fees", is_active: true, display_order: 20 },
    ]);
    for (const message of publicPresencePromoBarScenarioMessages) {
      expect(`${message.title} ${message.description}`).not.toMatch(/\d/);
      expect(legacyPublicPresencePromoBarSeedMessages.map((legacy) => legacy.id)).not.toContain(message.id);
    }
  });

  it("keeps an operator-deactivated seeded announcement off after a reseed", async () => {
    const table = createPromoTable();
    const options = { enabledDataProfiles: ["scenario-seed"] as const, environmentName: "local" };
    await seedPublicPresencePromoBarMessages(table.db, options);
    const shipping = table.rows.get("pbm_scenario_shipping_allowance")!;
    shipping.is_active = false;
    shipping.tone = "warning";

    await seedPublicPresencePromoBarMessages(table.db, options);

    expect(table.rows.get("pbm_scenario_shipping_allowance")).toMatchObject({ is_active: false, tone: "success" });
    expect(table.rows.get("pbm_scenario_seller_fees")).toMatchObject({ is_active: true });
  });

  it("turns off unchanged legacy claims and leaves edited or operator-authored rows alone", async () => {
    const operatorRow: Row = { ...seededRow(legacyFees), id: "pbm_operator_launch", title: "Launch week" };
    const editedFees: Row = { ...seededRow(legacyFees), title: "See seller fees for beta listings." };
    const table = createPromoTable([seededRow(legacyShipping), editedFees, operatorRow]);

    await retireLegacyClaims(table.db);

    expect(table.rows.get(legacyShipping.id)).toMatchObject({ is_active: false });
    expect(table.rows.get(legacyFees.id)).toEqual(editedFees);
    expect(table.rows.get(operatorRow.id)).toEqual(operatorRow);
  });

  it.each([
    ["re-scheduled", { starts_at: "2026-12-01 00:00:00+00" }],
    ["re-ordered", { display_order: 5 }],
    ["re-linked", { href: "/help/buying/order-protection" }],
    ["already turned off", { is_active: false }],
  ] as const)("leaves a legacy claim an operator %s untouched", async (_change, edit) => {
    const edited: Row = { ...seededRow(legacyShipping), ...edit };
    const table = createPromoTable([edited]);

    await retireLegacyClaims(table.db);

    expect(table.rows.get(legacyShipping.id)).toEqual(edited);
  });

  it("retires the legacy claims through the schema migration ledger, once per database", () => {
    expect(publicPresenceModule.schemaMigrations?.map((migration) => migration.migrationId)).toContain(
      "20261217_public_presence_promo_bar_retire_unbacked_seed_claims",
    );
  });

  it("skips when selected data profiles do not include scenario seed", async () => {
    const table = createPromoTable();

    await seedPublicPresencePromoBarMessages(table.db, {
      enabledDataProfiles: ["catalog-integration-bootstrap"],
      environmentName: "local",
    });

    expect(table.statements).toEqual([]);
  });
});
