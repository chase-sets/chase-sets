import net from "node:net";
import type { GroupBinding, ProjectionBinding } from "./projection-dispatch";
import { createProjectionGroupRunnerLeaseName } from "./worker-lease";

/**
 * Another holder has the group's lease, or the pass did not finish. `overran` when its
 * time ran out: the host released the lease and serves its other groups, and what the
 * pass had finished stands. `waits` when all that was left was an event that waits for
 * another projection to apply it first.
 */
export type HostRefusal = Readonly<{ kind: "contended" }> | Readonly<{ kind: "failed"; overran?: true; waits?: true }>;

export type ProjectionReply =
  | Readonly<{ kind: "applied"; ownerId: string; fencingToken: bigint; checkpoint: bigint; processed: number }>
  | HostRefusal;

/**
 * One leased step of a hosted group's reset and replay: `current` (nothing to
 * recover), `reset` (a rebuild started), `replayed` (not caught up yet) or
 * `completed` (the rebuilt generation is active).
 */
export type RecoveryReply =
  | Readonly<{
      kind: "recovery";
      ownerId: string;
      fencingToken: bigint;
      step: "current" | "reset" | "replayed" | "completed";
      checkpoint?: bigint;
      processed?: number;
    }>
  | HostRefusal;

/** What a recovery step asks of the host: recover if needed, or rebuild regardless. */
export type RecoveryRequest = "recover" | "rebuild";

/**
 * An operator's leased retry of one blocked stream: `resolved`, `already-resolved`
 * (nothing was blocked), or still blocked, with why: a transient failure, a
 * quarantined event, events deferred during the retry, an unfinished cascade or
 * the host's time limit. The last three continue on the next retry.
 */
export type StillBlockedReason = "transient" | "poison" | "deferred" | "cascade" | "deadline";
export type RetryReply =
  | Readonly<{
      kind: "retry";
      ownerId: string;
      fencingToken: bigint;
      inspected: number;
      applied: number;
      state: "resolved" | "already-resolved" | "still-blocked";
      reason?: StillBlockedReason;
    }>
  | HostRefusal;

/** What one member of a multi-source group did in a pass or recovery step. */
export type MemberReceipt = Readonly<{ checkpoint: bigint; processed: number }>;

/**
 * One pass of a multi-source group: each member that ran, in member order. A
 * member after one that left a stream blocked, or one the pass deferred, is
 * absent. `waits` when an event of one of them waits for another projection: the
 * members after it ran all the same, and the group is not caught up.
 */
export type GroupProjectionReply =
  | Readonly<{
      kind: "applied";
      ownerId: string;
      fencingToken: bigint;
      members: readonly MemberReceipt[];
      waits?: true;
    }>
  | HostRefusal;

/**
 * One leased step of a multi-source group's reset and replay; a replay names
 * each member's checkpoint and events applied, a completion each checkpoint.
 */
export type GroupRecoveryReply =
  | Readonly<{
      kind: "recovery";
      ownerId: string;
      fencingToken: bigint;
      step: "current" | "reset" | "replayed" | "completed";
      members?: readonly Readonly<{ checkpoint: bigint; processed?: number }>[];
    }>
  | HostRefusal;

/** A multi-source group's socket: as ProjectionPort, with each member's receipt and a retry naming its member. */
export type GroupProjectionPort = Readonly<{
  members: number;
  probe: (verb: "live" | "ready", signal: AbortSignal) => Promise<void>;
  attest: (signal: AbortSignal) => Promise<string>;
  run: (fingerprint: string, signal: AbortSignal) => Promise<GroupProjectionReply>;
  recover: (fingerprint: string, signal: AbortSignal, request?: RecoveryRequest) => Promise<GroupRecoveryReply>;
  retry: (fingerprint: string, signal: AbortSignal, member: number, streamId: string) => Promise<RetryReply>;
}>;

export type ProjectionPort = Readonly<{
  probe: (verb: "live" | "ready", signal: AbortSignal) => Promise<void>;
  /** The host's fingerprint line, answered only after its startup verification. */
  attest: (signal: AbortSignal) => Promise<string>;
  /** Runs one pass only if the host still attests exactly `fingerprint`. */
  run: (fingerprint: string, signal: AbortSignal) => Promise<ProjectionReply>;
  /**
   * One recovery step, on a socket whose host recovers its group; same fingerprint
   * rule. `rebuild` asks for an operator's rebuild: the step resets even a current
   * group. Later steps of that rebuild are ordinary recovery steps.
   */
  recover?: (fingerprint: string, signal: AbortSignal, request?: RecoveryRequest) => Promise<RecoveryReply>;
  /** An operator's retry of one blocked stream, on a socket whose host recovers its group; same fingerprint rule. */
  retry?: (fingerprint: string, signal: AbortSignal, streamId: string) => Promise<RetryReply>;
}>;

// A request arriving during another client's pass waits for a second 75 s envelope.
// Disconnect (including a deadline) does not cancel server-side work.
const PASS_DEADLINE_MS = 160_000;
const MAX_I64 = (1n << 63n) - 1n;

export const PROJECTION_HOST_UNAVAILABLE = "Projection host unavailable or invalid reply.";
function unavailable() {
  return new Error(PROJECTION_HOST_UNAVAILABLE);
}

/**
 * The host did not run the request: it never received the whole line, or it
 * answered that it refused it. Any other failure leaves open whether it ran.
 */
export class ProjectionRequestNotRunError extends Error {
  constructor() {
    super(PROJECTION_HOST_UNAVAILABLE);
    this.name = "ProjectionRequestNotRunError";
  }
}

/**
 * The host answered the request to its end, but not with what this worker accepts. The
 * work is over, as after an accepted reply, and the host holds no session for it any more.
 */
export class ProjectionReplyRefusedError extends Error {
  constructor() {
    super(PROJECTION_HOST_UNAVAILABLE);
    this.name = "ProjectionReplyRefusedError";
  }
}

/** Reads the reply to leased work. A frame without its last newline is one the host did not finish. */
function read<T>(frame: string, parse: (frame: string) => T): T {
  try {
    return parse(frame);
  } catch (error) {
    throw frame.endsWith("\n") ? new ProjectionReplyRefusedError() : error;
  }
}
// The host's answer to a line it does not serve, or that did not arrive within its 2 s limit.
const REFUSED = "refused\n";

/** `server` is the host:port the category host connects to for this database. */
export type CategoryHostDatabase = Readonly<{ database: string; schema: string; role: string; server: string }>;

const IDENTIFIER = /^(?!pg_)[a-z0-9_]{1,63}$/u;
// A bounded context name, as the line names its source database.
const CONTEXT = /^[a-z][a-z0-9-]{0,62}$/u;
const BUILD = /^[A-Za-z0-9._-]{1,64}$/u;
// A DNS name and nonzero port, as the host's connector accepts and formats them.
const SERVER = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?:[1-9]\d{0,4}$/u;
// Both sides bound the line; the host never starts with a longer one.
const FINGERPRINT_LIMIT = 8192;
const FINGERPRINT = /^fingerprint v1 [\x21-\x7e ]+\n$/u;

/**
 * The projections the native host serves, each on its own socket: the dedicated
 * Discovery services, and the shared groups registered with the host by name
 * (lowercase letters and digits in hyphen-separated words, at most 16 so the
 * longest recovery reply, 109 bytes plus the name, fits the 128-byte read).
 */
export type HostProjection = "category" | "search" | "picker" | (string & {});
const PROJECTION_NAME = /^(?=.{1,16}$)[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** Whether the host could serve a projection under this name. */
export function hostProjectionName(name: string): name is HostProjection {
  return PROJECTION_NAME.test(name);
}
/**
 * A setting the host attests because it changes what a projection writes:
 * search's alias setting, or the worker's Marketplace indexing decision for a
 * single-source group that reads it (the Google Shopping feed-row group).
 */
export type HostSetting = "aliases=on" | "aliases=off" | "indexing=on" | "indexing=off";
const HOST_SETTINGS: readonly string[] = ["aliases=on", "aliases=off", "indexing=on", "indexing=off"];

/** A context a hosted projection reads or writes beyond Discovery; each is a binding of its own. */
export type HostSource = string;
/**
 * The databases the worker configured the host with: Discovery, the control
 * plane, and each context a hosted projection reads or writes.
 */
export type HostDatabases = Readonly<
  { discovery: CategoryHostDatabase; control: CategoryHostDatabase } & Partial<Record<HostSource, CategoryHostDatabase>>
>;

/** One configured database as a fingerprint names it. */
function namedDatabase(databases: HostDatabases, name: string) {
  const configuredDatabases: Readonly<Record<string, CategoryHostDatabase | undefined>> = databases;
  const configured = configuredDatabases[name];
  if (!configured) throw unavailable();
  const { database, schema, role, server } = configured;
  if (
    ![database, schema, role].every((value) => IDENTIFIER.test(value)) ||
    !SERVER.test(server) ||
    Number(server.slice(server.lastIndexOf(":") + 1)) > 65535
  )
    throw unavailable();
  return `${name}=${database}.${schema}.${role}@${server}`;
}

// A stream prefix the line names: printable, without a space or a comma.
const STREAM_PREFIX = /^[\x21-\x2b\x2d-\x7e]{1,63}$/u;

/**
 * The exact fingerprint line a projection host must attest for this worker: the
 * same build, replay contract, stream prefixes, handler kind (only a reaction's
 * is named), setting and database names the worker configured it with, naming the projection's own source and target
 * bindings (once when they are the same database) and those of the further
 * contexts it opens sessions on. Only search (its aliases) and the feed-row
 * group (the indexing decision) have a setting.
 */
export function categoryHostFingerprint(
  input: Readonly<{
    build: string;
    binding: ProjectionBinding;
    setting?: HostSetting;
    databases: HostDatabases;
  }>,
) {
  const { build, binding, databases, setting } = input;
  const source = binding.sourceContextName;
  const target = binding.targetContextName;
  // A binding names only databases it was configured with, never the control plane;
  // Discovery is a source only for its own groups.
  if (
    !CONTEXT.test(source) ||
    (source === "discovery" && target !== "discovery") ||
    source === "control" ||
    !Object.hasOwn(databases, source)
  )
    throw unavailable();
  if (!CONTEXT.test(target) || target === "control" || !Object.hasOwn(databases, target)) throw unavailable();
  // Each further context is a database of its own beside them, named once.
  const further = binding.furtherContextNames ?? [];
  if (
    further.some(
      (context, i) =>
        !CONTEXT.test(context) ||
        [source, target, "discovery", "control", ...further.slice(0, i)].includes(context) ||
        !Object.hasOwn(databases, context),
    )
  )
    throw unavailable();
  const prefixes = binding.streamPrefixes ?? [];
  if (!prefixes.every((prefix) => STREAM_PREFIX.test(prefix))) throw unavailable();
  const named = (name: string) => namedDatabase(databases, name);
  if (!BUILD.test(build) || (setting !== undefined && !HOST_SETTINGS.includes(setting))) throw unavailable();
  // Every host holds the Discovery binding, so it is checked even where the
  // projection reads and writes its source alone and the line omits it.
  const discovery = named("discovery");
  const events = [...binding.eventTypes].sort().join(",");
  const line =
    [
      "fingerprint v1",
      `build=${build}`,
      `source=${binding.sourceContextName}`,
      `target=${binding.targetContextName}`,
      `subscription=${binding.subscriptionName}@${binding.subscriptionVersion}`,
      `projection=${binding.projectionName}@${binding.projectionRevision}`,
      `checkpoint=${binding.checkpointKey}`,
      `lease=${createProjectionGroupRunnerLeaseName(binding)}`,
      `events=${events}`,
      ...(prefixes.length ? [`streams=${prefixes.join(",")}`] : []),
      ...(binding.handlerKind === "reaction" ? ["handler=reaction"] : []),
      ...(setting === undefined ? [] : [setting]),
      named(source),
      ...(target === source ? [] : [target === "discovery" ? discovery : named(target)]),
      ...further.map(named),
      named("control"),
    ].join(" ") + "\n";
  if (line.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(line)) throw unavailable();
  return line;
}

/**
 * A setting a multi-source group's runner reads from the worker, which its host
 * attests so a dispatcher never trusts a pass computed under a different
 * decision. The market group reads the worker's Marketplace indexing decision.
 */
export type GroupHostSetting = "indexing=on" | "indexing=off";
const GROUP_HOST_SETTINGS: readonly string[] = ["indexing=on", "indexing=off"];

/** The most subscriptions the native runner takes in one group. */
const MEMBER_LIMIT = 9;

/**
 * The exact fingerprint line a multi-source group's host must attest: the build,
 * the group's target, projection, revision and lease, each member in manifest
 * order (its source, subscription, checkpoint, order, events and any stream
 * prefixes), then the handler kind (only a reaction's is named), then any group
 * setting the runner's behavior depends on, then the bindings of each source and
 * the target once, in that order, those of the further contexts its handlers read
 * and the control plane.
 */
export function groupHostFingerprint(
  input: Readonly<{
    build: string;
    binding: GroupBinding;
    databases: HostDatabases;
    setting?: GroupHostSetting;
  }>,
) {
  const { build, binding, databases, setting } = input;
  if (setting !== undefined && !GROUP_HOST_SETTINGS.includes(setting)) throw unavailable();
  const members = binding.members;
  const target = binding.targetContextName;
  if (!BUILD.test(build) || members.length < 2 || members.length > MEMBER_LIMIT) throw unavailable();
  if (!CONTEXT.test(target) || target === "control" || !Object.hasOwn(databases, target)) throw unavailable();
  for (const [i, member] of members.entries()) {
    const source = member.sourceContextName;
    if (
      !CONTEXT.test(source) ||
      source === "control" ||
      !Object.hasOwn(databases, source) ||
      member.targetContextName !== target ||
      member.projectionName !== binding.projectionName ||
      member.projectionRevision !== binding.projectionRevision ||
      // A group is one kind, named on the group.
      member.handlerKind !== undefined ||
      (member.cascadeBudget !== undefined && !validCascadeBudget(member.cascadeBudget, 1)) ||
      !member.eventTypes.length ||
      !(member.streamPrefixes ?? []).every((prefix) => STREAM_PREFIX.test(prefix)) ||
      members
        .slice(0, i)
        .some((other) => other.sourceContextName === source || other.checkpointKey === member.checkpointKey) ||
      (i > 0 && members[i - 1]!.order > member.order)
    )
      throw unavailable();
  }
  const named = (name: string) => namedDatabase(databases, name);
  const contexts = [...new Set([...members.map((member) => member.sourceContextName), target])];
  // Each further context is named once and is not the target. One that is a member's source is attested as that.
  for (const [i, context] of (binding.furtherContextNames ?? []).entries()) {
    if (
      !CONTEXT.test(context) ||
      [target, "discovery", "control", ...binding.furtherContextNames!.slice(0, i)].includes(context) ||
      !Object.hasOwn(databases, context)
    )
      throw unavailable();
    if (!contexts.includes(context)) contexts.push(context);
  }
  const line =
    [
      "fingerprint v1",
      `build=${build}`,
      `target=${target}`,
      `projection=${binding.projectionName}@${binding.projectionRevision}`,
      `lease=${createProjectionGroupRunnerLeaseName(binding)}`,
      ...members.flatMap((member) => [
        `source=${member.sourceContextName}`,
        `subscription=${member.subscriptionName}@${member.subscriptionVersion}`,
        `checkpoint=${member.checkpointKey}`,
        `order=${member.order}`,
        `events=${[...member.eventTypes].sort().join(",")}`,
        ...(member.streamPrefixes?.length ? [`streams=${member.streamPrefixes.join(",")}`] : []),
      ]),
      ...(binding.handlerKind === "reaction" ? ["handler=reaction"] : []),
      ...(setting === undefined ? [] : [setting]),
      ...contexts.map(named),
      named("control"),
    ].join(" ") + "\n";
  if (line.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(line)) throw unavailable();
  return line;
}

// A scheduled job's name, as the host's registry accepts it. A lane of durable work has its
// TypeScript runner's, `job:<workflow>.lane-<n>`.
const JOB_NAME = /^(?:job:)?[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/u;
// The host reads the interval as a signed 32-bit number of milliseconds.
const MAX_INTERVAL_MS = 2_147_483_647;

/**
 * The exact fingerprint line a scheduled job's socket must attest: the build, the
 * job, the context its schedule names, the lease its TypeScript runner takes too,
 * the interval it claims its schedule for, then the databases of that context, of
 * the further ones it works on and of the control plane.
 */
export function jobHostFingerprint(
  input: Readonly<{
    build: string;
    job: string;
    targetContextName: string;
    furtherContextNames?: readonly string[];
    intervalMs: number;
    databases: HostDatabases;
  }>,
) {
  const { build, job, targetContextName: target, intervalMs, databases } = input;
  const contexts = [target, ...(input.furtherContextNames ?? [])];
  if (
    !BUILD.test(build) ||
    !JOB_NAME.test(job) ||
    contexts.some(
      (context, i) =>
        !CONTEXT.test(context) ||
        ["control", ...contexts.slice(0, i)].includes(context) ||
        !Object.hasOwn(databases, context),
    ) ||
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1 ||
    intervalMs > MAX_INTERVAL_MS
  )
    throw unavailable();
  const line =
    [
      "fingerprint v1",
      `build=${build}`,
      `job=${job}`,
      `target=${target}`,
      `lease=job:${job}`,
      `interval=${intervalMs}`,
      ...contexts.map((context) => namedDatabase(databases, context)),
      namedDatabase(databases, "control"),
    ].join(" ") + "\n";
  if (line.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(line)) throw unavailable();
  return line;
}

// A transaction pool's name, which unlike a database's may have hyphens.
const POOL = /^[a-z0-9_-]{1,63}$/u;

/** Where the host's idle check reads a context: its pooler, and the pool that stands for the database there. */
export type HostPool = Readonly<{ server: string; pool: string }>;

/**
 * The exact fingerprint line the idle check's socket must attest: the build, then each
 * context it reads, in name order, as the database of the context's own binding and the
 * pool it is read through.
 */
export function idleHostFingerprint(
  input: Readonly<{ build: string; pools: Readonly<Record<string, HostPool>>; databases: HostDatabases }>,
) {
  const { build, pools, databases } = input;
  if (!BUILD.test(build)) throw unavailable();
  const line = ["fingerprint v1", `build=${build}`, "check=idle", ...pooledContexts(pools, databases)].join(" ") + "\n";
  if (line.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(line)) throw unavailable();
  return line;
}

function pooledContexts(pools: Readonly<Record<string, HostPool>>, databases: HostDatabases) {
  const contexts = Object.keys(pools).sort();
  if (!contexts.length || !contexts.every((name) => CONTEXT.test(name) && name !== "control")) throw unavailable();
  return contexts.map((name) => pooledDatabase(databases, name, pools[name]!));
}

function pooledDatabase(databases: HostDatabases, name: string, { server, pool }: HostPool) {
  const bound = Object.hasOwn(databases, name) ? databases[name] : undefined;
  if (!bound || !POOL.test(pool)) throw unavailable();
  return `${namedDatabase({ ...databases, [name]: { ...bound, server } }, name)}/${pool}`;
}

// A worker's lease owner id, which is one word of the line.
const OWNER = /^[\x21-\x7e]{1,255}$/u;

/**
 * The exact fingerprint line the schedule's socket must attest: the build, the worker whose
 * lease owner id the host admits its passes under, the jobs that run beside its groups, those
 * of them that deliver, each context it reads as the idle check does, and the pool it publishes
 * through.
 */
export function scheduleHostFingerprint(
  input: Readonly<{
    build: string;
    ownerId: string;
    apart: readonly string[];
    deliveries: readonly string[];
    pools: Readonly<Record<string, HostPool>>;
    control: HostPool;
    databases: HostDatabases;
  }>,
) {
  const { build, ownerId, apart, deliveries, pools, control, databases } = input;
  if (!BUILD.test(build) || !OWNER.test(ownerId) || !apart.every((job) => JOB_NAME.test(job))) throw unavailable();
  if (!deliveries.every((job) => apart.includes(job))) throw unavailable();
  const line =
    [
      "fingerprint v1",
      `build=${build}`,
      "check=schedule",
      `owner=${ownerId}`,
      `apart=${apart.join(",")}`,
      `deliveries=${deliveries.join(",")}`,
      ...pooledContexts(pools, databases),
      pooledDatabase(databases, "control", control),
    ].join(" ") + "\n";
  if (line.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(line)) throw unavailable();
  return line;
}

/**
 * The most cascade refreshes one pass of each projection may commit beyond its
 * events: the runner's chunk budget, which a dispatcher binding repeats.
 */
export const HOST_CASCADE_BUDGET: Readonly<Record<"category" | "search" | "picker", number>> = Object.freeze({
  category: 0,
  search: 500,
  picker: 0,
});
/**
 * A projection's cascade budget. A shared group's is the one its registry entry
 * declares, which its dispatcher passes to the socket; this default is 0.
 */
export function hostCascadeBudget(projection: HostProjection) {
  return Object.hasOwn(HOST_CASCADE_BUDGET, projection)
    ? HOST_CASCADE_BUDGET[projection as keyof typeof HOST_CASCADE_BUDGET]
    : 0;
}
// A pass reads at most one page of events.
const PAGE_LIMIT = 100;
// The largest cascade budget a socket accepts: a receipt's processed count has at most three digits,
// so a full page plus the budget must stay below 1000.
const MAX_CASCADE_BUDGET = 999 - PAGE_LIMIT;
function validCascadeBudget(budget: number, least: 0 | 1) {
  return Number.isSafeInteger(budget) && budget >= least && budget <= MAX_CASCADE_BUDGET;
}

// Each socket's owner names its projection; another projection's reply is refused.
// A name is lowercase letters, digits and hyphens, so it needs no escaping.
function ownerPattern(projection: HostProjection, rest: string) {
  if (!hostProjectionName(projection)) throw unavailable();
  return new RegExp(`^${rest.replace("OWNER", `(native-${projection}-[0-9a-f]{32})`)}\\n$`, "u");
}
const APPLIED = (projection: HostProjection) =>
  ownerPattern(projection, String.raw`applied OWNER ([1-9]\d{0,18}) (0|[1-9]\d{0,18}) (0|[1-9]\d{0,2})`);

function refusal(frame: string): HostRefusal | undefined {
  if (frame === "contended\n") return { kind: "contended" };
  if (frame === "failed\n") return { kind: "failed" };
  if (frame === "overrun\n") return { kind: "failed", overran: true };
  if (frame === "waiting\n") return { kind: "failed", waits: true };
  return undefined;
}

function parseReply(frame: string, projection: HostProjection, budget: number): ProjectionReply {
  const refused = refusal(frame);
  if (refused) return refused;
  // Each socket's owner names its projection; another projection's receipt is refused.
  const match = APPLIED(projection).exec(frame);
  if (!match) throw unavailable();
  const fencingToken = BigInt(match[2]!);
  const checkpoint = BigInt(match[3]!);
  const processed = Number(match[4]);
  if (
    fencingToken > MAX_I64 ||
    checkpoint > MAX_I64 ||
    processed > PAGE_LIMIT + budget ||
    BigInt(processed) > checkpoint + BigInt(budget)
  )
    throw unavailable();
  return { kind: "applied", ownerId: match[1]!, fencingToken, checkpoint, processed };
}

// Replay passes for up to half the host's 40 s pass deadline: at most a few
// hundred pages, each of at most PAGE_LIMIT events. Each socket's owner names
// its projection, as for a pass.
const RECOVERY = (projection: HostProjection) =>
  ownerPattern(
    projection,
    String.raw`recovery OWNER ([1-9]\d{0,18}) (current|reset|replayed (0|[1-9]\d{0,18}) (0|[1-9]\d{0,8})|completed (0|[1-9]\d{0,18}))`,
  );

function parseRecovery(frame: string, projection: HostProjection): RecoveryReply {
  const refused = refusal(frame);
  if (refused) return refused;
  const match = RECOVERY(projection).exec(frame);
  if (!match) throw unavailable();
  const fencingToken = BigInt(match[2]!);
  const checkpoint = match[4] ?? match[6];
  if (fencingToken > MAX_I64 || (checkpoint !== undefined && BigInt(checkpoint) > MAX_I64)) throw unavailable();
  const step = match[3]!.split(" ")[0] as "current" | "reset" | "replayed" | "completed";
  return {
    kind: "recovery",
    ownerId: match[1]!,
    fencingToken,
    step,
    ...(checkpoint === undefined ? {} : { checkpoint: BigInt(checkpoint) }),
    ...(match[5] === undefined ? {} : { processed: Number(match[5]) }),
  };
}

// The stream id the host accepts: 1 to 512 bytes of UTF-8 without NUL, sent as
// lowercase hex so the frame stays one ASCII line. Any other id is refused
// before connecting, with its own error rather than the host's.
const STREAM_ID_LIMIT = 512;
function streamHex(streamId: string) {
  const bytes = Buffer.from(streamId, "utf8");
  if (
    bytes.length === 0 ||
    bytes.length > STREAM_ID_LIMIT ||
    streamId.includes("\0") ||
    bytes.toString("utf8") !== streamId
  )
    throw new Error("Stream id is not one the projection host accepts.");
  return bytes.toString("hex");
}

const RETRY = (projection: HostProjection) =>
  ownerPattern(
    projection,
    String.raw`retry OWNER ([1-9]\d{0,18}) (0|[1-9]\d{0,15}) (0|[1-9]\d{0,15}) (resolved|already-resolved|transient|poison|deferred|cascade|deadline)`,
  );
// "retry", owner, fence, two counts and the longest state, with separators.
const RETRY_REPLY_LIMIT = 160;

function parseRetry(frame: string, projection: HostProjection): RetryReply {
  const refused = refusal(frame);
  if (refused) return refused;
  const match = RETRY(projection).exec(frame);
  if (!match) throw unavailable();
  const fencingToken = BigInt(match[2]!);
  const inspected = Number(match[3]);
  const applied = Number(match[4]);
  const word = match[5]!;
  if (
    fencingToken > MAX_I64 ||
    !Number.isSafeInteger(inspected) ||
    applied > inspected ||
    (word === "already-resolved" && inspected !== 0)
  )
    throw unavailable();
  const state = word === "resolved" || word === "already-resolved" ? word : "still-blocked";
  return {
    kind: "retry",
    ownerId: match[1]!,
    fencingToken,
    inspected,
    applied,
    state,
    ...(state === "still-blocked" ? { reason: word as StillBlockedReason } : {}),
  };
}

// A multi-source group's pass names how many members ran (at most MEMBER_LIMIT),
// then each one's checkpoint and events applied. It begins with `waiting` when an
// event of one of them waits for another projection.
const GROUP_APPLIED = (projection: HostProjection) =>
  ownerPattern(
    projection,
    String.raw`(?:applied|waiting) OWNER ([1-9]\d{0,18}) ([1-9])((?: (?:0|[1-9]\d{0,18}) (?:0|[1-9]\d{0,2}))+)`,
  );
const GROUP_RECOVERY = (projection: HostProjection) =>
  ownerPattern(
    projection,
    String.raw`recovery OWNER ([1-9]\d{0,18}) (current|reset|replayed ([1-9])((?: (?:0|[1-9]\d{0,18}) (?:0|[1-9]\d{0,8}))+)|completed ([1-9])((?: (?:0|[1-9]\d{0,18}))+))`,
  );
// "recovery", owner, fence and nine members' checkpoints and counts: at most 367 bytes.
const GROUP_REPLY_LIMIT = 512;

// The numbers after a member count, in `width`-sized receipts.
function receipts(count: string, fields: string, width: 1 | 2, members: number): bigint[][] {
  const numbers = fields.trim().split(" ").map(BigInt);
  const n = Number(count);
  if (n > members || numbers.length !== n * width || numbers.some((value) => value > MAX_I64)) throw unavailable();
  return Array.from({ length: n }, (_, i) => numbers.slice(i * width, (i + 1) * width));
}

function parseGroupReply(
  frame: string,
  projection: HostProjection,
  members: number,
  budgets: readonly number[],
): GroupProjectionReply {
  const refused = refusal(frame);
  if (refused) return refused;
  const match = GROUP_APPLIED(projection).exec(frame);
  if (!match) throw unavailable();
  const fencingToken = BigInt(match[2]!);
  if (fencingToken > MAX_I64) throw unavailable();
  // A cascading member may also have committed up to its budget of refreshes for the event it stopped at.
  const ran = receipts(match[3]!, match[4]!, 2, members).map(([checkpoint, processed], i) => {
    const budget = BigInt(budgets[i] ?? 0);
    if (processed! > BigInt(PAGE_LIMIT) + budget || processed! > checkpoint! + budget) throw unavailable();
    return Object.freeze({ checkpoint: checkpoint!, processed: Number(processed) });
  });
  return {
    kind: "applied",
    ownerId: match[1]!,
    fencingToken,
    members: Object.freeze(ran),
    ...(frame.startsWith("waiting ") ? { waits: true as const } : {}),
  };
}

function parseGroupRecovery(frame: string, projection: HostProjection, members: number): GroupRecoveryReply {
  const refused = refusal(frame);
  if (refused) return refused;
  const match = GROUP_RECOVERY(projection).exec(frame);
  if (!match) throw unavailable();
  const fencingToken = BigInt(match[2]!);
  if (fencingToken > MAX_I64) throw unavailable();
  const step = match[3]!.split(" ")[0] as "current" | "reset" | "replayed" | "completed";
  const replayed =
    match[4] === undefined
      ? undefined
      : receipts(match[4], match[5]!, 2, members).map(([checkpoint, processed]) =>
          Object.freeze({ checkpoint: checkpoint!, processed: Number(processed) }),
        );
  const completed =
    match[6] === undefined
      ? undefined
      : receipts(match[6], match[7]!, 1, members).map(([checkpoint]) => Object.freeze({ checkpoint: checkpoint! }));
  const receipt = replayed ?? completed;
  return {
    kind: "recovery",
    ownerId: match[1]!,
    fencingToken,
    step,
    ...(receipt === undefined ? {} : { members: Object.freeze(receipt) }),
  };
}

export function createCategoryProjectionSocket(path: string | (() => string)): ProjectionPort {
  return createProjectionSocket(path, "category");
}

/** A client for one projection's socket on the native host; it sends only that projection's run verb. */
/** `path` may name the endpoint at each connection: a restarted Windows development host listens on new pipes. */
export function createProjectionSocket(
  path: string | (() => string),
  projection: HostProjection,
  cascadeBudget: number = hostCascadeBudget(projection),
): ProjectionPort {
  // At most one chunk beyond a page: the runners' budgets are a few hundred refreshes.
  if (!Number.isSafeInteger(cascadeBudget) || cascadeBudget < 0 || cascadeBudget > MAX_CASCADE_BUDGET)
    throw unavailable();
  const { request, verbs } = projectionConnection(path, projection, 1);
  return {
    probe: async (verb, signal) => {
      if ((verb !== "live" && verb !== "ready") || (await request(verb, signal)) !== verb + "\n") throw unavailable();
    },
    attest: async (signal) => {
      const frame = await request("fingerprint", signal);
      if (!FINGERPRINT.test(frame)) throw unavailable();
      return frame;
    },
    run: async (fingerprint, signal) => {
      if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
      return read(await request(verbs.run, signal, fingerprint), (frame) =>
        parseReply(frame, projection, cascadeBudget),
      );
    },
    // The host recovers each group it serves: category by replay alone, search
    // by rebuilding its index from the mirrors and replaying (generation cutover).
    recover: async (fingerprint, signal, step = "recover") => {
      if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
      if (step !== "recover" && step !== "rebuild") throw unavailable();
      return read(await request(step === "rebuild" ? verbs.rebuild : verbs.recover, signal, fingerprint), (frame) =>
        parseRecovery(frame, projection),
      );
    },
    // The stream id travels as hex, before the fingerprint the host checks.
    retry: async (fingerprint, signal, streamId) => {
      if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
      return read(await request(verbs.retry, signal, `${streamHex(streamId)} ${fingerprint}`), (frame) =>
        parseRetry(frame, projection),
      );
    },
  };
}

/**
 * A client for a multi-source group's socket on the native host: the same verbs,
 * with each member's receipt in a reply and the member's index in a retry. A
 * group whose members cascade gives each member's budget, in member order (0 for
 * a member that does not cascade).
 */
export function createGroupProjectionSocket(
  path: string | (() => string),
  projection: HostProjection,
  members: number,
  cascadeBudgets: readonly number[] = [],
): GroupProjectionPort {
  if (!Number.isSafeInteger(members) || members < 2 || members > MEMBER_LIMIT) throw unavailable();
  if (cascadeBudgets.length !== 0 && cascadeBudgets.length !== members) throw unavailable();
  if (!cascadeBudgets.every((budget) => validCascadeBudget(budget, 0))) throw unavailable();
  const budgets = Object.freeze([...cascadeBudgets]);
  const { request, verbs } = projectionConnection(path, projection, members);
  const expected = (fingerprint: string) => {
    if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
  };
  return {
    members,
    probe: async (verb, signal) => {
      if ((verb !== "live" && verb !== "ready") || (await request(verb, signal)) !== verb + "\n") throw unavailable();
    },
    attest: async (signal) => {
      const frame = await request("fingerprint", signal);
      if (!FINGERPRINT.test(frame)) throw unavailable();
      return frame;
    },
    run: async (fingerprint, signal) => {
      expected(fingerprint);
      return read(await request(verbs.run, signal, fingerprint), (frame) =>
        parseGroupReply(frame, projection, members, budgets),
      );
    },
    recover: async (fingerprint, signal, step = "recover") => {
      expected(fingerprint);
      if (step !== "recover" && step !== "rebuild") throw unavailable();
      return read(await request(step === "rebuild" ? verbs.rebuild : verbs.recover, signal, fingerprint), (frame) =>
        parseGroupRecovery(frame, projection, members),
      );
    },
    retry: async (fingerprint, signal, member, streamId) => {
      expected(fingerprint);
      if (!Number.isSafeInteger(member) || member < 0 || member >= members) throw unavailable();
      return read(await request(verbs.retry, signal, `${member} ${streamHex(streamId)} ${fingerprint}`), (frame) =>
        parseRetry(frame, projection),
      );
    },
  };
}

/**
 * What one run of a hosted scheduled job did: `ran` of the `due` items (fewer when
 * the pass had used half its time; the rest stay due) and how many `acted`, that is
 * changed something. `not-due` means its interval has not passed since the last
 * claim, by either runtime; `contended` that another worker holds its lease.
 * `failed` names up to eight items that failed without ending the pass, each with
 * the database's SQLSTATE if it gave one. `amounts` are up to four the pass measured,
 * each under a name that ends in `Amount`, for the worker to log.
 */
export type JobReply =
  | Readonly<{
      kind: "ran";
      due: number;
      ran: number;
      acted: number;
      failed?: readonly FailedJobItem[];
      amounts?: Readonly<Record<string, string>>;
    }>
  | Readonly<{ kind: "not-due" | "contended" | "failed" }>;

export type FailedJobItem = Readonly<{ item: string; code: string | null }>;

/** A scheduled job's socket. A job has no checkpoint, so nothing to recover, rebuild or retry. */
export type JobPort = Readonly<{
  attest: (signal: AbortSignal) => Promise<string>;
  /** Runs the job once only if the host still attests exactly `fingerprint`. */
  run: (fingerprint: string, signal: AbortSignal) => Promise<JobReply>;
}>;

// Why an item failed: the server's SQLSTATE, or the job's own words for it, which can
// end in a provider's status and error type (`ses-refused-429-TooManyRequestsException`).
const JOB_FAILURE = "[0-9A-Z]{5}|unrenderable|[a-z]{2,20}(?:-[a-z]{2,20}){1,3}(?:-\\d{3}(?:-[0-9A-Za-z]{1,64})?)?";
const JOB_RAN = new RegExp(
  "^ran (0|[1-9]\\d{0,8}) (0|[1-9]\\d{0,8}) (0|[1-9]\\d{0,8})" +
    `((?: [0-9A-Za-z._-]{1,96}=(?:-|${JOB_FAILURE})){0,8})` +
    "((?: [a-z][A-Za-z]{0,25}Amount:-?\\d{1,12}\\.\\d{2}){0,4})\n$",
  "u",
);
// The longest pass the pattern admits: eight failed items and four amounts.
const JOB_REPLY_LIMIT = 2560;

export function parseJobReply(frame: string): JobReply {
  if (frame === "not-due\n") return { kind: "not-due" };
  if (frame === "contended\n") return { kind: "contended" };
  if (frame === "failed\n") return { kind: "failed" };
  const match = JOB_RAN.exec(frame);
  if (!match) throw unavailable();
  const [due, ran, acted] = match.slice(1, 4).map(Number) as [number, number, number];
  const failed = match[4]!
    .split(" ")
    .slice(1)
    .map((named) => {
      const [item, code] = named.split("=") as [string, string];
      return { item, code: code === "-" ? null : code };
    });
  const amounts = match[5]!
    .split(" ")
    .slice(1)
    .map((named) => named.split(":") as [string, string]);
  if (ran + failed.length > due || acted > ran) throw unavailable();
  return {
    kind: "ran",
    due,
    ran,
    acted,
    ...(failed.length > 0 ? { failed } : {}),
    ...(amounts.length > 0 ? { amounts: Object.fromEntries(amounts) } : {}),
  };
}

/** A client for one scheduled job's socket on the native host; it sends only that job's run verb. */
export function createJobSocket(path: string | (() => string), job: string): JobPort {
  if (!JOB_NAME.test(job)) throw unavailable();
  const request = hostConnection(path);
  return {
    attest: async (signal) => {
      const frame = await request("fingerprint\n", signal, FINGERPRINT_REQUEST);
      if (!FINGERPRINT.test(frame)) throw unavailable();
      return frame;
    },
    run: async (fingerprint, signal) => {
      if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
      const frame = await request(`${job}.run ${fingerprint}`, signal, {
        deadlineMs: PASS_DEADLINE_MS,
        replyLimit: JOB_REPLY_LIMIT,
      });
      return read(frame, parseJobReply);
    },
  };
}

/** The native host's idle check, which only reads. */
export type IdlePort = Readonly<{
  attest: (signal: AbortSignal) => Promise<string>;
  /**
   * What is stored of every group the host serves, as its lines (see restingLines), or
   * `unread <context>` for a context it could not read. Only while the host still attests
   * exactly `fingerprint`.
   */
  check: (fingerprint: string, signal: AbortSignal) => Promise<readonly string[]>;
}>;

// The host gives each context 800 ms, all at once. A line has the names of one group or
// checkpoint, so hundreds of groups take well under the limit.
const IDLE_REQUEST: HostRequest = Object.freeze({ deadlineMs: 2_500, replyLimit: 262_144 });
// Whole only with its last line.
const IDLE_REPLY = /^(?:(?:head|group|member|unread) [\x21-\x7e]+(?: [\x21-\x7e]+)*\n)*end\n$/u;

/** A client for the idle check's socket on the native host. */
export function createIdleSocket(path: string | (() => string)): IdlePort {
  const request = hostConnection(path);
  return {
    attest: async (signal) => {
      const frame = await request("fingerprint\n", signal, FINGERPRINT_REQUEST);
      if (!FINGERPRINT.test(frame)) throw unavailable();
      return frame;
    },
    check: async (fingerprint, signal) => {
      if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
      const frame = await request(`idle.check ${fingerprint}`, signal, IDLE_REQUEST);
      if (!IDLE_REPLY.test(frame)) throw unavailable();
      return frame.split("\n").slice(0, -2);
    },
  };
}

/** A schedule that runs while its connection is open. */
export type ScheduleRun = Readonly<{
  /** Once the connection has ended, however it did. */
  ended: Promise<void>;
  /** Tells a groups' schedule that a source was written. It looks there at once, within limits of its own. */
  look: (sourceContextName: string) => void;
  /** Lets the turn under way finish, after which the host ends the connection. */
  stop: () => void;
  /** Hangs up, which stops the schedule too. */
  kill: () => void;
}>;

/** The native host's schedule of its own groups' passes. */
export type SchedulePort = Readonly<{
  attest: (signal: AbortSignal) => Promise<string>;
  /**
   * Waits for the turn a group has and keeps the schedule away from it until the returned
   * function is called. Undefined while the group recovers, or its databases cannot be used.
   */
  hold: (fingerprint: string, group: string, signal: AbortSignal) => Promise<(() => void) | undefined>;
  /**
   * Schedules the groups that `lines` name. `onLine` gets `started`, `busy` while an earlier
   * schedule still ends, or `refused`, and after `started` a line for each event.
   */
  run: (fingerprint: string, lines: readonly string[], onLine: (line: string) => void) => ScheduleRun;
  /** The same for the jobs that `lines` name, beside or without the groups. */
  runJobs: (fingerprint: string, lines: readonly string[], onLine: (line: string) => void) => ScheduleRun;
}>;

/** A client for the schedule's socket on the native host. */
export function createScheduleSocket(path: string | (() => string)): SchedulePort {
  const request = hostConnection(path);
  const endpoint = typeof path === "function" ? path : () => path;
  const attested = (fingerprint: string) => {
    if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
    return fingerprint;
  };
  const running =
    (verb: "schedule.run" | "jobs.run"): SchedulePort["run"] =>
    (fingerprint, lines, onLine) => {
      const text = [`${verb} ${attested(fingerprint)}`, ...lines.map((line) => line + "\n")].join("");
      const connection = conversation(endpoint(), text, onLine);
      return {
        ended: connection.ended,
        look: (sourceContextName) => {
          if (CONTEXT.test(sourceContextName)) connection.write(`look ${sourceContextName}\n`);
        },
        stop: () => connection.write("stop\n"),
        kill: connection.kill,
      };
    };
  return {
    attest: async (signal) => {
      const frame = await request("fingerprint\n", signal, FINGERPRINT_REQUEST);
      if (!FINGERPRINT.test(frame)) throw unavailable();
      return frame;
    },
    hold: (fingerprint, group, signal) =>
      new Promise((resolve, reject) => {
        // Nothing was sent.
        if (signal.aborted) throw new ProjectionRequestNotRunError();
        const settle = (answer: () => void) => {
          signal.removeEventListener("abort", giveUp);
          answer();
        };
        const connection = conversation(endpoint(), `schedule.hold ${group} ${attested(fingerprint)}`, (line) => {
          if (line !== "held") connection.kill();
          settle(() => {
            if (line === "held") resolve(connection.kill);
            else if (line === "busy") resolve(undefined);
            else reject(new ProjectionRequestNotRunError());
          });
        });
        const giveUp = () => connection.kill();
        signal.addEventListener("abort", giveUp, { once: true });
        // Whatever ends it before the answer ran nothing.
        void connection.ended.then(() => settle(() => reject(new ProjectionRequestNotRunError())));
      }),
    run: running("schedule.run"),
    runJobs: running("jobs.run"),
  };
}

// The longest line either side sends names every subscription of one group.
const LINE_LIMIT = 65_536;

/** A connection that stays open: sends `text`, then reads lines until either side hangs up. */
function conversation(path: string, text: string, onLine: (line: string) => void) {
  const socket = net.createConnection({ path });
  socket.setEncoding("utf8");
  const kill = () => {
    socket.destroy();
  };
  let rest = "";
  socket.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    if (rest.length > LINE_LIMIT) return kill();
    for (const line of lines) if (!socket.destroyed) onLine(line);
  });
  // An error ends in close too.
  socket.on("error", () => {});
  const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.write(text);
  return { ended, kill, write: (line: string) => void (socket.destroyed || socket.write(line)) };
}

/** One request at a time on a projection's socket; a group of several members' replies may be longer. */
function projectionConnection(path: string | (() => string), projection: HostProjection, members: number) {
  if (!hostProjectionName(projection)) throw unavailable();
  const run = `${projection}.run` as const;
  const recover = `${projection}.recover` as const;
  const rebuild = `${projection}.rebuild` as const;
  const retry = `${projection}.retry` as const;
  const send = hostConnection(path);
  const request = async (
    verb:
      | `${HostProjection}.run`
      | `${HostProjection}.recover`
      | `${HostProjection}.rebuild`
      | `${HostProjection}.retry`
      | "fingerprint"
      | "live"
      | "ready",
    signal: AbortSignal,
    argument?: string,
  ) => {
    const line = argument === undefined ? verb + "\n" : `${verb} ${argument}`;
    if (verb === "fingerprint") return send(line, signal, FINGERPRINT_REQUEST);
    const leased = verb === run || verb === recover || verb === rebuild || verb === retry;
    return send(line, signal, {
      deadlineMs: leased ? PASS_DEADLINE_MS : PROBE_DEADLINE_MS,
      replyLimit: verb === retry ? RETRY_REPLY_LIMIT : members > 1 && leased ? GROUP_REPLY_LIMIT : REPLY_LIMIT,
    });
  };
  return { request, verbs: { run, recover, rebuild, retry } };
}

type HostRequest = Readonly<{ deadlineMs: number; replyLimit: number }>;
const PROBE_DEADLINE_MS = 5_000;
const REPLY_LIMIT = 128;
const FINGERPRINT_REQUEST: HostRequest = Object.freeze({
  deadlineMs: PROBE_DEADLINE_MS,
  replyLimit: FINGERPRINT_LIMIT,
});

/** Sends one newline-ended line at a time to a host socket and reads its whole reply. */
function hostConnection(path: string | (() => string)) {
  const endpoint = typeof path === "function" ? path : () => path;
  let busy = false;
  return async (line: string, signal: AbortSignal, { deadlineMs, replyLimit }: HostRequest) => {
    // Nothing was sent.
    if (busy || signal.aborted) throw new ProjectionRequestNotRunError();
    busy = true;
    try {
      return await new Promise<string>((resolve, reject) => {
        const target = endpoint();
        const pipe = target.startsWith("\\\\.\\pipe\\");
        const socket = net.createConnection({ path: target, allowHalfOpen: true });
        let frame = "";
        const fail = (error: Error = unavailable()) => {
          socket.destroy();
          reject(error);
        };
        const giveUp = () => fail();
        const timer = setTimeout(giveUp, deadlineMs);
        signal.addEventListener("abort", giveUp, { once: true });
        // The host runs a line only once all of it has arrived, so one that could not
        // connect or be written did not run. This process stalling past the host's 2 s
        // limit ends that way: the host has hung up before the line is written.
        socket.once("error", ({ syscall }: NodeJS.ErrnoException) =>
          fail(
            syscall === "connect" || (syscall === "write" && !pipe) ? new ProjectionRequestNotRunError() : undefined,
          ),
        );
        socket.once("close", () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", giveUp);
          reject(unavailable());
        });
        socket.on("data", (chunk: Buffer) => {
          if (frame.length + chunk.length > replyLimit) return fail();
          frame += chunk.toString("latin1");
        });
        socket.once("end", () => {
          if (signal.aborted) return fail();
          if (frame === REFUSED) return fail(new ProjectionRequestNotRunError());
          resolve(frame);
          socket.destroy();
        });
        // A named pipe (a Windows development host) cannot half-close: ending it closes
        // the reply's way back too, so the host reads the frame to its newline instead.
        if (pipe) socket.write(line);
        else socket.end(line);
      });
    } catch (error) {
      throw error instanceof ProjectionRequestNotRunError ? error : unavailable();
    } finally {
      busy = false;
    }
  };
}
