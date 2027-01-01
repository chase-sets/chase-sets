import { format } from "prettier";
import { expect, it } from "vitest";
import { mcpServiceCatalog } from "@chase-sets/platform-runtime/mcp-contracts";
import { widgetFiles } from "./native-parity/widgets";

const file = "../native/src/agent_tools/services.json";

// The native API host lists tools and resources from this file. To renew it, run this file with `-u`.
// In CI a difference only fails.
it("gives the native API host the tools and resources of the TypeScript API", async () => {
  const written = JSON.stringify({ widgets: widgetFiles, services: mcpServiceCatalog });
  await expect(await format(written, { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
});
