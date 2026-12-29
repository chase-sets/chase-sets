import {
  loadCatalogProviderSendWindowEnabled,
  type PlatformCatalogAssetStorageConfig,
} from "@chase-sets/platform-runtime/config-schema";
import { existsSync } from "node:fs";
import { validNativeBucket } from "./native-jobs";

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

/** Everything an operator can set to stop a promotion or to say that production may promote a game. */
const PROMOTION_STOPS = [
  "CATALOG_INTEGRATION_CONTROL_PLANE_MODE",
  "CATALOG_INTEGRATION_PROMOTION_DISABLED",
  "CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED",
  "CATALOG_INTEGRATION_REAPPLY_DISABLED",
  "CATALOG_INTEGRATION_REAPPLY_UNITS_DISABLED",
  "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
] as const;

/** The program that makes a picture's sizes and the libvips sharp loads, where the image has them. */
export const CATALOG_PICTURE_MAKER = "/usr/local/bin/chase-sets-catalog-picture-maker";
export const CATALOG_PICTURE_LIBRARY = "/app/lib/libvips-cpp.so";

/** The bucket Catalog keeps its cards' pictures in, and the address anyone reads them at. */
export type NativeCatalogPictures = Readonly<{
  bucket: string;
  region: string;
  /** For another address than the region's own at AWS. */
  endpoint?: string | undefined;
  accessKeyId: string;
  secretAccessKey: string;
  /** Names the bucket in the path rather than in the host. */
  pathStyle: boolean;
  publicBaseUrl: string;
}>;

/**
 * Where the lane that promotes the providers' records is to keep their pictures in this worker's
 * place, or undefined when it could not do the same: the pictures are not in a bucket whose
 * credentials the worker was given, this image has no program that makes them, or a provider send
 * window may be armed here, against which the host counts no picture it asks for.
 */
export function nativeCatalogPictures(
  storage: PlatformCatalogAssetStorageConfig,
  environment: Readonly<Record<string, string | undefined>>,
  exists: (path: string) => boolean = existsSync,
): NativeCatalogPictures | undefined {
  if (storage.kind !== "s3" || loadCatalogProviderSendWindowEnabled(environment)) return undefined;
  const { bucket, region, endpoint, accessKeyId, secretAccessKey, publicBaseUrl } = storage;
  if (!accessKeyId || !secretAccessKey) return undefined;
  if (![CATALOG_PICTURE_MAKER, CATALOG_PICTURE_LIBRARY].every(exists)) return undefined;
  const pathStyle = storage.forcePathStyle ?? false;
  return { bucket, region, endpoint, accessKeyId, secretAccessKey, pathStyle, publicBaseUrl };
}

/** Whether the host takes these (`Studio::new`): its bucket, and an HTTP or HTTPS address without a query. */
export function validNativeCatalogPictures(pictures: NativeCatalogPictures) {
  const url = URL.parse(pictures.publicBaseUrl);
  const readable = url !== null && ["https:", "http:"].includes(url.protocol) && !pictures.publicBaseUrl.includes("?");
  return readable && validNativeBucket(pictures);
}

/**
 * The host's settings for the lane that promotes the providers' records: each stop by its own name,
 * set or not, since the host refuses to start without one, whether Catalog takes this worker for
 * production, and where the pictures go.
 */
export function nativeCatalogPromotionEnvironment(
  pictures: NativeCatalogPictures,
  environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const deployed = environment.DEPLOYMENT_ENVIRONMENT?.trim() || environment.NODE_ENV?.trim();
  return {
    ...Object.fromEntries(PROMOTION_STOPS.map((name) => [name, environment[name] ?? ""])),
    NATIVE_CATALOG_PRODUCTION: deployed?.toLowerCase() === "production" ? "on" : "off",
    NATIVE_CATALOG_PICTURE_MAKER: CATALOG_PICTURE_MAKER,
    NATIVE_CATALOG_PICTURE_LIBRARY: CATALOG_PICTURE_LIBRARY,
    NATIVE_CATALOG_PICTURE_PUBLIC_URL: pictures.publicBaseUrl,
    NATIVE_CATALOG_PICTURE_BUCKET: pictures.bucket,
    NATIVE_CATALOG_PICTURE_REGION: pictures.region,
    NATIVE_CATALOG_PICTURE_ACCESS_KEY_ID: pictures.accessKeyId,
    NATIVE_CATALOG_PICTURE_SECRET_ACCESS_KEY: pictures.secretAccessKey,
    NATIVE_CATALOG_PICTURE_PATH_STYLE: pictures.pathStyle ? "on" : "off",
    ...(pictures.endpoint === undefined ? {} : { NATIVE_CATALOG_PICTURE_ENDPOINT: pictures.endpoint }),
  };
}
