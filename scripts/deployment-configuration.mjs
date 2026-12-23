#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runStripeKeyModeCli } from "./stripe-key-mode.mjs";

// Decides whether a deploy job holds the configuration its environment needs. Every message names
// variables and never prints a value.

const providerCredentials = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DIGITALOCEAN_ACCESS_TOKEN"];
const platformConfiguration = [
  "TF_VAR_platform_internal_auth_secret",
  "TF_VAR_platform_admin_email",
  "TF_VAR_platform_admin_password",
  "TF_VAR_discord_invite_url",
];
const stripeConfiguration = [
  "TF_VAR_stripe_secret_key",
  "TF_VAR_stripe_publishable_key",
  "TF_VAR_stripe_webhook_secret",
  "TF_VAR_stripe_connect_webhook_secret",
];
const testMarketplaceConfiguration = [...stripeConfiguration, "TF_VAR_easypost_api_key"];
const sesConfiguration = [
  "TF_VAR_ses_aws_region",
  "TF_VAR_ses_aws_access_key_id",
  "TF_VAR_ses_aws_secret_access_key",
  "TF_VAR_ses_from_email",
  "TF_VAR_ses_configuration_set_name",
  "TF_VAR_ses_source_arn",
];

const promotionEvidence = [
  ["PRODUCTION_WALLET_FUNDING", "approved Wallet Funding evidence"],
  ["TF_VAR_production_marketplace_promotion", "an approved marketplace promotion record"],
  ["TF_VAR_production_marketplace_checkout_fee", "approved Marketplace Checkout Fee evidence"],
  ["TF_VAR_production_checkout_launch_evidence", "approved checkout launch evidence"],
  ["TF_VAR_production_support_operations", "approved Support readiness"],
  ["TF_VAR_production_stripe_money_operations", "approved Stripe money operations evidence"],
  ["TF_VAR_production_fulfillment_postage", "approved Fulfillment postage evidence"],
  ["TF_VAR_production_launch_supply_measurements", "approved launch supply measurement evidence"],
  ["TF_VAR_production_tax_readiness", "approved Tax readiness evidence"],
];

// [production GitHub secret, deploy-production variable carrying it]
const catalogCredentials = [
  ["SCRYDEX_API_KEY", "TF_VAR_scrydex_api_key"],
  ["SCRYDEX_TEAM_ID", "TF_VAR_scrydex_team_id"],
];
const requiredCatalogSignoffs = [
  "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
];
const optionalCatalogSignoffs = [
  "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
];

class ConfigurationRefusal extends Error {}

function refuse(message) {
  throw new ConfigurationRefusal(message);
}

function requireAll(env, names, label) {
  const missing = names.filter((name) => !env[name]);
  if (missing.length > 0) refuse(`Missing required ${label} configuration: ${missing.join(" ")}`);
}

function requireStripeMode(env, io, mode, message) {
  const status = runStripeKeyModeCli(
    [
      "require-unrestricted-pair",
      "--mode",
      mode,
      "--secret-var",
      "TF_VAR_stripe_secret_key",
      "--publishable-var",
      "TF_VAR_stripe_publishable_key",
    ],
    env,
    io,
  );
  if (status !== 0) refuse(message);
}

function requireObservability(env, label) {
  if ((env.TF_VAR_observability_enabled || "true") !== "false" && !env.TF_VAR_observability_otlp_headers) {
    refuse(`${label} observability requires OBSERVABILITY_OTLP_HEADERS secret or OBSERVABILITY_ENABLED=false.`);
  }
}

function requireSes(env, label) {
  if (env.TF_VAR_notification_email_provider === "amazon-ses") requireAll(env, sesConfiguration, `${label} SES`);
}

function checkPreview(env, io) {
  requireAll(env, [...providerCredentials, ...platformConfiguration, ...testMarketplaceConfiguration], "preview");
  requireStripeMode(
    env,
    io,
    "test",
    "Preview deployments require Stripe test-mode keys. Use staging for complete Stripe-delivered webhook proof and production only for approved live proof.",
  );
  requireSes(env, "preview");
}

function checkStaging(env, io) {
  requireAll(env, [...providerCredentials, ...platformConfiguration, ...testMarketplaceConfiguration], "staging");
  requireObservability(env, "Staging");
  requireStripeMode(
    env,
    io,
    "test",
    "Staging requires dedicated Stripe test-mode keys; production live-mode keys must not be used in the staging GitHub Environment.",
  );
  requireSes(env, "staging");
}

function requireLiveMarketplace(env, io) {
  const subject = "Production proof/public platform deployment requires";
  requireAll(
    env,
    [...stripeConfiguration, "TF_VAR_easypost_api_key", "TF_VAR_easypost_webhook_secret"],
    "production marketplace platform",
  );
  requireStripeMode(env, io, "live", `${subject} Stripe live-mode keys.`);
  if (env.TF_VAR_easypost_mode !== "production") refuse(`${subject} EASYPOST_MODE=production.`);
  if (env.TF_VAR_stripe_api_base_url) refuse(`${subject} STRIPE_API_BASE_URL to be unset.`);
  if (env.TF_VAR_easypost_api_base_url) refuse(`${subject} EASYPOST_API_BASE_URL to be unset.`);
}

function requireApproval(env, prefix, evidence) {
  const suffix = prefix.startsWith("TF_VAR_") ? ["_approved", "_reference"] : ["_APPROVED", "_REFERENCE"];
  if (env[`${prefix}${suffix[0]}`] !== "true" || !env[`${prefix}${suffix[1]}`]) {
    refuse(`Production marketplace promotion requires ${evidence}.`);
  }
}

function requirePromotion(env) {
  for (const [prefix, evidence] of promotionEvidence) requireApproval(env, prefix, evidence);
  if (!["true", "false"].includes(env.PRODUCTION_TAX_PROVIDER_BACKED_QUOTES_REQUIRED_RAW)) {
    refuse(
      "Production marketplace promotion requires TAX_PROVIDER_BACKED_QUOTES_REQUIRED to be explicitly true or false.",
    );
  }
  if (env.TF_VAR_notification_email_provider !== "amazon-ses") {
    refuse("Production marketplace promotion requires NOTIFICATION_EMAIL_PROVIDER=amazon-ses.");
  }
  requireApproval(env, "TF_VAR_production_transactional_email", "approved transactional email evidence");
}

// The runtime treats a blank, false, none or open signoff reference as unset.
function isUnsetSignoff(value) {
  return ["", "false", "none", "open"].includes((value ?? "").trim().toLowerCase());
}

// Every control plane mode except dry-run-only and read-only admits Catalog integration writes, and
// an unset mode means dry-run-only.
function requireCatalogIntegration(env, controlPlaneMode) {
  const mode = String(controlPlaneMode ?? "")
    .trim()
    .toLowerCase();
  if (!["", "dry-run-only", "read-only"].includes(mode)) {
    const missing = [
      ...catalogCredentials.filter(([, variable]) => !(env[variable] ?? "").trim()).map(([secret]) => secret),
      ...requiredCatalogSignoffs.filter((name) => isUnsetSignoff(env[name])),
    ];
    if (missing.length > 0) {
      refuse(`Missing required production Catalog integration configuration: ${missing.join(" ")}`);
    }
  }
  const invalid = optionalCatalogSignoffs.filter(
    (name) => env[`${name}_PRESENT`] === "true" && isUnsetSignoff(env[name]),
  );
  if (invalid.length > 0) refuse(`Invalid production Catalog integration signoff reference: ${invalid.join(" ")}`);
}

function checkProduction(env, io, readRuntimeValues) {
  for (const name of ["CORTEN_ADMIN_IMAGE", "CORTEN_MARKETPLACE_IMAGE", "CORTEN_PUBLIC_IMAGE"]) {
    if (!/@sha256:[0-9a-f]{64}$/.test(env[name] ?? "")) {
      refuse(`Deploy Staging provided no immutable ${name} reference; refusing production mutation.`);
    }
  }
  requireAll(env, [...providerCredentials, ...platformConfiguration], "production");
  requireObservability(env, "Production");
  if (env.TF_VAR_admin_google_workspace_hosted_domains) {
    requireAll(
      env,
      ["TF_VAR_google_social_login_client_id", "TF_VAR_google_social_login_client_secret"],
      "production Google Workspace SSO",
    );
  }
  if ((env.TF_VAR_production_runtime_profile || "landing") !== "landing") requireLiveMarketplace(env, io);
  if (env.TF_VAR_production_marketplace_public_enabled === "true") requirePromotion(env);
  requireSes(env, "production");
  requireCatalogIntegration(env, readRuntimeValues().productionEnvOverrides.CATALOG_INTEGRATION_CONTROL_PLANE_MODE);
}

const checks = { preview: checkPreview, staging: checkStaging, production: checkProduction };

function parseOptions(argv) {
  try {
    return parseArgs({
      args: argv,
      options: { environment: { type: "string" }, release: { type: "string", default: "." } },
    }).values;
  } catch {
    return {};
  }
}

export function runDeploymentConfigurationCli(argv, env = process.env, io = process) {
  const { environment, release } = parseOptions(argv);
  if (environment === undefined || !Object.hasOwn(checks, environment)) {
    io.stderr.write(
      "deployment-configuration requires --environment preview|staging|production [--release <checkout>].\n",
    );
    return 2;
  }
  try {
    // The runtime values belong to the release being deployed, which can differ from this script's commit.
    checks[environment](env, io, () =>
      JSON.parse(readFileSync(join(release, "infrastructure/helm/platform/runtime-values.json"), "utf8")),
    );
    return 0;
  } catch (error) {
    if (!(error instanceof ConfigurationRefusal)) throw error;
    io.stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = runDeploymentConfigurationCli(process.argv.slice(2));
}
