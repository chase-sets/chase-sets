import { format } from "prettier";
import { expect, it } from "vitest";
import { listProjectionGroupStatuses } from "@chase-sets/bounded-context-runtime";
import { apiContextRegistry } from "../src/context-registry";
import { composeTypeScriptApi } from "./native-parity/hosts";
import type { ContextUrls } from "./native-parity/databases";

const file =
  "../../../bounded-contexts/platform-operations/features/projection-operations/api/platform-control-api/src/groups.json";

// The native API host tells operators how far each projection group is, and knows the groups from this
// list, in the order the TypeScript API tells of them. To renew it, run this file with `-u`. In CI a
// difference only fails.
it("gives the native API host the projection groups of the TypeScript API", async () => {
  const nowhere = Object.fromEntries(
    apiContextRegistry.map(({ contextName }) => [contextName, `postgresql://nobody@127.0.0.1:1/${contextName}`]),
  ) as ContextUrls;
  const { runtime, close } = composeTypeScriptApi(nowhere);
  try {
    const groups = listProjectionGroupStatuses(runtime).map((status) => {
      const [group, ...more] = runtime.projectionGroups.filter(
        (one) => one.targetContextName === status.targetContextName && one.projectionName === status.projectionName,
      );
      expect(more, status.projectionName).toEqual([]);
      const keys = status.subscriptions.map(({ checkpointKey }) => checkpointKey);
      expect(keys.length, status.projectionName).toBeGreaterThan(0);
      // Blocked streams are told in the order of the runners, which is the same.
      const runners = runtime.subscriptionRunners.filter(
        (one) => one.targetContextName === status.targetContextName && one.projectionName === status.projectionName,
      );
      expect(
        runners.map(({ checkpointKey }) => checkpointKey),
        status.projectionName,
      ).toEqual(keys);
      return {
        context: status.targetContextName,
        name: status.projectionName,
        kind: status.handlerKind,
        revision: status.projectionRevision,
        isTruncated: group!.resetStrategy === "truncate-owned-tables",
        isRequired: status.requiredDuringBootstrap,
        sources: status.sourceContextNames,
        tables: status.ownedTables,
        subscriptions: status.subscriptions.map((one) => ({
          key: one.checkpointKey,
          name: one.subscriptionName,
          kind: one.handlerKind,
          source: one.sourceContextName,
          version: one.subscriptionVersion,
        })),
      };
    });
    const keys = groups.flatMap(({ subscriptions }) => subscriptions.map(({ key }) => key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBe(runtime.subscriptionRunners.length);
    await expect(await format(JSON.stringify(groups), { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
  } finally {
    await close();
  }
});
