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
const BUILD = /^[A-Za-z0-9._-]{1,64}$/u;
// A DNS name and nonzero port, as the host's connector accepts and formats them.
const SERVER = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?:[1-9]\d{0,4}$/u;
// Both sides bound the line; the host never starts with a longer one.
const FINGERPRINT_LIMIT = 4096;
const FINGERPRINT = /^fingerprint v1 [\x21-\x7e ]+\n$/u;

/** The projections the native Discovery host serves, each on its own socket. */
export type HostProjection = "category" | "search";
/** A setting the host attests because it changes what a projection writes. */
export type HostSetting = "aliases=on" | "aliases=off";

/**
 * The exact fingerprint line a projection host must attest for this worker: the
 * same build, replay contract, setting and database names the worker configured
 * it with. The category projection has no setting.
 */
export function categoryHostFingerprint(
  input: Readonly<{
    build: string;
    binding: ProjectionBinding;
    setting?: HostSetting;
    databases: Readonly<{
      catalog: CategoryHostDatabase;
      discovery: CategoryHostDatabase;
      control: CategoryHostDatabase;
    }>;
  }>,
) {
  const { build, binding, databases, setting } = input;
  const named = (name: "catalog" | "discovery" | "control") => {
    const { database, schema, role, server } = databases[name];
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
      ...(setting === undefined ? [] : [setting]),
      named("catalog"),
      named("discovery"),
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
});
// A pass reads at most one page of events.
const PAGE_LIMIT = 100;

const APPLIED = {
  category: /^applied (native-category-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,18}) (0|[1-9]\d{0,2})\n$/u,
  search: /^applied (native-search-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,18}) (0|[1-9]\d{0,2})\n$/u,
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

export function createCategoryProjectionSocket(path: string): ProjectionPort {
  return createProjectionSocket(path, "category");
}

/** A client for one projection's socket on the native host; it sends only that projection's run verb. */
export function createProjectionSocket(path: string, projection: HostProjection): ProjectionPort {
  const run = `${projection}.run` as const;
  const recover = `${projection}.recover` as const;
  const rebuild = `${projection}.rebuild` as const;
  let busy = false;
  const request = async (
    verb:
      | `${HostProjection}.run`
      | `${HostProjection}.recover`
      | `${HostProjection}.rebuild`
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
        const socket = net.createConnection({ path, allowHalfOpen: true });
        let frame = "";
        const fail = () => {
          socket.destroy();
          reject(unavailable());
        };
        const timer = setTimeout(fail, verb === run || verb === recover || verb === rebuild ? PASS_DEADLINE_MS : 5_000);
        signal.addEventListener("abort", fail, { once: true });
        socket.once("error", fail);
        socket.once("close", () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", fail);
          reject(unavailable());
        });
        socket.on("data", (chunk: Buffer) => {
          if (frame.length + chunk.length > (verb === "fingerprint" ? FINGERPRINT_LIMIT : 128)) return fail();
          frame += chunk.toString("latin1");
        });
        socket.once("end", () => {
          if (signal.aborted) return fail();
          resolve(frame);
          socket.destroy();
        });
        socket.end(argument === undefined ? verb + "\n" : `${verb} ${argument}`);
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
  };
}
