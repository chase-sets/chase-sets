import { format } from "prettier";
import { expect, it } from "vitest";
import { buildPlatformApiApp } from "../src/app";
import { createRouteInventoryRuntime } from "./route-inventory-test-support";

const file = "../native/src/typescript-routes.json";

// A native API host that answers alone tells an address nobody has from a route it lacks, and a test of its own
// (src/unported.rs) asks that it knows each of these. To renew the list, run this file with `-u`. In CI a difference
// only fails.
it("tells the native API host every route of the TypeScript API", async () => {
  const runtime = createRouteInventoryRuntime() as unknown as Parameters<typeof buildPlatformApiApp>[0];
  const app = buildPlatformApiApp(runtime);
  // What is for every method is a check in front of routes.
  const routes = app.routes.filter(({ method }) => method !== "ALL");
  const told = routes.map(({ method, path }) => `${method} ${path.replace(/:[^/]+/gu, "{}")}`);
  const sorted = [...new Set(told)].sort();
  await expect(await format(JSON.stringify(sorted), { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
});
