import { format } from "prettier";
import { expect, it } from "vitest";
import { apiContextRegistry } from "../src/context-registry";
import { composeTypeScriptApi } from "./native-parity/hosts";
import type { ContextUrls } from "./native-parity/databases";

const file =
  "../../../bounded-contexts/platform-operations/support/runtime-support/platform-operations-api/src/policies.json";

type Entry = Readonly<{
  policyKey: string;
  contextName: string;
  definition: Readonly<{ schemaSummary: string; defaultValue: unknown }>;
}>;

// The native API host tells of every policy in the console, and what holds while nobody has set one. It knows them
// from this list. To renew it, run this file with `--update=all`. In CI a difference only fails.
it("gives the native API host the policies of the console", async () => {
  const nowhere = Object.fromEntries(
    apiContextRegistry.map(({ contextName }) => [contextName, `postgresql://nobody@127.0.0.1:1/${contextName}`]),
  ) as ContextUrls;
  const { runtime, close } = composeTypeScriptApi(nowhere);
  try {
    const { policyConsoleEntries } = runtime.services["platform-operations"] as Readonly<{
      policyConsoleEntries: readonly Entry[];
    }>;
    const policies = policyConsoleEntries.map(({ policyKey, contextName, definition }) => ({
      policyKey,
      contextName,
      schemaSummary: definition.schemaSummary,
      defaultValue: definition.defaultValue,
    }));
    expect(policies.length).toBeGreaterThan(30);
    await expect(await format(JSON.stringify(policies), { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
  } finally {
    await close();
  }
});
