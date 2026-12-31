import { describe, expect, it } from "vitest";
import { loadNativeTelemetryMode } from "../src/config";
import { nativeHostTelemetry } from "../src/native-host-telemetry";

const collector = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" };

describe("the native host's telemetry", () => {
  it("goes where the worker's own goes, under a name of its own", () => {
    expect(
      nativeHostTelemetry({
        ...collector,
        OBSERVABILITY_ENABLED: "true",
        OTEL_EXPORTER_OTLP_HEADERS: "authorization=token",
        OTEL_RESOURCE_ATTRIBUTES: "cloud.provider=digitalocean",
        OTEL_SERVICE_NAME: "platform-worker",
        OTEL_TRACES_SAMPLER_ARG: "0.1",
        NODE_ENV: "production",
        DEPLOYMENT_ENVIRONMENT: "staging",
        CATALOG_DATABASE_URL: "postgresql://not-for-the-host",
      }),
    ).toEqual({
      ...collector,
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=token",
      OTEL_RESOURCE_ATTRIBUTES: "cloud.provider=digitalocean",
      DEPLOYMENT_ENVIRONMENT: "staging",
      OTEL_SERVICE_NAME: "platform-worker-native",
    });
  });

  it("is nothing where the worker sends none or names no collector", () => {
    expect(nativeHostTelemetry({ ...collector, OBSERVABILITY_ENABLED: "false" })).toEqual({});
    expect(nativeHostTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: " " })).toEqual({});
    expect(nativeHostTelemetry({})).toEqual({});
  });

  it("is off unless the worker is told otherwise", () => {
    expect([undefined, "", "off", " native "].map((mode) => loadNativeTelemetryMode(mode, "native"))).toEqual([
      "off",
      "off",
      "off",
      "native",
    ]);
    expect(() => loadNativeTelemetryMode("on", "native")).toThrow("must be off or native");
    expect(() => loadNativeTelemetryMode("native", "off")).toThrow("requires WORKER_DISCOVERY_CATEGORY_HOST=native");
  });
});
