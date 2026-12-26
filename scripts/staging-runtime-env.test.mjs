import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseArgs } from "./platform-kubernetes-deployment.mjs";
import { ingressPodCidrs, stagingRuntimeEnv } from "./staging-runtime-env.mjs";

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
  TF_VAR_stripe_api_base_url: "https://stripe.example.test",
  TF_VAR_easypost_api_base_url: "https://easypost.example.test/v2",
};
const required = {
  ADMIN_WEB_ORIGIN: "https://admin.example.test",
  CHASE_SETS_PUBLIC_ORIGIN: "https://www.example.test",
  PROXIES: "192.0.2.0/25",
  CATALOG_ASSET_PUBLIC_BASE_URL: "https://assets.example.test",
  CATALOG_ASSET_S3_BUCKET: "synthetic-assets",
  CATALOG_ASSET_S3_ENDPOINT: "https://spaces.example.test",
  CATALOG_ASSET_S3_REGION: "nyc3",
};

const pod = (nodeName, phase = "Running") => ({ status: { phase }, spec: { nodeName } });
const cilium = (cidr) => ({ "network.cilium.io/ipv4-pod-cidr": cidr });
const node = (name, spec = {}, annotations = {}) => ({ metadata: { name, annotations }, spec });
const pods = { items: [pod("ingress-1")] };
const nodes = { items: [node("ingress-1", { podCIDRs: ["192.0.2.0/25"] })] };

function read(env, { values = outputs, exits = {}, root = "/release" } = {}) {
  const run = (command, args, options) => {
    expect(options).toEqual({ cwd: root, env });
    if (command === "terraform") {
      expect(args.slice(0, -1)).toEqual(["-chdir=infrastructure/digitalocean/platform", "output", "-json"]);
      return { exit: exits.terraform ?? 0, stdout: JSON.stringify(values[args.at(-1)]) };
    }
    const query = [command, ...args].join(" ");
    if (query === "kubectl get nodes -o json") return { exit: exits.nodes ?? 0, stdout: JSON.stringify(nodes) };
    expect(query).toBe("kubectl -n ingress-nginx get pods -l app.kubernetes.io/component=controller -o json");
    return { exit: exits.pods ?? 0, stdout: JSON.stringify(pods) };
  };
  return stagingRuntimeEnv(env, { root, run });
}

describe("staging runtime env", () => {
  it("collects the release's Terraform outputs, the ingress networks and the repository variables", () => {
    expect(read(variables)).toEqual({
      ...required,
      OBSERVABILITY_ENABLED: "false",
      ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS: "example.test",
      NOTIFICATION_EMAIL_PROVIDER: "amazon-ses",
      STRIPE_CONNECT_ACCOUNTS_API: "v1",
      EASYPOST_MODE: "production",
      CHASE_SETS_MARKETPLACE_ORIGIN: "https://marketplace.example.test",
      SES_AWS_REGION: "us-east-2",
      SES_FROM_EMAIL: "Example Shop <hello@example.test>",
      SES_CONFIGURATION_SET_NAME: "transactional",
      STRIPE_API_BASE_URL: "https://stripe.example.test",
      EASYPOST_API_BASE_URL: "https://easypost.example.test/v2",
    });
  });

  it("applies the defaults and leaves out every optional value that is not set", () => {
    const unset = {
      ...required,
      OBSERVABILITY_ENABLED: "true",
      ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS: "",
      NOTIFICATION_EMAIL_PROVIDER: "noop",
      STRIPE_CONNECT_ACCOUNTS_API: "v2",
      EASYPOST_MODE: "test",
    };
    const values = { ...outputs, marketplace_domains: [] };
    const empty = Object.fromEntries(Object.keys(variables).map((name) => [name, ""]));

    expect(read({}, { values })).toEqual(unset);
    expect(read(empty, { values })).toEqual(unset);
  });

  it.each(Object.keys(outputs).filter((name) => name !== "marketplace_domains"))("refuses without %s", (name) => {
    for (const missing of ["", null]) {
      expect(() => read(variables, { values: { ...outputs, [name]: missing } })).toThrow(
        `The Terraform output ${name} is required before the staging deploy.`,
      );
    }
  });

  it.each([
    ["terraform", 1, "Could not read the Terraform output marketplace_domains (exit 1)."],
    ["pods", 1, "Could not read the ingress controller pods (exit 1)."],
    ["nodes", "ENOBUFS", "Could not read the cluster nodes (exit ENOBUFS)."],
  ])("refuses when %s cannot be read", (source, exit, message) => {
    expect(() => read(variables, { exits: { [source]: exit } })).toThrow(message);
  });

  it("refuses to run without the workspace", () => {
    expect(() => read(variables, { root: "" })).toThrow("Usage:");
  });
});

describe("ingress pod CIDRs", () => {
  const spec = (podCIDRs) => ({ podCIDRs });
  // Production's deploy step still asks jq the same question, so both have to give the same answer.
  const filter = deployStep("production").run.match(/'(\.items as [^']+)'/)[1];
  const production = (names, items) => {
    const result = spawnSync("jq", ["-er", "--argjson", "nodes", JSON.stringify(names), filter], {
      input: JSON.stringify({ items }),
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    return result;
  };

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
    expect(production(names, items).stdout.trim()).toBe(expected);
  });

  it.each([
    ["has no network", [node("a", {}, cilium("192.0.2.0/25")), node("b", spec([]))]],
    ["has an empty one", [node("a", {}, cilium("192.0.2.0/25")), node("b", spec([]), cilium(""))]],
    ["is not listed", [node("a", {}, cilium("192.0.2.0/25"))]],
  ])("refuses when any ingress node %s", (_, items) => {
    const message = "Missing pod CIDR for ingress node: b";

    expect(() => ingressPodCidrs({ items: [pod("a"), pod("b")] }, { items })).toThrow(message);
    const result = production(["a", "b"], items);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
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
describe.skipIf(process.platform === "win32")("Deploy staging Kubernetes release", () => {
  const expression = {
    "${{ inputs.catalog_provider_send_window_enabled == true && 'true' || 'false' }}": "false",
    "${{ steps.staging_managed_postgres_ca.outputs.managed-postgres-ca-sha256 }}": "f".repeat(64),
  };
  const run = Object.entries(expression).reduce(
    (text, [from, to]) => text.replace(from, to),
    deployStep("staging").run,
  );

  function deploy(env = {}, values = outputs) {
    const root = mkdtempSync(join(tmpdir(), "staging-runtime-env-"));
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
        'case "$1" in scripts/staging-runtime-env.mjs) exec "$STUB_NODE" "$@" ;; esac; printf "%s\\0" "$PWD" node "$1" "$2" >> "$STUB_CALLS"',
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
          PLATFORM_IMAGE_REF: "registry.example/platform@sha256:synthetic",
          CORTEN_ADMIN_IMAGE: "registry.example/admin@sha256:synthetic",
          CORTEN_MARKETPLACE_IMAGE: "registry.example/marketplace@sha256:synthetic",
          CORTEN_PUBLIC_IMAGE: "registry.example/public@sha256:synthetic",
          RELEASE_COMMIT: "a".repeat(40),
          RELEASE_IMAGE_DIGEST: "sha256:synthetic",
          CHASE_SETS_KUBERNETES_NAMESPACE: "synthetic-namespace",
          CHASE_SETS_HELM_RELEASE: "synthetic-release",
          CHASE_SETS_KUBERNETES_ROLLOUT_TIMEOUT: "15m",
          ARGO_ROLLOUTS_ENABLED: "false",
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
      image: "registry.example/platform@sha256:synthetic",
      cortenAdminImage: "registry.example/admin@sha256:synthetic",
      cortenMarketplaceImage: "registry.example/marketplace@sha256:synthetic",
      cortenPublicImage: "registry.example/public@sha256:synthetic",
      namespace: "synthetic-namespace",
      release: "synthetic-release",
      timeout: "15m",
      rolloutsEnabled: false,
      managedPostgresCaSha256: "f".repeat(64),
    });
    expect(options.envOverrides).toEqual({
      ...read(variables),
      DEPLOYMENT_ENVIRONMENT: "staging",
      CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "false",
      CHASE_SETS_RUNTIME_PROFILE: "public",
      PLATFORM_DATA_PROFILES: "critical-bootstrap,catalog-integration-bootstrap",
    });
  });

  it("deploys nothing when a required value cannot be read", () => {
    const { status, stderr, calls } = deploy({}, { ...outputs, landing_domain: "" });

    expect(status).toBe(1);
    expect(stderr).toContain("The Terraform output landing_domain is required before the staging deploy.");
    expect(calls).not.toContain("pnpm");
  });

  it.each([
    ["CORTEN_ADMIN_IMAGE", "--corten-admin-image is required."],
    ["CORTEN_MARKETPLACE_IMAGE", "--corten-marketplace-image is required."],
    ["CORTEN_PUBLIC_IMAGE", "--corten-public-image is required."],
    ["TF_VAR_admin_google_workspace_hosted_domains", "ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS is required."],
  ])("lets the deploy script refuse an empty %s", (name, message) => {
    const { status, stderr, calls } = deploy({ [name]: "" });

    expect(status, stderr).toBe(0);
    expect(() => parseArgs(calls.slice(8), {})).toThrow(message);
  });
});
