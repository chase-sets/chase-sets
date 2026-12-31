import { httpRouteLabel } from "@chase-sets/observability";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { matchedRoutes } from "hono/route";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");

/** The real app, with databases that refuse: a route is labelled before anything reads one. */
function realApp() {
  const refused = async (): Promise<never> => {
    throw new Error("This test reads no database.");
  };
  const runtime = createPlatformApiHost({
    pools: Object.fromEntries(
      getPlatformApiContextsForRuntimeProfile("public").map((context) => [
        context,
        { query: refused, connect: refused },
      ]),
    ),
    runtimeProfile: "public",
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  return buildPlatformApiApp(runtime, { runtimeProfile: "public", resolveActor: async () => null });
}

const app = realApp();

/** The same routes in the same order, answered by nothing: what the router alone says of a request. */
function routerOnly() {
  const probe = new Hono();
  let label = "";
  probe.use("*", async (c, next) => {
    label = httpRouteLabel(matchedRoutes(c));
    await next();
  });
  for (const route of app.routes) {
    probe.on(route.method, route.path, (c) => c.body(null, 204));
  }
  return async (method: string, path: string) => {
    await probe.request(path, { method });
    return label;
  };
}

/** An id as the old guess missed it: a slug, and more than one underscore. */
const ID = "charizard-base-set_4_102-holo-9f3a1c";

const withIds = (template: string, open: string) =>
  template
    .split("/")
    .map((part) => (part.startsWith(open) ? ID : part))
    .join("/");

const labelled = (template: string, open: string) =>
  template
    .split("/")
    .map((part) => (part.startsWith(open) ? ":id" : part))
    .join("/");

describe("the route label of the platform API's requests", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The `http.request.completed` line of a request. Its route is that of the span and the metrics. */
  async function completed(method: string, path: string): Promise<Record<string, unknown> | undefined> {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    await app.request(path, { method });
    vi.restoreAllMocks();
    const entries = lines
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.type === "http.request.completed");
    expect(entries).toHaveLength(1);
    return entries[0];
  }

  const routeOf = async (method: string, path: string) => (await completed(method, path))?.route;

  it("is the route's pattern for an item's slug and for ids with several underscores", async () => {
    expect(await routeOf("GET", `/api/marketplace/items/${ID}`)).toBe("/api/marketplace/items/:id");
    expect(await routeOf("GET", `/api/marketplace/items/${ID}/similar`)).toBe("/api/marketplace/items/:id/similar");
  });

  it("is the route's pattern when middleware refuses the request before its handler", async () => {
    expect(await completed("GET", "/api/marketplace/account/listings/lst_slab_0a1b2c3d")).toMatchObject({
      route: "/api/marketplace/account/listings/:id",
      status: 401,
    });
  });

  it("is one value for every path that no route answers", async () => {
    expect(await routeOf("GET", "/wp-login.php")).toBe("unmatched");
    expect(await routeOf("GET", `/api/marketplace/no-such-route/${ID}`)).toBe("unmatched");
    expect(await routeOf("DELETE", "/api/health")).toBe("unmatched");
  });

  it("is the route's pattern for the routes outside the API mounts", async () => {
    expect(await routeOf("GET", "/api/health")).toBe("/api/health");
    expect(await routeOf("POST", "/mcp")).toBe("/mcp");
    expect(await routeOf("GET", "/.well-known/ucp")).toBe("/.well-known/ucp");
  });

  it("labels every route as itself, whichever other patterns fit its paths", async () => {
    const route = routerOnly();
    const mislabelled: string[] = [];
    let seen = 0;
    for (const { method, path } of app.routes) {
      if (path.includes("*")) continue;
      seen += 1;
      const label = await route(method === "ALL" ? "GET" : method, withIds(path, ":"));
      if (label !== labelled(path, ":")) mislabelled.push(`${method} ${path} is labelled ${label}`);
    }
    expect(mislabelled).toEqual([]);
    expect(seen).toBeGreaterThan(900);
  });

  it("labels a route the native API host also has as that host does", async () => {
    // `label` of observe.rs: a `{name}` of a rule's path becomes `:id`.
    expect(readFileSync(join(repositoryRoot, "deployables/platform-api/native/src/observe.rs"), "utf8")).toMatch(
      /fn label\(template: &str\) -> String \{[^}]*segment\.starts_with\('\{'\) \{\s*":id"/,
    );
    const route = routerOnly();
    const methodsOf = new Map<string, Set<string>>();
    for (const { method, path } of app.routes) {
      if (path.includes("*")) continue;
      const label = labelled(path, ":");
      methodsOf.set(label, (methodsOf.get(label) ?? new Set()).add(method === "ALL" ? "GET" : method));
    }
    const differing: string[] = [];
    let shared = 0;
    for (const template of nativeRouteTemplates()) {
      // A path only the native crates write down is no route of this API.
      const methods = methodsOf.get(labelled(template, "{"));
      if (methods === undefined) continue;
      shared += 1;
      for (const method of methods) {
        const label = await route(method, withIds(template, "{"));
        if (label !== labelled(template, "{")) differing.push(`${method} ${template} is labelled ${label}`);
      }
    }
    expect(differing).toEqual([]);
    expect(shared).toBeGreaterThan(300);
  });
});

/** Every path with a `{name}` that a crate built on the native API mounts writes down. */
function nativeRouteTemplates(): readonly string[] {
  const templates = new Set<string>();
  const read = (directory: string, mounted: boolean) => {
    const entries = readdirSync(directory, { withFileTypes: true });
    const here =
      mounted ||
      entries.some(
        (entry) =>
          entry.name === "Cargo.toml" &&
          readFileSync(join(directory, entry.name), "utf8").includes("chase-sets-api-mounts"),
      );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "target" && !entry.name.startsWith(".")) read(path, here);
      } else if (here && entry.name.endsWith(".rs")) {
        for (const [, template] of readFileSync(path, "utf8").matchAll(/"(\/[a-z][^"\s]*\{[A-Za-z]+\}[^"\s]*)"/g)) {
          if (template !== undefined && !template.includes("{*")) templates.add(template);
        }
      }
    }
  };
  read(join(repositoryRoot, "bounded-contexts"), false);
  return [...templates];
}
