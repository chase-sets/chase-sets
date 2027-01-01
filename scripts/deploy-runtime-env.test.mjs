import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildHelmUpgradeArgs, parseArgs } from "./platform-kubernetes-deployment.mjs";
import { deployRuntimeEnv, ingressPodCidrs } from "./deploy-runtime-env.mjs";
import {
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
} from "./render-platform-helm-values.mjs";

const { jobs } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
const deployStep = (environment) =>
  jobs[`deploy-${environment}`].steps.find(({ name }) => name === `Deploy ${environment} Kubernetes release`);

const outputs = {
  landing_domain: "www.example.test",
  admin_domain: "admin.example.test",
  marketplace_domains: ["marketplace.example.test", "second.example.test"],
  catalog_asset_public_base_url: "https://assets.example.test",
  catalog_asset_s3_bucket: "synthetic-assets",
  catalog_asset_s3_endpoint: "https://spaces.example.test",
  catalog_asset_s3_region: "nyc3",
};
const variables = {
  TF_VAR_observability_enabled: "false",
  TF_VAR_admin_google_workspace_hosted_domains: "example.test",
  TF_VAR_notification_email_provider: "amazon-ses",
  TF_VAR_stripe_connect_accounts_api: "v1",
  TF_VAR_easypost_mode: "production",
  TF_VAR_ses_aws_region: "us-east-2",
  TF_VAR_ses_from_email: "Example Shop <hello@example.test>",
  TF_VAR_ses_configuration_set_name: "transactional",
  SES_EVENT_TOPIC_ARN: "arn:aws:sns:us-east-2:123456789012:ses-transactional",
  TF_VAR_stripe_api_base_url: "https://stripe.example.test",
  TF_VAR_easypost_api_base_url: "https://easypost.example.test/v2",
  TF_VAR_production_runtime_profile: "proof",
  TF_VAR_tax_provider_backed_quotes_required: "true",
  PRODUCTION_WALLET_FUNDING_APPROVED: "true",
};
const productionOnly = {
  PRODUCTION_WALLET_FUNDING_REFERENCE: "synthetic funding reference",
  PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST: "acc_synthetic_1,acc_synthetic_2",
  CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE: "synthetic-magic",
  CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE: "synthetic-one-piece",
  CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE: "synthetic-pokemon",
  CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE: "synthetic-yugioh",
  CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE: "synthetic-lorcana",
};
Object.assign(variables, productionOnly);
const required = {
  CHASE_SETS_PUBLIC_ORIGIN: "https://www.example.test",
  PROXIES: "192.0.2.0/25",
  CATALOG_ASSET_PUBLIC_BASE_URL: "https://assets.example.test",
  CATALOG_ASSET_S3_BUCKET: "synthetic-assets",
  CATALOG_ASSET_S3_ENDPOINT: "https://spaces.example.test",
  CATALOG_ASSET_S3_REGION: "nyc3",
};

// What only one environment's deploy gets, with the variables set and with none set.
const own = {
  staging: {
    set: { ADMIN_WEB_ORIGIN: "https://admin.example.test" },
    unset: { ADMIN_WEB_ORIGIN: "https://admin.example.test" },
  },
  production: {
    set: {
      ...productionOnly,
      CHASE_SETS_RUNTIME_PROFILE: "proof",
      TAX_PROVIDER_BACKED_QUOTES_REQUIRED: "true",
      PRODUCTION_WALLET_FUNDING_APPROVED: "true",
    },
    unset: {
      CHASE_SETS_RUNTIME_PROFILE: "landing",
      TAX_PROVIDER_BACKED_QUOTES_REQUIRED: "false",
      PRODUCTION_WALLET_FUNDING_APPROVED: "false",
    },
  },
};
const environments = Object.keys(own);

const image = (repository) => `registry.digitalocean.com/synthetic/${repository}@sha256:${"d".repeat(64)}`;
const pod = (nodeName, phase = "Running") => ({ status: { phase }, spec: { nodeName } });
const cilium = (cidr) => ({ "network.cilium.io/ipv4-pod-cidr": cidr });
const node = (name, spec = {}, annotations = {}) => ({ metadata: { name, annotations }, spec });
const pods = { items: [pod("ingress-1")] };
const nodes = { items: [node("ingress-1", { podCIDRs: ["192.0.2.0/25"] })] };

function read(environment, env, { values = outputs, controllers = pods, exits = {}, root = "/release" } = {}) {
  const run = (command, args, options) => {
    expect(options).toEqual({ cwd: root, env });
    if (command === "terraform") {
      expect(args.slice(0, -1)).toEqual(["-chdir=infrastructure/digitalocean/platform", "output", "-json"]);
      return { exit: exits.terraform ?? 0, stdout: JSON.stringify(values[args.at(-1)]) };
    }
    const query = [command, ...args].join(" ");
    if (query === "kubectl get nodes -o json") return { exit: exits.nodes ?? 0, stdout: JSON.stringify(nodes) };
    expect(query).toBe("kubectl -n ingress-nginx get pods -l app.kubernetes.io/component=controller -o json");
    return { exit: exits.pods ?? 0, stdout: JSON.stringify(controllers) };
  };
  return deployRuntimeEnv(environment, env, { root, run });
}

describe.each(environments)("%s runtime env", (environment) => {
  const unreadable = `PROXIES is required on ${environment}: the ingress pod CIDRs could not be read.`;

  it("collects the release's Terraform outputs, the ingress networks and the repository variables", () => {
    expect(read(environment, variables)).toEqual({
      ...required,
      ...own[environment].set,
      OBSERVABILITY_ENABLED: "false",
      ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS: "example.test",
      NOTIFICATION_EMAIL_PROVIDER: "amazon-ses",
      STRIPE_CONNECT_ACCOUNTS_API: "v1",
      EASYPOST_MODE: "production",
      CHASE_SETS_MARKETPLACE_ORIGIN: "https://marketplace.example.test",
      SES_AWS_REGION: "us-east-2",
      SES_FROM_EMAIL: "Example Shop <hello@example.test>",
      SES_CONFIGURATION_SET_NAME: "transactional",
      SES_EVENT_TOPIC_ARN: "arn:aws:sns:us-east-2:123456789012:ses-transactional",
      STRIPE_API_BASE_URL: "https://stripe.example.test",
      EASYPOST_API_BASE_URL: "https://easypost.example.test/v2",
    });
  });

  it("applies the defaults and leaves out every optional value that is not set", () => {
    const unset = {
      ...required,
      ...own[environment].unset,
      OBSERVABILITY_ENABLED: "true",
      ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS: "",
      NOTIFICATION_EMAIL_PROVIDER: "noop",
      STRIPE_CONNECT_ACCOUNTS_API: "v2",
      EASYPOST_MODE: "test",
    };
    const values = { ...outputs, marketplace_domains: [] };
    const empty = Object.fromEntries(Object.keys(variables).map((name) => [name, ""]));

    expect(read(environment, {}, { values })).toEqual(unset);
    expect(read(environment, empty, { values })).toEqual(unset);
  });

  // The chart gives a container only the settings its own list names, so any other value would be dropped unseen.
  it("collects nothing that no component takes", () => {
    const build = { staging: buildPlatformHelmStagingValues, production: buildPlatformHelmProductionValues };
    const base = buildPlatformHelmValues();
    const components = { ...base.components, ...build[environment]().components };
    const taken = new Set(
      Object.entries(components).flatMap(([name, { env }]) =>
        (env ?? base.components[name]?.env ?? []).map((entry) => entry.name),
      ),
    );
    const collected = Object.keys(read(environment, variables));
    expect(collected).not.toHaveLength(0);
    expect(collected.filter((name) => !taken.has(name))).toEqual([]);
  });

  const needed = Object.keys(outputs).filter(
    (name) => name !== "marketplace_domains" && (environment === "staging" || name !== "admin_domain"),
  );
  it.each(needed)("refuses without %s", (name) => {
    for (const missing of ["", null]) {
      expect(() => read(environment, variables, { values: { ...outputs, [name]: missing } })).toThrow(
        `The Terraform output ${name} is required before the ${environment} deploy.`,
      );
    }
  });

  it.each([
    ["terraform", 1, "Could not read the Terraform output marketplace_domains (exit 1)."],
    ["pods", 1, `${unreadable} Could not read the ingress controller pods (exit 1).`],
    ["nodes", "ENOBUFS", `${unreadable} Could not read the cluster nodes (exit ENOBUFS).`],
  ])("refuses when %s cannot be read", (source, exit, message) => {
    expect(() => read(environment, variables, { exits: { [source]: exit } })).toThrow(message);
  });

  it("refuses without a network for the ingress", () => {
    expect(() => read(environment, variables, { controllers: { items: [] } })).toThrow(
      `${unreadable} No ingress controller pod is running.`,
    );
  });

  it("refuses to run without the workspace", () => {
    expect(() => read(environment, variables, { root: "" })).toThrow("Usage:");
  });
});

it("knows only staging and production", () => {
  for (const environment of ["preview", "", undefined]) expect(() => read(environment, variables)).toThrow("Usage:");
});

describe("ingress pod CIDRs", () => {
  const spec = (podCIDRs) => ({ podCIDRs });

  it.each([
    ["no spec", ["a"], [node("a", {}, cilium("192.0.2.0/25"))], "192.0.2.0/25"],
    ["a null spec", ["a"], [node("a", spec(null), cilium("192.0.2.0/25"))], "192.0.2.0/25"],
    ["an empty spec", ["a"], [node("a", spec([]), cilium("192.0.2.0/25"))], "192.0.2.0/25"],
    ["an empty network", ["a"], [node("a", spec([""]), cilium("192.0.2.0/25"))], "192.0.2.0/25"],
    [
      "several nodes",
      ["a", "b"],
      [
        node("a", spec(["2001:db8::/64", "192.0.2.0/25"]), cilium("198.51.100.0/24")),
        node("b", {}, cilium("192.0.2.0/25")),
        node("other"),
      ],
      "192.0.2.0/25,2001:db8::/64",
    ],
  ])("reads the ingress nodes' networks with %s", (_, names, items, expected) => {
    expect(ingressPodCidrs({ items: names.map((name) => pod(name)) }, { items })).toBe(expected);
  });

  it.each([
    ["has no network", [node("a", {}, cilium("192.0.2.0/25")), node("b", spec([]))]],
    ["has an empty one", [node("a", {}, cilium("192.0.2.0/25")), node("b", spec([]), cilium(""))]],
    ["is not listed", [node("a", {}, cilium("192.0.2.0/25"))]],
  ])("refuses when any ingress node %s", (_, items) => {
    expect(() => ingressPodCidrs({ items: [pod("a"), pod("b")] }, { items })).toThrow(
      "Missing pod CIDR for ingress node: b",
    );
  });

  it("asks only about running controller pods and refuses when there is none", () => {
    const items = [node("a", spec(["192.0.2.0/25"]))];

    expect(ingressPodCidrs({ items: [pod("a"), pod("a"), pod("gone", "Pending")] }, { items })).toBe("192.0.2.0/25");
    expect(() => ingressPodCidrs({ items: [pod("a", "Pending")] }, { items })).toThrow(
      "No ingress controller pod is running.",
    );
  });
});

// The stand-in commands are shell scripts, which Windows cannot start by these names.
describe.skipIf(process.platform === "win32").each(environments)("Deploy %s Kubernetes release", (environment) => {
  const expression = {
    "${{ inputs.catalog_provider_send_window_enabled == true && 'true' || 'false' }}": "false",
    [`\${{ steps.${environment}_managed_postgres_ca.outputs.managed-postgres-ca-sha256 }}`]: "f".repeat(64),
  };
  const run = Object.entries(expression).reduce(
    (text, [from, to]) => text.replace(from, to),
    deployStep(environment).run,
  );
  expect(run).not.toContain("${{");

  function deploy(env = {}, values = outputs) {
    const root = mkdtempSync(join(tmpdir(), "deploy-runtime-env-"));
    try {
      // The release checkout does not hold the script, as in a recovery to an older release.
      const release = join(root, "release");
      const bin = join(root, "bin");
      const calls = join(root, "calls");
      for (const folder of [release, bin]) mkdirSync(folder);
      const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      for (const [name, value] of Object.entries(values)) writeFileSync(join(root, name), JSON.stringify(value));
      writeFileSync(join(root, "pods"), JSON.stringify(pods));
      writeFileSync(join(root, "nodes"), JSON.stringify(nodes));
      stub("git", '[ "$1 $2" = "archive $GITHUB_SHA" ] || exit 9; shift 2; exec tar -c -C "$STUB_COMMIT" "$@"');
      stub("terraform", '[ "$PWD" = "$GITHUB_WORKSPACE" ] || exit 9; cat "$RUNNER_TEMP/$4"');
      stub("kubectl", 'case "$*" in "get nodes "*) cat "$RUNNER_TEMP/nodes" ;; *) cat "$RUNNER_TEMP/pods" ;; esac');
      stub("pnpm", 'printf "%s\\0" "$PWD" pnpm "$@" >> "$STUB_CALLS"');
      // Only the workflow's own script runs on the real Node; the release's tool is recorded.
      stub(
        "node",
        'case "$1" in scripts/deploy-runtime-env.mjs) exec "$STUB_NODE" "$@" ;; esac; printf "%s\\0" "$PWD" node "$1" "$2" >> "$STUB_CALLS"; [ "$2" != "${STUB_REFUSES:-}" ]',
      );
      const result = spawnSync("bash", ["-e", "-c", run], {
        cwd: release,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_SHA: "a".repeat(40),
          GITHUB_WORKSPACE: release,
          GITHUB_STEP_SUMMARY: join(root, "summary"),
          RUNNER_TEMP: root,
          STUB_COMMIT: resolve("."),
          STUB_CALLS: calls,
          STUB_NODE: process.execPath,
          PLATFORM_IMAGE_REF: image("chase-sets-platform"),
          CORTEN_ADMIN_IMAGE: image("chase-sets-corten-admin"),
          CORTEN_MARKETPLACE_IMAGE: image("chase-sets-corten-marketplace"),
          CORTEN_PUBLIC_IMAGE: image("chase-sets-corten-public"),
          RELEASE_COMMIT: "a".repeat(40),
          RELEASE_IMAGE_DIGEST: "sha256:synthetic",
          CHASE_SETS_KUBERNETES_NAMESPACE: "synthetic-namespace",
          CHASE_SETS_HELM_RELEASE: "synthetic-release",
          CHASE_SETS_KUBERNETES_ROLLOUT_TIMEOUT: "15m",
          ARGO_ROLLOUTS_ENABLED: "false",
          ADMISSION_RETRY_READINESS_RESULT: "failure",
          ADMISSION_RETRY_ROLLBACK_COMMIT: "b".repeat(40),
          ...variables,
          ...env,
        },
      });
      return { ...result, release, calls: readFileSync(calls, "utf8").split("\0").slice(0, -1) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("prepares, then hands every value unchanged to the release's own deploy script", () => {
    const { status, stderr, release, calls } = deploy();

    expect(status, stderr).toBe(0);
    expect(calls.slice(0, 8)).toEqual([
      ...[release, "node", "./scripts/agent-grant-revocation-release.mjs", "prepare"],
      ...[release, "pnpm", "run", "platform:kubernetes-deployment"],
    ]);
    const options = parseArgs(calls.slice(8), {});
    expect(options).toMatchObject({
      command: "deploy",
      image: image("chase-sets-platform"),
      cortenAdminImage: image("chase-sets-corten-admin"),
      cortenMarketplaceImage: image("chase-sets-corten-marketplace"),
      cortenPublicImage: image("chase-sets-corten-public"),
      namespace: "synthetic-namespace",
      release: "synthetic-release",
      timeout: "15m",
      rolloutsEnabled: false,
      managedPostgresCaSha256: "f".repeat(64),
      ...(environment === "production" && {
        observabilityExporterEndpoint: "https://otel.chasesets.com",
        attemptsOutPath: "artifacts/release-health/production-kubernetes-deploy-attempts.json",
      }),
    });
    expect(options.admissionRetryRollbackTargetPath).toBeUndefined();
    expect(options.envOverrides).toEqual({
      ...(environment === "staging" && {
        CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "false",
        CHASE_SETS_RUNTIME_PROFILE: "public",
      }),
      ...read(environment, variables),
      DEPLOYMENT_ENVIRONMENT: environment,
      PLATFORM_DATA_PROFILES: "critical-bootstrap,catalog-integration-bootstrap",
    });
  });

  it("deploys nothing when a required value cannot be read", () => {
    const { status, stderr, calls } = deploy({}, { ...outputs, landing_domain: "" });

    expect(status).toBe(1);
    expect(stderr).toContain(`The Terraform output landing_domain is required before the ${environment} deploy.`);
    expect(calls).not.toContain("pnpm");
  });

  it.runIf(environment === "production")("offers the admission retry only when this release may roll back", () => {
    const retry = (env) => {
      const { status, stderr, calls } = deploy(env);
      expect(status, stderr).toBe(0);
      return {
        asked: calls.includes("check-rollback"),
        target: parseArgs(calls.slice(calls.indexOf("platform:kubernetes-deployment") + 1), {})
          .admissionRetryRollbackTargetPath,
      };
    };

    expect(retry({})).toEqual({ asked: false, target: undefined });
    expect(retry({ ADMISSION_RETRY_READINESS_RESULT: "success" })).toEqual({
      asked: true,
      target: "artifacts/release-health/production-rollback-target.json",
    });
    expect(retry({ ADMISSION_RETRY_READINESS_RESULT: "success", STUB_REFUSES: "check-rollback" })).toEqual({
      asked: true,
      target: undefined,
    });
  });

  // Production leaves an empty image out, because the deploy script's own refusal then says how to recover.
  it.each([
    ["CORTEN_ADMIN_IMAGE", "corten-admin-image is required"],
    ["CORTEN_MARKETPLACE_IMAGE", "corten-marketplace-image is required"],
    ["CORTEN_PUBLIC_IMAGE", "corten-public-image is required"],
    ["TF_VAR_admin_google_workspace_hosted_domains", "ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS is required."],
  ])("lets the deploy script refuse an empty %s", (name, message) => {
    const { status, stderr, calls } = deploy({ [name]: "" });

    expect(status, stderr).toBe(0);
    const args = calls.slice(calls.indexOf("platform:kubernetes-deployment") + 1);
    expect(() => buildHelmUpgradeArgs(parseArgs(args, {}))).toThrow(message);
  });
});
