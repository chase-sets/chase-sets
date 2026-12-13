import net from "node:net";
import type { ProjectionBinding } from "./projection-dispatch";
import { createProjectionGroupRunnerLeaseName } from "./worker-lease";

export type ProjectionReply =
  | Readonly<{ kind: "applied"; ownerId: string; fencingToken: bigint; checkpoint: bigint; processed: number }>
  | Readonly<{ kind: "contended" | "failed" }>;

export type ProjectionPort = Readonly<{
  probe: (verb: "live" | "ready", signal: AbortSignal) => Promise<void>;
  /** The host's fingerprint line, answered only after its startup verification. */
  attest: (signal: AbortSignal) => Promise<string>;
  /** Runs one pass only if the host still attests exactly `fingerprint`. */
  run: (fingerprint: string, signal: AbortSignal) => Promise<ProjectionReply>;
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

/**
 * The exact fingerprint line a category host must attest for this worker: the
 * same build, replay contract and database names the worker configured it with.
 */
export function categoryHostFingerprint(
  input: Readonly<{
    build: string;
    binding: ProjectionBinding;
    databases: Readonly<{
      catalog: CategoryHostDatabase;
      discovery: CategoryHostDatabase;
      control: CategoryHostDatabase;
    }>;
  }>,
) {
  const { build, binding, databases } = input;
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
  if (!BUILD.test(build)) throw unavailable();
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
      named("catalog"),
      named("discovery"),
      named("control"),
    ].join(" ") + "\n";
  if (line.length > FINGERPRINT_LIMIT || !FINGERPRINT.test(line)) throw unavailable();
  return line;
}

function parseReply(frame: string): ProjectionReply {
  if (frame === "contended\n") return { kind: "contended" };
  if (frame === "failed\n") return { kind: "failed" };
  const match = /^applied (native-category-[0-9a-f]{32}) ([1-9]\d{0,18}) (0|[1-9]\d{0,18}) (0|[1-9]\d{0,2})\n$/u.exec(
    frame,
  );
  if (!match) throw unavailable();
  const fencingToken = BigInt(match[2]!);
  const checkpoint = BigInt(match[3]!);
  const processed = Number(match[4]);
  if (fencingToken > MAX_I64 || checkpoint > MAX_I64 || processed > 100 || BigInt(processed) > checkpoint)
    throw unavailable();
  return { kind: "applied", ownerId: match[1]!, fencingToken, checkpoint, processed };
}

export function createCategoryProjectionSocket(path: string): ProjectionPort {
  let busy = false;
  const request = async (
    verb: "category.run" | "fingerprint" | "live" | "ready",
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
        const timer = setTimeout(fail, verb === "category.run" ? PASS_DEADLINE_MS : 5_000);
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
      return parseReply(await request("category.run", signal, fingerprint));
    },
  };
}
