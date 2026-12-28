import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server } from "node:net";
import { loadObservabilityConfig, observeEventStoreOperation, startObservability } from "@chase-sets/observability";
import { expect, it, vi } from "vitest";

it("traces a query inside a span and leaves one outside any span alone", async () => {
  const traces: Buffer[] = [];
  const collector = createHttpServer((request, response) => {
    request.on("data", (chunk: Buffer) => {
      if (request.url === "/v1/traces") traces.push(chunk);
    });
    request.once("end", () => response.end());
  });
  // Answers the start of a connection and every simple query with "done, ready for the next one".
  const ready = message("Z", "I");
  const database = createTcpServer((socket) => {
    let started = false;
    socket.on("data", (chunk) => {
      if (started && chunk[0] !== "Q".charCodeAt(0)) return;
      socket.write(Buffer.concat([started ? message("C", "SELECT 0\0") : message("R", "\0\0\0\0"), ready]));
      started = true;
    });
    socket.on("error", () => undefined);
  });
  vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_COMPRESSION", "none");
  const runtime = startObservability(
    loadObservabilityConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${await listen(collector)}`,
      OTEL_TRACES_SAMPLER: "always_on",
    }),
  );
  // Only a driver loaded after the start is traced.
  const { default: pg } = await import("pg");
  const client = new pg.Client({ host: "127.0.0.1", port: await listen(database), user: "test", database: "test" });
  try {
    await client.connect();
    await client.query("SELECT 'outside'");
    await observeEventStoreOperation("read_stream", {}, () => client.query("SELECT 'inside'"));
  } finally {
    await client.end();
    await runtime.shutdown();
    vi.unstubAllEnvs();
    const closed = Promise.all([once(collector, "close"), once(database, "close")]);
    collector.close();
    collector.closeAllConnections();
    database.close();
    await closed;
  }

  const exported = Buffer.concat(traces);
  expect(exported.includes("SELECT 'inside'")).toBe(true);
  expect(exported.includes("SELECT 'outside'")).toBe(false);
});

function message(type: string, body: string): Buffer {
  const content = Buffer.from(body, "latin1");
  const head = Buffer.alloc(5);
  head.write(type, "latin1");
  head.writeInt32BE(content.length + 4, 1);
  return Buffer.concat([head, content]);
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}
