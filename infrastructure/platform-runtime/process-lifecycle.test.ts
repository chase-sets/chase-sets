import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  createGracefulFetch,
  createProcessDrainState,
  shutdownGracefully,
  startGracefulHttpServer,
  type GracefulHttpServe,
  type GracefulHttpServerHandle,
} from "./process-lifecycle";

describe("process lifecycle", () => {
  it("tracks active response streams until the body is consumed", async () => {
    let closeStream: (() => void) | undefined;
    const drainState = createProcessDrainState();
    const fetch = createGracefulFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("hello"));
              closeStream = () => controller.close();
            },
          }),
        ),
      drainState,
    );

    const response = await fetch(new Request("http://localhost/stream"));

    expect(drainState.activeRequestCount()).toBe(0);
    expect(drainState.activeStreamCount()).toBe(1);

    const reader = response.body?.getReader();
    await reader?.read();
    closeStream?.();
    await reader?.read();

    expect(drainState.activeStreamCount()).toBe(0);
  });

  it("marks readiness state as draining before shutdown callbacks close resources", async () => {
    const events: string[] = [];
    const drainState = createProcessDrainState();
    const server: GracefulHttpServerHandle = {
      close: (callback) => {
        events.push("server.close");
        callback?.();
      },
      closeIdleConnections: () => events.push("server.closeIdleConnections"),
    };

    await shutdownGracefully({
      name: "test-process",
      reason: "SIGTERM",
      server,
      drainState,
      shutdownGraceMs: 100,
      streamDrainGraceMs: 50,
      onDrainStart: [
        () => {
          events.push(`drain:${drainState.isDraining()}`);
        },
      ],
      onShutdown: [
        () => {
          events.push("shutdown");
        },
      ],
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    });

    expect(events).toEqual(["drain:true", "server.closeIdleConnections", "server.close", "shutdown"]);
  });

  it("reports listening only once the server is bound, then shuts down gracefully", async () => {
    const events: string[] = [];
    const { serve, servers } = nodeServe();
    const http = startGracefulHttpServer({
      name: "test-process",
      port: 0,
      serve,
      fetch: () => new Response("ok"),
      signals: [],
      onListening: () => events.push("listening"),
      onShutdown: [() => void events.push("shutdown")],
    });
    const [server] = servers;
    expect(server!.listening).toBe(false);

    await http.listening;

    expect(server!.listening).toBe(true);
    expect(events).toEqual(["listening"]);
    // Only a failed start is reported here: a later server error still goes uncaught.
    expect(server!.listenerCount("error")).toBe(0);
    await http.shutdown("test");
    expect(server!.listening).toBe(false);
    expect(events).toEqual(["listening", "shutdown"]);
  });

  it("rejects listening with the bind error when the port is taken", async () => {
    const holder = createServer().listen(0, "127.0.0.1");
    await once(holder, "listening");
    const onListening = vi.fn();
    try {
      const http = startGracefulHttpServer({
        name: "test-process",
        port: (holder.address() as AddressInfo).port,
        serve: nodeServe().serve,
        fetch: () => new Response("ok"),
        signals: [],
        onListening,
      });

      await expect(http.listening).rejects.toMatchObject({ code: "EADDRINUSE", syscall: "listen" });
      expect(onListening).not.toHaveBeenCalled();
    } finally {
      holder.close();
    }
  });

  it("stops handling signals after a failed bind, so none can end the process as a clean shutdown", async () => {
    const holder = createServer().listen(0, "127.0.0.1");
    await once(holder, "listening");
    const exit = vi.fn();
    const onShutdown = vi.fn();
    const before = process.listenerCount("SIGUSR2");
    try {
      const http = startGracefulHttpServer({
        name: "test-process",
        port: (holder.address() as AddressInfo).port,
        serve: nodeServe().serve,
        fetch: () => new Response("ok"),
        signals: ["SIGUSR2"],
        exit,
        onShutdown: [onShutdown],
      });
      expect(process.listenerCount("SIGUSR2")).toBe(before + 1);

      await expect(http.listening).rejects.toMatchObject({ code: "EADDRINUSE" });

      expect(process.listenerCount("SIGUSR2")).toBe(before);
      process.emit("SIGUSR2", "SIGUSR2");
      await new Promise((resolve) => setImmediate(resolve));
      expect(exit).not.toHaveBeenCalled();
      expect(onShutdown).not.toHaveBeenCalled();
    } finally {
      holder.close();
    }
  });

  it("still shuts down and exits 0 on a signal once the server is bound", async () => {
    const exit = vi.fn();
    const onShutdown = vi.fn();
    const http = startGracefulHttpServer({
      name: "test-process",
      port: 0,
      serve: nodeServe().serve,
      fetch: () => new Response("ok"),
      signals: ["SIGUSR2"],
      exit,
      onShutdown: [onShutdown],
    });
    await http.listening;

    process.emit("SIGUSR2", "SIGUSR2");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(onShutdown).toHaveBeenCalledTimes(1);
  });

  it("ends the process with status 1 when a failed bind is not awaited", async () => {
    const holder = createServer().listen(0, "127.0.0.1");
    await once(holder, "listening");
    try {
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
            import { createServer } from "node:http";
            import { startGracefulHttpServer } from ${JSON.stringify(new URL("./process-lifecycle.ts", import.meta.url).href)};

            setInterval(() => undefined, 1_000);
            startGracefulHttpServer({
              name: "test-process",
              port: ${(holder.address() as AddressInfo).port},
              serve: ({ port }, onListening) => createServer().listen(port, "127.0.0.1", () => onListening({ port })),
              fetch: () => new Response("ok"),
            });
            console.log("started");
          `,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );

      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(1);
      expect(child.stdout).toContain("started");
      expect(child.stderr).toContain("EADDRINUSE");
    } finally {
      holder.close();
    }
  }, 35_000);

  it("accepts a server that is listening before serve returns", async () => {
    const http = startGracefulHttpServer({
      name: "test-process",
      port: 1,
      serve: (_options, onListening) => {
        onListening?.({ port: 1 });
        return { close: (callback) => callback?.() };
      },
      fetch: () => new Response("ok"),
      signals: [],
    });

    await expect(http.listening).resolves.toBeUndefined();
  });
});

function nodeServe() {
  const servers: Server[] = [];
  const serve: GracefulHttpServe = ({ port }, onListening) => {
    const server = createServer();
    servers.push(server);
    server.listen(port, "127.0.0.1", () => onListening?.({ port: (server.address() as AddressInfo).port }));
    return server;
  };
  return { serve, servers };
}
