import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { Hono } from "hono";
import type { DiscoveryApiEnv } from "../../../api";
import { createProductAlertRoutes } from "../api/route";
import type { ProductAlertServices } from "../api/runtime";

export const productAlertListBinary = process.env.DISCOVERY_PRODUCT_ALERT_LIST_PARITY_BINARY;
export type Actor = NonNullable<DiscoveryApiEnv["Variables"]["actor"]>;

export const listOwner: Actor = {
  sessionId: "ses_1",
  tenantId: "tnt_identity",
  userId: "usr_owner",
  accountId: "acc_owner",
  membershipId: "mbr_1",
  roleKey: "owner",
  permissions: ["accounts.view"],
};

type StoreRow = Readonly<Record<string, unknown>> & {
  account_id: string;
  status: string;
  created_at: Date;
  updated_at: Date;
};
type Plan = { sql: string; params: unknown[] };
type RustResult =
  | ({ kind: "listed"; body: unknown } & Plan)
  | { kind: "denied"; status: number; code: string; messageKey: string }
  | { kind: "refused" };

export function productAlertListWireRows(rows: readonly StoreRow[]) {
  return rows.map(({ created_at, updated_at, ...row }) => ({
    ...row,
    created_at_ms: created_at.getTime(),
    updated_at_ms: updated_at.getTime(),
  }));
}

export function runProductAlertListFixture(binary: string, actor: Actor | null, rows: readonly StoreRow[]): RustResult {
  if (!isAbsolute(binary)) throw new Error("Expected an absolute Product Alert list fixture path.");
  const result = spawnSync(binary, [], {
    env: {},
    input: JSON.stringify({
      actor,
      rows: productAlertListWireRows(rows),
    }),
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: 10_000,
  });
  if (result.error || result.status !== 0) throw new Error("The Product Alert list fixture did not return a result.");
  return JSON.parse(result.stdout) as RustResult;
}

const statementDigest = "013d291abee51bf17f9fc3cc964d36d1e66f7866b17777fcfba384e831a1a243";

// Only the reviewed, fixed SELECT is admitted. The fixture never passes the
// child a pool, connection string, or general DB capability.
export function admitProductAlertListPlan(plan: Plan, actor: Actor): { sql: string; params: [string, false] } {
  if (
    !actor.accountId ||
    !actor.permissions.includes("accounts.view") ||
    typeof plan.sql !== "string" ||
    createHash("sha256").update(plan.sql).digest("hex") !== statementDigest ||
    !Array.isArray(plan.params) ||
    plan.params.length !== 2 ||
    plan.params[0] !== actor.accountId ||
    plan.params[1] !== false
  ) {
    throw new Error("Refused non-incumbent Product Alert list SQL or bindings.");
  }
  return { sql: plan.sql, params: [actor.accountId, false] };
}

export async function runRustProductAlertList(binary: string, read: PgQueryable, actor: Actor): Promise<unknown> {
  const proposed = runProductAlertListFixture(binary, actor, []);
  if (proposed.kind !== "listed") throw new Error("The Product Alert list fixture did not propose a read.");
  const { sql, params } = admitProductAlertListPlan(proposed, actor);
  const { rows } = await read.query<StoreRow>(sql, params);
  if (rows.some((row) => row.account_id !== actor.accountId || row.status === "deleted")) {
    throw new Error("Refused out-of-scope Product Alert list rows before mapping.");
  }
  const decoded = runProductAlertListFixture(binary, actor, rows);
  if (decoded.kind !== "listed") throw new Error("The Product Alert list fixture did not map the database rows.");
  admitProductAlertListPlan(decoded, actor);
  return decoded.body;
}

export function requestIncumbentProductAlertList(
  actor: Actor | null,
  listProductAlerts: ProductAlertServices["listProductAlerts"],
  method: "GET" | "HEAD" = "GET",
) {
  const services = { listProductAlerts } satisfies Pick<ProductAlertServices, "listProductAlerts">;
  const app = new Hono<DiscoveryApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/api/marketplace/account", createProductAlertRoutes(services as ProductAlertServices));
  return app.request("/api/marketplace/account/product-alerts?accountId=acc_wrong&includeDeleted=true", {
    method,
    headers: { "x-account-id": "acc_wrong" },
  });
}
