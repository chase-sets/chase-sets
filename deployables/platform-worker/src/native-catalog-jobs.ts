import { loadCatalogProviderSendWindowEnabled } from "@chase-sets/platform-runtime/config-schema";

/** Everything an operator can set to stop a question to one of Catalog's providers. */
const PROVIDER_STOPS = [
  "CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS",
  "CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTER_UNITS",
  "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP",
  "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS",
  "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES",
  "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED",
  "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_DISABLED",
  "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_CACHE_ONLY",
  "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_CACHE_ONLY",
] as const;

/**
 * What this worker gives the native host for the job that asks Catalog's providers: the worker's own
 * settings, by their own names. The host is given each one, set or not, and refuses to start without
 * it, since a stop that went missing on the way would leave a provider being asked. The worker itself
 * refuses a value the host could not read before it starts a host.
 */
export function nativeCatalogProviderEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  return {
    ...Object.fromEntries(PROVIDER_STOPS.map((name) => [name, environment[name] ?? ""])),
    CATALOG_PROVIDER_SEND_WINDOW_ENABLED: String(loadCatalogProviderSendWindowEnabled(environment)),
  };
}
