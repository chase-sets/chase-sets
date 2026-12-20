import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { chromeKeepAlive, createKeepAlive } from "../src/adapters/chrome-runtime";
import { chromeFixture } from "./chrome-test-support";

/**
 * Chrome ends an extension service worker 30 seconds after its last event or extension API call; an
 * in-flight fetch does not count. One keepalive per worker makes an API call every 20 seconds while any
 * holder needs it. Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.doUnmock("@chase-sets/channels/client");
  vi.resetModules();
});

describe("the worker keepalive", () => {
  it("pings every 20 seconds while held, once per tick for all holders, and stops at the last release", async () => {
    vi.useFakeTimers();
    const ping = vi.fn(async () => ({}));
    const acquire = createKeepAlive(ping);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).not.toHaveBeenCalled();
    const first = acquire();
    const second = acquire();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ping).toHaveBeenCalledTimes(1);
    first();
    // A repeated release never drops another holder.
    first();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ping).toHaveBeenCalledTimes(2);
    second();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(2);
    // It starts again for a later holder.
    const third = acquire();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ping).toHaveBeenCalledTimes(3);
    third();
  });

  it("swallows a failed or throwing ping", async () => {
    vi.useFakeTimers();
    const ping = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("synthetic-rejection"))
      .mockImplementationOnce(() => {
        throw new Error("synthetic-throw");
      })
      .mockResolvedValue({});
    const release = createKeepAlive(ping)();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(3);
    release();
  });

  it("calls chrome.runtime.getPlatformInfo, which needs no permission", async () => {
    vi.useFakeTimers();
    const getPlatformInfo = vi.fn(async () => ({ os: "win" }));
    vi.stubGlobal("chrome", { runtime: { getPlatformInfo } });
    const release = chromeKeepAlive()();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getPlatformInfo).toHaveBeenCalledOnce();
    release();
  });

  it("is one instance per composed worker, handed to the operation coordinator and returned for operator polls", async () => {
    vi.resetModules();
    let coordinatorPorts: { keepAlive?: () => () => void } | undefined;
    vi.doMock("@chase-sets/channels/client", async (original) => {
      const actual = await original<typeof import("@chase-sets/channels/client")>();
      return {
        ...actual,
        createConnectorOperationCoordinator: (
          ports: Parameters<typeof actual.createConnectorOperationCoordinator>[0],
        ) => {
          coordinatorPorts = ports;
          return actual.createConnectorOperationCoordinator(ports);
        },
      };
    });
    const fixture = chromeFixture();
    const getPlatformInfo = vi.fn(async () => ({}));
    vi.stubGlobal("chrome", { ...fixture.chrome, runtime: { ...fixture.chrome.runtime, getPlatformInfo } });
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.stubEnv("VITE_PLATFORM_API_URL", "https://platform.invalid");
    vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", "synthetic-client");
    const { composeConnectorBackground } = await import("../src/compose");
    const composed = composeConnectorBackground({ executors: () => [] });
    expect(coordinatorPorts?.keepAlive).toBeTypeOf("function");
    expect(coordinatorPorts!.keepAlive).toBe(composed.keepAlive);
    vi.useFakeTimers();
    const release = composed.keepAlive();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getPlatformInfo).toHaveBeenCalledOnce();
    release();
  });
});
