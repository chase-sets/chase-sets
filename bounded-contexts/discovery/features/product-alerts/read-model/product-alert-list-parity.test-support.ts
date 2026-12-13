import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import type { DiscoveryApiEnv } from "../../../api";
import { createProductAlertRoutes } from "../api/route";
import type { ProductAlertServices } from "../api/runtime";

export const productAlertListBinary = process.env.DISCOVERY_PRODUCT_ALERT_LIST_PARITY_BINARY;
export const productAlertListWireBinary = process.env.DISCOVERY_PRODUCT_ALERT_LIST_WIRE_BINARY;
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

function productAlertListWireRows(rows: readonly StoreRow[]) {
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
export function admitProductAlertListPlan(plan: unknown, actor: Actor): { sql: string; params: [string, false] } {
  if (
    !actor.accountId ||
    !actor.permissions.includes("accounts.view") ||
    !plan ||
    typeof plan !== "object" ||
    !("sql" in plan) ||
    typeof plan.sql !== "string" ||
    createHash("sha256").update(plan.sql).digest("hex") !== statementDigest ||
    !("params" in plan) ||
    !Array.isArray(plan.params) ||
    plan.params.length !== 2 ||
    plan.params[0] !== actor.accountId ||
    plan.params[1] !== false
  ) {
    throw new Error("Refused non-incumbent Product Alert list SQL or bindings.");
  }
  return { sql: plan.sql, params: [actor.accountId, false] };
}

function localProbePath(binary: string | undefined): binary is string {
  return !!binary && isAbsolute(binary) && !/^[/\\]{2}/u.test(binary);
}

export function requestCortenProductAlertList(
  binary: string,
  actor: Actor | null,
  method: "GET" | "HEAD" | "POST",
  rows: readonly StoreRow[],
  failRead = false,
) {
  if (!localProbePath(binary)) throw new Error("Expected an absolute local Product Alert Corten probe.");
  const result = spawnSync(binary, [], {
    env: {},
    input: JSON.stringify({
      actor,
      method,
      rows: productAlertListWireRows(rows),
      failRead,
      signIn: t("discovery.features.productAlerts.api.route.sign.in.to.manage.product.alerts"),
      forbidden: t("discovery.features.productAlerts.api.route.account.cannot.manage.product.alerts"),
    }),
    encoding: "utf8",
    maxBuffer: 256 * 1024,
    timeout: 10_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error("The Product Alert Corten probe refused.");
  try {
    const output: unknown = JSON.parse(result.stdout);
    if (
      output &&
      typeof output === "object" &&
      "status" in output &&
      typeof output.status === "number" &&
      "contentType" in output &&
      (typeof output.contentType === "string" || output.contentType === null) &&
      "body" in output &&
      typeof output.body === "string" &&
      "calls" in output &&
      Array.isArray(output.calls)
    ) {
      return {
        status: output.status,
        contentType: output.contentType,
        body: output.body,
        calls: output.calls as unknown[],
      };
    }
  } catch {
    // Do not attach child stdout or stderr to a failure.
  }
  throw new Error("Expected a Product Alert Corten wire result.");
}

function admitProductAlertWireRead(result: ReturnType<typeof requestCortenProductAlertList>, actor: Actor) {
  if (result.status !== 200 || result.calls.length !== 1) {
    throw new Error("Expected exactly one Product Alert Corten read.");
  }
  return admitProductAlertListPlan(result.calls[0], actor);
}

export function planCortenProductAlertList(binary: string, actor: Actor, method: "GET" | "HEAD") {
  return admitProductAlertWireRead(requestCortenProductAlertList(binary, actor, method, []), actor);
}

export async function runCortenProductAlertList(
  binary: string,
  read: PgQueryable,
  actor: Actor,
  method: "GET" | "HEAD",
) {
  // The mounted Rust handler emits its one typed plan before the fixture has
  // read anything. The child never gets the test pool or the connection URL.
  const { sql, params } = planCortenProductAlertList(binary, actor, method);
  const { rows } = await read.query<StoreRow>(sql, params);
  if (rows.some((row) => row.account_id !== actor.accountId || row.status === "deleted")) {
    throw new Error("Refused out-of-scope Product Alert list rows before mapping.");
  }
  const result = requestCortenProductAlertList(binary, actor, method, rows);
  admitProductAlertWireRead(result, actor);
  return result;
}

export const productAlertFixtureDatabase = "discovery_product_alert_list_parity";
const fixtureUrlPattern = new RegExp(
  `^postgres(?:ql)?://${productAlertFixtureDatabase}:[a-f0-9]{64}@127\\.0\\.0\\.1:([1-9][0-9]{0,4})/${productAlertFixtureDatabase}$`,
  "u",
);

export function productAlertListDatabaseConfig(raw?: string, nonce?: string, binary?: string) {
  if (raw === undefined && nonce === undefined) return undefined;
  const port = raw && raw.trim() === raw ? Number(fixtureUrlPattern.exec(raw)?.[1]) : NaN;
  if (
    !raw ||
    !Number.isInteger(port) ||
    port === 5432 ||
    port > 65_535 ||
    !nonce ||
    !/^[a-f0-9]{64}$/u.test(nonce) ||
    !localProbePath(binary)
  ) {
    throw new Error("Expected complete disposable Product Alert list parity opt-in.");
  }
  return { url: raw, marker: `product-alert-list-parity:${nonce}`, binary };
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
