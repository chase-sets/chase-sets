import { t } from "@chase-sets/localization";
import { expect, it } from "vitest";
import {
  type Actor,
  admitProductAlertListPlan,
  listOwner,
  productAlertFixtureDatabase,
  productAlertListBinary,
  productAlertListDatabaseConfig,
  productAlertListWireBinary,
  requestCortenProductAlertList,
  requestIncumbentProductAlertList,
  runProductAlertListFixture,
  runCortenProductAlertList,
  runRustProductAlertList,
} from "./product-alert-list-parity.test-support";
import { listProductAlerts } from "./queries";
const binary = productAlertListBinary;

function listRows() {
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
  return rows;
}

it.skipIf(!binary)("matches the mounted Discovery Product Alert list contract in Rust", async () => {
  if (!binary) throw new Error("Expected a Product Alert list fixture path.");
  const rows = listRows();
  const one = rows[0]!;
  const rust = (actor: Actor | null, fixtureRows: typeof rows) =>
    runProductAlertListFixture(binary, actor, fixtureRows);
  const compare = async (actor: Actor | null, status: number, fixtureRows: typeof rows) => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: fixtureRows };
      },
    } as never;
    const response = await requestIncumbentProductAlertList(actor, (input) => listProductAlerts(db, input));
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

  const owner = listOwner;
  await compare(null, 401, []);
  await compare({ ...owner, permissions: [] }, 403, []);
  await compare(owner, 200, rows);
  await compare({ ...owner, accountId: "acc_empty" }, 200, []);

  expect(rust(owner, [one, { ...one, account_id: "acc_wrong" }])).toEqual({ kind: "refused" });
  expect(rust(owner, [{ ...one, status: "deleted" }])).toEqual({ kind: "refused" });

  const plan = rust(owner, []);
  const expected = rust(owner, rows);
  if (plan.kind !== "listed" || expected.kind !== "listed") throw new Error("Expected Product Alert list fixtures.");
  const recorded: unknown[] = [];
  const read = {
    query: async (sql: string, params: unknown[]) => {
      recorded.push({ sql, params });
      return { rows };
    },
  } as never;
  expect(await runRustProductAlertList(binary, read, owner)).toEqual(expected.body);
  expect(recorded).toEqual([{ sql: plan.sql, params: ["acc_owner", false] }]);
});

const wireBinary = productAlertListWireBinary;

it.skipIf(wireBinary === undefined)(
  "matches the incumbent Product Alert GET/HEAD through the detached Corten router",
  async () => {
    if (!wireBinary) throw new Error("Expected an absolute local Product Alert Corten probe.");
    const rows = listRows();
    const request = (actor: Actor | null, method: "GET" | "HEAD" | "POST", selected: typeof rows, failRead = false) =>
      requestCortenProductAlertList(wireBinary, actor, method, selected, failRead);

    for (const [actor, method, status, selected] of [
      [null, "GET", 401, rows],
      [{ ...listOwner, permissions: ["catalog.view"] }, "GET", 403, rows],
      [listOwner, "GET", 200, rows],
      [{ ...listOwner, accountId: "acc_empty" }, "GET", 200, []],
      [listOwner, "HEAD", 200, rows],
      [null, "HEAD", 401, rows],
      [{ ...listOwner, permissions: [] }, "HEAD", 403, rows],
    ] as const satisfies readonly [Actor | null, "GET" | "HEAD", number, typeof rows][]) {
      const calls: { sql: string; params: unknown[] }[] = [];
      const db = {
        query: async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          return { rows: selected };
        },
      } as never;
      const incumbent = await requestIncumbentProductAlertList(actor, (input) => listProductAlerts(db, input), method);
      const expected = await incumbent.text();
      expect(incumbent.status).toBe(status);
      expect(calls.map(({ params }) => params)).toEqual(status === 200 ? [[actor?.accountId, false]] : []);
      const actual = request(actor, method, selected);
      expect(actual).toMatchObject({ status, contentType: incumbent.headers.get("content-type"), calls });
      if (method === "HEAD") {
        expect(expected).toBe("");
        expect(actual.body).toBe("");
      } else {
        expect(JSON.parse(actual.body)).toEqual(JSON.parse(expected));
      }
    }

    const one = rows[0]!;
    const verifiedReads: unknown[] = [];
    const read = {
      query: async (sql: string, params: unknown[]) => {
        verifiedReads.push({ sql, params });
        return { rows };
      },
    } as never;
    const throughPort = await runCortenProductAlertList(wireBinary, read, listOwner, "GET");
    expect(throughPort).toStrictEqual(request(listOwner, "GET", rows));
    expect(verifiedReads).toStrictEqual(throughPort.calls);
    await expect(runCortenProductAlertList(wireBinary, read, { ...listOwner, permissions: [] }, "GET")).rejects.toThrow(
      "Expected exactly one Product Alert Corten read",
    );
    expect(verifiedReads).toHaveLength(1);

    for (const response of [
      request(listOwner, "GET", [{ ...one, account_id: "acc_wrong" }]),
      request(listOwner, "GET", [{ ...one, status: "deleted" }]),
      request(listOwner, "GET", rows, true),
    ]) {
      expect(response.status).toBe(500);
      expect(response.calls).toHaveLength(1);
      expect(JSON.parse(response.body)).toEqual({
        error: { code: "internal_error", message: "Internal server error." },
      });
    }
    const write = request(listOwner, "POST", rows);
    expect(write.status).toBeGreaterThanOrEqual(400);
    expect(write.calls).toEqual([]);
  },
);

it.skipIf(!binary)("admits only the fixed Product Alert select and resolved-account bindings", () => {
  if (!binary) throw new Error("Expected a Product Alert list fixture path.");
  const plan = runProductAlertListFixture(binary, listOwner, []);
  if (plan.kind !== "listed") throw new Error("Expected a Product Alert read plan.");
  expect(admitProductAlertListPlan(plan, listOwner)).toEqual({ sql: plan.sql, params: ["acc_owner", false] });
  for (const mutant of [
    { ...plan, sql: plan.sql.replace("account_id = $1", "account_id = account_id") },
    { ...plan, sql: "DELETE FROM discovery_product_alert_pages" },
    { ...plan, params: ["acc_wrong", false] },
    { ...plan, params: ["acc_owner", true] },
    { ...plan, params: ["acc_owner", false, "extra"] },
  ]) {
    expect(() => admitProductAlertListPlan(mutant, listOwner)).toThrow("Refused non-incumbent Product Alert list");
  }
  expect(() => admitProductAlertListPlan(plan, { ...listOwner, permissions: [] })).toThrow(
    "Refused non-incumbent Product Alert list",
  );
});

it("selects PostgreSQL parity only for an explicit marked disposable fixture", () => {
  const marker = "b".repeat(64);
  const target = `postgres://${productAlertFixtureDatabase}:${"a".repeat(64)}@127.0.0.1:15432/${productAlertFixtureDatabase}`;
  const executable = process.platform === "win32" ? "C:/fixture/list_wire.exe" : "/fixture/list_wire";
  expect(productAlertListDatabaseConfig(undefined, undefined, executable)).toBeUndefined();
  expect(productAlertListDatabaseConfig(target, marker, executable)).toEqual({
    url: target,
    marker: `product-alert-list-parity:${marker}`,
    binary: executable,
  });
  for (const [url, nonce, binaryPath] of [
    [undefined, marker, executable],
    [target, undefined, executable],
    [target, "wrong", executable],
    [target, marker, undefined],
    [target, marker, "//remote/list_wire"],
    [target.replace("127.0.0.1", "localhost"), marker, executable],
    [target.replace("15432", "5432"), marker, executable],
    [target.replace("15432", "65536"), marker, executable],
    [target.replace(`/${productAlertFixtureDatabase}`, "/postgres"), marker, executable],
    [target + "?application_name=parity", marker, executable],
  ]) {
    expect(() => productAlertListDatabaseConfig(url, nonce, binaryPath)).toThrow(
      "Expected complete disposable Product Alert list parity opt-in",
    );
  }
});
