import { format } from "prettier";
import { expect, it } from "vitest";
import { createUcpMcpRoutes } from "@chase-sets/platform-runtime/ucp";
import { widgetFiles } from "./native-parity/widgets";

const file = "../native/src/agent_commerce/tools.json";

async function listed(name: "tools" | "resources") {
  const app = createUcpMcpRoutes({ widgetResources: () => "built" });
  const response = await app.request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: `${name}/list` }),
  });
  const told = (await response.json()) as Readonly<{ result: Readonly<Record<string, readonly unknown[]>> }>;
  return told.result[name];
}

// The native API host lists what agents that shop find from this file. To renew it, run this file with `-u`.
// In CI a difference only fails.
it("gives the native API host the shop's tools of the TypeScript API", async () => {
  const written = JSON.stringify({
    widgets: widgetFiles,
    tools: await listed("tools"),
    resources: await listed("resources"),
  });
  await expect(await format(written, { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
});
