import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ResolvedActor } from "./auth";
import { ProviderAdapterError, ProviderTimeoutError } from "@chase-sets/http/provider-errors";
import { createMemoryPlatformIdempotencyStore, IDEMPOTENCY_OUTCOME_UNKNOWN } from "./idempotency";
import { createMcpRoutes, type McpAuditRecord, type McpToolHandler } from "./mcp";

const GENERAL = "Internal server error.";
const actor: ResolvedActor = {
  sessionId: "sess_1",
  tenantId: "tenant_1",
  userId: "user_1",
  accountId: "account_1",
  membershipId: "member_1",
  roleKey: "manager",
  permissions: ["inventory.view", "orders.manage", "orders.view", "payouts.request", "payouts.view"],
};
const TOOL = "settlement.request-payout";
const RESOURCE = "chase-sets://inventory/{accountId}/import-batches/{batchId}";

const coded = (message: string, code: string, name = "Error") => Object.assign(new Error(message), { code, name });
const internal: [string, unknown][] = [
  ["unhandled variant", coded('Unhandled variant: {"type":"x","city":"Chicago"}', "", "SettlementDomainError")],
  ["database error", coded('relation "secret_table" does not exist', "42P01", "error")],
  ["event-store failure", coded("Failed to append events to Postgres event store.", "infrastructure_failure")],
  ["TypeError", new TypeError("Cannot read properties of undefined (reading 'id')")],
  ["SyntaxError", new SyntaxError("Unexpected token 'C', \"Chicago\" is not valid JSON")],
];
const refusals: [string, unknown][] = [
  ["plain refusal", new Error("accountId is required.")],
  ["domain error", coded("Amount must be positive.", "", "SettlementDomainError")],
  ["refusal with a code", coded("Offer is not open for acceptance.", "offer_not_open", "ReadinessError")],
  ["concurrency conflict", coded("Expected version mismatch.", "concurrency_conflict")],
];

function appWith(options: Parameters<typeof createMcpRoutes>[0]) {
  const audits: McpAuditRecord[] = [];
  const app = new Hono<{ Variables: { actor: ResolvedActor } }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", createMcpRoutes({ ...options, audit: (record) => void audits.push(record) }));
  const call = async (method: string, params: unknown) => {
    const response = await app.request("/", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: "request_1", method, params }),
    });
    return (await response.json()) as {
      result?: { isError?: boolean; content: { text: string }[] };
      error?: { code: number; message: string };
    };
  };
  return { audits, call };
}

const payout = {
  name: TOOL,
  arguments: {
    accountId: "account_1",
    amount: "25.00",
    reason: "Seller requested payout.",
    idempotencyKey: "idem_1",
    confirmationText: "Request Payout.",
  },
  confirmation: { confirmed: true, text: "Request Payout." },
};
const failing = (error: unknown) =>
  vi.fn(async () => {
    throw error;
  });

describe("MCP answers to a failure", () => {
  const log = vi.spyOn(console, "error");
  beforeEach(() => {
    log.mockReset();
    log.mockImplementation(() => undefined);
  });
  afterEach(() => log.mockReset());

  it.each(internal)("answers a tool call in general words and logs it: %s", async (_name, error) => {
    const handler = failing(error);
    const { audits, call } = appWith({ toolHandlers: { [TOOL]: handler } });

    const first = await call("tools/call", payout);
    const replay = await call("tools/call", payout);

    // The payout may have been requested before the failure, so its key is kept and the answer says so.
    expect(first.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: `${GENERAL} ${IDEMPOTENCY_OUTCOME_UNKNOWN}` }],
    });
    expect(replay.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "A matching MCP tool call is already in progress. Retry later." }],
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(audits[0]).toMatchObject({ outcome: "failed", reason: "internal-error" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain(TOOL);
  });

  const unconfirmed = `An outside provider didn't confirm this request. ${IDEMPOTENCY_OUTCOME_UNKNOWN}`;
  it.each<[string, Error]>([
    ["no answer in time", new ProviderTimeoutError(10_000)],
    ["a server error", new ProviderAdapterError("provider_unavailable", "secret words", 503)],
    ["an unreadable answer", new ProviderAdapterError("unknown", "secret words", 200)],
    ["a key held for another request", ProviderAdapterError.idempotencyConflict("secret words", 400)],
    ["no answer, told in the tool's own words", new Error("Try again.", { cause: new ProviderTimeoutError(10_000) })],
  ])("keeps the key when a provider may have made the change: %s", async (_name, error) => {
    const handler = failing(error);
    const { audits, call } = appWith({ toolHandlers: { [TOOL]: handler } });

    const first = await call("tools/call", payout);
    const replay = await call("tools/call", payout);

    expect(first.result).toMatchObject({ isError: true, content: [{ type: "text", text: unconfirmed }] });
    expect(replay.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "A matching MCP tool call is already in progress. Retry later." }],
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(audits[0]).toMatchObject({ outcome: "failed", reason: "provider-error" });
  });

  it.each([
    ["a refusal for good", ProviderAdapterError.definitiveRefusal("secret words", 400, "amount_too_small")],
    ["an access fault", new ProviderAdapterError("authentication", "secret words", 401)],
    ["too many requests", new ProviderAdapterError("provider_unavailable", "secret words", 429)],
    ["a setting of ours", new ProviderAdapterError("configuration", "secret words")],
  ])("keeps the answer when a provider did not make the change: %s", async (_name, error) => {
    const handler = failing(error);
    const { call } = appWith({ toolHandlers: { [TOOL]: handler } });

    const first = await call("tools/call", payout);
    const replay = await call("tools/call", payout);

    const text = "An outside provider couldn't complete this request. Try again later.";
    expect(first.result).toMatchObject({ isError: true, content: [{ type: "text", text }] });
    expect(replay.result).toEqual(first.result);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("keeps the key of a change whose COMMIT got no answer, and does not run it again", async () => {
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql === "COMMIT") throw coded("participation query timed out", "concurrency_conflict");
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as PgTransactionalPool;
    const handler = vi.fn(() => withPgTransaction(pool, async () => undefined));
    const idempotencyStore = createMemoryPlatformIdempotencyStore();
    const complete = vi.spyOn(idempotencyStore, "complete");
    const { call } = appWith({ toolHandlers: { [TOOL]: handler }, idempotencyStore });

    expect((await call("tools/call", payout)).result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: `${GENERAL} ${IDEMPOTENCY_OUTCOME_UNKNOWN}` }],
    });
    await call("tools/call", payout);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
  });

  it.each<[string, unknown, string]>([
    ["a failure of ours", internal[1]![1], "internal-error"],
    ["a provider's failure", new ProviderTimeoutError(10_000), "provider-error"],
    ["a refusal in the owner's words", refusals[0]![1], "owner-command-failed"],
  ])("tells apart in the audit how a change of its owner's ended: %s", async (_name, error, reason) => {
    const name = "checkout.add-cart-line";
    const { audits, call } = appWith({ toolHandlers: { [name]: failing(error) } });

    const answer = await call("tools/call", {
      name,
      arguments: {
        accountId: "account_1",
        catalogItemId: "cat_1",
        productId: "product_1",
        quantity: 1,
        idempotencyKey: "0f8fad5b-d9cb-469f-a165-70867728950e",
        confirmed: true,
        confirmationText: "Add Cart Line.",
      },
    });

    expect(answer.result).toMatchObject({ isError: true });
    expect(audits).toEqual([expect.objectContaining({ outcome: "failed", reason })]);
  });

  it.each(internal)("answers a refused admission in general words and logs it: %s", async (_name, error) => {
    const handler = Object.assign(vi.fn(), { admit: failing(error) }) as unknown as McpToolHandler;
    const { audits, call } = appWith({ toolHandlers: { [TOOL]: handler } });

    const answer = await call("tools/call", payout);

    expect(answer.result).toMatchObject({ isError: true, content: [{ type: "text", text: GENERAL }] });
    expect(audits[0]).toMatchObject({ outcome: "denied", reason: "internal-error" });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it.each(internal)("answers a resource read in general words and logs it: %s", async (_name, error) => {
    const { audits, call } = appWith({ resourceHandlers: { [RESOURCE]: failing(error) } });

    const answer = await call("resources/read", { uri: "chase-sets://inventory/account_1/import-batches/batch_1" });

    expect(answer.error).toEqual({ code: -32000, message: GENERAL });
    expect(audits[0]).toMatchObject({ outcome: "failed", reason: "internal-error" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain(RESOURCE);
  });

  it.each(["%zz", "batch%", "%E0%A4%A"])(
    "does not know a resource whose URI cannot be decoded: %s",
    async (segment) => {
      const handler = vi.fn();
      const uri = `chase-sets://inventory/account_1/import-batches/${segment}`;

      const signedIn = await appWith({ resourceHandlers: { [RESOURCE]: handler } }).call("resources/read", { uri });
      const signedOut = await createMcpRoutes({ resourceHandlers: { [RESOURCE]: handler } }).request("/", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: "request_1", method: "resources/read", params: { uri } }),
      });

      const error = { code: -32602, message: `Unknown MCP resource '${uri}'.` };
      expect(signedIn.error).toEqual(error);
      expect(await signedOut.json()).toMatchObject({ error });
      expect(handler).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    },
  );

  it.each(refusals)("passes the words of a refusal on: %s", async (_name, error) => {
    const { message } = error as Error;
    const text = [{ type: "text", text: message }];
    const admit = Object.assign(vi.fn(), { admit: failing(error) }) as unknown as McpToolHandler;

    const tool = appWith({ toolHandlers: { [TOOL]: failing(error) } });
    expect((await tool.call("tools/call", payout)).result).toMatchObject({ isError: true, content: text });
    expect(tool.audits[0]).toMatchObject({ reason: message });

    const admission = appWith({ toolHandlers: { [TOOL]: admit } });
    expect((await admission.call("tools/call", payout)).result).toMatchObject({ isError: true, content: text });

    const resource = appWith({ resourceHandlers: { [RESOURCE]: failing(error) } });
    const uri = "chase-sets://inventory/account_1/import-batches/batch_1";
    expect((await resource.call("resources/read", { uri })).error).toEqual({ code: -32000, message });
    expect(log).not.toHaveBeenCalled();
  });
});
