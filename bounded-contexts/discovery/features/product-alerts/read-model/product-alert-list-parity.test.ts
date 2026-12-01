import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import { expect, it } from "vitest";
import type { DiscoveryApiEnv } from "../../../api";
import { createProductAlertRoutes } from "../api/route";
import type { ProductAlertServices } from "../api/runtime";
import { listProductAlerts } from "./queries";

const binary = process.env.DISCOVERY_PRODUCT_ALERT_LIST_PARITY_BINARY;
type Actor = NonNullable<DiscoveryApiEnv["Variables"]["actor"]>;
type RustResult =
  | { kind: "listed"; sql: string; params: unknown[]; body: unknown }
  | { kind: "denied"; status: number; code: string; messageKey: string }
  | { kind: "refused" };

it.skipIf(!binary)("matches the mounted Discovery Product Alert list contract in Rust", async () => {
  if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute Product Alert list fixture path.");
  const one = {
    alert_id: "pal_b",
    account_id: "acc_owner",
    market_side: "listing",
    catalog_catalog_item_id: "cat_lotus",
    product_id: "cat_lotus::form:raw",
    selected_options: [
      { dimensionId: "form", optionId: "raw" },
      { dimensionId: null, optionId: 1, extra: true },
      { dimensionId: "form" },
      null,
      "raw",
    ],
    product_summary: null,
    threshold_amount: "10.00",
    threshold_currency_code: "USD",
    status: "active",
    created_at: new Date(-1),
    updated_at: new Date("2026-07-13T03:35:42.123Z"),
  };
  const rows = [
    one,
    {
      ...one,
      alert_id: "pal_a",
      market_side: "offer",
      selected_options: { dimensionId: "form", optionId: "graded" },
      threshold_amount: null,
      threshold_currency_code: null,
      status: "paused",
      created_at: new Date("+010000-01-01T00:00:00.008Z"),
    },
  ];
  const rust = (actor: Actor | null, fixtureRows: typeof rows) => {
    const result = spawnSync(binary, [], {
      env: {},
      input: JSON.stringify({
        actor,
        rows: fixtureRows.map(({ created_at, updated_at, ...row }) => ({
          ...row,
          created_at_ms: created_at.getTime(),
          updated_at_ms: updated_at.getTime(),
        })),
      }),
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout) as RustResult;
  };
  const compare = async (actor: Actor | null, status: number, fixtureRows: typeof rows) => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: fixtureRows };
      },
    } as never;
    const services = { listProductAlerts: (input) => listProductAlerts(db, input) } satisfies Pick<
      ProductAlertServices,
      "listProductAlerts"
    >;
    const app = new Hono<DiscoveryApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    app.route("/api/marketplace/account", createProductAlertRoutes(services as ProductAlertServices));
    const response = await app.request(
      "/api/marketplace/account/product-alerts?accountId=acc_wrong&includeDeleted=true",
      { headers: { "x-account-id": "acc_wrong" } },
    );
    expect(response.status).toBe(status);
    const body: unknown = await response.json();
    const actual = rust(actor, fixtureRows);

    if (status === 200) {
      expect(calls).toHaveLength(1);
      expect(calls[0]?.params).toEqual([actor?.accountId, false]);
      expect(actual).toEqual({ kind: "listed", ...calls[0], body });
    } else {
      expect(calls).toHaveLength(0);
      if (actual.kind !== "denied") throw new Error("Rust Product Alert read did not deny access.");
      expect(body).toEqual({ error: { code: actual.code, message: t(actual.messageKey) } });
      expect(actual.status).toBe(status);
    }
  };

  const owner: Actor = {
    sessionId: "ses_1",
    tenantId: "tnt_identity",
    userId: "usr_owner",
    accountId: "acc_owner",
    membershipId: "mbr_1",
    roleKey: "owner",
    permissions: ["accounts.view"],
  };
  await compare(null, 401, []);
  await compare({ ...owner, permissions: [] }, 403, []);
  await compare(owner, 200, rows);
  await compare({ ...owner, accountId: "acc_empty" }, 200, []);

  expect(rust(owner, [one, { ...one, account_id: "acc_wrong" }])).toEqual({ kind: "refused" });
  expect(rust(owner, [{ ...one, status: "deleted" }])).toEqual({ kind: "refused" });
});
