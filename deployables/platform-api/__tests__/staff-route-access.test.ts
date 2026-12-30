import {
  AGENT_OAUTH_COMMERCE_SCOPES,
  ROLE_PERMISSIONS,
  resolveAgentOAuthScopedPermissions,
  resolveRolePermissions,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { PlatformOperationsServices } from "@chase-sets/platform-operations/server";
import { describe, expect, it, vi } from "vitest";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

vi.mock("@chase-sets/event-core-postgres", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/event-core-postgres")>();
  return {
    ...actual,
    createPostgresEventStore: (options: Parameters<typeof actual.createPostgresEventStore>[0]) =>
      Reflect.get(options.pool, "syntheticEventStore") ?? actual.createPostgresEventStore(options),
  };
});

const accountRoles = Object.keys(ROLE_PERMISSIONS).filter((role) => role !== "platform-admin");

/** The real app and its real middleware over one open case between two other accounts. */
async function supportCase(roleKey: string, permissions: readonly string[] = resolveRolePermissions(roleKey)) {
  const store = createInMemoryEventStore();
  const supportPage: { row: Record<string, unknown> | null } = { row: null };
  const refused = async (): Promise<never> => {
    throw new Error("This test reads only the support tables.");
  };
  const support = {
    query: async (sql: string) => {
      if (sql.includes("FROM support_order_sources")) {
        return {
          rows: [
            {
              order_id: "ord_synthetic",
              buyer_account_id: "acc_buyer",
              seller_account_id: "acc_seller",
              status: "shipped",
              total_amount: "24.00",
              delivered_at: null,
              return_context: [],
              affected_line_amounts: [{ lineId: "line_a", amount: "24.00", currencyCode: "usd" }],
            },
          ],
        };
      }
      if (sql.includes("AS delivery_unknown")) return { rows: [{ last_delivered_at: null, delivery_unknown: false }] };
      if (sql.includes("AS refund_unknown")) {
        return {
          rows: [
            {
              refund_unknown: false,
              line_ids: ["line_a"],
              item_subtotal_amount: "24.00",
              sales_tax_amount: "0.00",
              taxable_amount: "24.00",
              paid_amount: "24.00",
              refunded_amount: "0.00",
            },
          ],
        };
      }
      if (sql.includes("COUNT(*)")) return { rows: [{ count: supportPage.row ? "1" : "0" }] };
      if (sql.includes("support_request_pages")) return { rows: supportPage.row ? [supportPage.row] : [] };
      return { rows: [] };
    },
    connect: refused,
    syntheticEventStore: store.eventStore,
  } as unknown as PgTransactionalPool;
  const runtime = createPlatformApiHost({
    pools: Object.fromEntries(
      getPlatformApiContextsForRuntimeProfile("public").map((context) => [
        context,
        context === "platform-operations" ? support : { query: refused, connect: refused },
      ]),
    ),
    runtimeProfile: "public",
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  const { supportRequests } = runtime.services["platform-operations"] as PlatformOperationsServices;
  const { supportRequestId } = await supportRequests.openSupportRequest(
    { orderId: "ord_synthetic", flowType: "product-not-received", accountId: "acc_buyer" },
    { tenantId: "tnt_synthetic", audit: { forAccountId: "acc_buyer", performedByUserId: "usr_buyer" } } as never,
  );
  supportPage.row = {
    support_request_id: supportRequestId,
    order_id: "ord_synthetic",
    buyer_account_id: "acc_buyer",
    seller_account_id: "acc_seller",
    flow_type: "product-not-received",
    status: "waiting-on-seller",
    priority: "normal",
    evidence: [],
    responses: [],
    offers: [],
    affected_line_items: [],
    resolution: null,
  };
  const actor: ResolvedActor = {
    sessionId: "ses_synthetic",
    tenantId: "tnt_synthetic",
    userId: "usr_synthetic",
    accountId: "acc_unrelated",
    membershipId: "mbr_synthetic",
    roleKey,
    permissions,
  };
  const app = buildPlatformApiApp(runtime, { runtimeProfile: "public", resolveActor: async () => actor });
  const base = "/api/marketplace/support-requests/ops";
  return {
    app,
    allEvents: store.allEvents,
    supportRequestId,
    list: () => app.request(`${base}?status=unresolved`),
    read: () => app.request(`${base}/${supportRequestId}`),
    resolve: () =>
      app.request(`${base}/${supportRequestId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          resolutionType: "full-refund",
          summary: "Reviewed",
          refundAmount: "24.00",
          responsibility: "seller",
          evidenceBasis: { type: "operator-finding", reference: "support-test.finding.v1" },
          responsibilityReasonCode: "product-not-received.seller-did-not-ship",
        }),
      }),
  };
}

describe("staff support routes in the real API", () => {
  it.each(accountRoles)("answers 403 to the %s role and records nothing", async (role) => {
    const fixture = await supportCase(role);
    const before = fixture.allEvents.length;
    const answers = [await fixture.list(), await fixture.read(), await fixture.resolve()];
    expect(
      await Promise.all(answers.map(async (answer) => [answer.status, (await answer.json()).error?.code])),
    ).toEqual(answers.map(() => [403, "authorization_forbidden"]));
    expect(fixture.allEvents).toHaveLength(before);
  });

  it("serves the staff role", async () => {
    const fixture = await supportCase("platform-admin");
    const list = await fixture.list();
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ total: 1, items: [{ support_request_id: fixture.supportRequestId }] });
    const read = await fixture.read();
    expect(read.status, await read.clone().text()).toBe(200);
    const resolved = await fixture.resolve();
    expect(resolved.status, await resolved.clone().text()).toBe(200);
    expect(fixture.allEvents.map((event) => event.eventType)).toContain("support.support-request.resolved");
  });
});

/** A path that names its audience: `/ops`, `/staff`, `/operations` or `/admin` as a whole segment. */
const STAFF_PATH = /\/(?:ops|staff|operations|admin)(?:\/|$)/;

/**
 * Staff paths that do not answer an account role with a plain 403. Add one only with the reason and
 * the test that covers it.
 */
const ANSWERED_ELSEWHERE: readonly Readonly<{ path: RegExp; because: string }>[] = [
  { path: /^\/api\/auth\/admin\//, because: "Sign-in itself, before there is a role: admin-social-auth.test.ts." },
  {
    path: /^\/api\/marketplace\/operations\/(?:accounts\/:accountId\/)?seller-shipping-support$/,
    because: "The service asks the operator authority: seller-checkout-readiness/api/support.test.ts.",
  },
];

describe("every staff route in the real API", () => {
  async function refusals(roleKey: string, permissions?: readonly string[]) {
    const { app, allEvents } = await supportCase(roleKey, permissions);
    const before = allEvents.length;
    const routes = new Map(
      app.routes
        .filter(({ method, path }) => method !== "ALL" && STAFF_PATH.test(path))
        .filter(({ path }) => !ANSWERED_ELSEWHERE.some((entry) => entry.path.test(path)))
        .map(({ method, path }) => [`${method} ${path}`, { method, path }]),
    );
    const open: string[] = [];
    for (const [route, { method, path }] of routes) {
      const answer = await app.request(path.replace(/:\w+(?:\{[^}]*\})?/g, "sup_synthetic"), {
        method,
        ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: "{}" }),
      });
      if (answer.status !== 403) open.push(`${route} answered ${answer.status}`);
    }
    return { routes: [...routes.keys()], open, recorded: allEvents.slice(before) };
  }

  it.each(accountRoles)("refuses the %s role before anything else", async (role) => {
    const { routes, open, recorded } = await refusals(role);
    expect(routes).toContain("GET /api/marketplace/support-requests/ops");
    expect(routes).toContain("POST /api/channels/staff/ebay-account-deletion/lookup");
    expect(routes).toContain("GET /api/marketplace/operations/return-intake");
    expect(open).toEqual([]);
    // The evidence audit records its own refusals; nothing else is written.
    expect(recorded.filter((event) => !event.streamId.startsWith("support.evidence-access-"))).toEqual([]);
  });

  it("refuses an agent holding every scope a staff member can grant", async () => {
    const granted = resolveAgentOAuthScopedPermissions(
      AGENT_OAUTH_COMMERCE_SCOPES,
      resolveRolePermissions("platform-admin"),
    );
    expect(granted).toContain("support.manage");
    expect((await refusals("agent:platform-admin", granted)).open).toEqual([]);
  });
});
