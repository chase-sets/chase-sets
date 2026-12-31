import { trace } from "@opentelemetry/api";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { lazyCounter, loadObservabilityConfig, startObservability } from "./index";

it("ends shutdown in its own time when the collector takes every request and answers none", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const asked = new Set<string>();
  const server = createServer((request) => {
    asked.add(request.url ?? "");
    request.resume();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 loopback collector");
    const runtime = startObservability({
      ...loadObservabilityConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}`,
        OTEL_SERVICE_NAME: "shutdown-deadline-test",
        OTEL_TRACES_SAMPLER: "always_on",
      }),
      shutdownTimeoutMs: 400,
    });
    trace.getTracer("shutdown-deadline-test").startSpan("work").end();
    lazyCounter("shutdown_deadline_test_total").add(1);
    runtime.logger.info("last line");

    const startedAt = performance.now();
    await runtime.shutdown();
    const took = performance.now() - startedAt;
    console.info(`shutdown took ${Math.round(took)} ms`);

    expect(took).toBeLessThan(1_500);
    expect([...asked]).toEqual(expect.arrayContaining(["/v1/logs", "/v1/traces", "/v1/metrics"]));
    expect(
      warn.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
        .filter((entry) => entry.type === "observability.shutdown_timed_out"),
    ).toHaveLength(1);
  } finally {
    vi.restoreAllMocks();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}, 120_000);
