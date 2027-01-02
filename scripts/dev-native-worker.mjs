import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { providerStandIns, readPlatformApiSettings } from "./dev-native-api.mjs";
import { devDiscoveryHostWorkerEnv, verifiedSandboxDatabaseUrl } from "./dev-system-config.mjs";
import { providerSettings } from "./dev-provider-stand-ins.mjs";
import { withoutNodeEnv } from "./lib/worker-without-node.mjs";

// The worker of the development stack as its native program alone, without Node, with every projection group and job.
// Without CHASE_SETS_DEV_NATIVE_WORKER the stack has the TypeScript worker, which hands the program some of them.

const workerDirectory = path.join("deployables", "platform-worker");
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Where the product image has what the jobs that keep card pictures need. The program looks nowhere else. */
export const pictureFiles = ["/usr/local/bin/chase-sets-catalog-picture-maker", "/app/lib/libvips-cpp.so"];

/** Whether the worker is to run without Node. */
export function isNativeWorkerAlone(environment = process.env) {
  const asked = environment.CHASE_SETS_DEV_NATIVE_WORKER?.trim() ?? "";
  if (!["", "alone"].includes(asked)) throw new Error('CHASE_SETS_DEV_NATIVE_WORKER is "alone" or unset.');
  return asked === "alone";
}

/** Fails before anything else starts. */
export function requirePictureFiles(exists = existsSync) {
  const missing = pictureFiles.filter((file) => !exists(file));
  if (missing.length === 0) return;
  throw new Error(
    `The worker without Node starts only with every job, and two of them make pictures with files of the product image. Missing here: ${missing.join(", ")}. The workflow Native Browser shows how to put them there on Linux.`,
  );
}

/** The settings the TypeScript worker reads from its own files. */
export const readPlatformWorkerSettings = () => readPlatformApiSettings(path.join(repoRoot, workerDirectory));

/**
 * Puts the program in the worker's place. It has no fakes for the payment and label providers, so it asks their
 * stand-ins, whatever keys are set: those of the API's native host where that has them, or its own. So does it for the
 * bucket of the card pictures. Nobody asks Scrydex. All else is as the settings say.
 */
export function putNativeWorkerInPlace(definitions, { binary, ca, sandbox, settings }) {
  const standIns = providerStandIns(sandbox.ports.platformApi);
  const providers = `http://127.0.0.1:${standIns.port}`;
  const { NATIVE_STRIPE_SECRET_KEY, NATIVE_STRIPE_API_BASE_URL, ...given } = providerSettings(providers);
  const databases = Object.entries(sandbox.contextDatabaseUrls).flatMap(([context, url]) => {
    const name = `DATABASE_URL_${context.toUpperCase().replaceAll("-", "_")}`;
    const verified = verifiedSandboxDatabaseUrl(url, ca);
    return [
      [name, verified],
      [`BOOTSTRAP_${name}`, verified],
    ];
  });
  const placed = definitions.map((definition) =>
    definition.name !== "platform-worker"
      ? definition
      : {
          name: definition.name,
          command: binary,
          args: ["--worker"],
          // The settings name folders from here, as the TypeScript worker is started.
          cwd: workerDirectory,
          env: {
            ...settings,
            ...definition.env,
            ...devDiscoveryHostWorkerEnv({ binary, ca, sandbox }),
            ...withoutNodeEnv(),
            ...Object.fromEntries(databases),
            PLATFORM_CONTROL_DATABASE_URL: verifiedSandboxDatabaseUrl(sandbox.controlDatabaseUrl, ca),
            STRIPE_SECRET_KEY: NATIVE_STRIPE_SECRET_KEY,
            STRIPE_API_BASE_URL: NATIVE_STRIPE_API_BASE_URL,
            STRIPE_PUBLISHABLE_KEY: given.STRIPE_PUBLISHABLE_KEY,
            STRIPE_WEBHOOK_SECRET: "whsec_stand_in",
            STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_stand_in",
            EASYPOST_API_KEY: given.EASYPOST_API_KEY,
            EASYPOST_MODE: given.EASYPOST_MODE,
            EASYPOST_API_BASE_URL: given.EASYPOST_API_BASE_URL,
            // With an account there it would leave the Catalog's imports unserved, and so not start.
            SCRYDEX_API_KEY: "",
            SCRYDEX_TEAM_ID: "",
            // It keeps card pictures in a bucket only.
            CATALOG_ASSET_STORAGE_KIND: "s3",
            CATALOG_ASSET_S3_BUCKET: "pictures",
            CATALOG_ASSET_S3_REGION: "stand-in",
            CATALOG_ASSET_S3_ENDPOINT: providers,
            CATALOG_ASSET_S3_ACCESS_KEY_ID: "stand-in",
            CATALOG_ASSET_S3_SECRET_ACCESS_KEY: "stand-in",
            CATALOG_ASSET_S3_FORCE_PATH_STYLE: "true",
          },
          port: definition.port,
        },
  );
  return placed.some(({ name }) => name === standIns.name) ? placed : [standIns, ...placed];
}
