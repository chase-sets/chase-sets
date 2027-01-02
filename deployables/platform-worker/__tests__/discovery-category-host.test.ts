import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFileSync, rm, stat } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import ts from "@chase-sets/typescript-compiler-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  categoryHostFingerprint,
  HOST_CASCADE_BUDGET,
  groupHostFingerprint,
  hostCascadeBudget,
  idleHostFingerprint,
  ProjectionDispatchRecoveryRequiredError,
  ProjectionReplyRefusedError,
  ProjectionRequestNotRunError,
  scheduleHostFingerprint,
  startProjectionDispatchPump,
  type ProjectionBinding,
} from "@chase-sets/platform-runtime/worker";
import {
  discoveryNativeHostRequired,
  loadDiscoveryCategoryHostMode,
  loadDiscoveryCategoryHostUrls,
  loadDiscoveryLocalHost,
} from "../src/config";
import {
  DISCOVERY_CATEGORY_PROJECTION_BINDING,
  categoryHostEnvironment,
  categoryHostPools,
  categoryHostSchedule,
  categoryHostTarget,
  categoryHostTargets,
  previewHostUrl,
  PREVIEW_POSTGRES_CA,
  DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE,
  DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE,
  DELIVERY_ADMISSION_LEASE,
  NOTIFICATION_DISPATCH_ADMISSION_LEASE,
  DELIVERY_RETRY_MS,
  createHostAdmission,
  createHostAdmissionWaitProbe,
  admittedHostPort,
  createDiscoveryCategoryDispatch,
  createDiscoverySearchDispatch,
  createDiscoveryPickerDispatch,
  createSharedGroupDispatch,
  DISCOVERY_SEARCH_PROJECTION_BINDING,
  DISCOVERY_PICKER_PROJECTION_BINDING,
  sharedGroupBinding,
  sharedGroupMultiBinding,
  HOST_TURN_WAIT_MS,
  hostPassTimingObserver,
  SLOW_HOST_PASS_MS,
  timedHostPort,
  discoveryCategoryLeaseHeld,
  readDeployedCategoryHostBuild,
  admitDiscoveryCategoryStartup,
  startDiscoveryCategoryHost,
  startDiscoveryCategoryNative,
} from "../src/discovery-category-host";
import {
  loadDiscoveryPickerHostMode,
  loadDiscoverySearchHostMode,
  loadNativeIdleCheckMode,
  loadNativeSchedulerMode,
  loadNativeJobSchedule,
  loadNativeTurns,
  loadNativeWake,
} from "../src/config";
import { NATIVE_JOBS, nativeJobDelivers, nativeJobRunsApart, type NativeJobName } from "../src/native-jobs";
import {
  contextEnvironmentToken,
  hostContexts,
  isMultiSourceGroup,
  loadNativeProjectionGroups,
  requireStandaloneGroups,
  standaloneGroups,
  NATIVE_HOST_CONTEXTS,
  NATIVE_SHARED_GROUPS,
  projectionContexts,
  sharedGroupCascadeBudget,
  sharedGroupCascadesNatively,
  sharedGroupIndexingVariable,
  sharedGroupMemberCascadeBudget,
  sharedGroupAppends,
  sharedGroupAsksStripe,
  sharedGroupFurtherContexts,
  sharedGroupReacts,
  sharedGroupReadsIndexing,
  sharedGroupReadsPrepaidSetting,
  sharedGroupSocketVariable,
  sharedGroupSources,
  sharedGroupWakesVariable,
  type NativeSharedGroupName,
} from "../src/native-shared-groups";

const url = (role: string, db: string, host = "private-db.example.ondigitalocean.com:25060") =>
  `postgresql://${role}:s3cret-value@${host}/${db}?sslmode=verify-full&sslrootcert=/var/run/ca.crt`;
const urls = {
  catalog: url("cs_production_catalog", "chase_sets_production_catalog"),
  discovery: url("cs_production_discovery", "chase_sets_production_discovery"),
  control: url("cs_production_control", "chase_sets_production_control"),
};
const collections = url("cs_production_collections", "chase_sets_production_collections");
const inventory = url("cs_production_inventory", "chase_sets_production_inventory");
/**
 * The Inventory channel allocation group's replay contract, as the Inventory
 * worker graph declares it and the native runner attests it (both checked below).
 */
const ALLOCATION_BINDING = Object.freeze({
  targetContextName: "inventory",
  projectionName: "inventory-channel-stock-allocation-projection",
  projectionRevision: 1,
  subscriptionName: "inventory.inventory-channel-stock-allocation-projection",
  sourceContextName: "inventory",
  subscriptionVersion: 1,
  checkpointKey: "inventory-channel-stock-allocation-projection:inventory:v1",
  order: 6,
  eventTypes: Object.freeze(["inventory.channel-stock-allocation.set"]),
  streamPrefixes: Object.freeze(["inventory."]),
});
const POOLER = "private-db.example.ondigitalocean.com:25061";
const pooledUrls = {
  catalog: url("cs_production_catalog", "catalog-runtime", POOLER),
  discovery: url("cs_production_discovery", "discovery-runtime", POOLER),
  collections: url("cs_production_collections", "collections-runtime", POOLER),
  inventory: url("cs_production_inventory", "inventory-runtime", POOLER),
  // The worker has a query URL for every context; the check takes only those it reads.
  identity: url("cs_production_identity", "identity-runtime", POOLER),
};
const pooledControl = url("cs_production_control", "control-runtime", POOLER);
const build = "src-" + "a".repeat(40);
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const temporary: string[] = [];

async function socketRoot() {
  const dir = await promisify(mkdtemp)(join(tmpdir(), "category-host-test-"));
  temporary.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of temporary.splice(0)) await promisify(rm)(dir, { recursive: true, force: true });
});

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number | undefined = 4242;
  readonly signals: string[] = [];
  readonly stderr = new PassThrough();
  constructor(readonly env: Record<string, string>) {
    super();
  }
  kill(signal: NodeJS.Signals) {
    this.signals.push(signal);
    return true;
  }
  exit(code: number) {
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

function startupLeases(acquire: () => boolean = () => true) {
  const calls: string[] = [];
  // The wait marker a blocked start holds, recorded apart from the admission.
  const waits: string[] = [];
  let token = 0;
  const port = {
    acquireLease: async (input: { leaseName: string; ownerId: string }) => {
      if (input.leaseName === DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE) {
        waits.push("wait");
        return { leaseName: input.leaseName, ownerId: input.ownerId, fencingToken: "w", expiresAt: "" };
      }
      calls.push("acquire");
      if (!acquire()) return null;
      token += 1;
      return { leaseName: input.leaseName, ownerId: input.ownerId, fencingToken: String(token), expiresAt: "" };
    },
    renewLease: async () => true,
    releaseLease: async (lease: { fencingToken: string }) => {
      if (lease.fencingToken === "w") waits.push("unwait");
      else calls.push(`release ${lease.fencingToken}`);
    },
  };
  return { calls, waits, port: port as never };
}

async function nativeStartup() {
  const { calls, port } = startupLeases();
  const startup = await admitDiscoveryCategoryStartup({
    mode: "native",
    control: {} as never,
    ownerId: "worker-a",
    logger,
    leases: port,
  });
  return { calls, startup };
}

function fakeSpawn() {
  const children: FakeChild[] = [];
  const spawnProcess = ((_binary: string, _args: string[], options: { env: Record<string, string> }) => {
    const child = new FakeChild(options.env);
    children.push(child);
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return { children, spawnProcess };
}

describe("Discovery category host configuration", () => {
  it("derives each binding from its context URL without exposing it", () => {
    expect(categoryHostTarget(urls.catalog).database).toEqual({
      database: "chase_sets_production_catalog",
      schema: "public",
      role: "cs_production_catalog",
      server: "private-db.example.ondigitalocean.com:25060",
    });
    expect(categoryHostTarget(url("r", "d", "db.internal")).database.server).toBe("db.internal:5432");
    for (const bad of [undefined, "", "not a url", "mysql://u:p@h/d", "postgresql://u@h/d"]) {
      let message = "";
      try {
        categoryHostTarget(bad);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, String(bad)).toBe("Discovery category host configuration refused.");
    }
  });

  it("refuses shared roles or databases, as the host would", () => {
    expect(() => categoryHostTargets(urls)).not.toThrow();
    expect(() => categoryHostTargets({ ...urls, control: urls.catalog })).toThrow("refused");
    expect(() =>
      categoryHostTargets({ ...urls, control: url("cs_production_control", "chase_sets_production_catalog") }),
    ).toThrow("refused");
    expect(() => categoryHostTargets({ ...urls, discovery: undefined })).toThrow("refused");
  });

  it("adds the search socket and its alias setting only when search is selected", () => {
    const targets = categoryHostTargets(urls);
    const off = categoryHostEnvironment("/tmp/x/host.sock", targets, {});
    for (const aliases of [true, false]) {
      const env = categoryHostEnvironment("/tmp/x/host.sock", targets, {}, { socket: "/tmp/x/search.sock", aliases });
      expect(env).toEqual({
        ...off,
        DISCOVERY_SEARCH_SOCKET: "/tmp/x/search.sock",
        DISCOVERY_SEARCH_ALIASES: aliases ? "on" : "off",
      });
    }
  });

  it("binds Collections, distinct from every other binding, only when the picker is selected", () => {
    // Without the picker a Collections URL is never read or passed on.
    const off = categoryHostTargets({ ...urls, collections });
    expect(off).not.toHaveProperty("collections");
    const on = categoryHostTargets({ ...urls, collections }, true);
    expect(on.collections?.database).toEqual({
      database: "chase_sets_production_collections",
      schema: "public",
      role: "cs_production_collections",
      server: "private-db.example.ondigitalocean.com:25060",
    });
    expect(() => categoryHostTargets(urls, true)).toThrow("refused");
    expect(() => categoryHostTargets({ ...urls, collections: urls.catalog }, true)).toThrow("refused");
    expect(() =>
      categoryHostTargets(
        { ...urls, collections: url("cs_production_discovery", "chase_sets_production_collections") },
        true,
      ),
    ).toThrow("refused");
    expect(() =>
      categoryHostTargets(
        { ...urls, collections: url("cs_production_collections", "chase_sets_production_control") },
        true,
      ),
    ).toThrow("refused");

    // The picker socket and the Collections binding reach the host together, or not at all.
    const env = categoryHostEnvironment("/tmp/x/host.sock", on, {}, undefined, undefined, {
      socket: "/tmp/x/picker.sock",
    });
    expect(env).toEqual({
      ...categoryHostEnvironment("/tmp/x/host.sock", categoryHostTargets(urls), {}),
      DISCOVERY_PICKER_SOCKET: "/tmp/x/picker.sock",
      DISCOVERY_CATEGORY_COLLECTIONS_URL: collections,
      DISCOVERY_CATEGORY_COLLECTIONS_ROLE: "cs_production_collections",
      DISCOVERY_CATEGORY_COLLECTIONS_DATABASE: "chase_sets_production_collections",
      DISCOVERY_CATEGORY_COLLECTIONS_SCHEMA: "public",
    });
    expect(() => categoryHostEnvironment("/tmp/x/host.sock", on, {})).toThrow("refused");
    expect(() =>
      categoryHostEnvironment("/tmp/x/host.sock", off, {}, undefined, undefined, { socket: "/tmp/x/picker.sock" }),
    ).toThrow("refused");
  });

  it("gives the host the public site's origin only with the group that links to it", () => {
    const waitlist = { ...urls, "public-presence": url("cs_production_public", "chase_sets_production_public") };
    const env = (groups: Readonly<Record<string, string>>, inherited: Readonly<Record<string, string>>) =>
      categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(
          Object.keys(groups).length > 0
            ? { ...waitlist, identity: url("cs_production_identity", "chase_sets_production_identity") }
            : urls,
          false,
          Object.keys(groups) as never,
        ),
        inherited,
        undefined,
        undefined,
        undefined,
        groups,
      ).CHASE_SETS_PUBLIC_ORIGIN;
    const origin = { CHASE_SETS_PUBLIC_ORIGIN: "https://staging.chasesets.com" };
    expect(env({ "waitlist-email": "/tmp/x/mail.sock" }, origin)).toBe("https://staging.chasesets.com");
    expect(env({ "waitlist-email": "/tmp/x/mail.sock" }, {})).toBeUndefined();
    expect(env({}, origin)).toBeUndefined();
  });

  it("binds the picker dispatcher to the picker group the Discovery manifest declares", async () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../bounded-contexts/discovery/context.json", import.meta.url), "utf8"),
    ) as {
      eventSubscriptions: Array<Record<string, unknown> & { projectionName: string; eventTypes: string[] }>;
      projectionGroups: Array<{ projectionName: string; projectionRevision: number }>;
    };
    const b = DISCOVERY_PICKER_PROJECTION_BINDING;
    const subscription = manifest.eventSubscriptions.find((s) => s.projectionName === b.projectionName)!;
    expect({
      subscriptionName: subscription.subscriptionName,
      subscriptionVersion: subscription.subscriptionVersion,
      sourceContextName: subscription.sourceContextName,
      order: subscription.order,
      eventTypes: [...subscription.eventTypes].sort(),
      cascade: subscription.projectionCascadeChunkSize,
    }).toEqual({
      subscriptionName: b.subscriptionName,
      subscriptionVersion: b.subscriptionVersion,
      sourceContextName: b.sourceContextName,
      order: b.order,
      eventTypes: [...b.eventTypes].sort(),
      cascade: b.cascadeBudget,
    });
    expect(b.checkpointKey).toBe(`${b.projectionName}:${b.sourceContextName}:v${b.subscriptionVersion}`);
    // The manifest's group carries no revision, so the runtime mounts it at the default, 1.
    const group = manifest.projectionGroups.find((g) => g.projectionName === b.projectionName);
    expect(group).toBeDefined();
    expect(group!.projectionRevision ?? 1).toBe(b.projectionRevision);
    expect(HOST_CASCADE_BUDGET.picker).toBe(0);
    const targets = categoryHostTargets({ ...urls, collections }, true);
    const databases = {
      catalog: targets.catalog.database,
      discovery: targets.discovery.database,
      control: targets.control.database,
    };
    const admission = { pass: async () => ({ admitted: false as const }) };
    const control = { query: async () => ({ rows: [] }) } as never;
    const picker = { socket: "/tmp/x/picker.sock" };
    // Neither the socket nor the Collections binding alone configures the picker.
    for (const host of [
      { build, picker: undefined, databases: { ...databases, collections: targets.collections!.database } },
      { build, picker, databases },
    ])
      expect(() =>
        createDiscoveryPickerDispatch({ projectionGroups: [projectionGroup(b)], host, control, admission }),
      ).toThrow("not configured");
    const dispatch = createDiscoveryPickerDispatch({
      projectionGroups: [categoryGroup(), projectionGroup(b)],
      host: { build, picker, databases: { ...databases, collections: targets.collections!.database } },
      control,
      admission,
    });
    expect(dispatch.group.projectionName).toBe(b.projectionName);
    // The picker attests its Collections source in place of Catalog, as the host does.
    expect(dispatch.fingerprint).toContain(
      " source=collections target=discovery subscription=discovery.collections-saved-list-picker-projection@1 ",
    );
    expect(dispatch.fingerprint).toContain(
      " collections=chase_sets_production_collections.public.cs_production_collections@private-db.example.ondigitalocean.com:25060 discovery=",
    );
    expect(dispatch.fingerprint).not.toContain("catalog=");
    // Byte for byte the line the native host attests for these bindings (its picker fingerprint test).
    const named = (name: string) => ({
      database: name + "_db",
      schema: name,
      role: name + "_role",
      server: "localhost:5433",
    });
    expect(
      categoryHostFingerprint({
        build: "0123abc",
        binding: b,
        databases: { collections: named("collections"), discovery: named("discovery"), control: named("control") },
      }),
    ).toBe(
      "fingerprint v1 build=0123abc source=collections target=discovery " +
        "subscription=discovery.collections-saved-list-picker-projection@1 " +
        "projection=discovery-saved-list-picker-projection@1 " +
        "checkpoint=discovery-saved-list-picker-projection:collections:v1 " +
        "lease=projection-group:discovery.discovery-saved-list-picker-projection " +
        "events=collections.saved-list.archived,collections.saved-list.cover-changed," +
        "collections.saved-list.created,collections.saved-list.details-changed," +
        "collections.saved-list.line-added,collections.saved-list.line-changed," +
        "collections.saved-list.line-removed,collections.saved-list.line-reordered," +
        "collections.saved-list.visibility-changed " +
        "collections=collections_db.collections.collections_role@localhost:5433 " +
        "discovery=discovery_db.discovery.discovery_role@localhost:5433 " +
        "control=control_db.control.control_role@localhost:5433\n",
    );
  });

  it("binds Inventory, distinct from every other binding, only when the allocation is selected", () => {
    // Without the allocation an Inventory URL is never read or passed on.
    const off = categoryHostTargets({ ...urls, inventory });
    expect(off).not.toHaveProperty("inventory");
    const on = categoryHostTargets({ ...urls, inventory }, false, ["allocation"]);
    expect(on).not.toHaveProperty("collections");
    expect(on.inventory?.database).toEqual({
      database: "chase_sets_production_inventory",
      schema: "public",
      role: "cs_production_inventory",
      server: "private-db.example.ondigitalocean.com:25060",
    });
    expect(() => categoryHostTargets(urls, false, ["allocation"])).toThrow("refused");
    expect(() => categoryHostTargets({ ...urls, inventory: urls.control }, false, ["allocation"])).toThrow("refused");
    expect(() => categoryHostTargets({ ...urls, collections, inventory: collections }, true, ["allocation"])).toThrow(
      "refused",
    );
    // Only registered groups, each once.
    for (const groups of [["unregistered"], ["allocation", "allocation"], ["Allocation"]])
      expect(() => categoryHostTargets({ ...urls, inventory }, false, groups as never), String(groups)).toThrow(
        "refused",
      );
    const both = categoryHostTargets({ ...urls, collections, inventory }, true, ["allocation"]);
    expect([both.collections?.database.role, both.inventory?.database.role]).toEqual([
      "cs_production_collections",
      "cs_production_inventory",
    ]);
    // The allocation socket and the Inventory binding reach the host together, or not at all.
    const env = categoryHostEnvironment("/tmp/x/host.sock", on, {}, undefined, undefined, undefined, {
      allocation: "/tmp/x/group-0.sock",
    });
    expect(env).toEqual({
      ...categoryHostEnvironment("/tmp/x/host.sock", categoryHostTargets(urls), {}),
      NATIVE_HOST_ALLOCATION_SOCKET: "/tmp/x/group-0.sock",
      DISCOVERY_CATEGORY_INVENTORY_URL: inventory,
      DISCOVERY_CATEGORY_INVENTORY_ROLE: "cs_production_inventory",
      DISCOVERY_CATEGORY_INVENTORY_DATABASE: "chase_sets_production_inventory",
      DISCOVERY_CATEGORY_INVENTORY_SCHEMA: "public",
    });
    expect(() => categoryHostEnvironment("/tmp/x/host.sock", on, {})).toThrow("refused");
    expect(() =>
      categoryHostEnvironment("/tmp/x/host.sock", off, {}, undefined, undefined, undefined, {
        allocation: "/tmp/x/group-0.sock",
      }),
    ).toThrow("refused");
    // Every context a registered group binds has its own bootstrap URL setting.
    expect(NATIVE_HOST_CONTEXTS).toEqual([
      "collections",
      "inventory",
      "authenticity",
      "checkout",
      "identity",
      "ordering",
      "payments",
      "platform-operations",
      "marketplace",
      "channels",
      "commercial-terms",
      "customer-feedback",
      "notifications",
      "pricing",
      "fulfillment",
      "settlement",
      "auth",
      "public-presence",
    ]);
    expect(loadDiscoveryCategoryHostUrls({ BOOTSTRAP_DATABASE_URL_INVENTORY: ` ${inventory} ` }).inventory).toBe(
      inventory,
    );
    expect(
      loadDiscoveryCategoryHostUrls({ BOOTSTRAP_DATABASE_URL_PUBLIC_PRESENCE: inventory })["public-presence"],
    ).toBe(inventory);
    // A group binds only its own context: both Checkout groups share Checkout's
    // binding, and the Catalog groups use the Catalog binding every host holds.
    const checkout = url("cs_production_checkout", "chase_sets_production_checkout");
    const checkoutGroups = categoryHostTargets({ ...urls, checkout, inventory }, false, ["cart", "checkout-session"]);
    expect(Object.keys(checkoutGroups)).toEqual(["catalog", "discovery", "control", "checkout"]);
    expect(checkoutGroups.checkout?.database.role).toBe("cs_production_checkout");
    expect(Object.keys(categoryHostTargets(urls, false, ["dismissal", "scope-mapping"]))).toEqual([
      "catalog",
      "discovery",
      "control",
    ]);
    expect(() => categoryHostTargets(urls, false, ["cart"])).toThrow("refused");
    // A cross-context group binds its source and its target: Payments is read,
    // Checkout written, each under its own role.
    const payments = url("cs_production_payments", "chase_sets_production_payments");
    const summary = categoryHostTargets({ ...urls, checkout, payments }, false, ["payment-summary"]);
    expect(Object.keys(summary)).toEqual(["catalog", "discovery", "control", "payments", "checkout"]);
    expect(() => categoryHostTargets({ ...urls, checkout }, false, ["payment-summary"])).toThrow("refused");
  });

  it("registers the host's shared groups, each a projection its context's worker graph declares", () => {
    const shared = readFileSync(new URL("../native/src/projections/shared.rs", import.meta.url), "utf8");
    const singles = shared.slice(shared.indexOf("\ngroups! {"), shared.indexOf("\nmulti_groups! {"));
    const multis = shared.slice(shared.indexOf("\nmulti_groups! {"));
    const entry = /^ {4}"([a-z0-9-]+)" => ([a-z0-9_]+),$/gmu;
    const single = [...singles.matchAll(entry)].map((match) => match[1]!);
    // Each multi-source entry names its sources in binding order, on one line or one to a line.
    const multi = [...multis.matchAll(/^ {4}"([a-z0-9-]+)" => [a-z0-9_]+,\n {8}sources: \[([a-z_,\s]+)\],$/gmu)].map(
      (match) => [match[1]!, match[2]!.match(/[a-z_]+/gu)!.map((source) => source.replaceAll("_", "-"))] as const,
    );
    expect(multi.length).toBeGreaterThan(0);
    expect([...single, ...multi.map(([name]) => name)]).toEqual(Object.keys(NATIVE_SHARED_GROUPS));
    for (const name of single) expect(isMultiSourceGroup(name as NativeSharedGroupName), name).toBe(false);
    for (const [name, sources] of multi) {
      expect(isMultiSourceGroup(name as NativeSharedGroupName), name).toBe(true);
      expect(sharedGroupSources(name as NativeSharedGroupName), name).toEqual(sources);
    }
    for (const [name, group] of Object.entries(NATIVE_SHARED_GROUPS)) {
      const graph = JSON.parse(
        readFileSync(
          new URL(
            `../../../bounded-contexts/${group.targetContextName}/tests/worker-graph.contract.json`,
            import.meta.url,
          ),
          "utf8",
        ),
      ) as { runners: Array<Record<string, unknown>> };
      // The contract lists runners by checkpoint; a group runs them as sortSubscriptionRunners
      // orders them, by order and then source.
      const runners = graph.runners
        .filter(
          (runner) =>
            runner.projectionName === group.projectionName && runner.targetContextName === group.targetContextName,
        )
        .sort(
          (a, b) =>
            (a.order as number) - (b.order as number) ||
            (a.sourceContextName as string).localeCompare(b.sourceContextName as string),
        );
      // One runner per source, in the host's binding order, which is the group's run order.
      const sources = sharedGroupSources(name as NativeSharedGroupName);
      expect(
        runners.map((runner) => runner.sourceContextName),
        name,
      ).toEqual(sources);
      // A shared group cascades only by its registered budget, and a multi-source group's member only
      // by the one registered for its source; the contract renders an absent value this way.
      const registered = name as NativeSharedGroupName;
      for (const runner of runners)
        expect(runner.projectionCascadeChunkSize, name).toBe(
          (isMultiSourceGroup(registered)
            ? sharedGroupMemberCascadeBudget(registered, runner.sourceContextName as string)
            : sharedGroupCascadesNatively(registered)
              ? undefined
              : sharedGroupCascadeBudget(registered)) ?? "<undefined>",
        );
    }
  });

  it("binds a multi-source group's cascading member at the budget registered for its source", () => {
    const graph = JSON.parse(
      readFileSync(
        new URL("../../../bounded-contexts/collections/tests/worker-graph.contract.json", import.meta.url),
        "utf8",
      ),
    ) as { runners: Array<Record<string, unknown> & { projectionName?: string; eventTypes: string[] }> };
    const members = graph.runners
      .filter((r) => r.projectionName === "collections-saved-list-valuation-projection")
      .sort((a, b) => (a.order as number) - (b.order as number))
      .map(
        (runner): ProjectionBinding => ({
          targetContextName: "collections",
          projectionName: "collections-saved-list-valuation-projection",
          projectionRevision: 1,
          subscriptionName: runner.subscriptionName as string,
          sourceContextName: runner.sourceContextName as string,
          subscriptionVersion: runner.subscriptionVersion as number,
          checkpointKey: runner.checkpointKey as string,
          order: runner.order as number,
          ...(runner.projectionCascadeChunkSize === "<undefined>"
            ? {}
            : { cascadeBudget: runner.projectionCascadeChunkSize as number }),
          eventTypes: runner.eventTypes,
        }),
      );
    // Only Pricing's member cascades.
    expect(members.map((m) => [m.sourceContextName, m.cascadeBudget])).toEqual([
      ["collections", undefined],
      ["pricing", 100],
    ]);
    type Group = Record<string, unknown> & { subscriptionRunners: unknown[] };
    const group = (bindings: readonly ProjectionBinding[]) =>
      ({
        ...(projectionGroup(bindings[0]!) as Group),
        sourceContextNames: bindings.map((b) => b.sourceContextName),
        subscriptionRunners: bindings.map((b) => (projectionGroup(b) as Group).subscriptionRunners[0]),
      }) as never;
    const binding = sharedGroupMultiBinding([categoryGroup(), group(members)], "list-valuation");
    expect(binding.members).toEqual(members);
    // A Pricing member without that budget or with another, or a cascading Collections member, is refused.
    const [lists, estimates] = members as [ProjectionBinding, ProjectionBinding];
    const { cascadeBudget: _budget, ...uncascaded } = estimates;
    for (const bindings of [
      [lists, uncascaded],
      [lists, { ...estimates, cascadeBudget: 50 }],
      [{ ...lists, cascadeBudget: 100 }, estimates],
    ])
      expect(() => sharedGroupMultiBinding([group(bindings)], "list-valuation")).toThrow("binding refused");
  });

  it("binds a multi-source group's members to its worker graph's subscriptions, in order", () => {
    const graph = JSON.parse(
      readFileSync(
        new URL("../../../bounded-contexts/platform-operations/tests/worker-graph.contract.json", import.meta.url),
        "utf8",
      ),
    ) as { runners: Array<Record<string, unknown> & { projectionName?: string; eventTypes: string[] }> };
    const runners = graph.runners.filter((r) => r.projectionName === "support-affected-line-amount-projection");
    expect(runners).toHaveLength(2);
    const member = (runner: (typeof runners)[number]): ProjectionBinding => ({
      targetContextName: "platform-operations",
      projectionName: "support-affected-line-amount-projection",
      projectionRevision: 1,
      subscriptionName: runner.subscriptionName as string,
      sourceContextName: runner.sourceContextName as string,
      subscriptionVersion: runner.subscriptionVersion as number,
      checkpointKey: runner.checkpointKey as string,
      order: runner.order as number,
      eventTypes: runner.eventTypes,
    });
    const members = runners.map(member);
    type Group = Record<string, unknown> & { subscriptionRunners: unknown[] };
    const group = (bindings: readonly ProjectionBinding[]) =>
      ({
        ...(projectionGroup(bindings[0]!) as Group),
        sourceContextNames: bindings.map((b) => b.sourceContextName),
        subscriptionRunners: bindings.map((b) => (projectionGroup(b) as Group).subscriptionRunners[0]),
      }) as never;
    const binding = sharedGroupMultiBinding([categoryGroup(), group(members)], "affected-line");
    expect(binding).toEqual({
      targetContextName: "platform-operations",
      projectionName: "support-affected-line-amount-projection",
      projectionRevision: 1,
      members,
    });
    // The worker's line for this binding is byte for byte the one the host's own
    // test pins (native/src/projections/tests.rs), with the same databases.
    const rust = readFileSync(new URL("../native/src/projections/tests.rs", import.meta.url), "utf8");
    const literal = (start: string) => {
      const found = new RegExp(`"(${start}[^"]*)"`, "u").exec(rust);
      expect(found, start).not.toBeNull();
      return found![1]!.replace(/\\\n\s*/gu, "");
    };
    const bindings = literal("ordering=ordering_db");
    const expected = literal("fingerprint v1 build=build-1 target=platform-operations").replace(
      "{binding}\\n",
      `${bindings}\n`,
    );
    const database = (context: string) => {
      const name = context.replaceAll("-", "_");
      return { database: `${name}_db`, schema: name, role: `${name}_role`, server: "localhost:5433" };
    };
    expect(
      groupHostFingerprint({
        build: "build-1",
        binding,
        databases: {
          discovery: database("discovery"),
          control: database("control"),
          ordering: database("ordering"),
          payments: database("payments"),
          "platform-operations": database("platform-operations"),
        },
      }),
    ).toBe(expected);
    // A single-source binding refuses it, and it refuses a single-source group.
    expect(() => sharedGroupBinding([group(members)], "affected-line")).toThrow("binding refused");
    expect(() => sharedGroupMultiBinding([projectionGroup(ALLOCATION_BINDING)], "allocation")).toThrow(
      "binding refused",
    );
    // Members out of the registered order, missing, cascading or duplicated are refused.
    for (const groups of [
      [group([...members].reverse())],
      [group([members[0]!])],
      [group([members[0]!, { ...members[1]!, cascadeBudget: 10 }])],
      [group(members), group(members)],
      [group([members[0]!, { ...members[1]!, sourceContextName: "checkout" }])],
    ])
      expect(() => sharedGroupMultiBinding(groups, "affected-line")).toThrow("binding refused");
  });

  it("binds a reaction that reads several sources, whose line attests that it is one as the host's test pins", () => {
    type Group = Record<string, unknown> & { handlerKind?: string; subscriptionRunners: { handlerKind: string }[] };
    const members = multiSourceMembers("repricing-signal");
    const group = (kinds: readonly ("projection" | "reaction")[], kind: "projection" | "reaction" = "reaction") => {
      const subscriptions = members.map(
        (b, i) => (projectionGroup({ ...b, handlerKind: kinds[i]! }) as Group).subscriptionRunners[0]!,
      );
      return {
        ...(projectionGroup(members[0]!) as Group),
        handlerKind: kind,
        sourceContextNames: members.map((b) => b.sourceContextName),
        subscriptionRunners: subscriptions,
      } as Group;
    };
    const reaction = group(["reaction", "reaction"]);
    const binding = sharedGroupMultiBinding([categoryGroup(), reaction as never], "repricing-signal");
    expect(binding).toEqual({
      targetContextName: "pricing",
      projectionName: "pricing-repricing-evaluation-reaction",
      projectionRevision: 1,
      handlerKind: "reaction",
      members,
    });
    // A member that is a projection is refused, and so is a reaction in a group registered as a projection.
    for (const kinds of [
      ["projection", "projection"],
      ["reaction", "projection"],
      ["projection", "reaction"],
    ] as const)
      expect(() => sharedGroupMultiBinding([group(kinds) as never], "repricing-signal")).toThrow("binding refused");
    const lines = multiSourceMembers("affected-line");
    const lineGroup = (handlerKind: "projection" | "reaction") =>
      ({
        ...(projectionGroup(lines[0]!) as Group),
        sourceContextNames: lines.map((b) => b.sourceContextName),
        subscriptionRunners: lines.map((b) => (projectionGroup({ ...b, handlerKind }) as Group).subscriptionRunners[0]),
      }) as never;
    expect(sharedGroupMultiBinding([lineGroup("projection")], "affected-line")).not.toHaveProperty("handlerKind");
    expect(() => sharedGroupMultiBinding([lineGroup("reaction")], "affected-line")).toThrow("binding refused");

    // Byte for byte the line the native host attests for these bindings.
    const rust = readFileSync(new URL("../native/src/projections/tests.rs", import.meta.url), "utf8");
    const pinned = /"(fingerprint v1 build=build-1 target=pricing [^"]*)\\n"/u.exec(rust);
    const database = (name: string) => ({
      database: `${name}_db`,
      schema: name,
      role: `${name}_role`,
      server: "localhost:5433",
    });
    const databases = {
      discovery: database("discovery"),
      control: database("control"),
      marketplace: database("marketplace"),
      pricing: database("pricing"),
    };
    expect(groupHostFingerprint({ build: "build-1", binding, databases })).toBe(
      pinned![1]!.replace(/\\\n\s*/gu, "") + "\n",
    );
    // The kind is the group's; a member that names one is refused.
    expect(() =>
      groupHostFingerprint({
        build: "build-1",
        binding: { ...binding, members: members.map((b) => ({ ...b, handlerKind: "reaction" as const })) },
        databases,
      }),
    ).toThrow();

    // Its host is given the wake decision of the target it appends to.
    const contexts = Object.fromEntries(
      ["marketplace", "pricing"].map((c) => [c, url(`cs_production_${c}`, `chase_sets_production_${c}`)]),
    );
    const targets = categoryHostTargets({ ...urls, ...contexts }, false, ["repricing-signal"]);
    const asked: string[] = [];
    const environment = (wakes?: boolean) =>
      categoryHostEnvironment(
        "/tmp/x/host.sock",
        targets,
        {},
        undefined,
        undefined,
        undefined,
        { "repricing-signal": "/tmp/x/group-0.sock" },
        undefined,
        wakes === undefined ? undefined : (contextName) => (asked.push(contextName), wakes),
      );
    expect(environment(true)).toMatchObject({
      NATIVE_HOST_REPRICING_SIGNAL_SOCKET: "/tmp/x/group-0.sock",
      NATIVE_HOST_REPRICING_SIGNAL_WAKES: "on",
    });
    expect(environment(false).NATIVE_HOST_REPRICING_SIGNAL_WAKES).toBe("off");
    expect(asked).toEqual(["pricing", "pricing"]);
    expect(() => environment()).toThrow("refused");

    const dispatch = (candidate: Group) =>
      createSharedGroupDispatch("repricing-signal", {
        projectionGroups: [candidate as never],
        host: { build, shared: { "repricing-signal": { socket: "/tmp/x/group-0.sock" } }, databases } as never,
        control: { query: async () => ({ rows: [] }) } as never,
        admission: { pass: async () => ({ admitted: false as const }) },
      });
    expect(dispatch(reaction).fingerprint).toContain(" events=pricing.market-price.estimated handler=reaction ");
    // The group must be a reaction too, not its subscriptions alone.
    expect(() => dispatch(group(["reaction", "reaction"], "projection"))).toThrow("handback");
  });

  it("binds a multi-source reaction with the context its handlers read, as the host's test pins", () => {
    const names = (Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[]).filter(isMultiSourceGroup);
    expect(names.filter((name) => sharedGroupFurtherContexts(name).length)).toEqual([
      "listing-stock",
      "order-webhook",
      "seller-evidence",
    ]);
    type Group = Record<string, unknown> & { subscriptionRunners: unknown[] };
    const members = multiSourceMembers("listing-stock");
    const group = {
      ...(projectionGroup(members[0]!) as Group),
      handlerKind: "reaction",
      sourceContextNames: members.map((b) => b.sourceContextName),
      subscriptionRunners: members.map(
        (b) => (projectionGroup({ ...b, handlerKind: "reaction" }) as Group).subscriptionRunners[0],
      ),
    } as never;
    const binding = sharedGroupMultiBinding([categoryGroup(), group], "listing-stock");
    expect(binding).toEqual({
      targetContextName: "marketplace",
      projectionName: "marketplace-listing-stock-reaction",
      projectionRevision: 1,
      handlerKind: "reaction",
      furtherContextNames: ["commercial-terms"],
      members,
    });
    // Byte for byte the line the native host attests for these bindings.
    const rust = readFileSync(new URL("../native/src/projections/tests.rs", import.meta.url), "utf8");
    const pinned = /"(fingerprint v1 build=build-1 target=marketplace [^"]*)\\n"/u.exec(rust);
    const database = (context: string) => {
      const name = context.replaceAll("-", "_");
      return { database: `${name}_db`, schema: name, role: `${name}_role`, server: "localhost:5433" };
    };
    const databases = Object.fromEntries(
      ["discovery", "control", "inventory", "marketplace", "commercial-terms"].map((name) => [name, database(name)]),
    ) as Parameters<typeof groupHostFingerprint>[0]["databases"];
    expect(groupHostFingerprint({ build: "build-1", binding, databases })).toBe(
      pinned![1]!.replace(/\\\n\s*/gu, "") + "\n",
    );

    // Its host is given that context's binding, and is refused without it.
    const contexts = Object.fromEntries(
      ["inventory", "marketplace", "commercial-terms"].map((c) => [
        c,
        url(`cs_production_${c.replaceAll("-", "_")}`, `chase_sets_production_${c.replaceAll("-", "_")}`),
      ]),
    );
    const targets = categoryHostTargets({ ...urls, ...contexts }, false, ["listing-stock"]);
    expect(targets["commercial-terms"]?.database.role).toBe("cs_production_commercial_terms");
    const { "commercial-terms": _, ...without } = contexts;
    expect(() => categoryHostTargets({ ...urls, ...without }, false, ["listing-stock"])).toThrow("refused");
  });

  it("binds a multi-source group whose handlers read one of its sources, attested once as the host's test pins", () => {
    type Group = Record<string, unknown> & { subscriptionRunners: unknown[] };
    const members = multiSourceMembers("order-webhook");
    const group = {
      ...(projectionGroup(members[0]!) as Group),
      sourceContextNames: members.map((b) => b.sourceContextName),
      subscriptionRunners: members.map((b) => (projectionGroup(b) as Group).subscriptionRunners[0]),
    } as never;
    const binding = sharedGroupMultiBinding([categoryGroup(), group], "order-webhook");
    expect(binding).toEqual({
      targetContextName: "auth",
      projectionName: "auth-agent-order-webhook-projection",
      projectionRevision: 1,
      furtherContextNames: ["ordering", "fulfillment", "identity"],
      members,
    });
    // Byte for byte the line the native host attests for these bindings, which names Ordering and Fulfillment once.
    const rust = readFileSync(new URL("../native/src/projections/tests.rs", import.meta.url), "utf8");
    const pinned = /"(fingerprint v1 build=build-1 target=auth [^"]*)\\n"/u.exec(rust);
    const database = (name: string) => ({
      database: `${name}_db`,
      schema: name,
      role: `${name}_role`,
      server: "localhost:5433",
    });
    const contexts = ["ordering", "fulfillment", "payments", "auth", "identity"];
    const databases = Object.fromEntries(
      ["discovery", "control", ...contexts].map((name) => [name, database(name)]),
    ) as Parameters<typeof groupHostFingerprint>[0]["databases"];
    expect(groupHostFingerprint({ build: "build-1", binding, databases })).toBe(
      pinned![1]!.replace(/\\\n\s*/gu, "") + "\n",
    );

    // Its host is given each of them once, and is refused without any one.
    const given = Object.fromEntries(
      contexts.map((name) => [name, url(`cs_production_${name}`, `chase_sets_production_${name}`)]),
    );
    const targets = categoryHostTargets({ ...urls, ...given }, false, ["order-webhook"]);
    expect(Object.keys(targets)).toEqual(["catalog", "discovery", "control", ...contexts]);
    for (const name of contexts) {
      const without = Object.fromEntries(Object.entries(given).filter(([context]) => context !== name));
      expect(() => categoryHostTargets({ ...urls, ...without }, false, ["order-webhook"]), name).toThrow("refused");
    }
  });

  it("dispatches every registered multi-source group within the socket's line and member limits", () => {
    // The longest names a deployment gives today: production's databases and roles, and a 76-byte private host and port.
    const database = (context: string) => {
      const name = context.replaceAll("-", "_");
      return {
        database: `chase_sets_production_${name}`,
        schema: "public",
        role: `cs_production_${name}`,
        server: `${"h".repeat(70)}:25060`,
      };
    };
    const names = (Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[]).filter(isMultiSourceGroup);
    expect(names).toContain("market-trades");
    for (const name of names) {
      const members = multiSourceMembers(name);
      const handlerKind = sharedGroupReacts(name) ? ("reaction" as const) : ("projection" as const);
      type Group = Record<string, unknown> & { subscriptionRunners: unknown[] };
      const group = {
        ...(projectionGroup(members[0]!) as Group),
        handlerKind,
        sourceContextNames: members.map((b) => b.sourceContextName),
        subscriptionRunners: members.map(
          (b) => (projectionGroup({ ...b, handlerKind }) as Group).subscriptionRunners[0],
        ),
      };
      const contexts = [
        "discovery",
        "control",
        NATIVE_SHARED_GROUPS[name].targetContextName,
        ...sharedGroupSources(name),
        ...sharedGroupFurtherContexts(name),
      ];
      const dispatch = createSharedGroupDispatch(name, {
        projectionGroups: [group as never],
        host: {
          build,
          shared: {
            [name]: {
              socket: "/tmp/x/group-0.sock",
              ...(sharedGroupReadsIndexing(name) ? { setting: "indexing=off" as const } : {}),
            },
          },
          databases: Object.fromEntries(contexts.map((context) => [context, database(context)])),
        } as never,
        control: { query: async () => ({ rows: [] }) } as never,
        admission: { pass: async () => ({ admitted: false as const }) },
      });
      expect(dispatch.fingerprint.length, name).toBeLessThanOrEqual(8192);
    }
  });

  // The worker keeps a group on TypeScript when its dispatcher refuses it, so a
  // registered group must be one the dispatcher takes as its worker graph declares it.
  it("dispatches every registered single-source group as its worker graph declares it", () => {
    const database = (context: string) => ({
      database: context.replaceAll("-", "_"),
      schema: "public",
      role: context.replaceAll("-", "_"),
      server: "localhost:5433",
    });
    const names = (Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[]).filter(
      (name) => !isMultiSourceGroup(name),
    );
    const inline: string[] = [];
    const unhandled: string[] = [];
    for (const name of names) {
      const { targetContextName, projectionName } = NATIVE_SHARED_GROUPS[name];
      const runner = workerGraphRunners(targetContextName, projectionName)[0]!;
      const contexts = ["catalog", "discovery", "control", ...hostContexts(false, [name])];
      const group = projectionGroup({
        ...multiSourceMembers(name)[0]!,
        ...(runner.handlerKind === "reaction" ? { handlerKind: "reaction" as const } : {}),
        ...(runner.inlineApply === true ? { inlineApply: true as const } : {}),
      });
      if (runner.inlineApply === true) inline.push(name);
      const handled = Object.keys(runner.handlers as object);
      if (runner.eventTypes.some((type) => !handled.includes(type))) unhandled.push(name);
      const dispatch = (candidate: typeof group) =>
        createSharedGroupDispatch(name, {
          projectionGroups: [candidate],
          host: {
            build,
            shared: {
              [name]: {
                socket: "/tmp/x/group-0.sock",
                ...(sharedGroupReadsIndexing(name) ? { setting: "indexing=off" as const } : {}),
              },
            },
            databases: Object.fromEntries(contexts.map((context) => [context, database(context)])),
          } as never,
          control: { query: async () => ({ rows: [] }) } as never,
          admission: { pass: async () => ({ admitted: false as const }) },
        });
      expect(() => dispatch(group), name).not.toThrow();
      // Whether the API applies the group too is part of the entry, both ways.
      const { subscriptionRunners, ...rest } = group as Record<string, unknown> & { subscriptionRunners: object[] };
      const flipped = { ...subscriptionRunners[0], inlineApply: runner.inlineApply !== true };
      expect(() => dispatch({ ...rest, subscriptionRunners: [flipped] } as never), name).toThrow("binding refused");
      // So is every event the TypeScript subscription reads without a handler: one more or one fewer is refused.
      const { handlers } = subscriptionRunners[0] as { handlers: Record<string, unknown> };
      const lost = { ...subscriptionRunners[0], handlers: Object.fromEntries(Object.entries(handlers).slice(1)) };
      expect(() => dispatch({ ...rest, subscriptionRunners: [lost] } as never), name).toThrow("handback");
      for (const type of runner.eventTypes.filter((type) => !handled.includes(type))) {
        const gained = { ...subscriptionRunners[0], handlers: { ...handlers, [type]: async () => {} } };
        expect(() => dispatch({ ...rest, subscriptionRunners: [gained] } as never), type).toThrow("handback");
      }
    }
    expect(inline).toEqual(["cart"]);
    expect(unhandled).toEqual(["item-detail"]);
  });

  it("gives the market group's host the worker's indexing decision, which its line attests as the host's test pins", () => {
    const graph = JSON.parse(
      readFileSync(
        new URL("../../../bounded-contexts/discovery/tests/worker-graph.contract.json", import.meta.url),
        "utf8",
      ),
    ) as { runners: Array<Record<string, unknown> & { projectionName?: string; eventTypes: string[] }> };
    const members = graph.runners
      .filter((r) => r.projectionName === "discovery-market-projection")
      .sort((a, b) => (a.order as number) - (b.order as number))
      .map(
        (runner): ProjectionBinding => ({
          targetContextName: "discovery",
          projectionName: "discovery-market-projection",
          projectionRevision: 2,
          subscriptionName: runner.subscriptionName as string,
          sourceContextName: runner.sourceContextName as string,
          subscriptionVersion: runner.subscriptionVersion as number,
          checkpointKey: runner.checkpointKey as string,
          order: runner.order as number,
          eventTypes: runner.eventTypes,
        }),
      );
    expect(members.map((m) => m.sourceContextName)).toEqual(sharedGroupSources("market"));
    type Group = Record<string, unknown> & { subscriptionRunners: unknown[] };
    const group = {
      ...(projectionGroup(members[0]!) as Group),
      sourceContextNames: members.map((m) => m.sourceContextName),
      subscriptionRunners: members.map((m) => (projectionGroup(m) as Group).subscriptionRunners[0]),
    } as never;
    const binding = sharedGroupMultiBinding([categoryGroup(), group], "market");
    expect(binding.members).toEqual(members);
    // The same databases and line as native/src/projections/tests.rs pins: the
    // decision after the members, then each source, Discovery and control.
    const order = ["identity", "catalog", "inventory", "checkout", "marketplace", "ordering", "discovery", "control"];
    const databases = Object.fromEntries(
      order.map((name) => [
        name,
        { database: `${name}_db`, schema: name, role: `${name}_role`, server: "localhost:5433" },
      ]),
    ) as Parameters<typeof groupHostFingerprint>[0]["databases"];
    const bindings = order.map((name) => `${name}=${name}_db.${name}.${name}_role@localhost:5433`).join(" ");
    const line = groupHostFingerprint({ build: "build-1", binding, databases, setting: "indexing=on" });
    expect(
      line.startsWith(
        "fingerprint v1 build=build-1 target=discovery projection=discovery-market-projection@2 " +
          "lease=projection-group:discovery.discovery-market-projection source=identity ",
      ),
    ).toBe(true);
    expect(line.endsWith(` indexing=on ${bindings}\n`)).toBe(true);
    expect(groupHostFingerprint({ build: "build-1", binding, databases, setting: "indexing=off" })).toBe(
      line.replace(" indexing=on ", " indexing=off "),
    );
    expect(groupHostFingerprint({ build: "build-1", binding, databases })).toBe(line.replace(" indexing=on ", " "));

    // Only the feed-row and market groups read the decision; each host is given it with its socket.
    expect(
      Object.keys(NATIVE_SHARED_GROUPS).filter((name) => sharedGroupReadsIndexing(name as NativeSharedGroupName)),
    ).toEqual(["feed-row", "market"]);
    expect(sharedGroupIndexingVariable("market")).toBe("NATIVE_HOST_MARKET_INDEXING");
    const reads = Object.fromEntries(
      ["identity", "inventory", "checkout", "marketplace", "ordering"].map((context) => [
        context,
        url(`cs_production_${context}`, `chase_sets_production_${context}`),
      ]),
    );
    const targets = categoryHostTargets({ ...urls, ...reads }, false, ["market"]);
    const environment = (indexing?: boolean) =>
      categoryHostEnvironment(
        "/tmp/x/host.sock",
        targets,
        {},
        undefined,
        undefined,
        undefined,
        {
          market: "/tmp/x/group-0.sock",
        },
        indexing,
      );
    expect(environment(true)).toMatchObject({
      NATIVE_HOST_MARKET_SOCKET: "/tmp/x/group-0.sock",
      NATIVE_HOST_MARKET_INDEXING: "on",
      DISCOVERY_CATEGORY_MARKETPLACE_ROLE: "cs_production_marketplace",
    });
    expect(environment(false).NATIVE_HOST_MARKET_INDEXING).toBe("off");
    expect(() => environment()).toThrow("refused");
    // A group that does not read it is never given it.
    const allocation = categoryHostEnvironment(
      "/tmp/x/host.sock",
      categoryHostTargets({ ...urls, inventory }, false, ["allocation"]),
      {},
      undefined,
      undefined,
      undefined,
      { allocation: "/tmp/x/group-0.sock" },
      true,
    );
    expect(Object.keys(allocation).filter((name) => name.endsWith("_INDEXING"))).toEqual([]);
  });

  it("binds the item-detail group with the cascade budget its worker graph and runner declare", () => {
    const graph = JSON.parse(
      readFileSync(
        new URL("../../../bounded-contexts/discovery/tests/worker-graph.contract.json", import.meta.url),
        "utf8",
      ),
    ) as { runners: Array<Record<string, unknown> & { projectionName?: string; eventTypes: string[] }> };
    const runners = graph.runners.filter((r) => r.projectionName === "discovery-item-detail-projection");
    expect(runners).toHaveLength(1);
    const runner = runners[0]!;
    const budget = sharedGroupCascadeBudget("item-detail");
    expect(budget).toBe(500);
    expect(runner.projectionCascadeChunkSize).toBe(budget);
    // The native runner refreshes the same chunk per pass.
    const runnerSource = readFileSync(
      new URL(
        "../../../bounded-contexts/discovery/features/item-detail/read-model/item-detail-runner/src/lib.rs",
        import.meta.url,
      ),
      "utf8",
    );
    expect(runnerSource).toContain(`pub const BUDGET: u32 = ${budget};`);
    // Only it and the feed-row group declare a budget that their subscriptions share.
    expect(
      (Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[]).filter(
        (name) => sharedGroupCascadeBudget(name) !== undefined && !sharedGroupCascadesNatively(name),
      ),
    ).toEqual(["item-detail", "feed-row"]);
    const b: ProjectionBinding = Object.freeze({
      targetContextName: "discovery",
      projectionName: "discovery-item-detail-projection",
      projectionRevision: 1,
      subscriptionName: runner.subscriptionName as string,
      sourceContextName: "catalog",
      subscriptionVersion: runner.subscriptionVersion as number,
      checkpointKey: runner.checkpointKey as string,
      order: runner.order as number,
      cascadeBudget: 500,
      eventTypes: Object.freeze([...runner.eventTypes]),
      ...unhandledIn(runner),
    });
    expect(sharedGroupBinding([categoryGroup(), projectionGroup(b)], "item-detail")).toEqual(b);
    // The native runner passes over the same events the incumbent has no handler for.
    const passedOver = /pub const UNHANDLED: \[&str; \d+\] = \[([^\]]*)\]/u.exec(runnerSource)?.[1] ?? "";
    expect([...passedOver.matchAll(/"([^"]+)"/gu)].map((match) => match[1])).toEqual(b.unhandledEventTypes);
    // A subscription whose chunk differs from the registered budget is refused, as is
    // a cascading subscription for a group that registers none.
    for (const cascadeBudget of [undefined, 10, 501])
      expect(() => sharedGroupBinding([projectionGroup({ ...b, cascadeBudget })], "item-detail")).toThrow(
        "binding refused",
      );
  });
  it("binds the Catalog copies that only their runners write in pages", () => {
    const runners = {
      "inv-catalog": "inventory/features/inventory-items/integrations/catalog/catalog-item-runner",
      "cart-catalog": "checkout/features/cart/integrations/catalog/catalog-item-runner",
      "list-catalog": "collections/features/saved-lists/integrations/catalog/catalog-product-runner",
      "listing-catalog": "marketplace/features/listings/integrations/supply/catalog-item-runner",
    } as const;
    expect((Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[]).filter(sharedGroupCascadesNatively)).toEqual(
      Object.keys(runners),
    );
    for (const [key, crate] of Object.entries(runners)) {
      const name = key as keyof typeof runners;
      const source = readFileSync(new URL(`../../../bounded-contexts/${crate}/src/lib.rs`, import.meta.url), "utf8");
      const budget = /cascades: Cascades::Bounded \{\s*budget: NonZeroU32::new\((\d+)\)/u.exec(source)?.[1];
      expect(sharedGroupCascadeBudget(name), name).toBe(Number(budget));
      const [declared, ...others] = multiSourceMembers(name);
      expect(others, name).toEqual([]);
      // The subscription declares no chunk size, because its handler does the whole fan-out at once.
      expect(declared!.cascadeBudget, name).toBeUndefined();
      const b: ProjectionBinding = { ...declared!, cascadeBudget: Number(budget), cascadesNatively: true };
      expect(sharedGroupBinding([projectionGroup(b)], name), name).toEqual(b);
      // One that declares a chunk size, even the runner's own, is another replay contract.
      expect(() => sharedGroupBinding([projectionGroup({ ...b, cascadesNatively: undefined })], name), name).toThrow(
        "binding refused",
      );
    }
  });
  it("binds the feed-row group with its cascade budget and the indexing decision its line attests", () => {
    const graph = JSON.parse(
      readFileSync(
        new URL("../../../bounded-contexts/discovery/tests/worker-graph.contract.json", import.meta.url),
        "utf8",
      ),
    ) as { runners: Array<Record<string, unknown> & { projectionName?: string; eventTypes: string[] }> };
    const runners = graph.runners.filter((r) => r.projectionName === "discovery-google-shopping-feed-row-projection");
    expect(runners).toHaveLength(1);
    const runner = runners[0]!;
    const budget = sharedGroupCascadeBudget("feed-row");
    expect(budget).toBe(500);
    expect(runner.projectionCascadeChunkSize).toBe(budget);
    expect(sharedGroupReadsIndexing("feed-row")).toBe(true);
    expect(sharedGroupIndexingVariable("feed-row")).toBe("NATIVE_HOST_FEED_ROW_INDEXING");
    // The native backend refreshes the same chunk per pass.
    const backend = readFileSync(
      new URL(
        "../../../bounded-contexts/discovery/features/google-shopping-operations/read-model/feed-row-projection-backend/src/apply.rs",
        import.meta.url,
      ),
      "utf8",
    );
    expect(backend).toContain(`pub const BUDGET: usize = ${budget};`);
    const b: ProjectionBinding = Object.freeze({
      targetContextName: "discovery",
      projectionName: "discovery-google-shopping-feed-row-projection",
      projectionRevision: 1,
      subscriptionName: runner.subscriptionName as string,
      sourceContextName: "catalog",
      subscriptionVersion: runner.subscriptionVersion as number,
      checkpointKey: runner.checkpointKey as string,
      order: runner.order as number,
      cascadeBudget: 500,
      eventTypes: Object.freeze([...runner.eventTypes]),
    });
    expect(sharedGroupBinding([categoryGroup(), projectionGroup(b)], "feed-row")).toEqual(b);
    for (const cascadeBudget of [undefined, 10])
      expect(() => sharedGroupBinding([projectionGroup({ ...b, cascadeBudget })], "feed-row")).toThrow(
        "binding refused",
      );
    // Its host binds nothing beyond Catalog, Discovery and control, and is given the decision.
    const environment = (indexing?: boolean) =>
      categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(urls, false, ["feed-row"]),
        {},
        undefined,
        undefined,
        undefined,
        { "feed-row": "/tmp/x/group-0.sock" },
        indexing,
      );
    expect(environment(true)).toMatchObject({
      NATIVE_HOST_FEED_ROW_SOCKET: "/tmp/x/group-0.sock",
      NATIVE_HOST_FEED_ROW_INDEXING: "on",
    });
    expect(environment(false).NATIVE_HOST_FEED_ROW_INDEXING).toBe("off");
    expect(() => environment()).toThrow("refused");
    // The line attests the decision after the events, before Catalog, Discovery and control,
    // as the native host's feed-row test pins.
    const named = (name: string) => ({
      database: name + "_db",
      schema: name,
      role: name + "_role",
      server: "localhost:5433",
    });
    const databases = { catalog: named("catalog"), discovery: named("discovery"), control: named("control") };
    const line = categoryHostFingerprint({ build: "build-1", binding: b, databases, setting: "indexing=on" });
    expect(line).toBe(
      "fingerprint v1 build=build-1 source=catalog target=discovery " +
        "subscription=discovery.catalog-google-shopping-feed-row-projection@2 " +
        "projection=discovery-google-shopping-feed-row-projection@1 " +
        "checkpoint=discovery-google-shopping-feed-row-projection:catalog:v2 " +
        "lease=projection-group:discovery.discovery-google-shopping-feed-row-projection " +
        `events=${[...b.eventTypes].sort().join(",")} indexing=on ` +
        "catalog=catalog_db.catalog.catalog_role@localhost:5433 " +
        "discovery=discovery_db.discovery.discovery_role@localhost:5433 " +
        "control=control_db.control.control_role@localhost:5433\n",
    );
    expect(categoryHostFingerprint({ build: "build-1", binding: b, databases, setting: "indexing=off" })).toBe(
      line.replace(" indexing=on ", " indexing=off "),
    );
  });
  it("binds the support cancellation reaction, whose line attests that it is one and whose host is given the wake decision", () => {
    const graph = JSON.parse(
      readFileSync(
        new URL("../../../bounded-contexts/ordering/tests/worker-graph.contract.json", import.meta.url),
        "utf8",
      ),
    ) as { runners: Array<Record<string, unknown> & { projectionName?: string; eventTypes: string[] }> };
    const runners = graph.runners.filter((r) => r.projectionName === "ordering-support-cancellation");
    expect(runners).toHaveLength(1);
    const runner = runners[0]!;
    expect(runner).toMatchObject({ handlerKind: "reaction", streamPrefixes: "<undefined>" });
    // Every registered group is a reaction exactly when its manifest says so.
    for (const name of Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[]) {
      const { targetContextName, projectionName } = NATIVE_SHARED_GROUPS[name];
      const manifest = JSON.parse(
        readFileSync(new URL(`../../../bounded-contexts/${targetContextName}/context.json`, import.meta.url), "utf8"),
      ) as { projectionGroups: Array<{ projectionName: string; handlerKind?: string }> };
      const group = manifest.projectionGroups.find((g) => g.projectionName === projectionName);
      expect([name, sharedGroupReacts(name)]).toEqual([name, group?.handlerKind === "reaction"]);
    }
    expect(sharedGroupWakesVariable("support-cancel")).toBe("NATIVE_HOST_SUPPORT_CANCEL_WAKES");
    const b: ProjectionBinding = Object.freeze({
      targetContextName: "ordering",
      projectionName: "ordering-support-cancellation",
      projectionRevision: 1,
      subscriptionName: runner.subscriptionName as string,
      sourceContextName: "platform-operations",
      subscriptionVersion: runner.subscriptionVersion as number,
      checkpointKey: runner.checkpointKey as string,
      order: runner.order as number,
      eventTypes: Object.freeze([...runner.eventTypes]),
      handlerKind: "reaction",
    });
    expect(sharedGroupBinding([categoryGroup(), projectionGroup(b)], "support-cancel")).toEqual(b);
    // A registered reaction whose worker runs a projection is refused, and the reverse.
    const { handlerKind: _, ...projection } = b;
    expect(() => sharedGroupBinding([projectionGroup(projection)], "support-cancel")).toThrow("binding refused");
    expect(() =>
      sharedGroupBinding([projectionGroup({ ...ALLOCATION_BINDING, handlerKind: "reaction" })], "allocation"),
    ).toThrow("binding refused");

    const contexts = {
      "platform-operations": url("cs_production_platform_operations", "chase_sets_production_platform_operations"),
      ordering: url("cs_production_ordering", "chase_sets_production_ordering"),
    };
    const targets = categoryHostTargets({ ...urls, ...contexts }, false, ["support-cancel"]);
    const asked: string[] = [];
    const environment = (wakes?: boolean) =>
      categoryHostEnvironment(
        "/tmp/x/host.sock",
        targets,
        {},
        undefined,
        undefined,
        undefined,
        { "support-cancel": "/tmp/x/group-0.sock" },
        undefined,
        wakes === undefined
          ? undefined
          : (contextName) => {
              asked.push(contextName);
              return wakes;
            },
      );
    expect(environment(true)).toMatchObject({
      NATIVE_HOST_SUPPORT_CANCEL_SOCKET: "/tmp/x/group-0.sock",
      NATIVE_HOST_SUPPORT_CANCEL_WAKES: "on",
    });
    expect(environment(false).NATIVE_HOST_SUPPORT_CANCEL_WAKES).toBe("off");
    // The decision is the target's: the host appends there, not to its source.
    expect(asked).toEqual(["ordering", "ordering"]);
    expect(() => environment()).toThrow("refused");

    const databases = {
      catalog: targets.catalog.database,
      discovery: targets.discovery.database,
      control: targets.control.database,
      "platform-operations": targets["platform-operations"]!.database,
      ordering: targets.ordering!.database,
    };
    const dispatch = (group: never) =>
      createSharedGroupDispatch("support-cancel", {
        projectionGroups: [group],
        host: { build, shared: { "support-cancel": { socket: "/tmp/x/group-0.sock" } }, databases },
        control: { query: async () => ({ rows: [] }) } as never,
        admission: { pass: async () => ({ admitted: false as const }) },
      });
    expect(dispatch(projectionGroup(b)).fingerprint).toContain(
      " events=support.support-request.resolved handler=reaction platform-operations=",
    );
    // The group and its subscription must both be a reaction.
    const mismatched = projectionGroup(b) as { handlerKind?: string };
    delete mismatched.handlerKind;
    expect(() => dispatch(mismatched as never)).toThrow();

    // Byte for byte the line the native host attests for these bindings (its reaction test).
    const named = (name: string) => ({
      database: name + "_db",
      schema: name,
      role: name + "_role",
      server: "localhost:5433",
    });
    expect(
      categoryHostFingerprint({
        build: "build-1",
        binding: b,
        databases: {
          catalog: named("catalog"),
          discovery: named("discovery"),
          control: named("control"),
          "platform-operations": named("platform_operations"),
          ordering: named("ordering"),
        },
      }),
    ).toBe(
      "fingerprint v1 build=build-1 source=platform-operations target=ordering " +
        "subscription=ordering.support-cancellation@1 projection=ordering-support-cancellation@1 " +
        "checkpoint=ordering-support-cancellation:platform-operations:v1 " +
        "lease=projection-group:ordering.ordering-support-cancellation " +
        "events=support.support-request.resolved handler=reaction " +
        "platform-operations=platform_operations_db.platform_operations.platform_operations_role@localhost:5433 " +
        "ordering=ordering_db.ordering.ordering_role@localhost:5433 " +
        "control=control_db.control.control_role@localhost:5433\n",
    );
  });
  it("binds the projections that signal, whose hosts are given the wake decision and whose lines attest nothing more", () => {
    const graph = (context: string) =>
      JSON.parse(
        readFileSync(
          new URL(`../../../bounded-contexts/${context}/tests/worker-graph.contract.json`, import.meta.url),
          "utf8",
        ),
      ) as {
        runners: Array<
          Record<string, unknown> & { projectionName?: string; eventTypes: string[]; streamPrefixes: string[] | string }
        >;
      };
    const names = Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[];
    expect(names.filter(sharedGroupAppends)).toEqual([
      "support-cancel",
      "hold-reaction",
      "scoring-reaction",
      "moderate-review",
      "moderate-listing",
      "moderate-profile",
      "evidence-erasure",
      "founders-window",
      "founder-number",
      "case-opening",
      "case-delivery",
      "reserve-outcome",
      "payment-capture",
      "offer-accept",
      "offer-batch-end",
      "offer-work",
      "channel-sold",
      "collision-case",
      "measure-publish",
      "order-page",
      "ship-cancel",
      "hold-facts",
      "balance-pause",
      "inventory-supply",
      "payout-hold",
      "shipped-outcome",
      "coverage-reserve",
      "coverage-recover",
      "returned-stock",
      "recovered-intake",
      "shipment-source",
      "order-reserve",
      "order-dispatch",
      "group-admission",
      "order-source",
      "fraud-hold",
      "channel-order",
      "label-postage",
      "payment-source",
      "funding-source",
      "buyer-instrument",
      "instrument-check",
      "account-closure",
      "dispute-submit",
      "listing-supply",
      "repricing-signal",
      "observe-retry",
      "listing-stock",
      "sold-quantity",
      "quantity-claims",
      "desired-state",
      "cancel-refund",
      "support-refund",
    ]);
    const identifier = (name: string) => name.replaceAll("-", "_");
    const named = (name: string) => ({
      database: identifier(name) + "_db",
      schema: identifier(name),
      role: identifier(name) + "_role",
      server: "localhost:5433",
    });
    const bound = (name: string) =>
      `${name}=${identifier(name)}_db.${identifier(name)}.${identifier(name)}_role@localhost:5433 `;
    for (const [name, variable, streams] of [
      ["order-page", "NATIVE_HOST_ORDER_PAGE", "streams=ordering. "],
      ["ship-cancel", "NATIVE_HOST_SHIP_CANCEL", ""],
      ["hold-facts", "NATIVE_HOST_HOLD_FACTS", ""],
      ["balance-pause", "NATIVE_HOST_BALANCE_PAUSE", ""],
      ["inventory-supply", "NATIVE_HOST_INVENTORY_SUPPLY", ""],
      ["payout-hold", "NATIVE_HOST_PAYOUT_HOLD", ""],
      ["shipped-outcome", "NATIVE_HOST_SHIPPED_OUTCOME", ""],
      ["coverage-reserve", "NATIVE_HOST_COVERAGE_RESERVE", ""],
      ["coverage-recover", "NATIVE_HOST_COVERAGE_RECOVER", ""],
      ["returned-stock", "NATIVE_HOST_RETURNED_STOCK", ""],
      ["recovered-intake", "NATIVE_HOST_RECOVERED_INTAKE", ""],
      ["shipment-source", "NATIVE_HOST_SHIPMENT_SOURCE", ""],
      ["order-reserve", "NATIVE_HOST_ORDER_RESERVE", ""],
      ["order-dispatch", "NATIVE_HOST_ORDER_DISPATCH", ""],
      ["group-admission", "NATIVE_HOST_GROUP_ADMISSION", ""],
      ["order-source", "NATIVE_HOST_ORDER_SOURCE", ""],
      ["fraud-hold", "NATIVE_HOST_FRAUD_HOLD", ""],
      ["channel-order", "NATIVE_HOST_CHANNEL_ORDER", ""],
      ["label-postage", "NATIVE_HOST_LABEL_POSTAGE", ""],
      ["payment-source", "NATIVE_HOST_PAYMENT_SOURCE", ""],
      ["funding-source", "NATIVE_HOST_FUNDING_SOURCE", ""],
      ["buyer-instrument", "NATIVE_HOST_BUYER_INSTRUMENT", ""],
    ] as const) {
      const { projectionName, sourceContextName, targetContextName } = NATIVE_SHARED_GROUPS[name];
      // The contexts its runner opens further sessions on: request terminals to settle, or tables to read.
      const further = sharedGroupFurtherContexts(name);
      expect(further).toEqual(
        name === "order-reserve" || name === "order-dispatch"
          ? ["marketplace"]
          : name === "channel-order"
            ? ["ordering", "catalog", "inventory"]
            : name === "label-postage"
              ? ["payments", "identity"]
              : name === "payment-source"
                ? ["identity"]
                : [],
      );
      const runners = graph(targetContextName).runners.filter((r) => r.projectionName === projectionName);
      expect(runners).toHaveLength(1);
      const runner = runners[0]!;
      expect(runner.handlerKind).toBe("projection");
      const b: ProjectionBinding = Object.freeze({
        targetContextName,
        projectionName,
        projectionRevision: 1,
        subscriptionName: runner.subscriptionName as string,
        sourceContextName,
        subscriptionVersion: runner.subscriptionVersion as number,
        checkpointKey: runner.checkpointKey as string,
        order: runner.order as number,
        eventTypes: Object.freeze([...runner.eventTypes]),
        ...(Array.isArray(runner.streamPrefixes) ? { streamPrefixes: runner.streamPrefixes } : {}),
        ...(further.length ? { furtherContextNames: further } : {}),
      });
      expect(sharedGroupBinding([categoryGroup(), projectionGroup(b)], name)).toEqual(b);
      const read = [sourceContextName, targetContextName];
      const contexts = Object.fromEntries(
        [...read, ...further].map((c) => [
          c,
          url(`cs_production_${identifier(c)}`, `chase_sets_production_${identifier(c)}`),
        ]),
      );
      const targets = categoryHostTargets({ ...urls, ...contexts }, false, [name]);
      const asked: string[] = [];
      const environment = (wakes?: boolean) =>
        categoryHostEnvironment(
          "/tmp/x/host.sock",
          targets,
          {},
          undefined,
          undefined,
          undefined,
          { [name]: "/tmp/x/group-0.sock" },
          undefined,
          wakes === undefined ? undefined : (contextName) => (asked.push(contextName), wakes),
          undefined,
          ...([undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined] as const),
          sharedGroupReadsPrepaidSetting(name) ? true : undefined,
        );
      expect(environment(true)).toMatchObject({
        [variable + "_SOCKET"]: "/tmp/x/group-0.sock",
        [variable + "_WAKES"]: "on",
        ...Object.fromEntries(
          further.map((c) => [`DISCOVERY_CATEGORY_${contextEnvironmentToken(c)}_ROLE`, targets[c]!.database.role]),
        ),
      });
      expect(environment(false)[variable + "_WAKES"]).toBe("off");
      expect(asked).toEqual([targetContextName, targetContextName]);
      expect(() => environment()).toThrow("refused");
      const databases = {
        catalog: named("catalog"),
        discovery: named("discovery"),
        control: named("control"),
        [sourceContextName]: named(sourceContextName),
        [targetContextName]: named(targetContextName),
      };
      const all = { ...databases, ...Object.fromEntries(further.map((c) => [c, named(c)])) };
      if (further.length) {
        // The host is never trusted with a further database the worker did not configure, or one named twice.
        expect(() => categoryHostFingerprint({ build: "build-1", binding: b, databases })).toThrow("unavailable");
        for (const context of [sourceContextName, targetContextName, "discovery", "control", further[0]!])
          expect(() =>
            categoryHostFingerprint({
              build: "build-1",
              binding: { ...b, furtherContextNames: [...further, context] },
              databases: all,
            }),
          ).toThrow("unavailable");
      }
      // Byte for byte the line the native host attests for these bindings (its signalling test).
      expect(
        categoryHostFingerprint({
          build: "build-1",
          binding: b,
          databases: all,
        }),
      ).toBe(
        `fingerprint v1 build=build-1 source=${sourceContextName} target=${targetContextName} ` +
          `subscription=${b.subscriptionName}@${b.subscriptionVersion} projection=${projectionName}@1 checkpoint=${b.checkpointKey} ` +
          `lease=projection-group:${targetContextName}.${projectionName} events=${[...b.eventTypes].sort().join(",")} ${streams}` +
          [...new Set(read)].map(bound).join("") +
          further.map(bound).join("") +
          "control=control_db.control.control_role@localhost:5433\n",
      );
    }
  });
  it("gives a multi-source group that signals the wake decision of its target's appends", () => {
    const contexts = Object.fromEntries(
      ["marketplace", "ordering"].map((c) => [c, url(`cs_production_${c}`, `chase_sets_production_${c}`)]),
    );
    const targets = categoryHostTargets({ ...urls, ...contexts }, false, ["listing-supply"]);
    const asked: string[] = [];
    const environment = (wakes?: boolean) =>
      categoryHostEnvironment(
        "/tmp/x/host.sock",
        targets,
        {},
        undefined,
        undefined,
        undefined,
        { "listing-supply": "/tmp/x/group-0.sock" },
        undefined,
        wakes === undefined ? undefined : (contextName) => (asked.push(contextName), wakes),
      );
    expect(environment(true)).toMatchObject({
      NATIVE_HOST_LISTING_SUPPLY_SOCKET: "/tmp/x/group-0.sock",
      NATIVE_HOST_LISTING_SUPPLY_WAKES: "on",
    });
    expect(environment(false).NATIVE_HOST_LISTING_SUPPLY_WAKES).toBe("off");
    expect(asked).toEqual(["ordering", "ordering"]);
    expect(() => environment()).toThrow("refused");
  });

  it("tells the host whether this worker holds added funds only with the group that works by it", () => {
    const contexts = Object.fromEntries(
      ["payments", "settlement", "identity"].map((c) => [c, url(`cs_production_${c}`, `chase_sets_production_${c}`)]),
    );
    const environment = (name: NativeSharedGroupName, prepaidBalance?: boolean) => {
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets({ ...urls, ...contexts }, false, [name]),
        {},
        undefined,
        undefined,
        undefined,
        { [name]: "/tmp/x/group-0.sock" },
        undefined,
        () => true,
        undefined,
        ...([undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined] as const),
        prepaidBalance,
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => key.includes("PREPAID")));
    };
    expect(environment("funding-source", true)).toEqual({ NATIVE_PREPAID_BALANCE: "on" });
    expect(environment("funding-source", false)).toEqual({ NATIVE_PREPAID_BALANCE: "off" });
    expect(() => environment("funding-source")).toThrow("refused");
    expect(environment("payment-source", true)).toEqual({});
    // The one group the host reads it for.
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    expect(registry).toContain('pub const FUNDING_GROUP: &str = "funding-source";');
    const names = Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[];
    expect(names.filter(sharedGroupReadsPrepaidSetting)).toEqual(["funding-source"]);
  });

  it("binds the allocation dispatcher to the allocation group the Inventory worker graph declares", () => {
    const graph = JSON.parse(
      readFileSync(
        new URL("../../../bounded-contexts/inventory/tests/worker-graph.contract.json", import.meta.url),
        "utf8",
      ),
    ) as { runners: Array<Record<string, unknown> & { projectionName?: string; eventTypes: string[] }> };
    const b = ALLOCATION_BINDING;
    const runners = graph.runners.filter((r) => r.projectionName === b.projectionName);
    expect(runners).toHaveLength(1);
    const runner = runners[0]!;
    expect({
      subscriptionName: runner.subscriptionName,
      subscriptionVersion: runner.subscriptionVersion,
      sourceContextName: runner.sourceContextName,
      targetContextName: runner.targetContextName,
      checkpointKey: runner.checkpointKey,
      order: runner.order,
      eventTypes: [...runner.eventTypes].sort(),
      streamPrefixes: runner.streamPrefixes,
      cascade: runner.projectionCascadeChunkSize,
    }).toEqual({
      subscriptionName: b.subscriptionName,
      subscriptionVersion: b.subscriptionVersion,
      sourceContextName: b.sourceContextName,
      targetContextName: b.targetContextName,
      checkpointKey: b.checkpointKey,
      order: b.order,
      eventTypes: [...b.eventTypes].sort(),
      streamPrefixes: b.streamPrefixes,
      // The contract renders an absent value this way.
      cascade: "<undefined>",
    });
    expect(hostCascadeBudget("allocation")).toBe(0);
    // The binding is the worker's own group's, exactly.
    expect(sharedGroupBinding([categoryGroup(), projectionGroup(b)], "allocation")).toEqual(b);
    // A group the shared runner could not replay is refused: absent, duplicated,
    // cascading, with another source or more than one subscription.
    const refusedGroups = [
      [categoryGroup()],
      [projectionGroup(b), projectionGroup(b)],
      [projectionGroup({ ...b, cascadeBudget: 10 })],
      [projectionGroup({ ...b, sourceContextName: "catalog" })],
      [
        (() => {
          const group = projectionGroup(b) as { subscriptionRunners: unknown[] };
          group.subscriptionRunners = [group.subscriptionRunners[0], group.subscriptionRunners[0]];
          return group as never;
        })(),
      ],
    ];
    for (const groups of refusedGroups)
      expect(() => sharedGroupBinding(groups, "allocation")).toThrow("binding refused");
    const targets = categoryHostTargets({ ...urls, inventory }, false, ["allocation"]);
    const databases = {
      catalog: targets.catalog.database,
      discovery: targets.discovery.database,
      control: targets.control.database,
    };
    const admission = { pass: async () => ({ admitted: false as const }) };
    const control = { query: async () => ({ rows: [] }) } as never;
    const allocation = { socket: "/tmp/x/group-0.sock" };
    // Neither the socket nor the Inventory binding alone configures the allocation.
    for (const host of [
      { build, shared: {}, databases: { ...databases, inventory: targets.inventory!.database } },
      { build, shared: { allocation }, databases },
    ])
      expect(() =>
        createSharedGroupDispatch("allocation", { projectionGroups: [projectionGroup(b)], host, control, admission }),
      ).toThrow("not configured");
    const host = { build, shared: { allocation }, databases: { ...databases, inventory: targets.inventory!.database } };
    const dispatch = createSharedGroupDispatch("allocation", {
      projectionGroups: [categoryGroup(), projectionGroup(b)],
      host,
      control,
      admission,
    });
    expect(dispatch.group.projectionName).toBe(b.projectionName);
    // Inventory is both source and target, so it is named once, with the prefix it reads.
    expect(dispatch.fingerprint).toContain(" source=inventory target=inventory ");
    expect(dispatch.fingerprint).toContain(
      " events=inventory.channel-stock-allocation.set streams=inventory. inventory=chase_sets_production_inventory.public.cs_production_inventory@private-db.example.ondigitalocean.com:25060 control=",
    );
    expect(dispatch.fingerprint).not.toMatch(/ (catalog|discovery|collections)=/u);
    // A group that reads other streams, or every stream, is not the one the host
    // replays: its line differs from the host's, so the boot check refuses it.
    for (const streamPrefixes of [undefined, ["inventory.", "catalog."], ["catalog."]]) {
      const group = projectionGroup(b) as { subscriptionRunners: Array<{ streamPrefixes?: string[] }> };
      if (streamPrefixes) group.subscriptionRunners[0]!.streamPrefixes = streamPrefixes;
      else delete group.subscriptionRunners[0]!.streamPrefixes;
      const drifted = createSharedGroupDispatch("allocation", {
        projectionGroups: [group as never],
        host,
        control,
        admission,
      });
      expect(drifted.fingerprint).not.toBe(dispatch.fingerprint);
    }
    // Byte for byte the line the native host attests for these bindings (its allocation fingerprint test).
    const named = (name: string) => ({
      database: name + "_db",
      schema: name,
      role: name + "_role",
      server: "localhost:5433",
    });
    expect(
      categoryHostFingerprint({
        build: "0123abc",
        binding: b,
        databases: { inventory: named("inventory"), discovery: named("discovery"), control: named("control") },
      }),
    ).toBe(
      "fingerprint v1 build=0123abc source=inventory target=inventory " +
        "subscription=inventory.inventory-channel-stock-allocation-projection@1 " +
        "projection=inventory-channel-stock-allocation-projection@1 " +
        "checkpoint=inventory-channel-stock-allocation-projection:inventory:v1 " +
        "lease=projection-group:inventory.inventory-channel-stock-allocation-projection " +
        "events=inventory.channel-stock-allocation.set streams=inventory. " +
        "inventory=inventory_db.inventory.inventory_role@localhost:5433 " +
        "control=control_db.control.control_role@localhost:5433\n",
    );
    // A prefix the line could not carry unambiguously is refused.
    for (const prefix of ["", "a b", "a,b"])
      expect(() =>
        categoryHostFingerprint({
          build: "0123abc",
          binding: { ...b, streamPrefixes: [prefix] },
          databases: { inventory: named("inventory"), discovery: named("discovery"), control: named("control") },
        }),
      ).toThrow();
    // A projection that writes another context names it after its source, as the
    // host does; it never writes the control plane or a context it was not given.
    const writes = (targetContextName: string) =>
      categoryHostFingerprint({
        build: "0123abc",
        binding: { ...b, targetContextName },
        databases: { inventory: named("inventory"), discovery: named("discovery"), control: named("control") },
      });
    expect(() => writes("control")).toThrow();
    expect(() => writes("catalog")).toThrow();
    expect(
      categoryHostFingerprint({
        build: "0123abc",
        binding: { ...b, targetContextName: "catalog" },
        databases: {
          inventory: named("inventory"),
          catalog: named("catalog"),
          discovery: named("discovery"),
          control: named("control"),
        },
      }),
    ).toContain(
      " inventory=inventory_db.inventory.inventory_role@localhost:5433 catalog=catalog_db.catalog.catalog_role@localhost:5433 control=",
    );
  });

  it("binds the search dispatcher to the search group the Discovery manifest declares", async () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../bounded-contexts/discovery/context.json", import.meta.url), "utf8"),
    ) as {
      eventSubscriptions: Array<Record<string, unknown> & { projectionName: string; eventTypes: string[] }>;
      projectionGroups: Array<{ projectionName: string; projectionRevision: number }>;
    };
    const b = DISCOVERY_SEARCH_PROJECTION_BINDING;
    const subscription = manifest.eventSubscriptions.find((s) => s.projectionName === b.projectionName)!;
    expect({
      subscriptionName: subscription.subscriptionName,
      subscriptionVersion: subscription.subscriptionVersion,
      sourceContextName: subscription.sourceContextName,
      order: subscription.order,
      eventTypes: [...subscription.eventTypes].sort(),
    }).toEqual({
      subscriptionName: b.subscriptionName,
      subscriptionVersion: b.subscriptionVersion,
      sourceContextName: b.sourceContextName,
      order: b.order,
      eventTypes: [...b.eventTypes].sort(),
    });
    expect(b.checkpointKey).toBe(`${b.projectionName}:${b.sourceContextName}:v${b.subscriptionVersion}`);
    expect(manifest.projectionGroups.find((g) => g.projectionName === b.projectionName)?.projectionRevision).toBe(
      b.projectionRevision,
    );
    // A pass may stop partway through a cascade; the dispatcher, the socket and the
    // runner all allow the chunk the manifest declares, and category none.
    expect(b.cascadeBudget).toBe(subscription.projectionCascadeChunkSize);
    expect(HOST_CASCADE_BUDGET.search).toBe(b.cascadeBudget);
    const category = manifest.eventSubscriptions.find(
      (s) => s.projectionName === DISCOVERY_CATEGORY_PROJECTION_BINDING.projectionName,
    )!;
    expect([category.projectionCascadeChunkSize, DISCOVERY_CATEGORY_PROJECTION_BINDING.cascadeBudget]).toEqual([
      undefined,
      undefined,
    ]);
    expect(HOST_CASCADE_BUDGET.category).toBe(0);
    const host = {
      build,
      search: undefined,
      databases: {
        catalog: categoryHostTarget(urls.catalog).database,
        discovery: categoryHostTarget(urls.discovery).database,
        control: categoryHostTarget(urls.control).database,
      },
    };
    const admission = { pass: async () => ({ admitted: false as const }) };
    const control = { query: async () => ({ rows: [] }) } as never;
    expect(() =>
      createDiscoverySearchDispatch({ projectionGroups: [projectionGroup(b)], host, control, admission }),
    ).toThrow("not configured");
    for (const setting of ["aliases=on", "aliases=off"] as const) {
      const dispatch = createDiscoverySearchDispatch({
        projectionGroups: [categoryGroup(), projectionGroup(b)],
        host: { ...host, search: { socket: "/tmp/x/search.sock", setting } },
        control,
        admission,
      });
      expect(dispatch.group.projectionName).toBe(b.projectionName);
      expect(dispatch.fingerprint).toContain(` events=`);
      expect(dispatch.fingerprint).toContain(` ${setting} catalog=`);
    }
  });

  it("gives the host only its socket, three bindings and the CA selectors", () => {
    const bindings = ["CATALOG", "DISCOVERY", "CONTROL"].flatMap((name) =>
      ["URL", "ROLE", "DATABASE", "SCHEMA"].map((key) => `DISCOVERY_CATEGORY_${name}_${key}`),
    );
    const env = categoryHostEnvironment("/tmp/x/host.sock", categoryHostTargets(urls), {});
    expect(Object.keys(env).sort()).toEqual(["DISCOVERY_CATEGORY_SOCKET", ...bindings].sort());
    expect(env.DISCOVERY_CATEGORY_CONTROL_URL).toBe(urls.control);
    expect(env.DISCOVERY_CATEGORY_CATALOG_SCHEMA).toBe("public");

    // The host's connector picks the pod or runner CA from these, so a pod
    // must pass them; nothing else in the worker's environment reaches it.
    const pod = categoryHostEnvironment("/tmp/x/host.sock", categoryHostTargets(urls), {
      KUBERNETES_SERVICE_HOST: "10.0.0.1",
      DEPLOYMENT_ENVIRONMENT: "production",
      DATABASE_URL_CATALOG: "postgresql://pooled",
      PLATFORM_CONTROL_DATABASE_URL: "postgresql://pooled",
      OTEL_EXPORTER_OTLP_HEADERS: "secret",
    });
    expect(Object.keys(pod).sort()).toEqual(
      ["DISCOVERY_CATEGORY_SOCKET", ...bindings, "KUBERNETES_SERVICE_HOST", "DEPLOYMENT_ENVIRONMENT"].sort(),
    );
    const runner = categoryHostEnvironment("/tmp/x/host.sock", categoryHostTargets(urls), {
      GITHUB_ACTIONS: "true",
      RUNNER_TEMP: "/home/runner/work/_temp",
      NODE_TLS_REJECT_UNAUTHORIZED: "1",
    });
    expect(runner).toMatchObject({
      GITHUB_ACTIONS: "true",
      RUNNER_TEMP: "/home/runner/work/_temp",
      NODE_TLS_REJECT_UNAUTHORIZED: "1",
    });
  });

  it("gives a preview release's host its own Postgres over TLS against the release's CA", () => {
    const host = "chase-sets-pr-7-chase-sets-platform-preview-postgres";
    const plain = (role: string, database: string, server = host) =>
      `postgresql://${role}:preview-app@${server}:5432/${database}?sslmode=disable`;
    const preview = {
      catalog: plain("catalog_user", "catalog"),
      discovery: plain("discovery_user", "discovery"),
      control: plain("control_user", "control"),
    };
    const inherited = { DEPLOYMENT_ENVIRONMENT: "preview", CHASE_SETS_PREVIEW_POSTGRES_HOST: host };
    const targets = categoryHostTargets(preview, false, [], inherited);
    const verified = new URL(targets.catalog.url);
    expect(verified.hostname).toBe(host);
    expect([...verified.searchParams]).toEqual([
      ["sslmode", "verify-full"],
      ["sslrootcert", PREVIEW_POSTGRES_CA],
      ["uselibpqcompat", "true"],
    ]);
    expect(targets.catalog.database).toEqual({
      database: "catalog",
      schema: "public",
      role: "catalog_user",
      server: `${host}:5432`,
    });
    // The connector picks the preview CA from the release's host, so the host gets it.
    expect(
      categoryHostEnvironment("/tmp/x/host.sock", targets, { ...inherited, KUBERNETES_SERVICE_HOST: "10.0.0.1" }),
    ).toMatchObject({ ...inherited, DISCOVERY_CATEGORY_DISCOVERY_URL: targets.discovery.url });
    // Outside a preview, for another release's host, or with any other query, the URL is unchanged.
    for (const [url, env] of [
      [preview.catalog, { CHASE_SETS_PREVIEW_POSTGRES_HOST: host }],
      [preview.catalog, { DEPLOYMENT_ENVIRONMENT: "preview" }],
      [plain("catalog_user", "catalog", "chase-sets-pr-8-chase-sets-platform-preview-postgres"), inherited],
      [preview.catalog.replace("?sslmode=disable", "?sslmode=disable&application_name=x"), inherited],
      [preview.catalog.replace("?sslmode=disable", ""), inherited],
      [urls.catalog, inherited],
    ] as const) {
      expect(previewHostUrl(url, env)).toBe(url);
    }
    // A host that also serves the picker and the allocation reaches the release's
    // Collections and Inventory databases the same way.
    const picking = categoryHostTargets(
      {
        ...preview,
        collections: plain("collections_user", "collections"),
        inventory: plain("inventory_user", "inventory"),
      },
      true,
      ["allocation"],
      inherited,
    );
    expect([...new URL(picking.inventory!.url).searchParams]).toEqual([
      ["sslmode", "verify-full"],
      ["sslrootcert", PREVIEW_POSTGRES_CA],
      ["uselibpqcompat", "true"],
    ]);
    expect(picking.inventory!.database.role).toBe("inventory_user");
    expect([...new URL(picking.collections!.url).searchParams]).toEqual([
      ["sslmode", "verify-full"],
      ["sslrootcert", PREVIEW_POSTGRES_CA],
      ["uselibpqcompat", "true"],
    ]);
    expect(picking.collections!.database.role).toBe("collections_user");
  });

  it("lets only a development stack run its own host build against its own CA", () => {
    const binary = join(tmpdir(), "discovery-projections");
    const ca = join(tmpdir(), "dev-ca.pem");
    const env = { WORKER_DISCOVERY_HOST_BINARY: binary, CHASE_SETS_DEV_POSTGRES_CA: ca };
    expect(loadDiscoveryLocalHost({}, "production")).toBeUndefined();
    for (const environment of ["dev", "local", "test"]) {
      expect(loadDiscoveryLocalHost(env, environment)).toEqual({ binary, ca, deploymentEnvironment: environment });
    }
    for (const environment of ["production", "staging", "preview", "remote-dev"]) {
      expect(() => loadDiscoveryLocalHost(env, environment), environment).toThrow("development stacks only");
    }
    for (const partial of [
      { WORKER_DISCOVERY_HOST_BINARY: binary },
      { CHASE_SETS_DEV_POSTGRES_CA: ca },
      { ...env, WORKER_DISCOVERY_HOST_BINARY: "discovery-projections" },
      { ...env, CHASE_SETS_DEV_POSTGRES_CA: "dev-ca.pem" },
    ]) {
      expect(() => loadDiscoveryLocalHost(partial, "dev")).toThrow("absolute paths");
    }

    // The host gets the CA and the stack's environment explicitly, whatever the worker inherited.
    const local = loadDiscoveryLocalHost(env, "dev")!;
    const hostEnv = categoryHostEnvironment(
      "/tmp/x/host.sock",
      categoryHostTargets(urls),
      { DEPLOYMENT_ENVIRONMENT: "production", CHASE_SETS_DEV_POSTGRES_CA: "/elsewhere.pem" },
      undefined,
      local,
    );
    expect(hostEnv).toMatchObject({ DEPLOYMENT_ENVIRONMENT: "dev", CHASE_SETS_DEV_POSTGRES_CA: ca });
    // Without a local host the CA never reaches the host, even if the worker has it.
    expect(
      categoryHostEnvironment("/tmp/x/host.sock", categoryHostTargets(urls), { CHASE_SETS_DEV_POSTGRES_CA: ca }),
    ).not.toHaveProperty("CHASE_SETS_DEV_POSTGRES_CA");
  });

  it("binds the host to the direct app-role URLs, never the pooled query URLs", () => {
    expect(
      loadDiscoveryCategoryHostUrls({
        DATABASE_URL_CATALOG: "pooled-catalog",
        DATABASE_URL_DISCOVERY: "pooled-discovery",
        PLATFORM_CONTROL_DATABASE_URL: "pooled-control",
        BOOTSTRAP_DATABASE_URL_CATALOG: " direct-catalog ",
        BOOTSTRAP_DATABASE_URL_DISCOVERY: "direct-discovery",
        BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL: "direct-control",
        DATABASE_URL_COLLECTIONS: "pooled-collections",
        BOOTSTRAP_DATABASE_URL_COLLECTIONS: "direct-collections",
      }),
    ).toEqual({
      catalog: "direct-catalog",
      discovery: "direct-discovery",
      control: "direct-control",
      collections: "direct-collections",
    });
    expect(loadDiscoveryCategoryHostUrls({ DATABASE_URL_CATALOG: "pooled-catalog" })).toEqual({
      catalog: undefined,
      discovery: undefined,
      control: undefined,
      collections: undefined,
    });
    // A DigitalOcean transaction pool URL names the pool, not a database the host can verify.
    expect(() =>
      categoryHostTargets({
        ...urls,
        catalog: url("cs_production_catalog", "catalog-runtime", "private-db.example.ondigitalocean.com:25061"),
      }),
    ).toThrow("refused");
  });

  it("gives the host the pooled URLs of the contexts its projections use only with the idle check", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const start = async (idle?: typeof pooledUrls) => {
      const host = await startDiscoveryCategoryHost({
        urls: { ...urls, collections, inventory },
        logger,
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        environment: { DEPLOYMENT_ENVIRONMENT: "production" },
        picker: true,
        shared: ["allocation"],
        ...(idle ? { idle } : {}),
      });
      const stopping = host.stop();
      children.at(-1)!.exit(0);
      await expect(stopping).resolves.toBe(true);
      return { host, env: children.at(-1)!.env };
    };
    const without = await start();
    expect(without.host.idle).toBeUndefined();
    const { host, env } = await start(pooledUrls);
    expect(host.idle!.socket).toBe(host.socket.replace(/host\.sock$/u, "idle.sock"));
    expect(host.idle!.fingerprint).toContain(`@${POOLER}/inventory-runtime\n`);
    expect(host.idle!.fingerprint).not.toContain("s3cret");
    expect(Object.fromEntries(Object.entries(env).filter(([name]) => !(name in without.env)))).toEqual({
      DISCOVERY_IDLE_SOCKET: host.idle!.socket,
      DISCOVERY_CATEGORY_CATALOG_POOLED_URL: pooledUrls.catalog,
      DISCOVERY_CATEGORY_DISCOVERY_POOLED_URL: pooledUrls.discovery,
      DISCOVERY_CATEGORY_COLLECTIONS_POOLED_URL: pooledUrls.collections,
      DISCOVERY_CATEGORY_INVENTORY_POOLED_URL: pooledUrls.inventory,
    });
  });

  it("tells the host how to send its log lines only when it is to send them", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const telemetry = {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_SERVICE_NAME: "platform-worker-native",
    };
    const start = async (told?: typeof telemetry) => {
      const host = await startDiscoveryCategoryHost({
        urls,
        logger,
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        environment: { ...telemetry, DEPLOYMENT_ENVIRONMENT: "production" },
        ...(told ? { telemetry: told } : {}),
      });
      const stopping = host.stop();
      children.at(-1)!.exit(0);
      await expect(stopping).resolves.toBe(true);
      return children.at(-1)!.env;
    };
    const without = await start();
    expect(Object.keys(without).filter((name) => name.startsWith("OTEL_"))).toEqual([]);
    expect(Object.fromEntries(Object.entries(await start(telemetry)).filter(([name]) => !(name in without)))).toEqual(
      telemetry,
    );
  });

  it("gives the host this worker's owner id and pooled control plane only with the schedule", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const start = async (
      schedule?: { ownerId: string; controlUrl: string },
      idle: typeof pooledUrls | null = pooledUrls,
    ) => {
      const host = await startDiscoveryCategoryHost({
        urls,
        logger,
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        environment: { DEPLOYMENT_ENVIRONMENT: "production" },
        ...(idle ? { idle } : {}),
        ...(schedule ? { schedule } : {}),
      });
      const stopping = host.stop();
      children.at(-1)!.exit(0);
      await expect(stopping).resolves.toBe(true);
      return { host, env: children.at(-1)!.env };
    };
    const without = await start();
    expect(without.host.schedule).toBeUndefined();
    const { host, env } = await start({ ownerId: "worker-a", controlUrl: pooledControl });
    expect(host.schedule!.socket).toBe(host.socket.replace(/host\.sock$/u, "schedule.sock"));
    expect(host.schedule!.fingerprint).toContain(" check=schedule owner=worker-a apart= deliveries= ");
    expect(host.schedule!.fingerprint).toContain(`@${POOLER}/control-runtime\n`);
    expect(host.schedule!.fingerprint).not.toContain("s3cret");
    expect(Object.fromEntries(Object.entries(env).filter(([name]) => !(name in without.env)))).toEqual({
      DISCOVERY_SCHEDULE_SOCKET: host.schedule!.socket,
      DISCOVERY_SCHEDULE_OWNER: "worker-a",
      DISCOVERY_SCHEDULE_APART: "",
      DISCOVERY_SCHEDULE_DELIVERIES: "",
      DISCOVERY_CATEGORY_CONTROL_POOLED_URL: pooledControl,
    });
    // It reads through the idle check's bindings.
    await expect(start({ ownerId: "worker-a", controlUrl: pooledControl }, null)).rejects.toThrow("refused");
  });

  it("names the jobs that keep to the other admissions, and refuses a control plane the host would stop at", () => {
    const targets = categoryHostTargets(urls);
    const environment = { DEPLOYMENT_ENVIRONMENT: "production" };
    const pools = categoryHostPools(pooledUrls, targets, false, [], environment);
    const schedule = (controlUrl: string | undefined, ownerId = "worker-a", names: readonly NativeJobName[] = []) =>
      categoryHostSchedule(
        { ownerId, controlUrl },
        pools,
        targets,
        names.map((name) => ({ name, intervalMs: 60_000 })),
        environment,
      );
    const names = Object.keys(NATIVE_JOBS) as NativeJobName[];
    const apart = names.filter(nativeJobRunsApart);
    expect(apart.length).toBeGreaterThan(0);
    expect(apart.length).toBeLessThan(names.length);
    // With every registered job the line still fits what the host may attest.
    const every = schedule(pooledControl, "worker-a", names);
    expect(every.apart).toEqual(apart);
    const deliveries = apart.filter(nativeJobDelivers);
    expect(deliveries.length).toBeGreaterThan(0);
    expect(every.deliveries).toEqual(deliveries);
    expect(every.fingerprint(build)).toContain(` apart=${apart.join(",")} deliveries=${deliveries.join(",")} `);
    for (const refused of [
      undefined,
      urls.control,
      pooledControl.replace("cs_production_control", "cs_production_catalog"),
      pooledControl.replace(":s3cret-value", ""),
    ])
      expect(() => schedule(refused), String(refused)).toThrow("refused");
    expect(() => schedule(pooledControl, "worker a")).toThrow();
  });

  it("refuses a pooled URL the host would stop at, and a direct one in a deployed worker", () => {
    const targets = categoryHostTargets(urls);
    const pools = (catalog: string | undefined, environment = "production") =>
      categoryHostPools({ ...pooledUrls, catalog }, targets, false, [], { DEPLOYMENT_ENVIRONMENT: environment });
    expect(Object.keys(pools(pooledUrls.catalog))).toEqual(["catalog", "discovery"]);
    for (const catalog of [
      undefined,
      " " + pooledUrls.catalog,
      pooledUrls.catalog.replace("postgresql:", "https:"),
      pooledUrls.catalog.replace(":s3cret-value", ""),
      pooledUrls.catalog.replace("cs_production_catalog", "cs_production_discovery"),
      pooledUrls.catalog.replace("catalog-runtime", "Catalog"),
      pooledUrls.catalog.replace("catalog-runtime", "a/b"),
      pooledUrls.catalog.replace("private-db", "private_db"),
    ])
      expect(() => pools(catalog, "test"), String(catalog)).toThrow();
    // A direct session per context would stand outside the connection budget.
    for (const environment of ["staging", "production"])
      expect(() => pools(urls.catalog, environment)).toThrow("refused");
    expect(pools(urls.catalog, "preview").catalog!.pool.pool).toBe("chase_sets_production_catalog");
  });

  it("reads the same contexts the host's projections do, with every registered group selected", () => {
    const names = Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[];
    const read = projectionContexts(true, names);
    expect(new Set(read).size).toBe(read.length);
    expect(read).not.toContain("control");
    // Each has a direct binding to take its role from.
    const bound = [...hostContexts(true, names), "catalog", "discovery"];
    expect(read.filter((context) => !bound.includes(context))).toEqual([]);
    const targets = categoryHostTargets(
      Object.fromEntries(
        [...bound, "control"].map((context) => {
          const name = context.replaceAll("-", "_");
          return [context, url(`cs_production_${name}`, `chase_sets_production_${name}`)];
        }),
      ),
      true,
      names,
    );
    // And their one line fits what the host may attest.
    const pools = categoryHostPools(
      Object.fromEntries(
        read.map((context) => [
          context,
          url(`cs_production_${context.replaceAll("-", "_")}`, `${context}-runtime`, POOLER),
        ]),
      ),
      targets,
      true,
      names,
      { DEPLOYMENT_ENVIRONMENT: "production" },
    );
    expect(Object.keys(pools)).toHaveLength(read.length);
  });

  it("accepts only an image build id, never an unversioned host", async () => {
    const read = (value: string) => (async () => value) as never;
    await expect(readDeployedCategoryHostBuild("f", read(build + "\n"))).resolves.toBe(build);
    for (const value of ["unversioned", "src-abc", "src-" + "A".repeat(40), ""]) {
      await expect(readDeployedCategoryHostBuild("f", read(value)), value).rejects.toThrow("refused");
    }
  });

  it("produces a fingerprint the dispatcher accepts for the derived bindings", () => {
    const targets = categoryHostTargets(urls);
    const line = categoryHostFingerprint({
      build,
      binding: DISCOVERY_CATEGORY_PROJECTION_BINDING,
      databases: {
        catalog: targets.catalog.database,
        discovery: targets.discovery.database,
        control: targets.control.database,
      },
    });
    expect(line).toContain(
      "catalog=chase_sets_production_catalog.public.cs_production_catalog@private-db.example.ondigitalocean.com:25060",
    );
    expect(line).not.toContain("s3cret");
  });

  it("accepts an unversioned host only from the development stack that launched it", () => {
    const control = { query: async () => ({ rows: [] }) } as never;
    const admission = { pass: async () => ({ admitted: false as const }) };
    const host = { build: "unversioned", socket: "/tmp/none.sock", databases: hostDatabases() };
    const search = { socket: "/tmp/none-search.sock", setting: "aliases=on" as const };
    const searchGroup = projectionGroup(DISCOVERY_SEARCH_PROJECTION_BINDING);
    const groups = [categoryGroup(), searchGroup];
    for (const development of [undefined, false]) {
      const deployed = { ...host, ...(development === undefined ? {} : { development }) };
      expect(() =>
        createDiscoveryCategoryDispatch({ projectionGroups: groups, host: deployed, control, admission }),
      ).toThrow("Unverified projection dispatch");
      expect(() =>
        createDiscoverySearchDispatch({ projectionGroups: groups, host: { ...deployed, search }, control, admission }),
      ).toThrow("Unverified projection dispatch");
    }
    const local = { ...host, development: true };
    expect(
      createDiscoveryCategoryDispatch({ projectionGroups: groups, host: local, control, admission }).fingerprint,
    ).toContain("unversioned");
    expect(
      createDiscoverySearchDispatch({ projectionGroups: groups, host: { ...local, search }, control, admission })
        .fingerprint,
    ).toContain("unversioned");
  });

  it("refuses a dispatcher when the worker does not host the exact category group", () => {
    expect(() =>
      createDiscoveryCategoryDispatch({
        projectionGroups: [],
        host: { build, socket: "/tmp/none.sock", databases: hostDatabases() },
        control: { query: async () => ({ rows: [] }) } as never,
        admission: { pass: async () => ({ admitted: false }) },
      }),
    ).toThrow("Unverified projection dispatch");
  });

  it("probes the category group's own lease by the database clock", async () => {
    const calls: unknown[][] = [];
    let rows: unknown[] = [{ "?column?": 1 }];
    const held = discoveryCategoryLeaseHeld({
      query: async (sql: string, args: unknown[]) => {
        calls.push([sql.replace(/\s+/gu, " ").trim(), args]);
        return { rows };
      },
    } as never);
    await expect(held()).resolves.toBe(true);
    rows = [];
    await expect(held()).resolves.toBe(false);
    expect(calls).toEqual([
      [
        "SELECT 1 FROM platform_control_leases WHERE lease_name = 'projection-group:' || $1 AND expires_at > now()",
        ["discovery.discovery-category-projection"],
      ],
      [expect.any(String), ["discovery.discovery-category-projection"]],
    ]);
  });

  it("reads the selector as off by default and refuses anything but off or native", () => {
    expect(loadDiscoveryCategoryHostMode(undefined)).toBe("off");
    expect(loadDiscoveryCategoryHostMode(" ")).toBe("off");
    expect(loadDiscoveryCategoryHostMode("native")).toBe("native");
    expect(() => loadDiscoveryCategoryHostMode("on")).toThrow("off or native");
  });

  it("requires the native host in every worker that runs projection groups", () => {
    expect(discoveryNativeHostRequired("public")).toBe(true);
    expect(discoveryNativeHostRequired("proof")).toBe(true);
    // A landing worker runs no Discovery projections.
    expect(discoveryNativeHostRequired("landing")).toBe(false);
    expect(loadDiscoveryCategoryHostMode("native", true)).toBe("native");
    // Unset means native where the host is required.
    expect(loadDiscoveryCategoryHostMode(undefined, true)).toBe("native");
    expect(loadDiscoveryCategoryHostMode(" ", true)).toBe("native");
    expect(() => loadDiscoveryCategoryHostMode("off", true)).toThrow(
      "WORKER_DISCOVERY_CATEGORY_HOST must be native; the TypeScript runner is retired",
    );
    expect(loadDiscoverySearchHostMode("native", "native", true)).toBe("native");
    expect(loadDiscoverySearchHostMode(undefined, "native", true)).toBe("native");
    expect(() => loadDiscoverySearchHostMode("off", "native", true)).toThrow(
      "WORKER_DISCOVERY_SEARCH_HOST must be native; the TypeScript runner is retired",
    );
  });
});

function hostDatabases() {
  const targets = categoryHostTargets(urls);
  return {
    catalog: targets.catalog.database,
    discovery: targets.discovery.database,
    control: targets.control.database,
  };
}

describe("Discovery host pass timing", () => {
  it("logs only slow, failed or thrown host requests, per projection, with their run time", () => {
    const warn = vi.fn();
    const observe = hostPassTimingObserver({ ...logger, warn }, "search")!;
    observe({ outcome: "applied", runMs: SLOW_HOST_PASS_MS - 1, processed: 4 });
    observe({ outcome: "contended", runMs: 2, processed: 0 });
    expect(warn).not.toHaveBeenCalled();
    observe({ outcome: "applied", runMs: 41_234.6, processed: 100 });
    observe({ outcome: "failed", runMs: 3, processed: 0 });
    observe({ outcome: "error", runMs: 160_000, processed: 0 });
    expect(warn.mock.calls.map(([, fields]) => fields)).toEqual([
      { type: "discovery-search-host.pass_timing", outcome: "applied", runMs: 41_235, processed: 100 },
      { type: "discovery-search-host.pass_timing", outcome: "failed", runMs: 3, processed: 0 },
      { type: "discovery-search-host.pass_timing", outcome: "error", runMs: 160_000, processed: 0 },
    ]);
    const category = vi.fn();
    hostPassTimingObserver({ ...logger, warn: category }, "category")!({ outcome: "failed", runMs: 1, processed: 0 });
    expect(category.mock.calls[0]?.[1]).toMatchObject({ type: "discovery-category-host.pass_timing" });
    expect(hostPassTimingObserver(undefined, "category")).toBeUndefined();
  });

  it("times only the host's own work inside the admission, never a wait or a cancelled wait", async () => {
    let now = 0;
    const observe = vi.fn();
    const reply = { kind: "applied", ownerId: "native-search-x", fencingToken: 2n, checkpoint: 9n, processed: 5 };
    const host = {
      probe: async () => {},
      attest: async () => "fingerprint",
      run: vi.fn(async () => {
        now += 1_500;
        return reply;
      }),
    };
    let admitted = true;
    const admission = {
      pass: async <T>(_signal: AbortSignal, _asker: string, work: () => Promise<T>) => {
        // A 75 s wait for another projection's turn is not host work.
        now += 75_000;
        return admitted ? { admitted: true as const, value: await work() } : { admitted: false as const };
      },
    };
    const port = admittedHostPort(
      timedHostPort(host as never, observe, () => now),
      admission as never,
      "group",
    );
    await expect(port.run("fingerprint", new AbortController().signal)).resolves.toBe(reply);
    expect(observe).toHaveBeenCalledExactlyOnceWith({ outcome: "applied", runMs: 1_500, processed: 5 });
    admitted = false;
    await expect(port.run("fingerprint", new AbortController().signal)).resolves.toEqual({ kind: "contended" });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("reports a thrown host request and rethrows it, and ignores an observer that throws", async () => {
    let now = 0;
    const failure = new Error("socket closed");
    const observe = vi.fn(() => {
      throw new Error("observer broke");
    });
    const throwing = timedHostPort(
      {
        probe: async () => {},
        attest: async () => "fingerprint",
        run: async () => {
          now += 7;
          throw failure;
        },
      },
      observe,
      () => now,
    );
    await expect(throwing.run("fingerprint", new AbortController().signal)).rejects.toBe(failure);
    expect(observe).toHaveBeenCalledExactlyOnceWith({ outcome: "error", runMs: 7, processed: 0 });
    const failed = timedHostPort(
      { probe: async () => {}, attest: async () => "fingerprint", run: async () => ({ kind: "failed" as const }) },
      observe,
      () => now,
    );
    await expect(failed.run("fingerprint", new AbortController().signal)).resolves.toEqual({ kind: "failed" });
    const bare = {
      probe: async () => {},
      attest: async () => "fingerprint",
      run: async () => ({ kind: "failed" as const }),
    };
    expect(timedHostPort(bare, undefined)).toBe(bare);
  });
});
describe("Discovery category host admission", () => {
  function leases(options: { acquire?: () => boolean; renew?: () => Promise<boolean> } = {}) {
    const calls: string[] = [];
    let token = 0;
    return {
      calls,
      port: {
        acquireLease: async (input: { leaseName: string; ownerId: string; ttlMs: number }) => {
          if (input.leaseName === DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE) {
            calls.push(`wait ${input.ownerId} ${input.ttlMs}`);
            return { leaseName: input.leaseName, ownerId: input.ownerId, fencingToken: "w", expiresAt: "" };
          }
          calls.push(`acquire ${input.leaseName} ${input.ownerId} ${input.ttlMs}`);
          if (!(options.acquire?.() ?? true)) return null;
          token += 1;
          return { leaseName: input.leaseName, ownerId: input.ownerId, fencingToken: String(token), expiresAt: "" };
        },
        renewLease: async () => {
          calls.push("renew");
          return options.renew ? options.renew() : true;
        },
        releaseLease: async (lease: { fencingToken: string }) => {
          calls.push(`release ${lease.fencingToken}`);
        },
      },
    };
  }
  const socket = (run: () => Promise<unknown>) =>
    ({ probe: async () => {}, attest: async () => "fingerprint", run }) as never;
  const live = () => new AbortController().signal;
  const acquire = `acquire ${DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE} worker-a 90000`;

  it("names one fleet-wide admission for the category host", () => {
    expect(DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE).toBe(
      "projection-host-admission:discovery.discovery-category-projection",
    );
  });

  it("reports contention without calling the host when another pass is admitted", async () => {
    const { calls, port } = leases({ acquire: () => false });
    let ran = 0;
    const admitted = admittedHostPort(
      socket(async () => ran++),
      createHostAdmission(port, "worker-a"),
      "group",
    );
    await expect(admitted.run("fp", live())).resolves.toEqual({ kind: "contended" });
    expect(ran).toBe(0);
    expect(calls).toEqual([acquire]);
  });

  it("admits a recovery step or a retry like a pass, and offers none when the host has none", async () => {
    const plain = admittedHostPort(
      socket(async () => {}),
      createHostAdmission(leases().port, "worker-a"),
      "group",
    );
    expect(plain.recover).toBe(undefined);
    expect(plain.retry).toBe(undefined);
    const step = { kind: "recovery", ownerId: "o", fencingToken: 1n, step: "reset" } as const;
    let recovered = 0;
    const recovering = (acquire: () => boolean) =>
      admittedHostPort(
        {
          ...(socket(async () => {}) as object),
          recover: async () => {
            recovered++;
            return step;
          },
        } as never,
        createHostAdmission(leases({ acquire }).port, "worker-a"),
        "group",
      );
    await expect(recovering(() => false).recover!("fp", live())).resolves.toEqual({ kind: "contended" });
    expect(recovered).toBe(0);
    await expect(recovering(() => true).recover!("fp", live())).resolves.toEqual(step);
    expect(recovered).toBe(1);
    const retried = {
      kind: "retry",
      ownerId: "o",
      fencingToken: 2n,
      inspected: 1,
      applied: 1,
      state: "resolved",
    } as const;
    const streams: string[] = [];
    const retrying = (acquire: () => boolean) =>
      admittedHostPort(
        {
          ...(socket(async () => {}) as object),
          retry: async (_fingerprint: string, _signal: AbortSignal, streamId: string) => {
            streams.push(streamId);
            return retried;
          },
        } as never,
        createHostAdmission(leases({ acquire }).port, "worker-a"),
        "group",
      );
    await expect(retrying(() => false).retry!("fp", live(), "catalog.item-7")).resolves.toEqual({
      kind: "contended",
    });
    expect(streams).toEqual([]);
    await expect(retrying(() => true).retry!("fp", live(), "catalog.item-7")).resolves.toEqual(retried);
    expect(streams).toEqual(["catalog.item-7"]);
  });

  it("gives a waiting pass for the host's other projection the next turn instead of contention", async () => {
    const { calls, port } = leases();
    const admission = createHostAdmission(port, "worker-a");
    const order: string[] = [];
    let finish!: () => void;
    const search = admittedHostPort(
      socket(async () => {
        order.push("search");
        if (order.length === 1)
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        return "search ran";
      }),
      admission,
      "search",
    );
    const category = admittedHostPort(
      socket(async () => {
        order.push("category");
        return "category ran";
      }),
      admission,
      "category",
    );
    const first = search.run("fp", live());
    await vi.waitFor(() => expect(order).toEqual(["search"]));
    const waiting = category.run("fp", live());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["search"]);
    finish();
    // The search pump asks again as soon as its pass returns; category goes first,
    // then search takes its own next turn.
    const again = first.then(() => search.run("fp", live()));
    await expect(first).resolves.toBe("search ran");
    await expect(waiting).resolves.toBe("category ran");
    await expect(again).resolves.toBe("search ran");
    expect(order).toEqual(["search", "category", "search"]);
    expect(calls).toEqual([acquire, "release 1", acquire, "release 2", acquire, "release 3"]);
  });

  it("gives every waiting projection its turn in arrival order, none of them contention", async () => {
    const { calls, port } = leases();
    const admission = createHostAdmission(port, "worker-a");
    const order: string[] = [];
    const finish: (() => void)[] = [];
    const run = (name: string) =>
      admittedHostPort(
        socket(async () => {
          order.push(name);
          await new Promise<void>((resolve) => finish.push(resolve));
          return `${name} ran`;
        }),
        admission,
        name,
      ).run("fp", live());
    const names = ["search", "category", "item", "hold", "field"];
    const passes = [];
    for (const name of names) {
      passes.push(run(name));
      await vi.waitFor(() => expect(order).toEqual(["search"]));
    }
    for (const [i, name] of names.entries()) {
      await vi.waitFor(() => expect(order).toEqual(names.slice(0, i + 1)));
      expect(finish).toHaveLength(i + 1);
      finish[i]!();
      await expect(passes[i]).resolves.toBe(`${name} ran`);
    }
    // One admission at a time throughout.
    expect(calls).toEqual(names.flatMap((_, i) => [acquire, `release ${i + 1}`]));
  });

  it("bounds a projection's whole wait, not each turn of it", async () => {
    vi.useFakeTimers();
    try {
      const { port } = leases();
      const admission = createHostAdmission(port, "worker-a", { turnWaitMs: 100 });
      const order: string[] = [];
      const run = (name: string) =>
        admittedHostPort(
          socket(async () => {
            order.push(name);
            await new Promise<void>((resolve) => setTimeout(resolve, 60));
            return name;
          }),
          admission,
          name,
        ).run("fp", live());
      const passes = Promise.all([run("search"), run("category"), run("item")]);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(passes).resolves.toEqual(["search", "category", { kind: "contended" }]);
      expect(order).toEqual(["search", "category"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the place of a projection whose wait ended, so it goes before later arrivals and the last one served", async () => {
    vi.useFakeTimers();
    try {
      const admission = createHostAdmission(leases().port, "worker-a", { turnWaitMs: 100 });
      const order: string[] = [];
      const run = (name: string, ms: number) =>
        admission.pass(live(), name, async () => {
          order.push(name);
          await new Promise<void>((resolve) => setTimeout(resolve, ms));
        });
      void run("long", 150);
      const early = run("early", 1);
      await vi.advanceTimersByTimeAsync(110);
      await expect(early).resolves.toEqual({ admitted: false });
      void run("late", 1);
      void run("later", 1);
      await vi.advanceTimersByTimeAsync(10);
      void run("early", 1);
      await vi.advanceTimersByTimeAsync(100);
      expect(order).toEqual(["long", "early", "late", "later"]);
      // Having had its turn, it arrives last again.
      void run("long", 50);
      void run("late", 1);
      void run("early", 1);
      await vi.advanceTimersByTimeAsync(100);
      expect(order.slice(4)).toEqual(["long", "late", "early"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets every projection recover in turn when all of them need it, however long some take", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      // Four rebuilds of twelve 20 s steps start ahead of 35 that need one second each.
      const admission = createHostAdmission(leases().port, "worker-a");
      const steps = new Map<string, number>();
      const done = new Map<string, number>();
      const pump = (name: string, count: number, ms: number, seed: number) => {
        let left = count;
        let state = seed;
        return startProjectionDispatchPump({
          dispatch: {
            group: { subscriptionRunners: [] },
            pass: async () => {
              if (left) throw new ProjectionDispatchRecoveryRequiredError();
              return new Promise(() => {});
            },
            stop: async () => true,
          } as never,
          workSignalStore: {} as never,
          pollIntervalMs: 1_000,
          onFailure: () => {},
          random: () => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647,
          now: () => Date.now(),
          recover: async (signal) => {
            while (left) {
              const step = await admission.pass(signal, name, async () => {
                await new Promise<void>((resolve) => setTimeout(resolve, ms));
              });
              if (!step.admitted) return false;
              left--;
              steps.set(name, (steps.get(name) ?? 0) + 1);
            }
            done.set(name, Date.now() / 1_000);
            return true;
          },
        });
      };
      const long = ["search", "item-detail", "price", "facts"];
      const short = Array.from({ length: 35 }, (_, i) => `short-${i}`);
      for (const [i, name] of long.entries()) pump(name, 12, 20_000, i + 1);
      for (const [i, name] of short.entries()) pump(name, 1, 1_000, i + 101);
      // The 80 s of the first long steps and the short ones, with at most one more long step
      // for each while the others are between two tries.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(short.filter((name) => !done.has(name))).toEqual([]);
      expect(long.map((name) => (steps.get(name) ?? 0) <= 4)).toEqual([true, true, true, true]);
      // The long ones take turns too, so they finish close together and none waits idle.
      await vi.advanceTimersByTimeAsync(900_000);
      expect(long.filter((name) => !done.has(name))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for the other projection's turn when cancelled, without calling the host", async () => {
    const { calls, port } = leases();
    const admission = createHostAdmission(port, "worker-a");
    let finish!: () => void;
    const search = admittedHostPort(
      socket(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
      admission,
      "search",
    );
    let ran = 0;
    const category = admittedHostPort(
      socket(async () => ran++),
      admission,
      "category",
    );
    const first = search.run("fp", live());
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const cancel = new AbortController();
    const waiting = category.run("fp", cancel.signal);
    cancel.abort();
    await expect(waiting).rejects.toThrow("cancelled");
    finish();
    await first;
    expect(ran).toBe(0);
    expect(calls).toEqual([acquire, "release 1"]);
  });

  it("asks again while another worker has the admission, when it is told how often", async () => {
    vi.useFakeTimers();
    try {
      let free = false;
      const { calls, port } = leases({ acquire: () => free });
      const options = { leaseName: DELIVERY_ADMISSION_LEASE, elsewhereRetryMs: DELIVERY_RETRY_MS };
      const admission = createHostAdmission(port, "worker-a", options);
      const ran: string[] = [];
      const pass = admission.pass(live(), "mail", async () => ran.push("mail"));
      await vi.advanceTimersByTimeAsync(3 * DELIVERY_RETRY_MS);
      const asked = `acquire ${DELIVERY_ADMISSION_LEASE} worker-a 90000`;
      expect(calls).toEqual([asked, asked, asked, asked]);
      expect(ran).toEqual([]);
      free = true;
      await vi.advanceTimersByTimeAsync(DELIVERY_RETRY_MS);
      await expect(pass).resolves.toEqual({ admitted: true, value: 1 });
      expect(calls).toEqual([asked, asked, asked, asked, asked, "release 1"]);
      // Nothing asks any more.
      await vi.advanceTimersByTimeAsync(10 * DELIVERY_RETRY_MS);
      expect(calls).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops asking for another worker's admission at its bound, keeping its place, and when it is cancelled", async () => {
    vi.useFakeTimers();
    try {
      let free = false;
      const { calls, port } = leases({ acquire: () => free });
      const admission = createHostAdmission(port, "worker-a", { turnWaitMs: 1_000, elsewhereRetryMs: 250 });
      const order: string[] = [];
      const run = (name: string, signal = live()) =>
        admission.pass(signal, name, async () => {
          order.push(name);
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        });
      const early = run("early");
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(early).resolves.toEqual({ admitted: false });
      const cancel = new AbortController();
      const cancelled = expect(run("cancelled", cancel.signal)).rejects.toThrow("cancelled");
      await vi.advanceTimersByTimeAsync(300);
      cancel.abort();
      await cancelled;
      const before = calls.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toHaveLength(before);
      expect(order).toEqual([]);
      // Among those that then wait for a pass of this worker, the one that asked first goes first.
      free = true;
      const passes = [run("first"), run("late"), run("early")];
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all(passes);
      expect(order).toEqual(["first", "early", "late"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for the other projection's turn at its bound and reports contention", async () => {
    expect(HOST_TURN_WAIT_MS).toBe(75_000);
    const { calls, port } = leases();
    const admission = createHostAdmission(port, "worker-a", { turnWaitMs: 50 });
    let finish!: () => void;
    const search = admittedHostPort(
      socket(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
      admission,
      "search",
    );
    let ran = 0;
    const category = admittedHostPort(
      socket(async () => ran++),
      admission,
      "category",
    );
    const first = search.run("fp", live());
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await expect(category.run("fp", live())).resolves.toEqual({ kind: "contended" });
    expect(ran).toBe(0);
    finish();
    await first;
    expect(calls).toEqual([acquire, "release 1"]);
  });
  it("reports contention to a waiting pass once the other projection's pass goes unanswered", async () => {
    const { calls, port } = leases();
    const admission = createHostAdmission(port, "worker-a", { unansweredMs: 60_000 });
    let fail!: (error: Error) => void;
    const search = admittedHostPort(
      socket(
        () =>
          new Promise<void>((_, reject) => {
            fail = reject;
          }),
      ),
      admission,
      "search",
    );
    let ran = 0;
    const category = admittedHostPort(
      socket(async () => ran++),
      admission,
      "category",
    );
    const first = search.run("fp", live());
    await vi.waitFor(() => expect(fail).toBeTypeOf("function"));
    const waiting = category.run("fp", live());
    fail(new Error("no reply"));
    await expect(first).rejects.toThrow("no reply");
    await expect(waiting).resolves.toEqual({ kind: "contended" });
    expect(ran).toBe(0);
    expect(calls).toEqual([acquire]);
    await admission.exited();
    expect(calls).toEqual([acquire, "release 1"]);
  });
  it("renews while the host runs, retries a failed renewal and releases only after its reply", async () => {
    vi.useFakeTimers();
    try {
      let renewals = 0;
      const { calls, port } = leases({
        renew: async () => {
          renewals += 1;
          if (renewals === 1) throw new Error("pool busy");
          return true;
        },
      });
      let reply!: (value: unknown) => void;
      const admitted = admittedHostPort(
        socket(() => new Promise((resolve) => (reply = resolve))),
        createHostAdmission(port, "worker-a", { renewIntervalMs: 1_000 }),
        "group",
      );
      const running = admitted.run("fp", live());
      await vi.advanceTimersByTimeAsync(3_500);
      expect(calls.slice(1)).toEqual(["renew", "renew", "renew"]);
      reply({ kind: "contended" });
      await expect(running).resolves.toEqual({ kind: "contended" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls.slice(1)).toEqual(["renew", "renew", "renew", "release 1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops renewing once the admission is lost", async () => {
    vi.useFakeTimers();
    try {
      const { calls, port } = leases({ renew: async () => false });
      let reply!: (value: unknown) => void;
      const admitted = admittedHostPort(
        socket(() => new Promise((resolve) => (reply = resolve))),
        createHostAdmission(port, "worker-a", { renewIntervalMs: 1_000 }),
        "group",
      );
      const running = admitted.run("fp", live());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls.slice(1)).toEqual(["renew"]);
      reply({ kind: "contended" });
      await running;
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the admission after a request without a reply and sends nothing until the host can be done", async () => {
    vi.useFakeTimers();
    try {
      const { calls, port } = leases();
      let sent = 0;
      const admission = createHostAdmission(port, "worker-a", { renewIntervalMs: 60_000, unansweredMs: 90_000 });
      const failing = admittedHostPort(
        socket(async () => {
          sent += 1;
          throw new Error("Projection host unavailable or invalid reply.");
        }),
        admission,
        "group",
      );
      await expect(failing.run("fp", live())).rejects.toThrow("unavailable");
      // The same owner could reacquire at once; the host would queue this behind the first.
      await expect(failing.run("fp", live())).resolves.toEqual({ kind: "contended" });
      expect(sent).toBe(1);
      expect(calls).toEqual([acquire]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toEqual([acquire, "renew"]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls).toEqual([acquire, "renew", "release 1"]);
      await expect(failing.run("fp", live())).rejects.toThrow("unavailable");
      expect(sent).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["did not run the request", ProjectionRequestNotRunError],
    ["ended the pass with a reply the worker refuses", ProjectionReplyRefusedError],
  ])("releases at once when the host %s, and admits the waiting pass", async (_how, Failure) => {
    const { calls, port } = leases();
    const admission = createHostAdmission(port, "worker-a", { unansweredMs: 60_000 });
    let fail!: (error: Error) => void;
    const search = admittedHostPort(
      socket(() => new Promise((_, reject) => (fail = reject))),
      admission,
      "search",
    );
    const category = admittedHostPort(
      socket(async () => ({ kind: "contended" })),
      admission,
      "category",
    );
    const first = search.run("fp", live());
    await vi.waitFor(() => expect(fail).toBeTypeOf("function"));
    let ran = false;
    const waiting = category.run("fp", live()).then(() => (ran = true));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ran).toBe(false);
    fail(new Failure());
    await expect(first).rejects.toBeInstanceOf(Failure);
    await waiting;
    expect(calls).toEqual([acquire, "release 1", acquire, "release 2"]);
  });

  it("releases an unanswered admission as soon as the host has exited", async () => {
    const { calls, port } = leases();
    const admission = createHostAdmission(port, "worker-a");
    const failing = admittedHostPort(
      socket(async () => {
        throw new Error("Projection host unavailable or invalid reply.");
      }),
      admission,
      "group",
    );
    await expect(failing.run("fp", live())).rejects.toThrow("unavailable");
    await admission.exited();
    expect(calls).toEqual([acquire, "release 1"]);
  });

  it("releases a failed pass at once when the host exited before the failure was seen", async () => {
    const { calls, port } = leases();
    const admission = createHostAdmission(port, "worker-a");
    let fail!: (error: Error) => void;
    const running = admittedHostPort(
      socket(() => new Promise((_, reject) => (fail = reject))),
      admission,
      "group",
    ).run("fp", live());
    await waitFor(() => fail !== undefined, 1_000);
    await admission.exited();
    expect(calls).toEqual([acquire]);
    fail(new Error("Projection host unavailable or invalid reply."));
    await expect(running).rejects.toThrow("unavailable");
    expect(calls).toEqual([acquire, "release 1"]);
  });

  it("releases at once when cancelled before the request is sent", async () => {
    const controller = new AbortController();
    const { calls, port } = leases({
      acquire: () => {
        controller.abort();
        return true;
      },
    });
    let sent = 0;
    const admitted = admittedHostPort(
      socket(async () => sent++),
      createHostAdmission(port, "worker-a"),
      "group",
    );
    await expect(admitted.run("fp", controller.signal)).rejects.toThrow("cancelled");
    expect(sent).toBe(0);
    expect(calls).toEqual([acquire, "release 1"]);
    const aborted = new AbortController();
    aborted.abort();
    await expect(admitted.run("fp", aborted.signal)).rejects.toThrow("cancelled");
    expect(calls).toHaveLength(2);
  });

  it("yields every pass while another owner's start waits, without touching the lease or the host", async () => {
    const { calls, port } = leases();
    let waiting = true;
    let sent = 0;
    const admitted = admittedHostPort(
      socket(async () => ++sent),
      createHostAdmission(port, "worker-a", { startWaiting: async () => waiting }),
      "group",
    );
    await expect(admitted.run("fp", live())).resolves.toEqual({ kind: "contended" });
    expect(sent).toBe(0);
    expect(calls).toEqual([]);
    waiting = false;
    // Back to back with no start waiting: no pause.
    await expect(admitted.run("fp", live())).resolves.toBe(1);
    await expect(admitted.run("fp", live())).resolves.toBe(2);
    // A probe that cannot answer does not hold passes back.
    const failing = admittedHostPort(
      socket(async () => ++sent),
      createHostAdmission(port, "worker-a", {
        startWaiting: async () => {
          throw new Error("probe failed");
        },
      }),
      "group",
    );
    await expect(failing.run("fp", live())).resolves.toBe(3);
  });

  it("holds the wait marker while a start is blocked, logs the wait once, and drops the marker once admitted", async () => {
    let free = false;
    const { calls, port } = leases({ acquire: () => free });
    const infos: unknown[][] = [];
    const admission = createHostAdmission(port, "worker-a", {
      retryMs: 10,
      logger: { ...logger, info: (...args: unknown[]) => void infos.push(args) },
    });
    const starting = admission.start(() => false);
    await waitFor(() => calls.filter((call) => call.startsWith("wait")).length >= 2, 2_000);
    expect(calls[1]).toBe(`wait worker-a 10000`);
    free = true;
    const end = await starting;
    expect(end).not.toBeNull();
    expect(calls.at(-1)).toBe("release w");
    expect(infos.map(([, fields]) => (fields as { type: string }).type)).toEqual([
      "discovery-category-host.admission_waiting",
      "discovery-category-host.admission_granted",
    ]);
    await end!();
    expect(calls.at(-1)).toBe("release 1");
  });

  it("warns once when the admission cannot be read and drops the marker when stopped", async () => {
    let stopping = false;
    const port = {
      acquireLease: async (input: { leaseName: string; ownerId: string }) => {
        if (input.leaseName === DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE)
          return { leaseName: input.leaseName, ownerId: input.ownerId, fencingToken: "w", expiresAt: "" };
        throw new Error("postgresql://user:s3cret@host/db unavailable");
      },
      renewLease: async () => true,
      releaseLease: async (lease: { fencingToken: string }) => void released.push(lease.fencingToken),
    };
    const released: string[] = [];
    const warnings: unknown[][] = [];
    const admission = createHostAdmission(port as never, "worker-a", {
      retryMs: 10,
      logger: { ...logger, warn: (...args: unknown[]) => void warnings.push(args) },
    });
    const starting = admission.start(() => stopping);
    await new Promise((resolve) => setTimeout(resolve, 60));
    stopping = true;
    await expect(starting).resolves.toBeNull();
    expect(released).toEqual(["w"]);
    expect(warnings).toEqual([[expect.any(String), { type: "discovery-category-host.admission_unavailable" }]]);
    expect(JSON.stringify(warnings)).not.toContain("s3cret");
  });

  it("probes for another owner's waiting start by the database clock", async () => {
    const queries: unknown[][] = [];
    const probe = createHostAdmissionWaitProbe(
      { query: async (...args: unknown[]) => (queries.push(args), { rows: [{}] }) } as never,
      "worker-a",
    );
    await expect(probe()).resolves.toBe(true);
    expect(DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE).toBe(
      "projection-host-admission-wait:discovery.discovery-category-projection",
    );
    expect(String(queries[0]![0])).toMatch(/owner_id <> \$2 AND expires_at > now\(\)/u);
    expect(queries[0]![1]).toEqual([DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE, "worker-a"]);
    // The lease port the marker is written through keeps its rows in the same table and columns.
    const port = readFileSync(
      new URL("../../../infrastructure/platform-runtime/worker-lease.ts", import.meta.url),
      "utf8",
    ).replace(/\s+/gu, " ");
    expect(port).toContain("INSERT INTO platform_control_leases ( lease_name, owner_id, fencing_token, expires_at,");
    expect(String(queries[0]![0]).replace(/\s+/gu, " ")).toContain(
      "FROM platform_control_leases WHERE lease_name = $1",
    );
  });

  it("admits a restart's verification only when no pass holds the admission, and refuses passes meanwhile", async () => {
    let free = false;
    const { calls, port } = leases({ acquire: () => free });
    const admission = createHostAdmission(port, "worker-a", { retryMs: 10 });
    let stopping = false;
    const starting = admission.start(() => stopping);
    await waitFor(() => calls.length > 1, 5_000);
    free = true;
    const end = await starting;
    expect(end).not.toBeNull();
    let sent = 0;
    await expect(
      admittedHostPort(
        socket(async () => sent++),
        admission,
        "group",
      ).run("fp", live()),
    ).resolves.toEqual({
      kind: "contended",
    });
    expect(sent).toBe(0);
    await end!();
    expect(calls.at(-1)).toBe("release 1");
    free = false;
    stopping = true;
    await expect(admission.start(() => stopping)).resolves.toBeNull();
  });

  it("holds startup with the host off too, and ends that hold once the worker is past its bootstrap", async () => {
    const { calls, port } = startupLeases();
    const startup = await admitDiscoveryCategoryStartup({
      mode: "off",
      control: {} as never,
      ownerId: "worker-a",
      logger,
      leases: port,
    });
    expect(startup.mode).toBe("off");
    expect(calls).toEqual(["acquire"]);
    await expect(
      startDiscoveryCategoryNative({
        startup,
        projectionGroups: [],
        urls,
        control: {} as never,
        logger,
      }),
    ).resolves.toEqual({ state: "off" });
    expect(calls).toEqual(["acquire", "release 1"]);
    // Ending again (a later startup failure) releases nothing more.
    await startup.end();
    expect(calls).toEqual(["acquire", "release 1"]);
  });

  it("starts a worker with the host off when not admitted by the deadline, and says so", async () => {
    const { port } = startupLeases(() => false);
    const warnings: unknown[][] = [];
    const startup = await admitDiscoveryCategoryStartup({
      mode: "off",
      control: {} as never,
      ownerId: "worker-a",
      logger: { ...logger, warn: (...args: unknown[]) => void warnings.push(args) },
      leases: port,
      deadlineMs: 30,
      retryMs: 10,
      uptimeMs: (() => {
        const started = Date.now();
        return () => Date.now() - started;
      })(),
    });
    expect(startup.mode).toBe("off");
    await startup.end();
    expect(warnings).toEqual([
      [expect.any(String), expect.objectContaining({ type: "discovery-category-host.startup_unadmitted" })],
    ]);
  });

  it("measures the startup deadline from process start, not from the first attempt", async () => {
    const { calls, port } = startupLeases(() => false);
    await expect(
      admitDiscoveryCategoryStartup({
        mode: "native",
        control: {} as never,
        ownerId: "worker-a",
        logger,
        leases: port,
        deadlineMs: 150_000,
        retryMs: 10,
        uptimeMs: () => 150_000,
      }),
    ).rejects.toThrow("not granted before the startup deadline");
    // One attempt, then the deadline already passed.
    expect(calls).toEqual(["acquire"]);
  });

  it("holds startup until admitted, refuses passes meanwhile, and ends only its own hold", async () => {
    let free = false;
    const { calls, port } = startupLeases(() => free);
    const admitting = admitDiscoveryCategoryStartup({
      mode: "native",
      control: {} as never,
      ownerId: "worker-a",
      logger,
      leases: port,
      retryMs: 10,
      // The default deadline counts process uptime; a long test run must not expire it.
      uptimeMs: () => 0,
    });
    await waitFor(() => calls.length > 1, 5_000);
    free = true;
    const startup = await admitting;
    if (startup.mode !== "native") throw new Error("expected native");
    let sent = 0;
    await expect(
      admittedHostPort(
        socket(async () => sent++),
        startup.admission,
        "group",
      ).run("fp", live()),
    ).resolves.toEqual({ kind: "contended" });
    expect(sent).toBe(0);
    await startup.end();
    expect(calls.at(-1)).toBe("release 1");
    await expect(
      admittedHostPort(
        socket(async () => sent++),
        startup.admission,
        "group",
      ).run("fp", live()),
    ).resolves.toBe(0);
    expect(sent).toBe(1);
    expect(calls.at(-1)).toBe("release 2");
  });

  it("fails startup when not admitted by the deadline", async () => {
    const { port } = startupLeases(() => false);
    await expect(
      admitDiscoveryCategoryStartup({
        mode: "native",
        control: {} as never,
        ownerId: "worker-a",
        logger,
        leases: port,
        deadlineMs: 30,
        retryMs: 10,
        uptimeMs: (() => {
          const started = Date.now();
          return () => Date.now() - started;
        })(),
      }),
    ).rejects.toThrow("not granted before the startup deadline");
  });
});

describe("Discovery category host supervisor", () => {
  it("runs the host in a private directory, restarts it after an exit and drains it on stop", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const warned: unknown[] = [];
    const host = await startDiscoveryCategoryHost({
      urls,
      logger: { ...logger, warn: (_message, fields) => warned.push(fields) },
      spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
    });
    expect(host.build).toBe(build);
    const [directory] = await promisify(readdir)(root).then((names) => names.filter((n) => n.startsWith("chase")));
    expect(host.socket).toBe(join(root, directory!, "host.sock"));
    if (process.platform !== "win32") {
      expect((await promisify(stat)(join(root, directory!))).mode & 0o777).toBe(0o700);
    }
    expect(children).toHaveLength(1);
    expect(children[0]!.env.DISCOVERY_CATEGORY_SOCKET).toBe(host.socket);

    // What the host says of itself is in the worker's log, whatever its telemetry does.
    children[0]!.stderr.write(`${JSON.stringify({ level: "warn", type: "native-host.noted", text: "a" })}\n`);
    await waitFor(() => warned.length === 1, 5_000);
    expect(warned).toEqual([{ type: "native-host.noted", runtime: "native", said: "a" }]);

    children[0]!.exit(1);
    await waitFor(() => children.length === 2, 5_000);

    const stopping = host.stop();
    expect(children[1]!.signals).toEqual(["SIGTERM"]);
    children[1]!.exit(0);
    await expect(stopping).resolves.toBe(true);
    expect((await promisify(readdir)(root)).filter((name) => name !== "build")).toEqual([]);
  });

  it("runs a development stack's own host build without reading the image build file", async () => {
    const root = await socketRoot();
    const launched: string[] = [];
    const { children, spawnProcess } = fakeSpawn();
    const local = {
      binary: join(root, "discovery-projections"),
      ca: join(root, "dev-ca.pem"),
      deploymentEnvironment: "dev" as const,
    };
    const host = await startDiscoveryCategoryHost({
      urls,
      logger,
      spawnProcess: ((binary: string, args: string[], options: never) => {
        launched.push(binary);
        return spawnProcess(binary, args, options);
      }) as never,
      socketRoot: root,
      buildFile: join(root, "missing-build-file"),
      local,
      platform: "linux",
    });
    expect(host.build).toBe("unversioned");
    expect(launched).toEqual([local.binary]);
    expect(children[0]!.env).toMatchObject({ DEPLOYMENT_ENVIRONMENT: "dev", CHASE_SETS_DEV_POSTGRES_CA: local.ca });
    const stopping = host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("runs a Windows development host on fresh named pipes and stops it by closing its input", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const spawned: { stdio?: unknown; windowsHide?: boolean }[] = [];
    const ended: number[] = [];
    const local = {
      binary: join(root, "discovery-projections.exe"),
      ca: join(root, "dev-ca.pem"),
      deploymentEnvironment: "dev" as const,
    };
    const start = () =>
      startDiscoveryCategoryHost({
        urls,
        logger,
        spawnProcess: ((binary: string, args: string[], options: { stdio?: unknown; windowsHide?: boolean }) => {
          spawned.push(options);
          const child = spawnProcess(binary, args, options as never) as unknown as FakeChild;
          const index = children.length - 1;
          Object.assign(child, { stdin: Object.assign(new EventEmitter(), { end: () => ended.push(index) }) });
          return child;
        }) as never,
        socketRoot: root,
        local,
        search: { aliases: true },
        platform: "win32",
      });
    const host = await start();
    const pipe = /^\\\\\.\\pipe\\chase-sets-(category|search)-([0-9a-f]{32})$/u;
    const [, , suffix] = pipe.exec(host.socket)!;
    expect(pipe.exec(host.search!.socket)?.slice(1)).toEqual(["search", suffix]);
    expect(children[0]!.env).toMatchObject({
      DISCOVERY_CATEGORY_SOCKET: host.socket,
      DISCOVERY_SEARCH_SOCKET: host.search!.socket,
    });
    expect(spawned[0]).toMatchObject({ stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    // No private directory: the pipes' own DACL keeps other users out.
    expect((await promisify(readdir)(root)).filter((name) => name.startsWith("chase"))).toEqual([]);
    // Nothing answers on these names, so the host is not ready.
    await expect(host.waitForSocket(300)).resolves.toBe(false);

    // An exited host's names are retired before the restart backoff, so no name
    // outlives the host that bound it, and the worker's view follows.
    const before = { category: host.socket, search: host.search!.socket };
    children[0]!.exit(1);
    await waitFor(() => host.socket !== before.category, 5_000);
    expect(children).toHaveLength(1);
    expect(host.search!.socket).not.toBe(before.search);
    const retired = { category: host.socket, search: host.search!.socket };
    await waitFor(() => children.length === 2, 5_000);
    expect({ category: host.socket, search: host.search!.socket }).toEqual(retired);
    expect(children[1]!.env).toMatchObject({
      DISCOVERY_CATEGORY_SOCKET: host.socket,
      DISCOVERY_SEARCH_SOCKET: host.search!.socket,
    });
    expect(pipe.exec(host.search!.socket)?.[2]).toBe(pipe.exec(host.socket)?.[2]);

    const stopping = host.stop();
    expect(ended).toEqual([1]);
    expect(children[1]!.signals).toEqual([]);
    children[1]!.exit(0);
    await expect(stopping).resolves.toBe(true);
    expect(host.socket).not.toBe(retired.category);
    expect(host.search!.socket).not.toBe(retired.search);
    // Every start names new pipes.
    const again = await start();
    expect(again.socket).not.toBe(host.socket);
    const stoppingAgain = again.stop();
    children[2]!.exit(0);
    await expect(stoppingAgain).resolves.toBe(true);
  });

  it("does not restart a host after stop and reports an unclean exit", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const host = await startDiscoveryCategoryHost({
      urls,
      logger,
      spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
    });
    const stopping = host.stop();
    children[0]!.exit(1);
    await expect(stopping).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(children).toHaveLength(1);
  });

  it("starts nothing when off and fails startup after stopping the host when the dispatcher is refused", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const control = { query: async () => ({ rows: [] }) } as never;
    const launch = { spawnProcess, socketRoot: root, buildFile: await buildFile(root) };
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    await expect(
      startDiscoveryCategoryNative({
        startup: { mode: "off", end: async () => {} },
        projectionGroups: [],
        urls,
        control,
        logger: recording,
        launch,
      }),
    ).resolves.toEqual({ state: "off" });
    expect(children).toHaveLength(0);

    const { calls, startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [],
      urls,
      control,
      logger: recording,
      launch,
    });
    await waitFor(() => children.length === 1 && children[0]!.signals.length === 1, 5_000);
    expect(children[0]!.signals).toEqual(["SIGTERM"]);
    children[0]!.exit(0);
    // No TypeScript runner takes the group over: the deployed worker fails its startup.
    await expect(starting).rejects.toThrow("native Discovery host refused at boot (dispatcher)");
    // The startup hold ends once the host is stopped.
    expect(calls).toEqual(["acquire", "release 1"]);
    expect(errors).toEqual([
      [
        expect.stringContaining("the worker stops"),
        expect.objectContaining({
          type: "discovery-category-host.boot_refused",
          stage: "dispatcher",
          hostStoppedCleanly: true,
        }),
      ],
    ]);
    expect((await promisify(readdir)(root)).filter((name) => name !== "build")).toEqual([]);
  });

  it("fails a development stack's boot when its own host is refused", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { calls, startup } = await nativeStartup();
    const local = {
      binary: join(root, "discovery-projections"),
      ca: join(root, "ca.crt"),
      deploymentEnvironment: "dev",
    } as const;
    const starting = startDiscoveryCategoryNative({
      startup,
      // No category group is mounted, so the dispatcher refuses.
      projectionGroups: [],
      urls,
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      local,
      launch: { spawnProcess, socketRoot: root, platform: "linux" },
    });
    await waitFor(() => children.length === 1 && children[0]!.signals.length === 1, 5_000);
    children[0]!.exit(0);
    await expect(starting).rejects.toThrow("native Discovery host refused at boot (dispatcher)");
    // The host is stopped and the startup hold released before the worker fails.
    expect(calls).toEqual(["acquire", "release 1"]);
    expect(errors).toEqual([
      [
        expect.any(String),
        expect.objectContaining({
          type: "discovery-category-host.boot_refused",
          stage: "dispatcher",
          hostStoppedCleanly: true,
        }),
      ],
    ]);
  });

  it("fails startup without spawning when the build or bindings are refused, never echoing a URL", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const control = { query: async () => ({ rows: [] }) } as never;
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const file = join(root, "unversioned");
    await import("node:fs/promises").then(({ writeFile }) => writeFile(file, "unversioned\n"));
    for (const [launch, hostUrls] of [
      [{ spawnProcess, socketRoot: root, buildFile: file }, urls],
      [
        { spawnProcess, socketRoot: root, buildFile: await buildFile(root) },
        { ...urls, catalog: undefined },
      ],
    ] as const) {
      const { calls, startup } = await nativeStartup();
      await expect(
        startDiscoveryCategoryNative({
          startup,
          projectionGroups: [],
          urls: hostUrls,
          control,
          logger: recording,
          launch,
        }),
      ).rejects.toThrow("native Discovery host refused at boot (host)");
      expect(calls).toEqual(["acquire", "release 1"]);
    }
    expect(children).toHaveLength(0);
    expect(errors.map(([, fields]) => (fields as { stage: string }).stage)).toEqual(["host", "host"]);
    expect(JSON.stringify(errors)).not.toContain("s3cret");
  });

  it("frees the startup hold when the host exits during its first boot, and leaves the restart its own", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const { calls, startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [categoryGroup()],
      urls,
      control: { query: async () => ({ rows: [] }) } as never,
      logger,
      launch: { spawnProcess, socketRoot: root, buildFile: await buildFile(root), readyTimeoutMs: 3_000 },
    });
    await waitFor(() => children.length === 1, 5_000);
    children[0]!.exit(1);
    // Its sessions are gone, so the startup hold ends now; the restart waits for its own.
    await waitFor(() => calls.length >= 3, 5_000);
    expect(calls.slice(0, 3)).toEqual(["acquire", "release 1", "acquire"]);
    await waitFor(() => children.length === 2, 5_000);
    await waitFor(() => children[1]!.signals.length > 0, 10_000);
    children[1]!.exit(0);
    await expect(starting).rejects.toThrow("native Discovery host refused at boot (ready)");
    // Ending the first boot's hold never releases the restart's.
    expect(calls.filter((call) => call === "release 1")).toHaveLength(1);
    expect(calls.at(-1)).toBe("release 2");
  }, 20_000);

  it("fails startup after stopping a host that never becomes ready", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [categoryGroup()],
      urls,
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      launch: { spawnProcess, socketRoot: root, buildFile: await buildFile(root), readyTimeoutMs: 300 },
    });
    await waitFor(() => children.length === 1 && children[0]!.signals.length === 1, 5_000);
    children[0]!.exit(0);
    await expect(starting).rejects.toThrow("native Discovery host refused at boot (ready)");
    expect(errors).toEqual([[expect.any(String), expect.objectContaining({ stage: "ready" })]]);
    expect((await promisify(readdir)(root)).filter((name) => name !== "build")).toEqual([]);
  });

  it("refuses a URL that parsing would trim, and cleans up a spawn that throws", async () => {
    expect(() => categoryHostTarget(urls.catalog + "\0")).toThrow("refused");
    expect(() => categoryHostTarget(" " + urls.catalog)).toThrow("refused");
    const root = await socketRoot();
    const events = new EventEmitter();
    await expect(
      startDiscoveryCategoryHost({
        urls,
        logger,
        socketRoot: root,
        buildFile: await buildFile(root),
        processEvents: events as never,
        spawnProcess: (() => {
          throw new Error("spawn echoed s3cret-value");
        }) as never,
      }),
    ).rejects.toThrow(/^Discovery category host could not be spawned\.$/u);
    expect(events.listenerCount("exit")).toBe(0);
    expect((await promisify(readdir)(root)).filter((name) => name !== "build")).toEqual([]);
  });

  it("logs a respawn that throws and retries it instead of crashing the worker", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    let calls = 0;
    const flaky = ((...args: Parameters<typeof spawnProcess>) => {
      calls += 1;
      if (calls === 2) throw new Error("spawn echoed s3cret-value");
      return spawnProcess(...args);
    }) as typeof spawnProcess;
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const host = await startDiscoveryCategoryHost({
      urls,
      logger: recording,
      spawnProcess: flaky,
      socketRoot: root,
      buildFile: await buildFile(root),
    });
    children[0]!.exit(1);
    await waitFor(() => children.length === 2, 10_000);
    expect(calls).toBe(3);
    expect(errors.map(([, fields]) => (fields as { type: string }).type)).toEqual([
      "discovery-category-host.exited",
      "discovery-category-host.respawn_failed",
    ]);
    expect(errors[1]![1]).toEqual({ type: "discovery-category-host.respawn_failed", restartInMs: 2_000 });
    expect(JSON.stringify(errors)).not.toContain("s3cret");
    expect(host.status()).toEqual({ running: true, restarts: 2 });
    const stopping = host.stop();
    children[1]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  }, 20_000);

  it("restarts a host only once admitted and kills one that never gets ready under admission", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const events: string[] = [];
    let admit!: () => void;
    const admission = {
      start: async () => {
        events.push("start");
        await new Promise<void>((resolve) => (admit = resolve));
        events.push("admitted");
        return async () => void events.push("end");
      },
      exited: async () => void events.push("exited"),
    };
    const host = await startDiscoveryCategoryHost({
      urls,
      logger,
      spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
      admission,
      readyTimeoutMs: 300,
    });
    // The first boot is not gated: the budget counts a starting worker's session.
    expect(children).toHaveLength(1);
    children[0]!.exit(1);
    await waitFor(() => events.includes("start"), 5_000);
    expect(events).toEqual(["exited", "start"]);
    expect(children).toHaveLength(1);
    admit();
    await waitFor(() => children.length === 2, 5_000);
    await waitFor(() => children[1]!.signals.includes("SIGKILL"), 5_000);
    await waitFor(() => events.includes("end"), 5_000);
    expect(events).toEqual(["exited", "start", "admitted", "end"]);
    const stopping = host.stop();
    children[1]!.exit(137);
    await expect(stopping).resolves.toBe(false);
    expect(events.at(-1)).toBe("exited");
  }, 20_000);

  it("restarts only on a real exit, reports a crashed host as unclean and kills it if the worker exits", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const processEvents = new EventEmitter();
    const host = await startDiscoveryCategoryHost({
      urls,
      logger,
      spawnProcess,
      processEvents,
      socketRoot: root,
      buildFile: await buildFile(root),
    });
    expect(host.status()).toEqual({ running: true, restarts: 0 });

    // An error from a live child (a failed kill) is not an exit.
    children[0]!.emit("error", new Error("kill failed"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(children).toHaveLength(1);

    // A spawn that never produced a process is.
    children[0]!.pid = undefined;
    children[0]!.emit("error", new Error("spawn failed"));
    await waitFor(() => children.length === 2, 5_000);
    expect(host.status()).toEqual({ running: true, restarts: 1 });

    // The worker exiting without stop() takes the host and its directory with it.
    processEvents.emit("exit", 1);
    expect(children[1]!.signals).toEqual(["SIGKILL"]);
    expect((await promisify(readdir)(root)).filter((name) => name !== "build")).toEqual([]);

    children[1]!.exit(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(host.stop()).resolves.toBe(false);
    expect(processEvents.listenerCount("exit")).toBe(0);
  });

  it("waits for the host's socket and gives up at the deadline", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const host = await startDiscoveryCategoryHost({
      urls,
      logger,
      spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
    });
    await expect(host.waitForSocket(150)).resolves.toBe(false);
    if (process.platform !== "win32") {
      const { createServer } = await import("node:net");
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(host.socket, resolve));
      await expect(host.waitForSocket(1_000)).resolves.toBe(true);
      await new Promise((resolve) => server.close(resolve));
    }
    const stopping = host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("serves the search socket beside category: its environment, readiness on both sockets and cleanup", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const host = await startDiscoveryCategoryHost({
      urls,
      logger,
      spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
      search: { aliases: false },
    });
    const searchSocket = host.socket.replace(/host\.sock$/u, "search.sock");
    expect(host.search).toEqual({ socket: searchSocket, setting: "aliases=off" });
    expect(children[0]!.env).toMatchObject({
      DISCOVERY_CATEGORY_SOCKET: host.socket,
      DISCOVERY_SEARCH_SOCKET: searchSocket,
      DISCOVERY_SEARCH_ALIASES: "off",
    });
    if (process.platform !== "win32") {
      const { createServer } = await import("node:net");
      const listen = async (path: string) => {
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(path, resolve));
        return server;
      };
      const servers = [await listen(host.socket)];
      // The category socket alone is not a ready host.
      await expect(host.waitForSocket(300)).resolves.toBe(false);
      servers.push(await listen(searchSocket));
      await expect(host.waitForSocket(1_000)).resolves.toBe(true);
      // An exited host's sockets are both removed before it restarts.
      children[0]!.exit(1);
      await waitFor(() => children.length === 2, 5_000);
      for (const path of [host.socket, searchSocket])
        await expect(promisify(stat)(path)).rejects.toMatchObject({ code: "ENOENT" });
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    }
    const stopping = host.stop();
    children.at(-1)!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("fails startup, stopping the shared host, when only the search dispatcher is refused at boot", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { createServer } = await import("node:net");
    const servers: import("node:net").Server[] = [];
    const { startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      // The search group is not mounted, so its dispatcher refuses.
      projectionGroups: [categoryGroup()],
      urls,
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      search: { aliases: true },
      launch: { spawnProcess, socketRoot: root, buildFile: await buildFile(root), readyTimeoutMs: 5_000 },
    });
    await waitFor(() => children.length === 1, 5_000);
    for (const name of ["DISCOVERY_CATEGORY_SOCKET", "DISCOVERY_SEARCH_SOCKET"]) {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(children[0]!.env[name], resolve));
      servers.push(server);
    }
    // Category alone would be ready; the refused search dispatcher stops the host instead.
    await waitFor(() => children[0]!.signals.length === 1, 5_000);
    children[0]!.exit(0);
    await expect(starting).rejects.toThrow("native Discovery host refused at boot (search)");
    expect(errors).toEqual([
      [
        expect.stringContaining("the worker stops"),
        expect.objectContaining({
          type: "discovery-category-host.boot_refused",
          stage: "search",
          hostStoppedCleanly: true,
        }),
      ],
    ]);
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    expect(children).toHaveLength(1);
  });

  it("serves the picker socket beside category and search: its binding, readiness on every socket and cleanup", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const host = await startDiscoveryCategoryHost({
      urls: { ...urls, collections },
      logger,
      spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
      search: { aliases: true },
      picker: true,
    });
    const searchSocket = host.socket.replace(/host\.sock$/u, "search.sock");
    const pickerSocket = host.socket.replace(/host\.sock$/u, "picker.sock");
    expect(host.picker?.socket).toBe(pickerSocket);
    expect(host.databases.collections?.role).toBe("cs_production_collections");
    expect(children[0]!.env).toMatchObject({
      DISCOVERY_CATEGORY_SOCKET: host.socket,
      DISCOVERY_SEARCH_SOCKET: searchSocket,
      DISCOVERY_PICKER_SOCKET: pickerSocket,
      DISCOVERY_CATEGORY_COLLECTIONS_URL: collections,
    });
    if (process.platform !== "win32") {
      const { createServer } = await import("node:net");
      const listen = async (path: string) => {
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(path, resolve));
        return server;
      };
      const servers = [await listen(host.socket), await listen(searchSocket)];
      // Without the picker socket the host is not ready.
      await expect(host.waitForSocket(300)).resolves.toBe(false);
      servers.push(await listen(pickerSocket));
      await expect(host.waitForSocket(1_000)).resolves.toBe(true);
      // An exited host's sockets are all removed before it restarts.
      children[0]!.exit(1);
      await waitFor(() => children.length === 2, 5_000);
      for (const path of [host.socket, searchSocket, pickerSocket])
        await expect(promisify(stat)(path)).rejects.toMatchObject({ code: "ENOENT" });
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    }
    const stopping = host.stop();
    children.at(-1)!.exit(0);
    await expect(stopping).resolves.toBe(true);
    // A host without the picker never reads a Collections URL.
    const plain = fakeSpawn();
    const without = await startDiscoveryCategoryHost({
      urls: { ...urls, collections },
      logger,
      spawnProcess: plain.spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
    });
    expect(without.picker).toBeUndefined();
    expect(without.databases).not.toHaveProperty("collections");
    expect(Object.keys(plain.children[0]!.env).filter((name) => /PICKER|COLLECTIONS/u.test(name))).toEqual([]);
    const stopped = without.stop();
    plain.children[0]!.exit(0);
    await expect(stopped).resolves.toBe(true);
  });

  it("keeps category and search native without the picker when only its Collections binding is refused", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { createServer } = await import("node:net");
    const servers: import("node:net").Server[] = [];
    const { startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [
        categoryGroup(),
        projectionGroup(DISCOVERY_SEARCH_PROJECTION_BINDING),
        projectionGroup(DISCOVERY_PICKER_PROJECTION_BINDING),
      ],
      // Collections shares the Catalog role, which the host would refuse.
      urls: { ...urls, collections: urls.catalog },
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      search: { aliases: true },
      picker: true,
      launch: { spawnProcess, socketRoot: root, buildFile: await buildFile(root), readyTimeoutMs: 5_000 },
    });
    await waitFor(() => children.length === 1, 5_000);
    expect(Object.keys(children[0]!.env).filter((name) => /PICKER|COLLECTIONS/u.test(name))).toEqual([]);
    for (const name of ["DISCOVERY_CATEGORY_SOCKET", "DISCOVERY_SEARCH_SOCKET"]) {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(children[0]!.env[name], resolve));
      servers.push(server);
    }
    const native = await starting;
    expect(native).toMatchObject({ state: "native" });
    expect(native).toHaveProperty("searchDispatch");
    expect(native).not.toHaveProperty("pickerDispatch");
    expect(errors).toEqual([
      [
        expect.stringContaining("TypeScript runner keeps the group"),
        expect.objectContaining({ type: "discovery-picker-host.boot_refused", stage: "host" }),
      ],
    ]);
    expect(JSON.stringify(errors)).not.toContain("s3cret");
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    if (native.state !== "native") throw new Error("expected native");
    const stopping = native.host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("keeps category and search native when only the picker dispatcher is refused at boot", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { createServer } = await import("node:net");
    const servers: import("node:net").Server[] = [];
    const { startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      // The picker group is not mounted, so its dispatcher refuses.
      projectionGroups: [categoryGroup(), projectionGroup(DISCOVERY_SEARCH_PROJECTION_BINDING)],
      urls: { ...urls, collections },
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      search: { aliases: true },
      picker: true,
      launch: { spawnProcess, socketRoot: root, buildFile: await buildFile(root), readyTimeoutMs: 5_000 },
    });
    await waitFor(() => children.length === 1, 5_000);
    for (const name of ["DISCOVERY_CATEGORY_SOCKET", "DISCOVERY_SEARCH_SOCKET", "DISCOVERY_PICKER_SOCKET"]) {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(children[0]!.env[name], resolve));
      servers.push(server);
    }
    const native = await starting;
    expect(native).toMatchObject({ state: "native" });
    expect(native).toHaveProperty("searchDispatch");
    expect(native).not.toHaveProperty("pickerDispatch");
    expect(errors).toEqual([
      [
        expect.stringContaining("TypeScript runner keeps the group"),
        expect.objectContaining({ type: "discovery-picker-host.boot_refused", stage: "dispatcher" }),
      ],
    ]);
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    if (native.state !== "native") throw new Error("expected native");
    const stopping = native.host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("serves the allocation socket beside the picker: its binding, readiness on every socket and cleanup", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const host = await startDiscoveryCategoryHost({
      urls: { ...urls, collections, inventory },
      logger,
      spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
      picker: true,
      shared: ["allocation"],
    });
    const pickerSocket = host.socket.replace(/host\.sock$/u, "picker.sock");
    const allocationSocket = host.socket.replace(/host\.sock$/u, "group-0.sock");
    expect(host.shared.allocation?.socket).toBe(allocationSocket);
    expect(host.databases.inventory?.role).toBe("cs_production_inventory");
    expect(children[0]!.env).toMatchObject({
      DISCOVERY_CATEGORY_SOCKET: host.socket,
      DISCOVERY_PICKER_SOCKET: pickerSocket,
      NATIVE_HOST_ALLOCATION_SOCKET: allocationSocket,
      DISCOVERY_CATEGORY_INVENTORY_URL: inventory,
    });
    if (process.platform !== "win32") {
      const { createServer } = await import("node:net");
      const listen = async (path: string) => {
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(path, resolve));
        return server;
      };
      const servers = [await listen(host.socket), await listen(pickerSocket)];
      // Without the allocation socket the host is not ready.
      await expect(host.waitForSocket(300)).resolves.toBe(false);
      servers.push(await listen(allocationSocket));
      await expect(host.waitForSocket(1_000)).resolves.toBe(true);
      // An exited host's sockets are all removed before it restarts.
      children[0]!.exit(1);
      await waitFor(() => children.length === 2, 5_000);
      for (const path of [host.socket, pickerSocket, allocationSocket])
        await expect(promisify(stat)(path)).rejects.toMatchObject({ code: "ENOENT" });
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    }
    const stopping = host.stop();
    children.at(-1)!.exit(0);
    await expect(stopping).resolves.toBe(true);
    // A host without the allocation never reads an Inventory URL.
    const plain = fakeSpawn();
    const without = await startDiscoveryCategoryHost({
      urls: { ...urls, inventory },
      logger,
      spawnProcess: plain.spawnProcess,
      socketRoot: root,
      buildFile: await buildFile(root),
    });
    expect(without.shared).toEqual({});
    expect(without.databases).not.toHaveProperty("inventory");
    expect(Object.keys(plain.children[0]!.env).filter((name) => /ALLOCATION|INVENTORY/u.test(name))).toEqual([]);
    const stopped = without.stop();
    plain.children[0]!.exit(0);
    await expect(stopped).resolves.toBe(true);
  });

  it("serves the market group only with the worker's indexing decision, which its socket attests", async () => {
    const root = await socketRoot();
    const reads = Object.fromEntries(
      ["identity", "inventory", "checkout", "marketplace", "ordering"].map((context) => [
        context,
        url(`cs_production_${context}`, `chase_sets_production_${context}`),
      ]),
    );
    for (const indexing of [true, false]) {
      const { children, spawnProcess } = fakeSpawn();
      const host = await startDiscoveryCategoryHost({
        urls: { ...urls, ...reads },
        logger,
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        shared: ["market"],
        indexing,
      });
      expect(host.shared.market).toMatchObject({ setting: indexing ? "indexing=on" : "indexing=off" });
      expect(children[0]!.env).toMatchObject({
        NATIVE_HOST_MARKET_SOCKET: host.shared.market!.socket,
        NATIVE_HOST_MARKET_INDEXING: indexing ? "on" : "off",
      });
      const stopping = host.stop();
      children[0]!.exit(0);
      await expect(stopping).resolves.toBe(true);
    }
    // Without a decision the host is never started for the group.
    const { children, spawnProcess } = fakeSpawn();
    await expect(
      startDiscoveryCategoryHost({
        urls: { ...urls, ...reads },
        logger,
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        shared: ["market"],
      }),
    ).rejects.toThrow("refused");
    expect(children).toEqual([]);
  });

  it("keeps category native without a reaction when the worker gives no wake decision", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { createServer } = await import("node:net");
    const { startup } = await nativeStartup();
    const reads = Object.fromEntries(
      ["platform-operations", "ordering"].map((context) => {
        const token = context.replaceAll("-", "_");
        return [context, url(`cs_production_${token}`, `chase_sets_production_${token}`)];
      }),
    );
    // The host itself is never started for a reaction without the decision.
    await expect(
      startDiscoveryCategoryHost({
        urls: { ...urls, ...reads },
        logger,
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        shared: ["support-cancel"],
      }),
    ).rejects.toThrow("refused");
    expect(children).toEqual([]);
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [categoryGroup()],
      urls: { ...urls, ...reads },
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      shared: ["support-cancel"],
      launch: { spawnProcess, socketRoot: root, buildFile: await buildFile(root), readyTimeoutMs: 5_000 },
    });
    await waitFor(() => children.length === 1, 5_000);
    expect(Object.keys(children[0]!.env).filter((name) => /SUPPORT_CANCEL|ORDERING|OPERATIONS/u.test(name))).toEqual(
      [],
    );
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(children[0]!.env.DISCOVERY_CATEGORY_SOCKET, resolve));
    const native = await starting;
    if (native.state !== "native") throw new Error("expected native");
    expect(Object.keys(native.sharedDispatches)).toEqual([]);
    expect(errors).toEqual([
      [
        expect.stringContaining("TypeScript runner keeps the group"),
        expect.objectContaining({ type: "discovery-support-cancel-host.boot_refused", stage: "host" }),
      ],
    ]);
    await new Promise((resolve) => server.close(resolve));
    const stopping = native.host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  // Offer acceptance only where zero-tax orders are allowed, and added funds only once it is
  // known whether this worker holds them.
  it.each([
    ["offer-accept", {}, false],
    ["offer-accept", { zeroTaxOrders: false }, false],
    ["offer-accept", { zeroTaxOrders: true }, true],
    ["offer-batch-end", {}, false],
    ["offer-batch-end", { zeroTaxOrders: false }, false],
    ["offer-batch-end", { zeroTaxOrders: true }, true],
    ["funding-source", {}, false],
    ["funding-source", { prepaidBalance: false }, true],
    ["funding-source", { prepaidBalance: true }, true],
  ] as const)("hosts %s with the setting it works by: %o, %s", async (name, setting, hosted) => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { createServer } = await import("node:net");
    const { startup } = await nativeStartup();
    const reads = Object.fromEntries(
      [NATIVE_SHARED_GROUPS[name].sourceContextName, NATIVE_SHARED_GROUPS[name].targetContextName].map((context) => [
        context,
        url(`cs_production_${context}`, `chase_sets_production_${context}`),
      ]),
    );
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [categoryGroup()],
      urls: { ...urls, ...reads },
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      shared: [name],
      commitWakes: () => false,
      ...setting,
      launch: {
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        readyTimeoutMs: 5_000,
        sharedAttest: { attemptMs: 250, budgetMs: 1_000, leastMs: 50, retryMs: 10 },
      },
    });
    await waitFor(() => children.length === 1, 5_000);
    const own = children[0]!.env[sharedGroupSocketVariable(name)];
    expect(own !== undefined).toBe(hosted);
    const servers = [children[0]!.env.DISCOVERY_CATEGORY_SOCKET, ...(own ? [own] : [])].map((socket) => {
      const server = createServer((client) => client.on("error", () => {}).end());
      return { server, listening: new Promise<void>((resolve) => server.listen(socket, resolve)) };
    });
    await Promise.all(servers.map(({ listening }) => listening));
    const native = await starting;
    if (native.state !== "native") throw new Error("expected native");
    expect(Object.keys(native.sharedDispatches)).toEqual([]);
    // With its setting the host is given the group, and only this fixture's silent socket refuses it.
    expect(errors).toEqual([
      [
        expect.stringContaining("TypeScript runner keeps the group"),
        expect.objectContaining({
          type: `discovery-${name}-host.boot_refused`,
          stage: hosted ? "dispatcher" : "host",
        }),
      ],
    ]);
    for (const { server } of servers) await new Promise((resolve) => server.close(resolve));
    const stopping = native.host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("gives the host the Stripe account with a group that asks Stripe, and never without one", () => {
    const secretKey = "sk_test_fixture";
    const environment = (name: NativeSharedGroupName, contexts: string[], stripe?: { secretKey: string }) => {
      const own = Object.fromEntries(
        contexts.map((context) => [context, url(`cs_production_${context}`, `chase_sets_production_${context}`)]),
      );
      return categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets({ ...urls, ...own }, false, [name]),
        {},
        undefined,
        undefined,
        undefined,
        { [name]: "/tmp/x/group-0.sock" },
        undefined,
        () => false,
        [],
        stripe,
      );
    };
    expect(environment("dispute-submit", ["payments"], { secretKey }).NATIVE_STRIPE_SECRET_KEY).toBe(secretKey);
    for (const missing of [undefined, { secretKey: "" }])
      expect(() => environment("dispute-submit", ["payments"], missing)).toThrow("refused");
    expect(Object.keys(environment("payment-email", ["payments"], { secretKey }))).not.toContain(
      "NATIVE_STRIPE_SECRET_KEY",
    );
    // The host's own list of the groups that ask Stripe.
    const registry = readFileSync(new URL("../native/src/projections/shared.rs", import.meta.url), "utf8");
    const paid = /pub const PAID: &\[&str\] = &\[([^\]]*)\];/u.exec(registry)?.[1];
    expect([...paid!.matchAll(/"([^"]+)"/gu)].map((match) => match[1])).toEqual(
      (Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[]).filter(sharedGroupAsksStripe),
    );
  });

  it.each([undefined, "http://stripe.example.test", "https://stripe.example.test"])(
    "hosts the group that sends dispute evidence only beside an account the host takes: %s",
    async (apiBaseUrl) => {
      if (process.platform === "win32") return;
      const taken = apiBaseUrl === "https://stripe.example.test";
      const root = await socketRoot();
      const { children, spawnProcess } = fakeSpawn();
      const errors: unknown[][] = [];
      const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
      const { createServer } = await import("node:net");
      const { startup } = await nativeStartup();
      const starting = startDiscoveryCategoryNative({
        startup,
        projectionGroups: [categoryGroup()],
        urls: { ...urls, payments: url("cs_production_payments", "chase_sets_production_payments") },
        control: { query: async () => ({ rows: [] }) } as never,
        logger: recording,
        shared: ["dispute-submit"],
        commitWakes: () => false,
        ...(apiBaseUrl ? { stripe: { secretKey: "sk_test_fixture", apiBaseUrl } } : {}),
        launch: {
          spawnProcess,
          socketRoot: root,
          buildFile: await buildFile(root),
          readyTimeoutMs: 5_000,
          sharedAttest: { attemptMs: 250, budgetMs: 1_000, leastMs: 50, retryMs: 10 },
        },
      });
      await waitFor(() => children.length === 1, 5_000);
      const { env } = children[0]!;
      const disputes = env.NATIVE_HOST_DISPUTE_SUBMIT_SOCKET;
      expect(disputes !== undefined).toBe(taken);
      expect(env.NATIVE_STRIPE_SECRET_KEY).toBe(taken ? "sk_test_fixture" : undefined);
      const servers = [env.DISCOVERY_CATEGORY_SOCKET, ...(disputes ? [disputes] : [])].map((socket) => {
        const server = createServer((client) => client.on("error", () => {}).end());
        return { server, listening: new Promise<void>((resolve) => server.listen(socket, resolve)) };
      });
      await Promise.all(servers.map(({ listening }) => listening));
      const native = await starting;
      if (native.state !== "native") throw new Error("expected native");
      expect(Object.keys(native.sharedDispatches)).toEqual([]);
      // With an account the host is given the group, and only this fixture's silent socket refuses it.
      expect(errors).toEqual([
        [
          expect.stringContaining("TypeScript runner keeps the group"),
          expect.objectContaining({
            type: "discovery-dispute-submit-host.boot_refused",
            stage: taken ? "dispatcher" : "host",
          }),
        ],
      ]);
      for (const { server } of servers) await new Promise((resolve) => server.close(resolve));
      const stopping = native.host.stop();
      children[0]!.exit(0);
      await expect(stopping).resolves.toBe(true);
    },
  );

  it("keeps category native without the market group when the worker gives no indexing decision", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { createServer } = await import("node:net");
    const { startup } = await nativeStartup();
    const reads = Object.fromEntries(
      ["identity", "inventory", "checkout", "marketplace", "ordering"].map((context) => [
        context,
        url(`cs_production_${context}`, `chase_sets_production_${context}`),
      ]),
    );
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [categoryGroup()],
      urls: { ...urls, ...reads },
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      shared: ["market"],
      launch: { spawnProcess, socketRoot: root, buildFile: await buildFile(root), readyTimeoutMs: 5_000 },
    });
    await waitFor(() => children.length === 1, 5_000);
    expect(Object.keys(children[0]!.env).filter((name) => /MARKET|IDENTITY|ORDERING/u.test(name))).toEqual([]);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(children[0]!.env.DISCOVERY_CATEGORY_SOCKET, resolve));
    const native = await starting;
    if (native.state !== "native") throw new Error("expected native");
    expect(Object.keys(native.sharedDispatches)).toEqual([]);
    expect(errors).toEqual([
      [
        expect.stringContaining("TypeScript runner keeps the group"),
        expect.objectContaining({ type: "discovery-market-host.boot_refused", stage: "host" }),
      ],
    ]);
    await new Promise((resolve) => server.close(resolve));
    const stopping = native.host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("keeps category and the picker native without the allocation when only its Inventory binding is refused", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
    const { createServer } = await import("node:net");
    const servers: import("node:net").Server[] = [];
    const { startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [
        categoryGroup(),
        projectionGroup(DISCOVERY_PICKER_PROJECTION_BINDING),
        projectionGroup(ALLOCATION_BINDING),
      ],
      // Inventory shares the Collections role, which the host would refuse.
      urls: { ...urls, collections, inventory: collections },
      control: { query: async () => ({ rows: [] }) } as never,
      logger: recording,
      picker: true,
      shared: ["allocation"],
      launch: { spawnProcess, socketRoot: root, buildFile: await buildFile(root), readyTimeoutMs: 5_000 },
    });
    await waitFor(() => children.length === 1, 5_000);
    expect(Object.keys(children[0]!.env).filter((name) => /ALLOCATION|INVENTORY/u.test(name))).toEqual([]);
    for (const name of ["DISCOVERY_CATEGORY_SOCKET", "DISCOVERY_PICKER_SOCKET"]) {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(children[0]!.env[name], resolve));
      servers.push(server);
    }
    const native = await starting;
    expect(native).toMatchObject({ state: "native", sharedDispatches: {} });
    expect(native).toHaveProperty("pickerDispatch");
    if (native.state === "native") expect(Object.keys(native.sharedDispatches)).toEqual([]);
    expect(errors).toEqual([
      [
        expect.stringContaining("TypeScript runner keeps the group"),
        expect.objectContaining({ type: "discovery-allocation-host.boot_refused", stage: "host" }),
      ],
    ]);
    expect(JSON.stringify(errors)).not.toContain("s3cret");
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    if (native.state !== "native") throw new Error("expected native");
    const stopping = native.host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  // The line the allocation socket attests for these bindings, or another build's.
  const allocationLine = (hostBuild = build) =>
    categoryHostFingerprint({
      build: hostBuild,
      binding: ALLOCATION_BINDING,
      databases: {
        inventory: categoryHostTarget(inventory).database,
        discovery: categoryHostTarget(urls.discovery).database,
        control: categoryHostTarget(urls.control).database,
      },
    });

  for (const [attests, native, silent, reason, standsAlone] of [
    ["the same replay contract", true, 0, undefined, false],
    // A worker that missed the first answer asks again.
    ["the same replay contract when asked again", true, 1, undefined, false],
    ["another contract", false, 0, "contract", false],
    ["nothing before its deadline", false, Infinity, "unanswered", false],
    // A group without TypeScript handlers is asked again with its passes, but not one of another contract.
    ["another contract, with nothing else to run it", false, 0, "contract", true],
    ["nothing before its deadline, with nothing else to run it", true, Infinity, "unanswered", true],
  ] as const)
    it(`dispatches the allocation group natively beside category only when its socket attests ${attests}`, async () => {
      if (process.platform === "win32") return;
      const root = await socketRoot();
      const { children, spawnProcess } = fakeSpawn();
      const errors: unknown[][] = [];
      const recording = { ...logger, error: (...args: unknown[]) => void errors.push(args) };
      const { createServer } = await import("node:net");
      const servers: import("node:net").Server[] = [];
      const { startup } = await nativeStartup();
      const starting = startDiscoveryCategoryNative({
        startup,
        projectionGroups: [categoryGroup(), projectionGroup(ALLOCATION_BINDING, standsAlone)],
        urls: { ...urls, inventory },
        control: { query: async () => ({ rows: [] }) } as never,
        logger: recording,
        shared: ["allocation"],
        launch: {
          spawnProcess,
          socketRoot: root,
          buildFile: await buildFile(root),
          readyTimeoutMs: 5_000,
          // Long enough that a slow runner's answer is never asked for twice.
          sharedAttest:
            silent === Infinity
              ? { attemptMs: 250, budgetMs: 1_000, leastMs: 50, retryMs: 10 }
              : { attemptMs: 1_500, budgetMs: 30_000, leastMs: 50, retryMs: 10 },
        },
      });
      await waitFor(() => children.length === 1, 5_000);
      const line = reason === "contract" ? allocationLine("src-" + "b".repeat(40)) : allocationLine();
      let asked = 0;
      const held: import("node:net").Socket[] = [];
      for (const [name, reply] of [
        ["DISCOVERY_CATEGORY_SOCKET", undefined],
        ["NATIVE_HOST_ALLOCATION_SOCKET", line],
      ] as const) {
        // The allocation socket answers its fingerprint request; the category socket is only listened on.
        const server = createServer({ allowHalfOpen: true }, (socket) => {
          socket.on("data", () => {});
          socket.on("error", () => {});
          // An unanswered request stays open until the worker's own attempt ends.
          if (reply !== undefined && ++asked <= silent) return void held.push(socket);
          socket.once("end", () => socket.end(reply ?? ""));
        });
        await new Promise<void>((resolve) => server.listen(children[0]!.env[name], resolve));
        servers.push(server);
      }
      const started = await starting;
      if (started.state !== "native") throw new Error("expected native");
      if (silent === Infinity) expect(asked).toBeGreaterThan(1);
      else expect(asked).toBe(silent + 1);
      expect(started).not.toHaveProperty("pickerDispatch");
      if (native)
        expect(started.sharedDispatches.allocation?.group.projectionName).toBe(ALLOCATION_BINDING.projectionName);
      else expect(started.sharedDispatches).toEqual({});
      // Only one that nothing else runs is asked for again, and the schedule takes it only then.
      expect(Object.keys(started.unattested)).toEqual(silent === Infinity && standsAlone ? ["allocation"] : []);
      if (reason === undefined) expect(errors).toEqual([]);
      else {
        // Another contract keeps the group on its TypeScript runner, if it has one; category stays native.
        expect(errors).toEqual([
          [
            expect.stringContaining(
              standsAlone ? "no other runner has the group, and it stands still" : "TypeScript runner keeps the group",
            ),
            expect.objectContaining({ type: "discovery-allocation-host.boot_refused", stage: "dispatcher", reason }),
          ],
        ]);
      }
      for (const socket of held) socket.destroy();
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
      const stopping = started.host.stop();
      children[0]!.exit(0);
      await expect(stopping).resolves.toBe(true);
    });

  for (const [attests, reason] of [
    ["this worker's build and pools", undefined],
    ["another build", "contract"],
    ["nothing before its deadline", "unanswered"],
  ] as const)
    it(`rests groups on the idle check only when its socket attests ${attests}`, async () => {
      if (process.platform === "win32") return;
      const root = await socketRoot();
      const { children, spawnProcess } = fakeSpawn();
      const logged: unknown[][] = [];
      const record = (...args: unknown[]) => void logged.push(args);
      const { createServer } = await import("node:net");
      const servers: import("node:net").Server[] = [];
      const held: import("node:net").Socket[] = [];
      const { startup } = await nativeStartup();
      const starting = startDiscoveryCategoryNative({
        startup,
        projectionGroups: [categoryGroup()],
        urls,
        control: { query: async () => ({ rows: [] }) } as never,
        logger: { info: () => {}, warn: record, error: record },
        idle: pooledUrls,
        launch: {
          spawnProcess,
          socketRoot: root,
          buildFile: await buildFile(root),
          environment: { DEPLOYMENT_ENVIRONMENT: "production" },
          readyTimeoutMs: 5_000,
          sharedAttest:
            reason === "unanswered"
              ? { attemptMs: 250, budgetMs: 1_000, leastMs: 50, retryMs: 10 }
              : { attemptMs: 1_500, budgetMs: 30_000, leastMs: 50, retryMs: 10 },
        },
      });
      await waitFor(() => children.length === 1, 5_000);
      const targets = categoryHostTargets(urls);
      const line = idleHostFingerprint({
        build: reason === "contract" ? "src-" + "b".repeat(40) : build,
        pools: {
          catalog: { server: POOLER, pool: "catalog-runtime" },
          discovery: { server: POOLER, pool: "discovery-runtime" },
        },
        databases: {
          catalog: targets.catalog.database,
          discovery: targets.discovery.database,
          control: targets.control.database,
        },
      });
      for (const name of ["DISCOVERY_CATEGORY_SOCKET", "DISCOVERY_IDLE_SOCKET"]) {
        const server = createServer({ allowHalfOpen: true }, (socket) => {
          let request = "";
          socket.on("data", (chunk) => void (request += chunk));
          socket.on("error", () => {});
          if (reason === "unanswered") return void held.push(socket);
          socket.once("end", () => socket.end(request === "fingerprint\n" ? line : "head catalog 7\nend\n"));
        });
        await new Promise<void>((resolve) => server.listen(children[0]!.env[name], resolve));
        servers.push(server);
      }
      const started = await starting;
      if (started.state !== "native") throw new Error("expected native");
      if (reason === undefined) {
        expect(await started.idleCheck!.unchanged({ lines: ["head catalog 7"], forMs: 1 })).toBe(true);
        expect(await started.idleCheck!.unchanged({ lines: ["head catalog 6"], forMs: 1 })).toBe(false);
        expect(logged).toEqual([]);
        await started.idleCheck!.stop();
      } else {
        expect(started).not.toHaveProperty("idleCheck");
        expect(logged).toEqual([
          [expect.any(String), expect.objectContaining({ type: "native-idle-check.boot_refused", reason })],
        ]);
      }
      for (const socket of held) socket.destroy();
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
      const stopping = started.host.stop();
      children[0]!.exit(0);
      await expect(stopping).resolves.toBe(true);
    });

  for (const [attests, reason] of [
    ["this worker's own bindings", undefined],
    ["another worker's", "contract"],
    ["nothing before its deadline", "unanswered"],
  ] as const)
    it(`leaves the host its groups only when its schedule attests ${attests}`, async () => {
      if (process.platform === "win32") return;
      const root = await socketRoot();
      const { children, spawnProcess } = fakeSpawn();
      const logged: unknown[][] = [];
      const record = (...args: unknown[]) => void logged.push(args);
      const { createServer } = await import("node:net");
      const servers: import("node:net").Server[] = [];
      const held: import("node:net").Socket[] = [];
      const { calls, startup } = await nativeStartup();
      const starting = startDiscoveryCategoryNative({
        startup,
        projectionGroups: [categoryGroup()],
        urls,
        control: { query: async () => ({ rows: [] }) } as never,
        logger: { info: () => {}, warn: record, error: record },
        idle: pooledUrls,
        schedule: { ownerId: "worker-a", controlUrl: pooledControl, pollIntervalMs: 250, turns: "one" },
        launch: {
          spawnProcess,
          socketRoot: root,
          buildFile: await buildFile(root),
          environment: { DEPLOYMENT_ENVIRONMENT: "production" },
          readyTimeoutMs: 5_000,
          sharedAttest:
            reason === "unanswered"
              ? { attemptMs: 250, budgetMs: 1_000, leastMs: 50, retryMs: 10 }
              : { attemptMs: 1_500, budgetMs: 30_000, leastMs: 50, retryMs: 10 },
        },
      });
      const targets = categoryHostTargets(urls);
      const pools = {
        catalog: { server: POOLER, pool: "catalog-runtime" },
        discovery: { server: POOLER, pool: "discovery-runtime" },
      };
      const databases = {
        catalog: targets.catalog.database,
        discovery: targets.discovery.database,
        control: targets.control.database,
      };
      const line = scheduleHostFingerprint({
        build,
        ownerId: reason === "contract" ? "worker-b" : "worker-a",
        apart: [],
        deliveries: [],
        pools,
        control: { server: POOLER, pool: "control-runtime" },
        databases,
      });
      const serve = async (child: FakeChild) => {
        const names = ["DISCOVERY_CATEGORY_SOCKET", "DISCOVERY_IDLE_SOCKET", "DISCOVERY_SCHEDULE_SOCKET"];
        for (const name of names.filter((name) => child.env[name])) {
          const server = createServer({ allowHalfOpen: true }, (socket) => {
            socket.on("data", () => {});
            socket.on("error", () => {});
            const schedule = name === "DISCOVERY_SCHEDULE_SOCKET";
            if (schedule && reason === "unanswered") return void held.push(socket);
            socket.once("end", () => socket.end(schedule ? line : idleHostFingerprint({ build, pools, databases })));
          });
          await new Promise<void>((resolve) => server.listen(child.env[name], resolve));
          servers.push(server);
        }
      };
      await waitFor(() => children.length === 1, 5_000);
      await serve(children[0]!);
      if (reason !== undefined) {
        // It would admit its passes itself, so it ends before another takes its place, and no
        // other worker's host gets a pass in between.
        await waitFor(() => children[0]!.signals.length > 0, 10_000);
        expect(children).toHaveLength(1);
        children[0]!.exit(0);
        await waitFor(() => children.length === 2, 5_000);
        expect(calls).toEqual(["acquire"]);
        await serve(children[1]!);
      }
      const started = await starting;
      if (started.state !== "native") throw new Error("expected native");
      // The idle check is kept either way.
      expect(started).toHaveProperty("idleCheck");
      await started.idleCheck!.stop();
      if (reason === undefined) {
        expect(started.schedule).toBeDefined();
        expect(started.schedule!.unverified()).toBeUndefined();
        expect(children).toHaveLength(1);
        expect(logged).toEqual([]);
      } else {
        expect(started).not.toHaveProperty("schedule");
        expect(Object.keys(children[1]!.env).filter((name) => /SCHEDULE|CONTROL_POOLED/u.test(name))).toEqual([]);
        expect(logged).toEqual([
          [expect.any(String), expect.objectContaining({ type: "native-schedule.boot_refused", reason })],
        ]);
      }
      expect(calls).toEqual(["acquire", "release 1"]);
      for (const socket of held) socket.destroy();
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
      const stopping = started.host.stop();
      children.at(-1)!.exit(0);
      await expect(stopping).resolves.toBe(true);
    }, 20_000);

  it("fails a development stack's boot when its own host refuses the schedule", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const { createServer } = await import("node:net");
    const { startup } = await nativeStartup();
    const local = {
      binary: join(root, "discovery-projections"),
      ca: join(root, "ca.crt"),
      deploymentEnvironment: "dev",
    } as const;
    const localUrl = (name: string) =>
      `postgresql://cs_dev_${name}:s3cret-value@127.0.0.1:5433/chase_sets_dev_${name}?sslmode=verify-full`;
    const localUrls = { catalog: localUrl("catalog"), discovery: localUrl("discovery"), control: localUrl("control") };
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [categoryGroup()],
      urls: localUrls,
      control: { query: async () => ({ rows: [] }) } as never,
      logger,
      idle: localUrls,
      schedule: { ownerId: "worker-a", controlUrl: localUrls.control, pollIntervalMs: 250, turns: "one" },
      local,
      launch: {
        spawnProcess,
        socketRoot: root,
        environment: {},
        platform: "linux",
        readyTimeoutMs: 5_000,
        sharedAttest: { attemptMs: 1_500, budgetMs: 30_000, leastMs: 50, retryMs: 10 },
      },
    });
    const refused = expect(starting).rejects.toThrow("native Discovery host refused at boot (schedule)");
    await waitFor(() => children.length === 1, 5_000);
    const servers: import("node:net").Server[] = [];
    for (const name of ["DISCOVERY_CATEGORY_SOCKET", "DISCOVERY_IDLE_SOCKET", "DISCOVERY_SCHEDULE_SOCKET"]) {
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        socket.on("data", () => {});
        socket.on("error", () => {});
        socket.once("end", () => socket.end("fingerprint v1 build=other\n"));
      });
      await new Promise<void>((resolve) => server.listen(children[0]!.env[name], resolve));
      servers.push(server);
    }
    await waitFor(() => children[0]!.signals.length > 0, 10_000);
    children[0]!.exit(0);
    await refused;
    expect(children).toHaveLength(1);
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
  }, 20_000);

  it("polls the host's groups itself when the schedule's control plane is refused, and keeps the idle check", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const { createServer } = await import("node:net");
    const { startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [categoryGroup()],
      urls,
      control: { query: async () => ({ rows: [] }) } as never,
      logger: { ...logger, error: (...args: unknown[]) => void errors.push(args) },
      idle: pooledUrls,
      // Direct, which a deployed worker never publishes through.
      schedule: { ownerId: "worker-a", controlUrl: urls.control, pollIntervalMs: 250, turns: "one" },
      launch: {
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        environment: { DEPLOYMENT_ENVIRONMENT: "production" },
        readyTimeoutMs: 5_000,
        sharedAttest: { attemptMs: 250, budgetMs: 1_000, leastMs: 50, retryMs: 10 },
      },
    });
    await waitFor(() => children.length === 1, 5_000);
    expect(Object.keys(children[0]!.env).filter((name) => /SCHEDULE|CONTROL_POOLED/u.test(name))).toEqual([]);
    expect(children[0]!.env).toHaveProperty("DISCOVERY_IDLE_SOCKET");
    const servers: import("node:net").Server[] = [];
    for (const name of ["DISCOVERY_CATEGORY_SOCKET", "DISCOVERY_IDLE_SOCKET"]) {
      // Listened on only: the idle check stays unanswered.
      const server = createServer(
        (socket) =>
          void socket
            .on("error", () => {})
            .resume()
            .end(),
      );
      await new Promise<void>((resolve) => server.listen(children[0]!.env[name], resolve));
      servers.push(server);
    }
    const started = await starting;
    if (started.state !== "native") throw new Error("expected native");
    expect(started).not.toHaveProperty("schedule");
    expect(errors[0]).toEqual([expect.any(String), { type: "native-schedule.boot_refused", reason: "binding" }]);
    expect(JSON.stringify(errors)).not.toContain("s3cret");
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    const stopping = started.host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("starts the host without the idle check when a pooled URL is refused, never echoing it", async () => {
    if (process.platform === "win32") return;
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const errors: unknown[][] = [];
    const { createServer } = await import("node:net");
    const { startup } = await nativeStartup();
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [categoryGroup()],
      urls,
      control: { query: async () => ({ rows: [] }) } as never,
      logger: { ...logger, error: (...args: unknown[]) => void errors.push(args) },
      // Direct, which a deployed worker never reads through.
      idle: urls,
      launch: {
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
        environment: { DEPLOYMENT_ENVIRONMENT: "production" },
        readyTimeoutMs: 5_000,
      },
    });
    await waitFor(() => children.length === 1, 5_000);
    expect(Object.keys(children[0]!.env).filter((name) => /IDLE|POOLED/u.test(name))).toEqual([]);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(children[0]!.env.DISCOVERY_CATEGORY_SOCKET, resolve));
    const started = await starting;
    expect(started).toMatchObject({ state: "native" });
    expect(started).not.toHaveProperty("idleCheck");
    expect(errors).toEqual([[expect.any(String), { type: "native-idle-check.boot_refused", reason: "binding" }]]);
    await new Promise((resolve) => server.close(resolve));
    if (started.state !== "native") throw new Error("expected native");
    const stopping = started.host.stop();
    children[0]!.exit(0);
    await expect(stopping).resolves.toBe(true);
  });

  it("refuses to start without a deployed build or with unusable bindings", async () => {
    const root = await socketRoot();
    const { children, spawnProcess } = fakeSpawn();
    const file = join(root, "build");
    await import("node:fs/promises").then(({ writeFile }) => writeFile(file, "unversioned\n"));
    await expect(
      startDiscoveryCategoryHost({ urls, logger, spawnProcess, socketRoot: root, buildFile: file }),
    ).rejects.toThrow("refused");
    await expect(
      startDiscoveryCategoryHost({
        urls: { ...urls, catalog: undefined },
        logger,
        spawnProcess,
        socketRoot: root,
        buildFile: await buildFile(root),
      }),
    ).rejects.toThrow("refused");
    expect(children).toHaveLength(0);
  });
});

/** A live group that satisfies the dispatcher's binding check, built from the binding itself. */
function categoryGroup() {
  return projectionGroup(DISCOVERY_CATEGORY_PROJECTION_BINDING);
}

/** The runners a context's worker graph declares for one of its groups. */
function workerGraphRunners(targetContextName: string, projectionName: string) {
  const graph = JSON.parse(
    readFileSync(
      new URL(`../../../bounded-contexts/${targetContextName}/tests/worker-graph.contract.json`, import.meta.url),
      "utf8",
    ),
  ) as { runners: Array<Record<string, unknown> & { eventTypes: string[]; streamPrefixes: string[] | string }> };
  return graph.runners.filter((r) => r.projectionName === projectionName && r.targetContextName === targetContextName);
}

/** A registered group's members, as its context's worker graph declares them, in run order. */
function multiSourceMembers(name: NativeSharedGroupName): ProjectionBinding[] {
  const { targetContextName, projectionName } = NATIVE_SHARED_GROUPS[name];
  return workerGraphRunners(targetContextName, projectionName)
    .sort(
      (a, b) =>
        (a.order as number) - (b.order as number) ||
        (a.sourceContextName as string).localeCompare(b.sourceContextName as string),
    )
    .map((runner) => ({
      targetContextName,
      projectionName,
      projectionRevision: 1,
      subscriptionName: runner.subscriptionName as string,
      sourceContextName: runner.sourceContextName as string,
      subscriptionVersion: runner.subscriptionVersion as number,
      checkpointKey: runner.checkpointKey as string,
      order: runner.order as number,
      ...(runner.projectionCascadeChunkSize === "<undefined>"
        ? {}
        : { cascadeBudget: runner.projectionCascadeChunkSize as number }),
      eventTypes: runner.eventTypes,
      ...unhandledIn(runner),
      ...(Array.isArray(runner.streamPrefixes) ? { streamPrefixes: runner.streamPrefixes } : {}),
    }));
}

/** The events a worker graph's subscription reads without a handler, as its binding names them. */
function unhandledIn(runner: Readonly<{ eventTypes: readonly string[]; handlers?: unknown }>) {
  const handled = Object.keys((runner.handlers ?? {}) as object);
  const unhandledEventTypes = runner.eventTypes.filter((type) => !handled.includes(type));
  return unhandledEventTypes.length ? { unhandledEventTypes } : {};
}

function projectionGroup(b: typeof DISCOVERY_CATEGORY_PROJECTION_BINDING, nativeHost = false) {
  const subscription = {
    handlerKind: b.handlerKind ?? "projection",
    targetContextName: b.targetContextName,
    projectionName: b.projectionName,
    subscriptionName: b.subscriptionName,
    sourceContextName: b.sourceContextName,
    subscriptionVersion: b.subscriptionVersion,
    checkpointKey: b.checkpointKey,
    order: b.order,
    eventTypes: [...b.eventTypes],
    ...(b.cascadeBudget === undefined || b.cascadesNatively ? {} : { projectionCascadeChunkSize: b.cascadeBudget }),
    ...(b.streamPrefixes === undefined ? {} : { streamPrefixes: [...b.streamPrefixes] }),
    ...(b.inlineApply === undefined ? {} : { inlineApply: b.inlineApply }),
    handlers: nativeHost
      ? {}
      : Object.fromEntries(
          b.eventTypes.filter((type) => !b.unhandledEventTypes?.includes(type)).map((type) => [type, async () => {}]),
        ),
    ...(nativeHost ? { nativeHost } : {}),
  };
  return {
    targetContextName: b.targetContextName,
    projectionName: b.projectionName,
    projectionRevision: b.projectionRevision,
    sourceContextNames: [b.sourceContextName],
    subscriptionRunners: [subscription],
    ...(b.handlerKind === undefined ? {} : { handlerKind: b.handlerKind }),
    targetPool: { query: async () => ({ rows: [] }), connect: async () => ({}) },
  } as never;
}

async function buildFile(root: string) {
  const file = join(root, "build");
  await import("node:fs/promises").then(({ writeFile }) => writeFile(file, build + "\n"));
  return file;
}

async function waitFor(condition: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("platform-worker category host wiring", () => {
  const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  /** What the settings give the host. */
  const parts = readFileSync(new URL("../src/native-host-parts.ts", import.meta.url), "utf8").replace(/\s+/gu, "");
  const source = ts.createSourceFile("main.ts", mainSource, ts.ScriptTarget.ES2022, true);
  const calls = new Map<string, ts.CallExpression[]>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      calls.set(node.expression.text, [...(calls.get(node.expression.text) ?? []), node]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const passesDispatches = (call: ts.CallExpression, name: string) =>
    call.arguments.some(
      (argument) =>
        ts.isObjectLiteralExpression(argument) &&
        argument.properties.some(
          (property) =>
            ts.isPropertyAssignment(property) &&
            property.name.getText(source) === "dispatches" &&
            property.initializer.getText(source) === name,
        ),
    );
  const flat = mainSource.replace(/\s+/gu, " ");

  it("hands every native dispatcher to polling, operations and wakes", () => {
    expect(mainSource.replace(/\s+/gu, "")).toContain(
      "constnativeDispatches=[discoveryCategoryDispatch,discoverySearchDispatch,discoveryPickerDispatch,...sharedGroupDispatches.map((shared)=>shared.dispatch),].filter(",
    );
    for (const name of ["collectWorkerRunners", "collectProjectionOperationRunners"]) {
      expect(calls.get(name)?.length, name).toBe(1);
      expect(passesDispatches(calls.get(name)![0]!, "nativeDispatches"), name).toBe(true);
    }
    // Wakes get each dispatcher unless its group is wake-disabled.
    const wakes = calls.get("createProjectionWakeSchedulerRunners");
    expect(wakes).toHaveLength(1);
    expect(passesDispatches(wakes![0]!, "nativeWakeDispatches")).toBe(true);
    // Selected by name, never identity, so a cloned group list still refuses.
    // Compared without whitespace, so formatting alone never breaks it.
    expect(mainSource.replace(/\s+/gu, "")).toContain(
      "constnativeWakeDispatches=nativeDispatches.filter((dispatch)=>projectionWakeSchedulerProjectionGroups.some((group)=>group.targetContextName===dispatch.binding.targetContextName&&group.projectionName===dispatch.binding.projectionName",
    );
    // Every dispatcher has its own pump: dropping its polling runner leaves it nothing else.
    const pumps = calls.get("startNativePump") ?? [];
    const pumped = pumps.map((call) => {
      const options = call.arguments[1] as ts.ObjectLiteralExpression;
      const dispatch = options.properties.find(
        (property) =>
          (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
          property.name.getText(source) === "dispatch",
      )!;
      return ts.isPropertyAssignment(dispatch)
        ? dispatch.initializer.getText(source)
        : (dispatch as ts.ShorthandPropertyAssignment).name.getText(source);
    });
    // Each shared group's own dispatcher, one pump per group.
    expect(pumped.sort()).toEqual([
      "discoveryCategoryDispatch",
      "discoveryPickerDispatch",
      "discoverySearchDispatch",
      "dispatch",
    ]);
    expect(mainSource.replace(/\s+/gu, "")).toContain(
      "constsharedGroupPumps=sharedGroupDispatches.map(({name,dispatch,host})=>({name,host,pump:startNativePump(name,{dispatch,",
    );
    // A group the host has not attested is not in its schedule before it has.
    expect(mainSource.replace(/\s+/gu, "")).toContain("discoveryCategory.unattested[name]:undefined,),}));");

    // The host schedules every one of them, or this worker polls every one.
    expect(calls.get("startProjectionDispatchPump")).toHaveLength(1);
    expect(flat).toContain(
      "nativeSchedule ? nativeSchedule.pump(name, { ...options, ...(attest ? { attest } : {}) }) : startProjectionDispatchPump(options);",
    );
    expect(pumps.map((call) => call.arguments[0]!.getText(source)).sort()).toEqual([
      '"category"',
      '"picker"',
      '"search"',
      "name",
    ]);
    // It starts once every group is named to it.
    expect(flat.indexOf("nativeSchedule?.start();")).toBeGreaterThan(flat.lastIndexOf("startNativePump("));
  });

  it("logs why a pass was not confirmed", () => {
    const source = mainSource.replace(/\s+/gu, "");
    expect(source.match(/onFailure:\(failure\)=>\{/gu)).toHaveLength(4);
    expect(source.match(/\.pass_unconfirmed["`],\.\.\.failure,?\}\)/gu)).toHaveLength(4);
  });

  it("publishes the passes and blocked streams of TypeScript and native groups for their alerts", () => {
    const source = mainSource.replace(/\s+/gu, "");
    expect(source).toContain("recordProjectionPass=trackProjectionPasses(runtime.projectionGroups);");
    expect(source).toContain("constobserver=observeProjectionPasses(createWorkerObserver(");
    // Both kinds of loop take it: the worker's own and the host's schedule of its jobs.
    expect(source.match(/observer,onError,/gu)).toHaveLength(2);
    expect(source).toContain("=>recordProjectionPass(runnerName,step,positions)");
    expect(source).toContain("onServed=()=>voidconfirmedNativeGroups.add(runnerName);");
    expect(source).toContain("onStatus:recordProjectionStatus,");
    // Each of the four pumps takes onPass and onStatus from here.
    expect(source.match(/\.\.\.dispatchRecovery\(/gu)).toHaveLength(4);
  });

  it("stops every dispatcher after the runner loops and before the host", () => {
    const drain = mainSource.slice(mainSource.indexOf("onDrainStart:"), mainSource.indexOf("onShutdown:"));
    const loops = drain.indexOf("stopRunnerLoops(");
    const host = drain.indexOf("discoveryCategoryHost.stop()");
    expect(loops).toBeGreaterThan(0);
    for (const pump of ["discoveryCategoryPump.stop()", "discoverySearchPump.stop()", "discoveryPickerPump.stop()"]) {
      expect(drain.indexOf(pump), pump).toBeGreaterThan(loops);
      expect(host, pump).toBeGreaterThan(drain.indexOf(pump));
    }
  });

  it("selects the search host only beside a native category host, with the TypeScript alias setting", () => {
    expect(loadDiscoverySearchHostMode(undefined, "off")).toBe("off");
    expect(loadDiscoverySearchHostMode(" native ", "native")).toBe("native");
    expect(() => loadDiscoverySearchHostMode("native", "off")).toThrow(
      "requires WORKER_DISCOVERY_CATEGORY_HOST=native",
    );
    expect(() => loadDiscoverySearchHostMode("on", "native")).toThrow("must be off or native");
    expect(parts).toContain(
      '...(config.discoverySearchHost==="native"?{search:{aliases:aliasSearchContributionEnabled()}}:{}),',
    );
  });

  it("selects the picker host only beside a native category host", () => {
    expect(loadDiscoveryPickerHostMode(undefined, "native")).toBe("off");
    expect(loadDiscoveryPickerHostMode(" native ", "native")).toBe("native");
    expect(() => loadDiscoveryPickerHostMode("native", "off")).toThrow(
      "requires WORKER_DISCOVERY_CATEGORY_HOST=native",
    );
    expect(() => loadDiscoveryPickerHostMode("on", "native")).toThrow("must be off or native");
    expect(parts).toContain('...(config.discoveryPickerHost==="native"?{picker:true}:{}),');
    // Each hosted group's recovery and retry events name its own host.
    expect(mainSource.replace(/\s+/gu, "")).toContain(
      'if(dispatch===discoveryPickerDispatch)return"discovery-picker-host";',
    );
  });

  it("registers as standalone exactly the shared groups their contexts leave to the native host", () => {
    const names = Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[];
    const declared = names.filter((name) => {
      const { targetContextName, projectionName } = NATIVE_SHARED_GROUPS[name];
      const runners = workerGraphRunners(targetContextName, projectionName);
      expect(runners, name).not.toEqual([]);
      const hosted = runners.filter((runner) => runner.nativeHost === true);
      // A group is the native host's with all its subscriptions or with none.
      expect([0, runners.length], name).toContain(hosted.length);
      return hosted.length > 0;
    });
    expect(standaloneGroups()).toEqual(declared);
  });

  it("refuses a list that leaves out a group only the native host can run", () => {
    const registered = { allocation: {}, cases: { standalone: true }, notes: { standalone: true } };
    expect(standaloneGroups(registered)).toEqual(["cases", "notes"]);
    const listed = ["notes", "allocation", "cases"];
    expect(requireStandaloneGroups(listed, true, registered)).toBe(listed);
    expect(() => requireStandaloneGroups(["cases"], true, registered)).toThrow(
      "WORKER_NATIVE_PROJECTION_GROUPS must list notes: only the native host runs them.",
    );
    // A landing worker has no host and runs none of them.
    expect(requireStandaloneGroups([], false, registered)).toEqual([]);
  });

  it("selects registered shared groups only beside a native category host", () => {
    expect(loadNativeProjectionGroups(undefined, "native")).toEqual([]);
    expect(loadNativeProjectionGroups(" ", "off")).toEqual([]);
    expect(loadNativeProjectionGroups(" allocation ", "native")).toEqual(["allocation"]);
    expect(() => loadNativeProjectionGroups("allocation", "off")).toThrow(
      "requires WORKER_DISCOVERY_CATEGORY_HOST=native",
    );
    for (const value of ["native", "allocation,allocation", "allocation,picker", "Allocation"])
      expect(() => loadNativeProjectionGroups(value, "native"), value).toThrow("registered native groups, each once");
    // The review source groups rewrite the same eligibility pages: all three or none.
    expect(loadNativeProjectionGroups("review-support,allocation,review-orders,review-ships", "native")).toEqual([
      "review-support",
      "allocation",
      "review-orders",
      "review-ships",
    ]);
    for (const value of ["review-orders", "review-orders,review-ships", "allocation,review-support"])
      expect(() => loadNativeProjectionGroups(value, "native"), value).toThrow(
        "must list review-orders, review-ships, review-support together",
      );
    const flat = mainSource.replace(/\s+/gu, "");
    // Their pumps start, and so ask for their first turn, with those that reads wait for in front.
    expect(flat).toContain("constnativeProjectionGroups=readsFirst(config.nativeProjectionGroups,");
    expect(flat).toContain("...(nativeProjectionGroups.length>0?{shared:nativeProjectionGroups}:{}),");
    expect(flat).toContain(
      'constsharedGroupDispatches=(discoveryCategory.state==="native"?nativeProjectionGroups:[]).flatMap(',
    );
    // The worker's own tax port decides whether a group may create untaxed orders.
    expect(flat).toContain("...nativeHostParts(config,{...supportEvidenceCleanupHostPort,...taxQuoteHostPort}),");
    expect(parts).toContain("zeroTaxOrders:hostPorts.taxQuoteResolver===undefined,");
    // Each group's recovery, retry and pass events name its own host.
    expect(flat).toContain(
      "constshared=sharedGroupDispatches.find((candidate)=>candidate.dispatch===dispatch);if(shared)returnshared.host;",
    );
    expect(flat).toContain("returndispatch?[{name,dispatch,host:`discovery-${name}-host`}]:[];");
    // Its pump drains before the host stops.
    expect(flat.indexOf("()=>pump.stop()")).toBeGreaterThan(0);
    expect(flat.indexOf("()=>pump.stop()")).toBeLessThan(flat.indexOf("()=>discoveryCategoryHost.stop()"));
  });

  it("selects the idle check only beside a native category host, over the worker's own query URLs", () => {
    expect(loadNativeIdleCheckMode(undefined, "native")).toBe("off");
    expect(loadNativeIdleCheckMode(" native ", "native")).toBe("native");
    expect(() => loadNativeIdleCheckMode("native", "off")).toThrow("requires WORKER_DISCOVERY_CATEGORY_HOST=native");
    expect(() => loadNativeIdleCheckMode("on", "native")).toThrow("must be off or native");
    const flat = mainSource.replace(/\s+/gu, "");
    expect(parts).toContain(
      '...(config.nativeIdleCheck==="native"?{idle:config.discoveryLocalHost?config.discoveryCategoryHostUrls:config.contextDatabaseUrls}:{}),',
    );
    // Every pump asks it (see dispatchRecovery), and it ends after them and before the host.
    expect(flat).toContain("onStatus:recordProjectionStatus,idle:nativeIdleCheck,");
    const stopped = flat.indexOf("awaitnativeIdleCheck?.stop();");
    expect(stopped).toBeGreaterThan(flat.indexOf("()=>pump.stop()"));
    expect(stopped).toBeLessThan(flat.indexOf("()=>discoveryCategoryHost.stop()"));
  });

  it("selects the schedule only beside the idle check, over the worker's own control query URL", () => {
    expect(loadNativeSchedulerMode(undefined, "native")).toBe("off");
    expect(loadNativeSchedulerMode(" native ", "native")).toBe("native");
    expect(() => loadNativeSchedulerMode("native", "off")).toThrow("requires WORKER_NATIVE_IDLE_CHECK=native");
    expect(() => loadNativeSchedulerMode("on", "native")).toThrow("must be off or native");
    expect([undefined, "one", " small ", "any"].map((turns) => loadNativeTurns(turns, "native"))).toEqual([
      "one",
      "one",
      "small",
      "any",
    ]);
    // Taking the schedule back must not need this setting to go first.
    expect(loadNativeTurns("any", "off")).toBe("one");
    expect(() => loadNativeTurns("pages", "native")).toThrow("must be one, small or any");
    expect(parts).toContain(
      '...(config.nativeScheduler==="native"?{schedule:{ownerId:config.workerId,controlUrl:config.discoveryLocalHost?config.discoveryCategoryHostUrls.control:config.controlDatabaseUrl,pollIntervalMs:config.pollIntervalMs,turns:config.nativeTurns,wakes:config.nativeWake==="native"?"told":"stored",},}:{}),',
    );
    expect(flat).toContain("trackWait: trackScheduleWait,");
    expect(flat).toContain("onEventToTurn: recordProjectionEventToTurn,");
    // The relay leaves wakes out only beside a schedule that runs.
    expect(flat).toContain("scheduledWakes: nativeSchedule?.wakes,");
    expect([undefined, "off", " native "].map((mode) => loadNativeWake(mode, "native"))).toEqual([
      "off",
      "off",
      "native",
    ]);
    expect(loadNativeWake("native", "off")).toBe("off");
    expect(() => loadNativeWake("told", "native")).toThrow("must be off or native");
    // A worker whose host has not reached every database it uses is not ready.
    const ready = flat.slice(flat.indexOf('app.get("/health/ready"'));
    expect(ready.indexOf("nativeSchedule.unverified()")).toBeGreaterThan(0);
    expect(ready.indexOf("nativeSchedule.unverified()")).toBeLessThan(ready.indexOf('c.json({ status: "ok" })'));
  });

  it("lets the host run its jobs by itself only beside its groups' schedule, and then asks for none of them", () => {
    expect([undefined, "off", " native "].map((mode) => loadNativeJobSchedule(mode, "native"))).toEqual([
      "off",
      "off",
      "native",
    ]);
    // Taking the groups' schedule back must not need this setting to go first.
    expect(loadNativeJobSchedule("native", "off")).toBe("off");
    expect(() => loadNativeJobSchedule("on", "native")).toThrow("must be off or native");
    const flat = mainSource.replace(/\s+/gu, "");
    expect(flat).toContain(
      'constnativeJobSchedule=config.nativeJobSchedule==="native"&&discoveryCategory.state==="native"?discoveryCategory.jobSchedule:undefined;',
    );
    // One or the other loop has the group, for as long as the worker lives.
    const choice = flat.indexOf("if(nativeJobSchedule&&group.name===NATIVE_JOBS_RUNNER_GROUP){");
    expect(choice).toBeGreaterThan(0);
    const own = flat.indexOf("return{...group,loop};}constloop=createWorkerRunnerLoop({", choice);
    expect(own).toBeGreaterThan(choice);
    expect(flat.slice(choice, own)).toContain("jobs:group.runners.map((runner)=>runner.name),");
    // The host takes the two other admissions under the leases of this worker.
    const host = readFileSync(new URL("../native/src/bin/discovery-projections.rs", import.meta.url), "utf8");
    for (const [name, lease] of [
      ["LONG", NOTIFICATION_DISPATCH_ADMISSION_LEASE],
      ["DELIVERY", DELIVERY_ADMISSION_LEASE],
    ])
      expect(host).toContain(`const ${name}_ADMISSION: &str = "${lease!.replace("projection-host-admission:", "")}";`);
    // It has every hosted job, and no other group has one of them.
    expect(flat).toContain("constisHosted=(runner:WorkerRunner)=>hostedJobRunners.includes(runner);");
    expect(flat).toContain(
      "nativeJobSchedule?[...turnTakingJobRunners,...apartJobRunners,...jobRunners.dispatch.filter(isHosted)]:turnTakingJobRunners,",
    );
    expect(flat).toContain(
      "nativeJobSchedule?jobRunners.dispatch.filter((runner)=>!isHosted(runner)):jobRunners.dispatch,",
    );
    expect(flat).toContain("APART_NATIVE_JOBS_RUNNER_GROUP,nativeJobSchedule?[]:apartJobRunners,1),");
  });

  it("holds the startup admission from before the Settlement bootstrap pool until the host is ready", () => {
    const flat = mainSource.replace(/\s+/gu, " ");
    const admitted = flat.indexOf("await admitDiscoveryCategoryStartup(");
    expect(admitted).toBeGreaterThan(0);
    expect(admitted).toBeLessThan(flat.indexOf("createSettlementBootstrapPool(config)"));
    expect(flat).toContain("startup: discoveryCategoryStartup,");
  });

  it("frees the startup admission when startup fails before the host takes it over", () => {
    const flat = mainSource.replace(/\s+/gu, " ");
    const guarded = flat.slice(
      flat.indexOf("await admitDiscoveryCategoryStartup("),
      flat.indexOf("startDiscoveryCategoryNative("),
    );
    const failed = guarded.indexOf("} catch (error) {");
    expect(guarded.indexOf("try {")).toBeLessThan(guarded.indexOf("createSettlementBootstrapPool(config)"));
    expect(guarded.indexOf("constructWorkerRuntime(marketplaceLabelPostageActivation)")).toBeLessThan(failed);
    expect(guarded.slice(failed)).toMatch(/await discoveryCategoryStartup\.end\(\); throw error; \}/u);
  });

  it("admits every host pass and restart through one fleet-wide admission", () => {
    const host = readFileSync(new URL("../src/discovery-category-host.ts", import.meta.url), "utf8").replace(
      /\s+/gu,
      " ",
    );
    // Each port names the host's current endpoint at every connection.
    expect(host).toContain(
      'port: admittedHostPort( timedHostPort( createCategoryProjectionSocket(() => input.host.socket), observe, ), input.admission, "category", ),',
    );
    expect(host).toContain(
      'port: admittedHostPort( timedHostPort( createProjectionSocket(() => search.socket, "search"), observe, ), input.admission, "search", ),',
    );
    expect(host).toContain(
      'port: admittedHostPort( timedHostPort( createProjectionSocket(() => picker.socket, "picker"), observe, ), input.admission, "picker", ),',
    );
    expect(host).toContain(
      "port: admittedHostPort( timedHostPort( createProjectionSocket(() => served.socket, name, binding.cascadeBudget ?? 0), observe, ), input.admission, name, ),",
    );
    expect(host).toContain(
      "const launch = { ...input.launch, ...(input.search ? { search: input.search } : {}), ...(picker ? { picker: true } : {}), ...(shared.length > 0 ? { shared } : {}), ...(jobs.length > 0 ? { jobs } : {}), ...(input.indexing === undefined ? {} : { indexing: input.indexing }), ...(input.commitWakes ? { commitWakes: input.commitWakes } : {}), ...(input.stripe ? { stripe: input.stripe } : {}), ...(input.easyPost ? { easyPost: input.easyPost } : {}), ...(input.voyage ? { voyage: input.voyage } : {}), ...(input.googleShopping ? { googleShopping: input.googleShopping } : {}), ...(input.googleMerchant ? { googleMerchant: input.googleMerchant } : {}), ...(input.email ? { email: input.email } : {}), ...(input.catalogPictures ? { catalogPictures: input.catalogPictures } : {}), ...(input.evidence ? { evidence: input.evidence } : {}), ...(input.ebay ? { ebay: input.ebay } : {}), ...(input.prepaidBalance === undefined ? {} : { prepaidBalance: input.prepaidBalance }), ...(input.ebayListings ? { ebayListings: input.ebayListings } : {}), ...(input.listingPictures ? { listingPictures: input.listingPictures } : {}), ...(idle ? { idle } : {}), ...(input.telemetry ? { telemetry: input.telemetry } : {}), ...(input.local ? { local: input.local } : {}), };",
    );
    expect(host).toContain(
      "startDiscoveryCategoryHost({ ...launch, ...(selected ? { schedule: selected } : {}), urls: input.urls, logger: input.logger, admission: { ...admission,",
    );
    // Every dispatcher takes the startup admission, so category, search, picker and shared group passes share it.
    expect(
      host.split(/control: input\.control, \.\.\.passing\((?:"category"|"search"|"picker"|name)\), \}/u),
    ).toHaveLength(5);
    // A host with a schedule takes that admission itself, for every group or for none.
    expect(host).toContain(
      "scheduling ? { admission: HOST_ADMITS, hold: scheduling.hold(name) } : { admission, logger: input.logger };",
    );
    expect(host.match(/HOST_ADMITS/gu)).toHaveLength(2);
    // So does each job, but for those that can take a minute: the ones that deliver share an
    // admission of their own, and so do the others.
    expect(host).toContain(
      'admission: nativeJobDelivers(name) ? deliveryAdmission : nativeJobRunsApart(name) ? dispatchAdmission : passing("category").admission,',
    );
    expect(host).toContain(
      "const deliveryAdmission = createHostAdmission(leases, input.ownerId, { leaseName: DELIVERY_ADMISSION_LEASE, elsewhereRetryMs: DELIVERY_RETRY_MS,",
    );
  });

  it("never accepts an unversioned host in deployed wiring", () => {
    expect(readFileSync(new URL("../src/main.ts", import.meta.url), "utf8")).not.toMatch(/allowUnversioned/u);
    // Only a host the development stack launched itself (the local option) may attest "unversioned".
    const host = readFileSync(new URL("../src/discovery-category-host.ts", import.meta.url), "utf8");
    expect(host.match(/allowUnversioned/gu)).toHaveLength(1);
    expect(host).toContain(
      "return host.development === true && host.build === LOCAL_HOST_BUILD ? { allowUnversioned: true } : {};",
    );
    expect(host).toContain("development: options.local !== undefined,");
  });
});
