#!/usr/bin/env node
// What the TypeScript worker tells its native host of each projection group before the host schedules
// them, and how it logs what some jobs did, so that a worker without Node knows it by itself:
// deployables/platform-worker/native/src/projections/groups.json.
//
//   node --import tsx ./scripts/native-worker-groups.mjs           report; exit 1 when something does not hold
//   node --import tsx ./scripts/native-worker-groups.mjs --write   write the file
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION } from "../bounded-contexts/settlement/server.ts";
import { workerContextRegistry } from "../deployables/platform-worker/src/context-registry.ts";
import {
  DISCOVERY_CATEGORY_PROJECTION_BINDING,
  DISCOVERY_PICKER_PROJECTION_BINDING,
  DISCOVERY_SEARCH_PROJECTION_BINDING,
  sharedGroupBinding,
  sharedGroupMultiBinding,
} from "../deployables/platform-worker/src/discovery-category-host.ts";
import { readsFirst } from "../deployables/platform-worker/src/native-group-order.ts";
import { NATIVE_JOBS, nativeJobAlarms, nativeJobWarning } from "../deployables/platform-worker/src/native-jobs.ts";
import { isMultiSourceGroup, NATIVE_SHARED_GROUPS } from "../deployables/platform-worker/src/native-shared-groups.ts";
import { scheduledGroupLine } from "../infrastructure/platform-runtime/projection-schedule.ts";
import { listSourceContextWakeRelayConfigs } from "../infrastructure/platform-runtime/source-context-wake-registry.ts";
import { createWorkerHost } from "../infrastructure/platform-runtime/worker.ts";
import { listConsumedEventTypes } from "../infrastructure/platform-runtime/worker-event-capability.ts";
import { repoRoot } from "./lib/repo.mjs";

const groupsPath = path.join(repoRoot, "deployables/platform-worker/native/src/projections/groups.json");

/** A service of which everything is there. Composing the groups asks which parts a service has and calls none. */
const whole = () =>
  new Proxy(() => whole(), {
    has: () => true,
    get: (_, name) => (typeof name === "symbol" || name === "then" ? undefined : whole()),
  });

const noDatabase = () => {
  throw new Error("Composing the groups asks no database.");
};
const pool = { query: noDatabase, connect: noDatabase };
const runtime = createWorkerHost(workerContextRegistry, "platform-worker", {
  pools: Object.fromEntries(workerContextRegistry.map(({ contextName }) => [contextName, pool])),
  hostPorts: {
    capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
    inventoryCleanupAuthority: { kind: "not-mounted" },
    marketplaceLabelPostageActivation: {
      policyVersion: MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION,
      activatedAt: "2026-06-26T12:00:00.000Z",
    },
    ...Object.fromEntries(
      [
        "processorGateway",
        "moneyMovementGateway",
        "operationsRecorder",
        "postageLabelProvider",
        "channelSaleRecorder",
        "notificationAdapter",
        "agentWebhookOrderResolvers",
        "commercialTermsResolver",
        "channelConnectionIdentityReader",
      ].map((name) => [name, whole()]),
    ),
  },
  runtimeProfile: "public",
});

/** Of these the host reads the database before it says them, each time anew. */
const ofTheMoment = [
  "storedProjectionRevision",
  "revisionStale",
  "recoveryRequired",
  "initialized",
  "caughtUp",
  "state",
  "lastError",
  "outstandingEventCount",
  "sourceLagEventCount",
  "lastGlobalPosition",
  "sourceHeadGlobalPosition",
  "applicableLagEstimate",
  "blockedStreamCount",
  "poisonEventCount",
  "updatedAt",
];
const lasting = (fields) => Object.fromEntries(Object.entries(fields).filter(([name]) => !ofTheMoment.includes(name)));

const shared = readsFirst(Object.keys(NATIVE_SHARED_GROUPS), runtime.projectionGroups, workerContextRegistry);
/** In the order of their first turns. */
const bindings = [
  ["category", DISCOVERY_CATEGORY_PROJECTION_BINDING],
  ["search", DISCOVERY_SEARCH_PROJECTION_BINDING],
  ["picker", DISCOVERY_PICKER_PROJECTION_BINDING],
  ...shared.map((name) => [
    name,
    (isMultiSourceGroup(name) ? sharedGroupMultiBinding : sharedGroupBinding)(runtime.projectionGroups, name),
  ]),
];
const groupOf = (binding) =>
  runtime.projectionGroups.find(
    ({ targetContextName, projectionName }) =>
      targetContextName === binding.targetContextName && projectionName === binding.projectionName,
  );
const groups = bindings.map(([name, binding]) => {
  const group = groupOf(binding);
  const { status, ...line } = JSON.parse(scheduledGroupLine(name, { group, binding }));
  const { subscriptions, ...fields } = status;
  return { ...line, status: { ...lasting(fields), subscriptions: subscriptions.map(lasting) } };
});

const jobs = Object.keys(NATIVE_JOBS);
const file = {
  consumedEventTypes: listConsumedEventTypes(runtime.subscriptionRunners),
  /** Whose commits the wake relay hears of, and keeps a cursor for. */
  relayedSources: listSourceContextWakeRelayConfigs()
    .filter(({ relayFanOutEnabled }) => relayFanOutEnabled)
    .map(({ sourceContextName }) => sourceContextName),
  jobs: {
    alarms: jobs.filter(nativeJobAlarms),
    warnings: Object.fromEntries(
      jobs.flatMap((name) => {
        const warning = nativeJobWarning(name);
        return warning ? [[name, warning]] : [];
      }),
    ),
  },
  /** Whose sources do not wait for one another, which a reader of their passes has to know. */
  independentSources: bindings.flatMap(([name, binding]) => (groupOf(binding).independentSources ? [name] : [])),
  groups,
};
const text = `${JSON.stringify(file, null, 2)}\n`;
if (process.argv.includes("--write")) {
  writeFileSync(groupsPath, text);
  console.log(`${groups.length} groups, ${file.consumedEventTypes.length} event types, ${text.length} characters`);
} else if (!isDeepStrictEqual(JSON.parse(readFileSync(groupsPath, "utf8")), JSON.parse(text))) {
  console.error("groups.json is out of date. Write it with --write, then run the tests of the native worker.");
  process.exitCode = 1;
}
