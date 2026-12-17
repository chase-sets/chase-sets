import net from "node:net";
import type { ProjectionBinding } from "./projection-dispatch";
import { createProjectionGroupRunnerLeaseName } from "./worker-lease";

export type ProjectionReply =
  | Readonly<{ kind: "applied"; ownerId: string; fencingToken: bigint; checkpoint: bigint; processed: number }>
  | Readonly<{ kind: "contended" | "failed" }>;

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
  | Readonly<{ kind: "contended" | "failed" }>;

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
  | Readonly<{ kind: "contended" | "failed" }>;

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

function unavailable() {
  return new Error("Projection host unavailable or invalid reply.");
}

/** `server` is the host:port the category host connects to for this database. */
export type CategoryHostDatabase = Readonly<{ database: string; schema: string; role: string; server: string }>;

const IDENTIFIER = /^(?!pg_)[a-z0-9_]{1,63}$/u;
// A bounded context name, as the line names its source database.
const CONTEXT = /^[a-z][a-z0-9-]{0,62}$/u;
const BUILD = /^[A-Za-z0-9._-]{1,64}$/u;
// A DNS name and nonzero port, as the host's connector accepts and formats them.
const SERVER = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?:[1-9]\d{0,4}$/u;
// Both sides bound the line; the host never starts with a longer one.
const FINGERPRINT_LIMIT = 4096;
const FINGERPRINT = /^fingerprint v1 [\x21-\x7e ]+\n$/u;

/** The projections the native host serves, each on its own socket. */
export type HostProjection = "category" | "search" | "picker" | "allocation";
/** A setting the host attests because it changes what a projection writes. */
export type HostSetting = "aliases=on" | "aliases=off";

/** The contexts the native host's projections read from; each is a binding of its own. */
export type HostSource = "catalog" | "collections" | "inventory";
/**
 * The databases the worker configured the host with: Discovery, the control
 * plane, and the source each hosted projection reads (Inventory is also the
 * allocation's target).
 */
export type HostDatabases = Readonly<
  { discovery: CategoryHostDatabase; control: CategoryHostDatabase } & Partial<Record<HostSource, CategoryHostDatabase>>
>;

// A stream prefix the line names: printable, without a space or a comma.
const STREAM_PREFIX = /^[\x21-\x2b\x2d-\x7e]{1,63}$/u;

/**
 * The exact fingerprint line a projection host must attest for this worker: the
 * same build, replay contract, stream prefixes, setting and database names the
 * worker configured it with, naming the projection's own source and target
 * bindings (once when they are the same database). Only search has a setting.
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
  // A binding names only the source database it was configured with, never Discovery or control.
  if (!CONTEXT.test(source) || source === "discovery" || source === "control" || !Object.hasOwn(databases, source))
    throw unavailable();
  // It writes Discovery, or the source context it reads (the allocation's Inventory).
  if (target !== "discovery" && target !== source) throw unavailable();
  const prefixes = binding.streamPrefixes ?? [];
  if (!prefixes.every((prefix) => STREAM_PREFIX.test(prefix))) throw unavailable();
  const configuredDatabases: Readonly<Record<string, CategoryHostDatabase | undefined>> = databases;
  const named = (name: string) => {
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
  };
  if (!BUILD.test(build) || (setting !== undefined && setting !== "aliases=on" && setting !== "aliases=off"))
    throw unavailable();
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
      ...(setting === undefined ? [] : [setting]),
      named(source),
      ...(target === source ? [] : [discovery]),
      named("control"),
    ].join(" ") + "\n";
  if (line.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(line)) throw unavailable();
  return line;
}

/**
 * The most cascade refreshes one pass of each projection may commit beyond its
 * events: the runner's chunk budget, which a dispatcher binding repeats.
 */
export const HOST_CASCADE_BUDGET: Readonly<Record<HostProjection, number>> = Object.freeze({
  category: 0,
  search: 500,
  picker: 0,
  allocation: 0,
});
// A pass reads at most one page of events.
const PAGE_LIMIT = 100;

const APPLIED = {
  category: /^applied (native-category-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,18}) (0|[1-9]\d{0,2})\n$/u,
  search: /^applied (native-search-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,18}) (0|[1-9]\d{0,2})\n$/u,
  picker: /^applied (native-picker-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,18}) (0|[1-9]\d{0,2})\n$/u,
  allocation: /^applied (native-allocation-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,18}) (0|[1-9]\d{0,2})\n$/u,
} as const;

function parseReply(frame: string, projection: HostProjection): ProjectionReply {
  if (frame === "contended\n") return { kind: "contended" };
  if (frame === "failed\n") return { kind: "failed" };
  // Each socket's owner names its projection; another projection's receipt is refused.
  const match = APPLIED[projection].exec(frame);
  if (!match) throw unavailable();
  const fencingToken = BigInt(match[2]!);
  const checkpoint = BigInt(match[3]!);
  const processed = Number(match[4]);
  const budget = HOST_CASCADE_BUDGET[projection];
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
const RECOVERY = {
  category:
    /^recovery (native-category-[0-9a-f]{32}) ([1-9]\d{0,18}) (current|reset|replayed (0|[1-9]\d{0,18}) (0|[1-9]\d{0,8})|completed (0|[1-9]\d{0,18}))\n$/u,
  search:
    /^recovery (native-search-[0-9a-f]{32}) ([1-9]\d{0,18}) (current|reset|replayed (0|[1-9]\d{0,18}) (0|[1-9]\d{0,8})|completed (0|[1-9]\d{0,18}))\n$/u,
  picker:
    /^recovery (native-picker-[0-9a-f]{32}) ([1-9]\d{0,18}) (current|reset|replayed (0|[1-9]\d{0,18}) (0|[1-9]\d{0,8})|completed (0|[1-9]\d{0,18}))\n$/u,
  allocation:
    /^recovery (native-allocation-[0-9a-f]{32}) ([1-9]\d{0,18}) (current|reset|replayed (0|[1-9]\d{0,18}) (0|[1-9]\d{0,8})|completed (0|[1-9]\d{0,18}))\n$/u,
} as const;

function parseRecovery(frame: string, projection: HostProjection): RecoveryReply {
  if (frame === "contended\n") return { kind: "contended" };
  if (frame === "failed\n") return { kind: "failed" };
  const match = RECOVERY[projection].exec(frame);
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

const RETRY = {
  category:
    /^retry (native-category-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,15}) (0|[1-9]\d{0,15}) (resolved|already-resolved|transient|poison|deferred|cascade|deadline)\n$/u,
  search:
    /^retry (native-search-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,15}) (0|[1-9]\d{0,15}) (resolved|already-resolved|transient|poison|deferred|cascade|deadline)\n$/u,
  picker:
    /^retry (native-picker-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,15}) (0|[1-9]\d{0,15}) (resolved|already-resolved|transient|poison|deferred|cascade|deadline)\n$/u,
  allocation:
    /^retry (native-allocation-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,15}) (0|[1-9]\d{0,15}) (resolved|already-resolved|transient|poison|deferred|cascade|deadline)\n$/u,
} as const;
// "retry", owner, fence, two counts and the longest state, with separators.
const RETRY_REPLY_LIMIT = 160;

function parseRetry(frame: string, projection: HostProjection): RetryReply {
  if (frame === "contended\n") return { kind: "contended" };
  if (frame === "failed\n") return { kind: "failed" };
  const match = RETRY[projection].exec(frame);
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

export function createCategoryProjectionSocket(path: string | (() => string)): ProjectionPort {
  return createProjectionSocket(path, "category");
}

/** A client for one projection's socket on the native host; it sends only that projection's run verb. */
/** `path` may name the endpoint at each connection: a restarted Windows development host listens on new pipes. */
export function createProjectionSocket(path: string | (() => string), projection: HostProjection): ProjectionPort {
  const endpoint = typeof path === "function" ? path : () => path;
  const run = `${projection}.run` as const;
  const recover = `${projection}.recover` as const;
  const rebuild = `${projection}.rebuild` as const;
  const retry = `${projection}.retry` as const;
  let busy = false;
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
    if (busy || signal.aborted) throw unavailable();
    busy = true;
    try {
      return await new Promise<string>((resolve, reject) => {
        const target = endpoint();
        const pipe = target.startsWith("\\\\.\\pipe\\");
        const socket = net.createConnection({ path: target, allowHalfOpen: true });
        let frame = "";
        const fail = () => {
          socket.destroy();
          reject(unavailable());
        };
        const leased = verb === run || verb === recover || verb === rebuild || verb === retry;
        const timer = setTimeout(fail, leased ? PASS_DEADLINE_MS : 5_000);
        signal.addEventListener("abort", fail, { once: true });
        socket.once("error", fail);
        socket.once("close", () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", fail);
          reject(unavailable());
        });
        socket.on("data", (chunk: Buffer) => {
          const limit = verb === "fingerprint" ? FINGERPRINT_LIMIT : verb === retry ? RETRY_REPLY_LIMIT : 128;
          if (frame.length + chunk.length > limit) return fail();
          frame += chunk.toString("latin1");
        });
        socket.once("end", () => {
          if (signal.aborted) return fail();
          resolve(frame);
          socket.destroy();
        });
        const line = argument === undefined ? verb + "\n" : `${verb} ${argument}`;
        // A named pipe (a Windows development host) cannot half-close: ending it closes
        // the reply's way back too, so the host reads the frame to its newline instead.
        if (pipe) socket.write(line);
        else socket.end(line);
      });
    } catch {
      throw unavailable();
    } finally {
      busy = false;
    }
  };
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
      return parseReply(await request(run, signal, fingerprint), projection);
    },
    // The host recovers each group it serves: category by replay alone, search
    // by rebuilding its index from the mirrors and replaying (generation cutover).
    recover: async (fingerprint, signal, step = "recover") => {
      if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
      if (step !== "recover" && step !== "rebuild") throw unavailable();
      return parseRecovery(await request(step === "rebuild" ? rebuild : recover, signal, fingerprint), projection);
    },
    // The stream id travels as hex, before the fingerprint the host checks.
    retry: async (fingerprint, signal, streamId) => {
      if (fingerprint.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(fingerprint)) throw unavailable();
      return parseRetry(await request(retry, signal, `${streamHex(streamId)} ${fingerprint}`), projection);
    },
  };
}
