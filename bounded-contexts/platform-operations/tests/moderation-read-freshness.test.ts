import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  attachReadConsistencyMiddleware,
  type ReadConsistencyProjectionGroup,
  type ReadConsistencyRouteDependency,
} from "@chase-sets/bounded-context-runtime";
import { CHASE_SETS_READ_AFTER_WRITE_HEADER, encodeFreshWriteReceipt } from "@chase-sets/http/responses";

type Manifest = Readonly<{
  apiMounts: readonly Readonly<{
    mountPath: string;
    readFreshnessRoutes?: readonly ReadConsistencyRouteDependency[];
  }>[];
  projectionGroups: readonly Readonly<{
    projectionName: string;
    sourceContextNames: readonly string[];
    ownedTables?: readonly string[];
  }>[];
}>;

const manifest = JSON.parse(readFileSync(new URL("../context.json", import.meta.url), "utf8")) as Manifest;
const mount = manifest.apiMounts.find((candidate) => candidate.mountPath === "/api/experience")!;

/** Reads `path` after a Platform Operations write that every projection but `lagging` has applied. */
async function readAfterWrite(path: string, lagging: string) {
  const receipt = encodeFreshWriteReceipt({
    observedAtMs: Date.now(),
    sources: [{ sourceContextName: "platform-operations", maxGlobalPosition: "10", eventIds: ["evt_action"] }],
  });
  const groups = manifest.projectionGroups.map<ReadConsistencyProjectionGroup>((group) => ({
    targetContextName: "platform-operations",
    projectionName: group.projectionName,
    ownedTables: group.ownedTables,
    subscriptionRunners: group.sourceContextNames.map((sourceContextName) => ({
      sourceContextName,
      checkpointKey: `${group.projectionName}:${sourceContextName}:v1`,
      refreshStatus: async () => ({
        lastGlobalPosition: group.projectionName === lagging ? "9" : "10",
        state: group.projectionName === lagging ? ("behind" as const) : ("caught-up" as const),
      }),
    })),
  }));
  const middlewares: ((context: unknown, next: () => Promise<void>) => Promise<unknown>)[] = [];
  attachReadConsistencyMiddleware(
    { use: (_path, middleware) => void middlewares.push(middleware) },
    [
      {
        contextName: "platform-operations",
        mountPath: mount.mountPath,
        readFreshnessRoutes: mount.readFreshnessRoutes,
      },
    ],
    groups,
    { timeoutMs: 0, pollIntervalMs: 1 },
  );
  const handler = vi.fn(async () => undefined);
  const result = await middlewares[0]!(
    {
      req: {
        method: "GET",
        path,
        header: (name: string) => (name === CHASE_SETS_READ_AFTER_WRITE_HEADER ? receipt : undefined),
      },
      json: (body: unknown, status: number) => ({ body, status }),
    },
    handler,
  );
  return { result, handlerCalls: handler.mock.calls.length };
}

describe.each([
  ["/api/experience/reported-content/listing/lst_1", "reported-content-queue-projection"],
  ["/api/experience/risk-alerts/ral_1", "risk-alert-queue-projection"],
])("reading %s after an action on it", (path, projectionName) => {
  it("waits for the queue that shows the action", async () => {
    const behind = await readAfterWrite(path, projectionName);

    expect(behind.handlerCalls).toBe(0);
    expect(behind.result).toMatchObject({
      status: 503,
      body: { error: { code: "projection_freshness_timeout", waitMode: "exact-dependency" } },
    });
  });

  it.each(["public-doc-review-queue-projection", "account-appeal-projection"])(
    "does not wait for %s, which it does not show",
    async (unrelated) => {
      const fresh = await readAfterWrite(path, unrelated);

      expect(fresh.result).toBeUndefined();
      expect(fresh.handlerCalls).toBe(1);
    },
  );
});
