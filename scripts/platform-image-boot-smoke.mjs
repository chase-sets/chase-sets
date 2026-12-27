#!/usr/bin/env node
// Checks that a built platform image really starts (issue #1417: a build can pass and still not run). The API and the
// worker refuse to start without a database, so each runs its deployed command without one. It must load its whole
// bundle (observability starts) and then stop at that refusal, not at a missing module or native binding. The image
// carries no web app. It imports only Node built-ins because Platform Deploy extracts it from the workflow's commit.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LOADED = '"type":"observability.started"';
const SERVICES = [
  {
    name: "platform-api",
    workspace: "@chase-sets/app-platform-api",
    refusal: "PLATFORM_CONTROL_DATABASE_URL or DATABASE_URL is required for platform control-plane coordination.",
  },
  {
    name: "platform-worker",
    workspace: "@chase-sets/app-platform-worker",
    refusal: "PLATFORM_CONTROL_DATABASE_URL or DATABASE_URL is required.",
  },
];

/** Runs a command for at most two minutes. `exit` is a number only when the command ended by itself. */
function runCommand(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    exit: result.error?.code ?? result.status ?? result.signal,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

export function smokePlatformImage(image, { run = runCommand, log = console.log } = {}) {
  if (!image) throw new Error("Usage: platform-image-boot-smoke.mjs <image>");
  for (const { name, workspace, refusal } of SERVICES) {
    const { exit, output } = run("docker", [
      ...["run", "--rm", "-e", "NODE_ENV=production", image],
      ...["pnpm", "--filter", workspace, "run", "start:production"],
    ]);
    const refused = Number.isInteger(exit) && exit !== 0;
    if (!refused || !output.includes(LOADED) || !output.includes(refusal))
      throw new Error(`Entry smoke failed for ${name} (exit ${exit}).\n${output}`);
    log(`Entry smoke passed for ${name}: it loaded and refused to start without a database.`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    smokePlatformImage(process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
