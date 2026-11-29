import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { fetchWithOriginOnlyTrace, loadObservabilityConfig, startObservability } from "./index";

it("exports a client span without the request path, query, or abort reason", async () => {
  const traces: Buffer[] = [];
  const requested: string[] = [];
  const server = createServer((request, response) => {
    if (request.url === "/v1/traces" && request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.once("end", () => {
        traces.push(Buffer.concat(chunks));
        response.end();
      });
      return;
    } else if (request.url?.includes("synthetic")) {
      requested.push(request.url);
    }
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 loopback collector");
    const origin = `http://127.0.0.1:${address.port}`;
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_COMPRESSION", "none");
    const runtime = startObservability(
      loadObservabilityConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: origin,
        OTEL_SERVICE_NAME: "origin-only-fetch-test",
        OTEL_TRACES_SAMPLER: "always_on",
      }),
    );
    try {
      const protectedPath = "/synthetic-protected-path?q=synthetic-protected-query";
      const plainPath = "/ordinary?q=synthetic-default-query";
      expect((await fetchWithOriginOnlyTrace(new Request(`${origin}${protectedPath}`))).status).toBe(200);
      expect((await fetch(`${origin}${plainPath}`)).status).toBe(200);
      expect(requested).toEqual([protectedPath, plainPath]);
      const reason = new Error("synthetic-protected-abort");
      await expect(
        fetchWithOriginOnlyTrace(new Request(`${origin}${protectedPath}`, { signal: AbortSignal.abort(reason) })),
      ).rejects.toBe(reason);
    } finally {
      await runtime.shutdown();
    }
    const exported = Buffer.concat(traces);
    expect(exported.includes("HTTP client (origin only)")).toBe(true);
    expect(exported.includes("server.address")).toBe(true);
    expect(exported.includes("synthetic-default-query")).toBe(true);
    expect(exported.includes("synthetic-protected-path")).toBe(false);
    expect(exported.includes("synthetic-protected-query")).toBe(false);
    expect(exported.includes("synthetic-protected-abort")).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});
