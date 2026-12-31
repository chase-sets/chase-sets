import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { createLogger, loadObservabilityConfig, startObservability } from "./index";

it("delivers the lines already logged before shutdown is over, and keeps the first configuration", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const delivered: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("end", () => {
      if (request.url !== "/v1/logs") {
        response.end();
        return;
      }
      // Slower than the traces and metrics, so that only waiting for the lines delivers them in time.
      setTimeout(() => {
        const records = JSON.parse(Buffer.concat(chunks).toString("utf8")).resourceLogs[0].scopeLogs[0].logRecords as {
          body: { stringValue: string };
        }[];
        delivered.push(...records.map((record) => JSON.parse(record.body.stringValue).message as string));
        response.end();
      }, 200);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 loopback collector");
    const config = loadObservabilityConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}`,
      OTEL_EXPORTER_OTLP_HEADERS: "x-writer=first-writer",
      OTEL_SERVICE_NAME: "shutdown-drain-test",
    });
    const runtime = startObservability(config);
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);

    const again = startObservability({
      ...config,
      serviceName: "another-service",
      otlpHeaders: { "x-writer": "second-writer" },
    });
    expect(again).toBe(runtime);
    const refusals = warn.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .filter((entry) => entry.type === "observability.already_started");
    expect(refusals).toEqual([
      expect.objectContaining({ service: "shutdown-drain-test", differs: ["serviceName", "otlpHeaders"] }),
    ]);
    expect(JSON.stringify(refusals)).not.toContain("writer");

    for (const line of lines) {
      runtime.logger.info(line);
    }
    createLogger(config).info("from another logger");
    await runtime.shutdown();

    expect(delivered.filter((message) => message.startsWith("line "))).toEqual(lines);
    expect(delivered).toContain("from another logger");
  } finally {
    vi.restoreAllMocks();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});
