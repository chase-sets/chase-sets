#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseCredentialBundle } from "./lib/credential-bundle.mjs";

export const stagingSpacesBundle = "STAGING_RUNTIME_SPACES_BUNDLE";
export const stagingSpacesLegacy = ["STAGING_RUNTIME_SPACES_ACCESS_ID", "STAGING_RUNTIME_SPACES_SECRET_KEY"];

function required(value, field) {
  if (typeof value !== "string" || value.length === 0 || /[^\x21-\x7e]/.test(value)) {
    throw new Error(`${field} must be non-empty printable text without spaces.`);
  }
  return value;
}

export function resolveStagingSpaces(env) {
  const bundle = parseCredentialBundle(env[stagingSpacesBundle], stagingSpacesBundle);
  if (bundle) {
    const accessKeyId = required(bundle.accessKeyId, `${stagingSpacesBundle}.accessKeyId`);
    const secretAccessKey = required(bundle.secretAccessKey, `${stagingSpacesBundle}.secretAccessKey`);
    if (Object.keys(bundle).length !== 2) throw new Error(`${stagingSpacesBundle} has unexpected fields.`);
    return { accessKeyId, secretAccessKey };
  }
  return {
    accessKeyId: required(env[stagingSpacesLegacy[0]], stagingSpacesLegacy[0]),
    secretAccessKey: required(env[stagingSpacesLegacy[1]], stagingSpacesLegacy[1]),
  };
}

function run(command, args, env) {
  const { accessKeyId, secretAccessKey } = resolveStagingSpaces(env);
  const childEnv = {
    ...env,
    CATALOG_ASSET_S3_ACCESS_KEY_ID: accessKeyId,
    CATALOG_ASSET_S3_SECRET_ACCESS_KEY: secretAccessKey,
    MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID: accessKeyId,
    MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY: secretAccessKey,
  };
  for (const name of [stagingSpacesBundle, ...stagingSpacesLegacy]) delete childEnv[name];
  const result = spawnSync(command, args, { env: childEnv, stdio: "inherit" });
  if (result.error) {
    throw new Error(`Could not start staging runtime storage command (${result.error.code ?? "unknown"}).`);
  }
  if (result.status !== 0) {
    console.error(`Staging runtime storage command failed (exit ${result.status ?? result.signal ?? "unknown"}).`);
  }
  return result.status ?? 1;
}

function main([mode, command, ...args], env) {
  if (mode === "validate" && !command) {
    const pair = resolveStagingSpaces(env);
    if (env.GITHUB_ACTIONS === "true") {
      // Base64 values can appear in kubectl errors; JSON and URL forms can appear in storage diagnostics.
      const masks = new Set(
        Object.values(pair).flatMap((value) => [
          value,
          Buffer.from(value).toString("base64"),
          JSON.stringify(value).slice(1, -1),
          encodeURIComponent(value),
        ]),
      );
      for (const value of masks) console.log(`::add-mask::${value.replaceAll("%", "%25")}`);
    }
    return 0;
  }
  if (["apply", "run"].includes(mode) && command) return run(command, args, env);
  throw new Error("Usage: staging-runtime-spaces.mjs validate|apply <command>|run <command>");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
