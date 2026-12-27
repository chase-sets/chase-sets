#!/usr/bin/env node
// Checks the live hosts of the release Platform Deploy just installed. "staging wait" holds the release until every
// staging host is ready; "smoke" runs the platform smoke against the environment's hosts and checks that the catalog
// asset CDN keeps its root protected. It imports only Node built-ins because Platform Deploy extracts this one file
// from the workflow's commit; the tools it starts come from the release in the workspace.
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

export async function checkLiveHosts(
  environment,
  mode,
  env,
  { root, run = runCommand, fetchImpl = fetch, sleep = delay, log = console.log } = {},
) {
  if (!["staging wait", "staging smoke", "production smoke"].includes(`${environment} ${mode}`) || !root) {
    throw new Error(
      "Usage: live-hosts.mjs <staging wait|staging smoke|production smoke> <workspace of the deployed release>",
    );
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
  const roots = environment === "staging" ? output("staging_root_marketplace_domains") : [];
  // Production can run without a marketplace; staging always serves one, on its own host and on the staging root.
  const required = environment === "staging" ? [landing, admin, marketplaces?.[0], roots?.[0]] : [landing, admin];
  if (required.some((domain) => !domain)) {
    throw new Error(`Required ${environment} domains were not present in Terraform outputs.`);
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

  if (environment === "staging") waitFor(CORTEN_HEALTH_URLS, ["--attempts", "1", "--expect-status", "200"]);
  const domains = [landing, admin, ...(marketplaces ?? []).slice(0, 1)];
  start(
    `${environment === "staging" ? "Staging" : "Production"} platform smoke`,
    "pnpm",
    ["run", "smoke:platform", "--", ...domains.map((domain) => `https://${domain}`)],
    environment === "staging" ? stagingSmokeEnv(env, roots[0]) : productionSmokeEnv(env, marketplaces?.[0]),
  );
  await requireProtectedCdnRoot(catalogAssets, { fetchImpl, sleep, log });
}

function stagingSmokeEnv(env, root) {
  const socialLogin = [
    "TF_VAR_google_social_login_client_id",
    "TF_VAR_google_social_login_client_secret",
    "TF_VAR_facebook_social_login_client_id",
    "TF_VAR_facebook_social_login_client_secret",
  ].every((name) => env[name]);
  return { MARKETPLACE_ROOT_WEB_URL: `https://${root}`, SMOKE_REQUIRE_SOCIAL_LOGIN: String(socialLogin) };
}

function productionSmokeEnv(env, marketplace) {
  return {
    SMOKE_REQUIRE_NATIVE_MCP: String((env.TF_VAR_production_runtime_profile || "landing") !== "landing"),
    SMOKE_REQUIRE_FULFILLMENT_POSTAGE: env.TF_VAR_production_fulfillment_postage_approved || "false",
    SMOKE_ADMIN_TOPOLOGY: marketplace ? "public-marketplace" : "production-platform-disabled",
    // Also sign in on the marketplace and open an account page there, as staging's Smoke check does
    // (docs/runbooks/production-marketplace-app.md).
    ...(marketplace ? { SMOKE_REQUIRE_MARKETPLACE: "true", SMOKE_REQUIRE_MARKETPLACE_SIGNED_IN: "true" } : {}),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    await checkLiveHosts(process.argv[2], process.argv[3], process.env, { root: process.argv[4] });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
