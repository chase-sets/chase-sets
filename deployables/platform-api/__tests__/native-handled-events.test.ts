import { format } from "prettier";
import { expect, it } from "vitest";
import type { PlatformApiContextName } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";
import { composeTypeScriptApi } from "./native-parity/hosts";
import type { ContextUrls } from "./native-parity/databases";

/** The contexts whose reads the native API host can answer. */
const contexts: readonly PlatformApiContextName[] = [
  "auth",
  "catalog",
  "channels",
  "checkout",
  "collections",
  "commercial-terms",
  "customer-feedback",
  "discovery",
  "fulfillment",
  "identity",
  "inventory",
  "marketplace",
  "notifications",
  "ordering",
  "payments",
  "platform-operations",
  "pricing",
  "public-presence",
  "settlement",
];
const file = "../../../infrastructure/bounded-context-runtime/native-api-mounts/handled-events.json";

// The native host may skip a wait because of this list, so an event type that is missing from it is a
// stale read. It is written from the very runners the TypeScript API waits by; to renew it, run this
// file with `-u`. In CI a difference only fails.
it("gives the native API host the events each TypeScript subscription handles", async () => {
  const nowhere = Object.fromEntries(
    apiContextRegistry.map(({ contextName }) => [contextName, `postgresql://nobody@127.0.0.1:1/${contextName}`]),
  ) as ContextUrls;
  const { runtime, close } = composeTypeScriptApi(nowhere);
  try {
    const handled = Object.fromEntries(
      contexts.map((context) => {
        const groups = runtime.projectionGroups.filter((group) => group.targetContextName === context);
        const entries = groups.flatMap((group) =>
          group.subscriptionRunners.map((runner) => {
            // A reaction keeps to its checkpoint: what it appends comes after the receipt.
            if (group.handlerKind === "reaction") return [runner.checkpointKey, null] as const;
            expect(runner.eventTypes?.length, runner.checkpointKey).toBeGreaterThan(0);
            // The conditions of `findPendingProjectionFreshness` that a subscription settles itself.
            const isInline =
              runner.inlineApply === true && runner.errorPolicy !== "global-strict" && group.sideEffectOnly !== true;
            const said = {
              projectionRevision: group.projectionRevision,
              ...(isInline ? { inlineApply: true } : {}),
              eventTypes: [...runner.eventTypes!].sort(),
              streamPrefixes: runner.streamPrefixes ? [...runner.streamPrefixes] : null,
            };
            return [runner.checkpointKey, said] as const;
          }),
        );
        expect(new Set(entries.map(([key]) => key)).size, context).toBe(entries.length);
        expect(entries.length, context).toBeGreaterThan(0);
        return [context, Object.fromEntries(entries.sort(([left], [right]) => (left < right ? -1 : 1)))];
      }),
    );
    const text = await format(JSON.stringify(handled), { parser: "json", printWidth: 120 });
    await expect(text).toMatchFileSnapshot(file);
  } finally {
    await close();
  }
});
