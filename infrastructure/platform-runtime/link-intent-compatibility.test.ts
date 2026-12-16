import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { matchRoutes } from "react-router";
import type { LinkIntent, LinkParameters, ParsedLinkIntent } from "@chase-sets/outbound-messaging";
import {
  buildCanonicalLink,
  composeLinkIntents,
  linkIntentFixtures,
  parseCanonicalLink,
  type LinkIntentCatalog,
} from "@chase-sets/platform-runtime/link-intents";
import { resolveWebHostRouteRecords } from "./web";
import { loadLinkIntentContexts } from "./link-intent-test-support";

function consumeLink(catalog: LinkIntentCatalog, intent: LinkIntent, parameters: LinkParameters) {
  const built = buildCanonicalLink(catalog, intent.id, parameters);
  const parsed: ParsedLinkIntent = parseCanonicalLink(catalog, built.url);
  return { built, parsed };
}

it("link-intent-current-action-compatibility", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const contexts = loadLinkIntentContexts();
  const catalog = composeLinkIntents(contexts);
  const inventory = JSON.parse(
    readFileSync(`${root}/scripts/check-structure/link-intent-action-producers.json`, "utf8"),
  );
  const fixtures = linkIntentFixtures(catalog);
  for (const producer of inventory) {
    if (producer.classification !== "business-navigation") continue;
    for (const intentId of producer.intentIds) {
      const intent = catalog.intents.find((row) => row.id === intentId)!;
      const fixture = fixtures.find((row) => row.intentId === intentId)!;
      const { built, parsed } = consumeLink(catalog, intent, fixture.parameters);
      const routes = resolveWebHostRouteRecords(contexts, intent.host).map((row) => ({
        id: `${row.contextName}.${row.routeId}`,
        path: `/${row.routePath}`,
      }));
      expect(matchRoutes(routes, built.href)?.at(-1)?.route.id, `${producer.id} -> ${intentId}`).toBe(intentId);
      expect(parsed).toMatchObject({ kind: "intent", intent: { id: intentId } });
    }
  }
});
