import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

// Drives the built worker and its bundled product runtime against a loopback fake portal. Only chrome.* is
// stubbed. fetch is the real one, so every socket that is not loopback is refused while a suite runs.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const run = promisify(execFile);
type Listener = (...args: unknown[]) => unknown;

type Deadline = { ms: number; armed: boolean; fired: boolean; fire: () => void };
type Repeat = { ms: number; active: boolean; fire: () => unknown };
export type ClockState = {
  mono: number;
  sleeps: number[];
  duringSleep: null | (() => unknown);
  /** Every per-request deadline the worker armed, in order. */
  deadlines: Deadline[];
  /** Every repeating call the worker started, in order. */
  repeats: Repeat[];
  /** The time limit of the request in flight runs out. */
  expire: () => void;
};
export const wallBase = Date.UTC(2026, 11, 21, 15, 0, 0);
export const firstStart = 250_000;
export function fakeClock() {
  const state: ClockState = {
    mono: firstStart,
    sleeps: [],
    duringSleep: null,
    deadlines: [],
    repeats: [],
    expire: () => {
      const armed = state.deadlines.filter((deadline) => deadline.armed);
      if (armed.length !== 1) throw new Error(`expected one armed deadline, found ${armed.length}`);
      state.mono += armed[0]!.ms;
      armed[0]!.fired = true;
      armed[0]!.fire();
    },
  };
  const clock = {
    timer: (ms: number, fire: () => void) => {
      const deadline: Deadline = { ms, armed: true, fired: false, fire };
      state.deadlines.push(deadline);
      return () => {
        deadline.armed = false;
      };
    },
    repeat: (ms: number, fire: () => unknown) => {
      const repeat: Repeat = { ms, active: true, fire };
      state.repeats.push(repeat);
      return () => {
        repeat.active = false;
      };
    },
    wall: () => wallBase + state.mono,
    monotonic: () => state.mono,
    sleep: async (ms: number) => {
      state.sleeps.push(ms);
      state.mono += ms;
      await state.duringSleep?.();
    },
  };
  return { state, clock };
}

export type Storage = { data: Record<string, unknown>; failGet: boolean; failSet: boolean };
function chromeStub(storage: Storage) {
  const listeners = { message: [] as Listener[], connect: [] as Listener[] };
  const ignore = { addListener: () => {} };
  const apis: Record<string, unknown> = {
    debugger: {
      onEvent: ignore,
      onDetach: ignore,
      attach: async () => {
        throw new Error("the Move to Live run never attaches the debugger");
      },
      detach: async () => {},
      sendCommand: async () => ({}),
    },
    tabs: { query: async () => [] },
    action: { onClicked: ignore },
    storage: {
      local: {
        get: async (key: string) => {
          if (storage.failGet) throw new Error("storage read failed for Harness");
          return key in storage.data ? { [key]: structuredClone(storage.data[key]) } : {};
        },
        set: async (items: Record<string, unknown>) => {
          if (storage.failSet) throw new Error("storage write failed for Harness");
          Object.assign(storage.data, structuredClone(items));
        },
      },
    },
    runtime: {
      onMessage: { addListener: (listener: Listener) => listeners.message.push(listener) },
      onConnect: { addListener: (listener: Listener) => listeners.connect.push(listener) },
      openOptionsPage: () => {},
      getPlatformInfo: async () => ({ os: "win", arch: "x86-64" }),
    },
  };
  // Any chrome API beyond these namespaces throws, so the worker cannot quietly reach another one.
  const chrome = new Proxy(apis, {
    get(target, key) {
      if (typeof key !== "string" || !(key in target)) throw new Error(`unstubbed-chrome-api:${String(key)}`);
      return target[key];
    },
  });
  return { chrome, listeners };
}

const globals = globalThis as unknown as Record<string, unknown>;
const realConnect = net.Socket.prototype.connect;
let scratch = "";
let buildDir = "";
let instances = 0;

/** Refuses every socket that is not loopback and builds the extension once into a scratch directory. */
export async function buildProbe(): Promise<string> {
  const loopback = new Set(["127.0.0.1", "localhost", "::1"]);
  net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: unknown[]) {
    const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = first && typeof first === "object" ? (first as { path?: unknown; host?: string }) : null;
    const host =
      typeof first === "number"
        ? typeof args[1] === "string"
          ? args[1]
          : "localhost"
        : options && typeof options.path !== "string"
          ? (options.host ?? "localhost")
          : "localhost";
    if (!loopback.has(host)) throw new Error("non-loopback-socket-refused");
    return (realConnect as Listener).apply(this, args) as net.Socket;
  } as typeof net.Socket.prototype.connect;
  scratch = await mkdtemp(join(tmpdir(), "probe-move-worker-"));
  buildDir = join(scratch, "build");
  await run(process.execPath, ["build.mjs", buildDir], { cwd: packageRoot });
  return buildDir;
}
export async function removeProbeBuild(): Promise<void> {
  net.Socket.prototype.connect = realConnect;
  if (scratch.startsWith(tmpdir())) await rm(scratch, { recursive: true, force: true });
}
export function clearWorkerGlobals(): void {
  delete globals.chrome;
}

export type PortMessage = Readonly<{ type?: string; result?: unknown }>;
/** A fresh service worker on the given extension storage, as Chrome starts one. */
export async function loadWorker(origin: string, clock: ReturnType<typeof fakeClock>["clock"], storage: Storage) {
  const stub = chromeStub(storage);
  globals.chrome = stub.chrome;
  globals.__qualificationProbeHarness = { origin, clock };
  const dir = join(scratch, `worker-${++instances}`);
  await mkdir(dir);
  for (const file of ["worker.js", "product-runtime.js"]) await cp(join(buildDir, file), join(dir, file));
  try {
    await import(/* @vite-ignore */ pathToFileURL(join(dir, "worker.js")).href);
  } finally {
    delete globals.__qualificationProbeHarness;
  }
  /** A one-off message, as the options page sends its commands. */
  const send = (message: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((done, fail) => {
      const kept = stub.listeners.message[0]!(message, {}, done);
      if (kept !== true) fail(new Error("message-channel-not-kept-open"));
    });
  /** The options page's long-lived port, as the worker sees it. */
  const connect = (name = "qualification-probe-options") => {
    const toWorker: Listener[] = [];
    const onClose: Listener[] = [];
    const results: PortMessage[] = [];
    const waiting: ((value: PortMessage) => void)[] = [];
    let open = true;
    const port = {
      name,
      onMessage: { addListener: (listener: Listener) => toWorker.push(listener) },
      onDisconnect: { addListener: (listener: Listener) => onClose.push(listener) },
      postMessage: (message: PortMessage) => {
        if (!open) throw new Error("Attempting to use a disconnected port object");
        if (message?.type === "pong") return;
        const next = waiting.shift();
        if (next) next(message);
        else results.push(message);
      },
      disconnect: () => {
        open = false;
      },
    };
    stub.listeners.connect[0]!(port);
    return {
      send: (message: unknown) => toWorker.forEach((listener) => listener(message, port)),
      /** The next result the worker posts on this port, with its message type. */
      next: () =>
        new Promise<PortMessage>((done) => {
          const ready = results.shift();
          if (ready) done(ready);
          else waiting.push(done);
        }),
      close: () => {
        open = false;
        onClose.forEach((listener) => listener(port));
      },
    };
  };
  return { send, connect };
}
