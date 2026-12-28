import { format } from "prettier";
import { expect, it } from "vitest";
import { CRITICAL_READ_CONSISTENCY_ROUTE_TUNING } from "../src/config";

const file = "../../../infrastructure/bounded-context-runtime/native-api-mounts/route-waits.json";

// To renew the file, run this one with `-u`. In CI a difference only fails.
it("gives the native API host the limits of the routes that have their own", async () => {
  const routes = CRITICAL_READ_CONSISTENCY_ROUTE_TUNING.map(
    ({ mountPath, routePath, timeoutMs, pollIntervalMs, ...rest }) => {
      // The native host has no other mode, and its file has no place for anything else.
      expect(rest, routePath).toEqual({ exactDependencyMode: "enabled" });
      const path = `${mountPath}${routePath}`;
      expect(path).toMatch(/^(?:\/(?::\w+|[\w-]+))+$/u);
      expect(
        [timeoutMs, pollIntervalMs].every((limit) => Number.isSafeInteger(limit) && limit! > 0),
        path,
      ).toBe(true);
      return { path, timeoutMs, pollIntervalMs };
    },
  );
  const text = await format(JSON.stringify(routes), { parser: "json", printWidth: 120 });
  await expect(text).toMatchFileSnapshot(file);
});
