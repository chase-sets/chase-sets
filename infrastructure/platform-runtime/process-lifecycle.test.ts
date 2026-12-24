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
