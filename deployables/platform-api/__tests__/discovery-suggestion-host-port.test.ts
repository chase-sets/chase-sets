import { createDiscoverySuggestionReader, type DiscoveryServices } from "@chase-sets/discovery/server";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { apiContextRegistry } from "../src/context-registry";

const path = "/api/marketplace/items/suggest?q=ember";
const incumbent = { catalogItemId: "incumbent", slug: "incumbent", title: "Ember", subtitle: null, category: null };
const candidate = { ...incumbent, catalogItemId: "reader", slug: "reader" };

beforeAll(() => {
  vi.stubEnv("OBSERVABILITY_ENABLED", "false");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

it("selects suggestions through the declared host port and returns to the incumbent when omitted", async () => {
  const projection = vi.fn(async (statement: string) => {
    const rows =
      statement.includes("FROM discovery_search_items") && statement.includes("LIMIT $4")
        ? [
            {
              catalog_item_id: incumbent.catalogItemId,
              slug: incumbent.slug,
              title: incumbent.title,
              subtitle: null,
              category: null,
            },
          ]
        : [];
    return { rows, rowCount: rows.length };
  });
  const send = vi.fn(async (_request: Request) => Response.json({ items: [candidate], count: 1 }));
  const reader = createDiscoverySuggestionReader("http://discovery-reader.invalid", send, 5_000);

  function build(suggestionReader?: DiscoveryServices["items"]["search"]["suggestItems"]) {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const emptyPool = { query, connect: async () => ({ query, release: () => {} }) };
    const discoveryPool = { query: projection, connect: async () => ({ query: projection, release: () => {} }) };
    const runtime = createPlatformApiHost({
      pools: Object.fromEntries(
        apiContextRegistry.map((entry) => [
          entry.contextName,
          entry.contextName === "discovery" ? discoveryPool : emptyPool,
        ]),
      ),
      runtimeProfile: "public",
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        ...(suggestionReader ? { suggestionReader } : {}),
      },
    });
    return buildPlatformApiApp(runtime, { runtimeProfile: "public", resolveActor: async () => null });
  }

  const first = await build().request(path);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ items: [incumbent], count: 1 });
  expect(projection.mock.calls.some(([sql]) => sql.includes("FROM discovery_search_items"))).toBe(true);
  expect(send).not.toHaveBeenCalled();
  projection.mockClear();

  const selected = build(reader);
  const second = await selected.request(path);
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ items: [candidate], count: 1 });
  const head = await selected.request(path, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(send).toHaveBeenCalledTimes(2);
  expect(projection).not.toHaveBeenCalled();

  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const unavailable = await selected.request(path);
  expect(unavailable.status).toBe(500);
  expect(await unavailable.json()).toEqual({ error: { code: "internal_error", message: "Internal server error." } });
  expect(send).toHaveBeenCalledTimes(3);
  expect(projection).not.toHaveBeenCalled();

  const rollback = await build().request(path);
  expect(rollback.status).toBe(200);
  expect(await rollback.json()).toEqual({ items: [incumbent], count: 1 });
  expect(projection.mock.calls.some(([sql]) => sql.includes("FROM discovery_search_items"))).toBe(true);
  expect(send).toHaveBeenCalledTimes(3);
});
