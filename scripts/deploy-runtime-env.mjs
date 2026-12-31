#!/usr/bin/env node
// Prints the --runtime-env options of a staging or production deploy that come from Terraform, the cluster or
// repository variables, each ended by a NUL so that Bash can read them back unchanged. It imports only Node built-ins
// because Platform Deploy extracts this one file from the workflow's commit; the Terraform root it reads is the
// deployed release's.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

function runCommand(command, args, { cwd, env }) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return { exit: result.error?.code ?? result.status ?? result.signal, stdout: result.stdout };
}

const isText = (value) => typeof value === "string" && value.length > 0;

// The networks of the nodes the ingress runs on: the proxies whose forwarded visitor address the Corten apps believe.
// A node without one stops the release, because the apps would then take the ingress for the visitor.
export function ingressPodCidrs(controllerPods, nodes) {
  const names = new Set(
    controllerPods.items.filter(({ status }) => status?.phase === "Running").map(({ spec }) => spec.nodeName),
  );
  if (names.size === 0) throw new Error("No ingress controller pod is running.");
  const cidrs = [...names].flatMap((name) => {
    const node = nodes.items.find(({ metadata }) => metadata.name === name);
    const assigned = (node?.spec?.podCIDRs ?? []).filter(isText);
    if (assigned.length > 0) return assigned;
    const cilium = node?.metadata.annotations?.["network.cilium.io/ipv4-pod-cidr"];
    if (isText(cilium)) return [cilium];
    throw new Error(`Missing pod CIDR for ingress node: ${name}`);
  });
  return [...new Set(cidrs)].sort().join(",");
}

// Repository variables only production's deploy reads.
const productionVariables = [
  "PRODUCTION_WALLET_FUNDING_REFERENCE",
  "PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST",
  "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
];

export function deployRuntimeEnv(environment, env, { root, run = runCommand } = {}) {
  if (!["staging", "production"].includes(environment) || !root) {
    throw new Error("Usage: deploy-runtime-env.mjs <staging|production> <workspace of the deployed release>");
  }
  const read = (label, command, args) => {
    const { exit, stdout } = run(command, args, { cwd: root, env });
    if (exit !== 0) throw new Error(`Could not read ${label} (exit ${exit}).`);
    return JSON.parse(stdout);
  };
  const output = (name) =>
    read(`the Terraform output ${name}`, "terraform", [
      "-chdir=infrastructure/digitalocean/platform",
      "output",
      "-json",
      name,
    ]);
  const requiredOutput = (name) => {
    const value = output(name);
    if (!isText(value)) throw new Error(`The Terraform output ${name} is required before the ${environment} deploy.`);
    return value;
  };

  // The runbooks for the public hosts name this refusal and its recovery.
  const proxies = () => {
    try {
      const controllerPods = read("the ingress controller pods", "kubectl", [
        ...["-n", "ingress-nginx", "get", "pods"],
        ...["-l", "app.kubernetes.io/component=controller", "-o", "json"],
      ]);
      return ingressPodCidrs(controllerPods, read("the cluster nodes", "kubectl", ["get", "nodes", "-o", "json"]));
    } catch (error) {
      throw new Error(
        `PROXIES is required on ${environment}: the ingress pod CIDRs could not be read. ${error.message}`,
      );
    }
  };
  const marketplace = output("marketplace_domains")?.[0];

  // The deploy script refuses an empty value, so an optional one is left out and the chart's own default applies.
  const optional = {
    CHASE_SETS_MARKETPLACE_ORIGIN: marketplace && `https://${marketplace}`,
    SES_AWS_REGION: env.TF_VAR_ses_aws_region,
    SES_FROM_EMAIL: env.TF_VAR_ses_from_email,
    SES_CONFIGURATION_SET_NAME: env.TF_VAR_ses_configuration_set_name,
    SES_EVENT_TOPIC_ARN: env.SES_EVENT_TOPIC_ARN,
    STRIPE_API_BASE_URL: env.TF_VAR_stripe_api_base_url,
    EASYPOST_API_BASE_URL: env.TF_VAR_easypost_api_base_url,
    ...(environment === "production" && Object.fromEntries(productionVariables.map((name) => [name, env[name]]))),
  };
  return {
    ...(environment === "staging"
      ? { ADMIN_WEB_ORIGIN: `https://${requiredOutput("admin_domain")}` }
      : {
          CHASE_SETS_RUNTIME_PROFILE: env.TF_VAR_production_runtime_profile || "landing",
          TAX_PROVIDER_BACKED_QUOTES_REQUIRED: env.TF_VAR_tax_provider_backed_quotes_required || "false",
          PRODUCTION_WALLET_FUNDING_APPROVED: env.PRODUCTION_WALLET_FUNDING_APPROVED || "false",
        }),
    // The chart leaves this empty, and an app without it uses production's public address.
    CHASE_SETS_PUBLIC_ORIGIN: `https://${requiredOutput("landing_domain")}`,
    PROXIES: proxies(),
    OBSERVABILITY_ENABLED: env.TF_VAR_observability_enabled || "true",
    ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS: env.TF_VAR_admin_google_workspace_hosted_domains ?? "",
    NOTIFICATION_EMAIL_PROVIDER: env.TF_VAR_notification_email_provider || "noop",
    STRIPE_CONNECT_ACCOUNTS_API: env.TF_VAR_stripe_connect_accounts_api || "v2",
    EASYPOST_MODE: env.TF_VAR_easypost_mode || "test",
    CATALOG_ASSET_PUBLIC_BASE_URL: requiredOutput("catalog_asset_public_base_url"),
    CATALOG_ASSET_S3_BUCKET: requiredOutput("catalog_asset_s3_bucket"),
    CATALOG_ASSET_S3_ENDPOINT: requiredOutput("catalog_asset_s3_endpoint"),
    CATALOG_ASSET_S3_REGION: requiredOutput("catalog_asset_s3_region"),
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value)),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const values = deployRuntimeEnv(process.argv[2], process.env, { root: process.argv[3] });
    process.stdout.write(
      Object.entries(values)
        .map(([name, value]) => `--runtime-env\0${name}=${value}\0`)
        .join(""),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
