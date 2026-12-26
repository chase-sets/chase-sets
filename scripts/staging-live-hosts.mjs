#!/usr/bin/env node
// Checks the live staging hosts of the release Platform Deploy just installed. "wait" holds the release until every
// host is ready; "smoke" then runs the platform smoke against them. It imports only Node built-ins because Platform
// Deploy extracts this one file from the workflow's commit; the tools it starts come from the release in the workspace.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// The Corten apps' own hosts. The apps serve the staging domains below too, but these addresses reach each one directly.
export const CORTEN_HEALTH_URLS = [
  "https://admin-corten.staging.chasesets.com/health/ready",
  "https://marketplace-corten.staging.chasesets.com/health/ready",
  "https://public-corten.staging.chasesets.com/health/ready",
];

const CDN_ATTEMPTS = 12;
const CDN_RETRY_DELAY_MS = 10_000;
const CDN_TIMEOUT_MS = 15_000;

function runCommand(command, args, { cwd, env, capture = false }) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["inherit", capture ? "pipe" : "inherit", "inherit"],
  });
  return { exit: result.error?.code ?? result.status ?? result.signal, stdout: result.stdout };
}

async function requireProtectedCdnRoot(baseUrl, { fetchImpl, sleep, log }) {
  let status = "none";
  for (let attempt = 1; attempt <= CDN_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await sleep(CDN_RETRY_DELAY_MS);
    try {
      const response = await fetchImpl(`${baseUrl}/`, { method: "HEAD", signal: AbortSignal.timeout(CDN_TIMEOUT_MS) });
      status = response.status;
    } catch (error) {
      status = `none (${error.cause?.code ?? error.name})`;
    }
    log(`Catalog asset CDN root status ${status} on attempt ${attempt}.`);
    if (status === 403) return;
  }
  throw new Error(`Catalog asset CDN root must stay protected; expected 403, got ${status}.`);
}

export async function checkStagingLiveHosts(
  mode,
  env,
  { root, run = runCommand, fetchImpl = fetch, sleep = delay, log = console.log } = {},
) {
  if (!["wait", "smoke"].includes(mode) || !root) {
    throw new Error("Usage: staging-live-hosts.mjs <wait|smoke> <workspace of the deployed release>");
  }
  const output = (name) => {
    const args = ["-chdir=infrastructure/digitalocean/platform", "output", "-json", name];
    const { exit, stdout } = run("terraform", args, { cwd: root, env, capture: true });
    if (exit !== 0) throw new Error(`Could not read the Terraform output ${name} (exit ${exit}).`);
    return JSON.parse(stdout);
  };
  const start = (label, command, args, extraEnv = {}) => {
    const { exit } = run(command, args, { cwd: root, env: { ...env, ...extraEnv } });
    if (exit !== 0) throw new Error(`${label} failed (exit ${exit}).`);
  };
  const waitFor = (urls, options) =>
    start("Staging ingress readiness", "node", [
      "./scripts/platform-ingress-wait.mjs",
      ...options,
      ...urls.flatMap((url) => ["--url", url]),
    ]);

  const landing = output("landing_domain");
  const admin = output("admin_domain");
  const marketplaces = output("marketplace_domains");
  const roots = output("staging_root_marketplace_domains");
  if ([landing, admin, marketplaces?.[0], roots?.[0]].some((domain) => !domain)) {
    throw new Error("Required staging domains were not present in Terraform outputs.");
  }

  if (mode === "wait") {
    // Up to 30 minutes for backends that are still warming up. A ready ingress that keeps answering 404 for one host
    // has no route for it, so after a minute four of those in a row stop the release instead of using up that time.
    waitFor(
      [
        ...[landing, admin].map((domain) => `https://${domain}/health/ready`),
        ...CORTEN_HEALTH_URLS,
        ...[...marketplaces, ...roots].map((domain) => `https://${domain}/health/ready`),
      ],
      ["--attempts", "60", "--delay-ms", "30000", "--topology-streak", "4", "--warmup-grace-ms", "60000"],
    );
    return;
  }

  const catalogAssets = output("catalog_asset_public_base_url");
  if (!catalogAssets) throw new Error("The catalog asset address was not present in Terraform outputs.");
  const socialLogin = [
    "TF_VAR_google_social_login_client_id",
    "TF_VAR_google_social_login_client_secret",
    "TF_VAR_facebook_social_login_client_id",
    "TF_VAR_facebook_social_login_client_secret",
  ].every((name) => env[name]);

  waitFor(CORTEN_HEALTH_URLS, ["--attempts", "1", "--expect-status", "200"]);
  start(
    "Staging platform smoke",
    "pnpm",
    ["run", "smoke:platform", "--", ...[landing, admin, marketplaces[0]].map((domain) => `https://${domain}`)],
    { MARKETPLACE_ROOT_WEB_URL: `https://${roots[0]}`, SMOKE_REQUIRE_SOCIAL_LOGIN: String(socialLogin) },
  );
  await requireProtectedCdnRoot(catalogAssets, { fetchImpl, sleep, log });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    await checkStagingLiveHosts(process.argv[2], process.env, { root: process.argv[3] });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
