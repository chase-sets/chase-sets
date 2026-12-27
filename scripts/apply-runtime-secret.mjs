#!/usr/bin/env node
// Applies the runtime Secret of a staging or production release with that release's own tool. The deploy jobs hold these
// values under their Terraform variable names, and the tool reads the names the apps use. It imports only Node built-ins
// because Platform Deploy extracts this one file from the workflow's commit.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Each is TF_VAR_ and its own name in lower case, unless another Terraform variable is given.
const terraformVariables = {
  CATALOG_ASSET_S3_ACCESS_KEY_ID: "spaces_access_id",
  CATALOG_ASSET_S3_SECRET_ACCESS_KEY: "spaces_secret_key",
  CHASE_SETS_DISCORD_INVITE_URL: "discord_invite_url",
  OTEL_EXPORTER_OTLP_HEADERS: "observability_otlp_headers",
  ...Object.fromEntries(
    [
      "EASYPOST_API_KEY",
      "EASYPOST_WEBHOOK_SECRET",
      "FACEBOOK_SOCIAL_LOGIN_CLIENT_ID",
      "FACEBOOK_SOCIAL_LOGIN_CLIENT_SECRET",
      "GOOGLE_SOCIAL_LOGIN_CLIENT_ID",
      "GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET",
      "PLATFORM_ADMIN_EMAIL",
      "PLATFORM_ADMIN_PASSWORD",
      "PLATFORM_INTERNAL_AUTH_SECRET",
      "SCRYDEX_API_KEY",
      "SCRYDEX_TEAM_ID",
      "SES_AWS_ACCESS_KEY_ID",
      "SES_AWS_SECRET_ACCESS_KEY",
      "SES_SOURCE_ARN",
      "STRIPE_CONNECT_WEBHOOK_SECRET",
      "STRIPE_PUBLISHABLE_KEY",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "UCP_BUSINESS_SIGNING_ALG",
      "UCP_BUSINESS_SIGNING_KEY_ID",
      "UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS",
      "UCP_BUSINESS_SIGNING_PRIVATE_JWK",
      "VOYAGE_API_KEY",
    ].map((name) => [name, name.toLowerCase()]),
  ),
};
const defaults = { UCP_BUSINESS_SIGNING_ALG: "ES256", UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS: "[]" };

// A value that is not set stays empty: the tool refuses a name it does not find, and the apps read empty as not set.
export function runtimeSecretEnv(env) {
  return Object.fromEntries(
    Object.entries(terraformVariables).map(([name, variable]) => [
      name,
      env[`TF_VAR_${variable}`] || (defaults[name] ?? ""),
    ]),
  );
}

export function applyRuntimeSecret(environment, env, { root, spawn = spawnSync } = {}) {
  if (!["staging", "production"].includes(environment) || !root) {
    throw new Error("Usage: apply-runtime-secret.mjs <staging|production> <workspace of the deployed release>");
  }
  const result = spawn(
    "node",
    [
      "./scripts/platform-kubernetes-secret.mjs",
      // The tool refuses an empty namespace.
      ...["--namespace", env.CHASE_SETS_KUBERNETES_NAMESPACE ?? ""],
      ...["--deployment-environment", environment],
      ...["--observability-enabled", env.TF_VAR_observability_enabled || "true"],
    ],
    { cwd: root, env: { ...env, ...runtimeSecretEnv(env) }, stdio: "inherit" },
  );
  if (result.status !== 0) {
    const exit = result.error?.code ?? result.status ?? result.signal;
    throw new Error(`The ${environment} runtime Secret was not applied (exit ${exit}).`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    applyRuntimeSecret(process.argv[2], process.env, { root: process.argv[3] });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
