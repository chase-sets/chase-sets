#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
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

async function run(command, args, env, quiet) {
  const { accessKeyId, secretAccessKey } = resolveStagingSpaces(env);
  const childEnv = {
    ...env,
    CATALOG_ASSET_S3_ACCESS_KEY_ID: accessKeyId,
    CATALOG_ASSET_S3_SECRET_ACCESS_KEY: secretAccessKey,
    MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID: accessKeyId,
    MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY: secretAccessKey,
  };
  for (const name of [stagingSpacesBundle, ...stagingSpacesLegacy]) delete childEnv[name];
  const values = [accessKeyId, secretAccessKey]
    .flatMap((value) => [
      value,
      JSON.stringify(value).slice(1, -1),
      encodeURIComponent(value),
      Buffer.from(value).toString("base64"),
    ])
    .sort((a, b) => b.length - a.length);
  const evidencePath = !quiet && env.REPRESENTATIVE_COMMERCE_STATE_EVIDENCE_OUT;
  const privateDir = evidencePath ? mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), "staging-commerce-")) : null;
  const privateEvidence = privateDir && join(privateDir, "evidence.json");
  if (privateEvidence) childEnv.REPRESENTATIVE_COMMERCE_STATE_EVIDENCE_OUT = privateEvidence;
  try {
    const child = spawn(command, args, { env: childEnv, stdio: quiet ? "ignore" : ["ignore", "pipe", "pipe"] });
    if (!quiet) {
      for (const [input, output] of [
        [child.stdout, process.stdout],
        [child.stderr, process.stderr],
      ]) {
        createInterface({ input, crlfDelay: Infinity }).on("line", (line) =>
          output.write(`${values.reduce((safe, value) => safe.replaceAll(value, "[REDACTED]"), line)}\n`),
        );
      }
    }
    const status = await new Promise((resolve) => {
      child.once("error", () => resolve(1));
      child.once("close", (code) => resolve(code ?? 1));
    });
    if (privateEvidence) {
      let evidence;
      try {
        evidence = readFileSync(privateEvidence, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw new Error("Could not check representative commerce evidence.");
      }
      if (evidence && values.some((value) => evidence.includes(value))) {
        throw new Error("Representative commerce evidence contained a storage credential and was withheld.");
      }
      if (evidence) writeFileSync(evidencePath, evidence, { flag: "wx" });
    }
    if (quiet && status === 0) console.log("Applied staging runtime Secret.");
    if (status !== 0) console.error(`Staging runtime storage command failed (exit ${status}).`);
    return status;
  } finally {
    if (privateEvidence) {
      try {
        unlinkSync(privateEvidence);
      } catch (error) {
        if (error.code !== "ENOENT") throw new Error("Could not remove private representative commerce evidence.");
      }
      rmdirSync(privateDir);
    }
  }
}

async function main([mode, command, ...args], env) {
  if (mode === "validate" && !command) {
    resolveStagingSpaces(env);
    return 0;
  }
  if (["apply", "run"].includes(mode) && command) return run(command, args, env, mode === "apply");
  throw new Error("Usage: staging-runtime-spaces.mjs validate|apply <command>|run <command>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
