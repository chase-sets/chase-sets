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

/** What else an operator can set to stop an import. */
const IMPORT_STOPS = [
  "CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS",
  "CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTER_UNITS",
  "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP",
  "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS",
  "CATALOG_INTEGRATION_IMPORTS_DISABLED",
  "CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED",
  "CATALOG_INTEGRATION_WORKER_MODE",
] as const;

/** The program that makes a picture's sizes and the libvips sharp loads, where the image has them. */
export const CATALOG_PICTURE_MAKER = "/usr/local/bin/chase-sets-catalog-picture-maker";
export const CATALOG_PICTURE_LIBRARY = "/app/lib/libvips-cpp.so";

/** The bucket pictures are kept in, and the address anyone reads them at. */
export type NativePictures = Readonly<{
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
): NativePictures | undefined {
  return loadCatalogProviderSendWindowEnabled(environment) ? undefined : nativePictures(storage, exists);
}

/**
 * Where the host is to make and keep pictures in this worker's place, or undefined when it could not do the same: they are
 * not in a bucket whose credentials the worker was given, or this image has no program that makes them.
 */
export function nativePictures(
  storage: PlatformCatalogAssetStorageConfig,
  exists: (path: string) => boolean = existsSync,
): NativePictures | undefined {
  if (storage.kind !== "s3") return undefined;
  const { bucket, region, endpoint, accessKeyId, secretAccessKey, publicBaseUrl } = storage;
  if (!accessKeyId || !secretAccessKey) return undefined;
  if (![CATALOG_PICTURE_MAKER, CATALOG_PICTURE_LIBRARY].every(exists)) return undefined;
  const pathStyle = storage.forcePathStyle ?? false;
  return { bucket, region, endpoint, accessKeyId, secretAccessKey, pathStyle, publicBaseUrl };
}

/** Whether the host takes these (`Studio::new`): its bucket, and an HTTP or HTTPS address without a query. */
export function validNativePictures(pictures: NativePictures) {
  const url = URL.parse(pictures.publicBaseUrl);
  const readable = url !== null && ["https:", "http:"].includes(url.protocol) && !pictures.publicBaseUrl.includes("?");
  return readable && validNativeBucket(pictures);
}

/** As `getPositiveNumberEnv` reads a count: what is no number above zero is the default, 1. */
function positiveCount(value: string | undefined) {
  const count = Number(value ?? 1);
  return Number.isFinite(count) && count > 0 ? count : 1;
}

/** How many of the units its lanes take, this worker's own included, may be claimed at once. Nobody claims a part of one. */
const claimLimit = (value: string | undefined) => String(Math.max(1, Math.floor(positiveCount(value))));

/**
 * The host's settings for the lanes that promote the providers' records: each stop by its own name,
 * set or not, since the host refuses to start without one, whether Catalog takes this worker for
 * production, how many units may be claimed at once, and where the pictures go.
 */
export function nativeCatalogPromotionEnvironment(
  pictures: NativePictures,
  environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const deployed = environment.DEPLOYMENT_ENVIRONMENT?.trim() || environment.NODE_ENV?.trim();
  return {
    ...Object.fromEntries(PROMOTION_STOPS.map((name) => [name, environment[name] ?? ""])),
    NATIVE_CATALOG_PRODUCTION: deployed?.toLowerCase() === "production" ? "on" : "off",
    NATIVE_CATALOG_CLAIMS: claimLimit(environment.SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS),
    NATIVE_CATALOG_CLAIMS_PER_JOB: claimLimit(environment.SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB),
    ...pictureEnvironment("NATIVE_CATALOG_PICTURE", pictures),
  };
}

/**
 * Whether the host can do the providers' imports as this worker does. It asks Scrydex nothing yet, so a worker that
 * has its key keeps the lane. It also takes the place of one lane alone: each sees to the batches that ask for
 * imports before its own jobs, and only one runtime may.
 */
export function nativeHostImportsCatalog(environment: Readonly<Record<string, string | undefined>>) {
  const hasOneLane = positiveCount(environment.SOURCE_OBSERVATION_INTEGRATION_JOB_LANE_COUNT) === 1;
  return hasOneLane && !environment.SCRYDEX_API_KEY?.trim() && !loadCatalogProviderSendWindowEnabled(environment);
}

/**
 * What the lane that imports is given beside what the lane that promotes is: each further stop by its own name, set or
 * not, and the deployment's name, which says whose account the usage of a provider belongs to.
 */
export function nativeCatalogImportEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  return {
    ...Object.fromEntries(IMPORT_STOPS.map((name) => [name, environment[name] ?? ""])),
    CATALOG_PROVIDER_SEND_WINDOW_ENABLED: String(loadCatalogProviderSendWindowEnabled(environment)),
    NATIVE_CATALOG_ENVIRONMENT: environment.DEPLOYMENT_ENVIRONMENT?.trim() || environment.NODE_ENV?.trim() || "runtime",
  };
}

/** The host's settings for where the photos of listings are made and kept. */
export const nativeListingPictureEnvironment = (pictures: NativePictures) =>
  pictureEnvironment("NATIVE_LISTING_PICTURE", pictures);

function pictureEnvironment(prefix: string, pictures: NativePictures): Readonly<Record<string, string>> {
  return {
    [`${prefix}_MAKER`]: CATALOG_PICTURE_MAKER,
    [`${prefix}_LIBRARY`]: CATALOG_PICTURE_LIBRARY,
    [`${prefix}_PUBLIC_URL`]: pictures.publicBaseUrl,
    [`${prefix}_BUCKET`]: pictures.bucket,
    [`${prefix}_REGION`]: pictures.region,
    [`${prefix}_ACCESS_KEY_ID`]: pictures.accessKeyId,
    [`${prefix}_SECRET_ACCESS_KEY`]: pictures.secretAccessKey,
    [`${prefix}_PATH_STYLE`]: pictures.pathStyle ? "on" : "off",
    ...(pictures.endpoint === undefined ? {} : { [`${prefix}_ENDPOINT`]: pictures.endpoint }),
  };
}
