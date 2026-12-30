import { format } from "prettier";
import { expect, it } from "vitest";
import { apiContextRegistry } from "../src/context-registry";
import { buildPlatformApiApp } from "../src/app";
import type { ContextUrls } from "./native-parity/databases";
import { composeTypeScriptApi } from "./native-parity/hosts";

const file = "../../../infrastructure/platform-runtime/native-agent-documents/src/documents.json";
/** What stands for the origin in the file. No caller can come from it. */
const origin = "https://origin.invalid";
const paths = ["ucp", "oauth-authorization-server", "oauth-protected-resource"].map((name) => `/.well-known/${name}`);

// The native API host answers these documents from this file, with the origin its caller used. To renew it,
// run this file with `-u`. In CI a difference only fails.
it("gives the native API host the documents of the TypeScript API", async () => {
  const nowhere = Object.fromEntries(
    apiContextRegistry.map(({ contextName }) => [contextName, `postgresql://nobody@127.0.0.1:1/${contextName}`]),
  ) as ContextUrls;
  const { runtime, close } = composeTypeScriptApi(nowhere);
  try {
    const app = buildPlatformApiApp(runtime, {});
    const told: [string, unknown][] = [];
    for (const path of paths) {
      const answer = await app.request(`${origin}${path}`);
      expect([answer.status, answer.headers.get("content-type")], path).toEqual([200, "application/json"]);
      const body = (await answer.json()) as Readonly<Record<string, unknown>>;
      // The host adds the keys it was given.
      expect(body, path).not.toHaveProperty("keys");
      told.push([path, { cacheControl: answer.headers.get("cache-control"), body }]);
    }
    const documents = JSON.stringify(Object.fromEntries(told));
    await expect(await format(documents, { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
  } finally {
    await close();
  }
});
