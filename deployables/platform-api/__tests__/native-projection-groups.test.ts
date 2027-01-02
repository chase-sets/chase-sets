import { readFileSync } from "node:fs";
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

// A new revision or version has a group read its events again from the start. Every other page may lag behind until the
// worker is through. Without some of Auth's and Identity's nobody can sign in. Three of Settlement's are emptied first:
// while the payouts are missing, one that failed lately stops no other, and money on its way is not in what is owed.
// The native bootstrap Job waits for none of them.
it("raises no revision of a page that signing in or a payout needs", () => {
  const groups = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as {
    context: string;
    name: string;
    revision: number;
    isTruncated: boolean;
    subscriptions: { version: number }[];
  }[];
  const needed = groups.filter(
    ({ context, isTruncated }) =>
      context === "auth" || context === "identity" || (context === "settlement" && isTruncated),
  );
  expect(new Set(needed.map(({ context }) => context)).size).toBe(3);
  const raised = needed
    .filter(({ revision, subscriptions }) => revision !== 1 || subscriptions.some(({ version }) => version !== 1))
    .map(({ context, name }) => `${context}: ${name}`);
  expect(
    raised,
    "Fill the changed page as a projection of a new name, in tables of its own, beside the old one. Read it a release later, once it has caught up, and drop the old one in a release after that.",
  ).toEqual([]);
});
