/** The host's own service name, so that what the two processes count is told apart; the host gives itself the same. */
const HOST_SERVICE_NAME = "platform-worker-native";

/** What of the worker's own export settings the host reads too. It sends no traces, so no sampling. */
const FORWARDED = [
  "DEPLOYMENT_ENVIRONMENT",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_RESOURCE_ATTRIBUTES",
] as const;

/**
 * What the native host needs to send its own log lines to this worker's collector. Nothing where the worker sends
 * none itself or names no collector, and then the host sends none either.
 */
export function nativeHostTelemetry(environment: Readonly<Record<string, string | undefined>>): Record<string, string> {
  if (environment.OBSERVABILITY_ENABLED === "false" || !environment.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return {};
  const settings = FORWARDED.flatMap((name) => {
    const value = environment[name];
    return value ? [[name, value] as const] : [];
  });
  return { ...Object.fromEntries(settings), OTEL_SERVICE_NAME: HOST_SERVICE_NAME };
}
