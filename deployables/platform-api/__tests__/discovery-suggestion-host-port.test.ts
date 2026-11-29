import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { afterEach, expect, it, vi } from "vitest";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { loadConfig } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";
import { buildDiscoverySuggestionHostPorts } from "../src/discovery-suggestion-reader";

const path = "/api/marketplace/items/suggest?q=ember";
const origin =
  "http://discovery-suggestion-proof-chase-sets-platform-discovery-sugges.chase-sets-platform.svc.cluster.local:8080";
const incumbent = { catalogItemId: "incumbent", slug: "incumbent", title: "Ember", subtitle: null, category: null };
const candidate = { ...incumbent, catalogItemId: "reader", slug: "reader" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("selects suggestions through the staging startup wiring and returns to the incumbent when omitted", async () => {
  vi.stubEnv("OBSERVABILITY_ENABLED", "false");
  vi.stubEnv("DATABASE_URL", "postgresql://localhost/chase_sets");
  vi.stubEnv("PLATFORM_CONTROL_DATABASE_URL", "postgresql://localhost/control");
  vi.stubEnv("PLATFORM_INTERNAL_AUTH_SECRET", "synthetic-platform-internal-auth-secret");
  vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "staging");
  vi.stubEnv("CHASE_SETS_RUNTIME_PROFILE", "public");
  vi.stubEnv("STRIPE_CONNECT_WEBHOOK_SECRET", "whsec_staging_connect_test");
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
  vi.stubGlobal("fetch", send);

  function build(readerOrigin: string | undefined) {
    vi.stubEnv("DISCOVERY_SUGGESTION_READER_ORIGIN", readerOrigin);
    const config = loadConfig();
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
        ...buildDiscoverySuggestionHostPorts(config),
      },
    });
    return buildPlatformApiApp(runtime, { runtimeProfile: "public", resolveActor: async () => null });
  }

  const first = await build(undefined).request(path);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ items: [incumbent], count: 1 });
  expect(projection.mock.calls.some(([sql]) => sql.includes("FROM discovery_search_items"))).toBe(true);
  expect(send).not.toHaveBeenCalled();
  projection.mockClear();

  const selected = build(origin);
  const second = await selected.request(path);
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ items: [candidate], count: 1 });
  const head = await selected.request(path, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.map(([request]) => [request.method, request.url])).toEqual([
    ["GET", `${origin}${path}&limit=8`],
    ["GET", `${origin}${path}&limit=8`],
  ]);
  expect(projection).not.toHaveBeenCalled();

  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const unavailable = await selected.request(path);
  expect(unavailable.status).toBe(500);
  expect(await unavailable.json()).toEqual({ error: { code: "internal_error", message: "Internal server error." } });
  expect(send).toHaveBeenCalledTimes(3);
  expect(projection).not.toHaveBeenCalled();

  const rollback = await build(undefined).request(path);
  expect(rollback.status).toBe(200);
  expect(await rollback.json()).toEqual({ items: [incumbent], count: 1 });
  expect(projection.mock.calls.some(([sql]) => sql.includes("FROM discovery_search_items"))).toBe(true);
  expect(send).toHaveBeenCalledTimes(3);
});
