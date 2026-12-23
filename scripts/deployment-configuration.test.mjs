import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runDeploymentConfigurationCli } from "./deployment-configuration.mjs";

const stripeKeys = (mode) => ({
  TF_VAR_stripe_secret_key: ["sk", mode, "SYNTHETIC"].join("_"),
  TF_VAR_stripe_publishable_key: ["pk", mode, "SYNTHETIC"].join("_"),
});
const synthetic = (names) => Object.fromEntries(names.map((name) => [name, "SYNTHETIC"]));
const base = {
  ...synthetic([
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "DIGITALOCEAN_ACCESS_TOKEN",
    "TF_VAR_platform_internal_auth_secret",
    "TF_VAR_platform_admin_email",
    "TF_VAR_platform_admin_password",
    "TF_VAR_discord_invite_url",
    "TF_VAR_stripe_webhook_secret",
    "TF_VAR_stripe_connect_webhook_secret",
    "TF_VAR_easypost_api_key",
    "TF_VAR_observability_otlp_headers",
  ]),
  ...stripeKeys("test"),
};
const ses = synthetic([
  "TF_VAR_ses_aws_region",
  "TF_VAR_ses_aws_access_key_id",
  "TF_VAR_ses_aws_secret_access_key",
  "TF_VAR_ses_from_email",
  "TF_VAR_ses_configuration_set_name",
  "TF_VAR_ses_source_arn",
]);
const approvals = [
  ["PRODUCTION_WALLET_FUNDING_APPROVED", "PRODUCTION_WALLET_FUNDING_REFERENCE", "approved Wallet Funding evidence"],
  ...[
    ["marketplace_promotion", "an approved marketplace promotion record"],
    ["marketplace_checkout_fee", "approved Marketplace Checkout Fee evidence"],
    ["checkout_launch_evidence", "approved checkout launch evidence"],
    ["support_operations", "approved Support readiness"],
    ["stripe_money_operations", "approved Stripe money operations evidence"],
    ["fulfillment_postage", "approved Fulfillment postage evidence"],
    ["launch_supply_measurements", "approved launch supply measurement evidence"],
    ["tax_readiness", "approved Tax readiness evidence"],
    ["transactional_email", "approved transactional email evidence"],
  ].map(([name, evidence]) => [`TF_VAR_production_${name}_approved`, `TF_VAR_production_${name}_reference`, evidence]),
];
const production = {
  ...base,
  ...ses,
  ...stripeKeys("live"),
  ...Object.fromEntries(
    ["ADMIN", "MARKETPLACE", "PUBLIC"].map((app) => [`CORTEN_${app}_IMAGE`, `registry/app@sha256:${"a".repeat(64)}`]),
  ),
  ...Object.fromEntries(
    approvals.flatMap(([approved, reference]) => [
      [approved, "true"],
      [reference, "SYNTHETIC"],
    ]),
  ),
  ...synthetic([
    "TF_VAR_easypost_webhook_secret",
    "TF_VAR_scrydex_api_key",
    "TF_VAR_scrydex_team_id",
    "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
  ]),
  TF_VAR_easypost_mode: "production",
  TF_VAR_notification_email_provider: "amazon-ses",
  TF_VAR_production_runtime_profile: "public",
  TF_VAR_production_marketplace_public_enabled: "true",
  PRODUCTION_TAX_PROVIDER_BACKED_QUOTES_REQUIRED_RAW: "false",
};
const complete = { preview: base, staging: base, production };

function check(environment, overrides = {}) {
  let stderr = "";
  const status = runDeploymentConfigurationCli(
    ["--environment", environment],
    { ...complete[environment], ...overrides },
    { stderr: { write: (text) => (stderr += text) } },
  );
  return { status, stderr };
}

describe("deployment configuration check", () => {
  it.each(Object.keys(complete))("admits a complete %s configuration without output", (environment) => {
    expect(check(environment)).toEqual({ status: 0, stderr: "" });
  });

  it.each(Object.keys(complete))("refuses a missing or blank %s requirement by name", (environment) => {
    for (const name of ["DIGITALOCEAN_ACCESS_TOKEN", "TF_VAR_platform_admin_password"]) {
      for (const value of [undefined, ""]) {
        expect(check(environment, { [name]: value })).toEqual({
          status: 1,
          stderr: `Missing required ${environment} configuration: ${name}\n`,
        });
      }
    }
  });

  it.each([
    ["preview", "live", "Preview deployments require Stripe test-mode keys."],
    ["staging", "live", "Staging requires dedicated Stripe test-mode keys;"],
    ["production", "test", "Production proof/public platform deployment requires Stripe live-mode keys."],
  ])("refuses %s keys in %s mode without printing them", (environment, mode, message) => {
    const result = check(environment, stripeKeys(mode));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain("SYNTHETIC");
    expect(check(environment, { TF_VAR_stripe_secret_key: ["rk", mode, "SYNTHETIC"].join("_") }).status).toBe(1);
  });

  it("requires telemetry credentials in staging and production unless telemetry is off", () => {
    for (const environment of ["staging", "production"]) {
      const withheld = { TF_VAR_observability_otlp_headers: "" };
      expect(check(environment, withheld).stderr).toContain("observability requires OBSERVABILITY_OTLP_HEADERS");
      expect(check(environment, { ...withheld, TF_VAR_observability_enabled: "false" }).status).toBe(0);
    }
    expect(check("preview", { TF_VAR_observability_otlp_headers: "" }).status).toBe(0);
  });

  it.each(Object.keys(complete))("requires every SES input when %s sends through SES", (environment) => {
    const enabled = { ...ses, TF_VAR_notification_email_provider: "amazon-ses" };
    expect(check(environment, enabled).status).toBe(0);
    for (const name of Object.keys(ses)) {
      expect(check(environment, { ...enabled, [name]: "" }).stderr).toBe(
        `Missing required ${environment} SES configuration: ${name}\n`,
      );
    }
  });

  it.each(["", "registry/app:tag", `registry/app@sha256:${"a".repeat(63)}`, `@sha256:${"a".repeat(64)} `])(
    "refuses the production image reference %j",
    (reference) => {
      expect(check("production", { CORTEN_PUBLIC_IMAGE: reference })).toEqual({
        status: 1,
        stderr: "Deploy Staging provided no immutable CORTEN_PUBLIC_IMAGE reference; refusing production mutation.\n",
      });
    },
  );

  it.each(approvals)("requires both %s and %s for promotion", (approved, reference, evidence) => {
    const message = `Production marketplace promotion requires ${evidence}.\n`;
    for (const overrides of [{ [approved]: "" }, { [approved]: "TRUE" }, { [reference]: "" }]) {
      expect(check("production", overrides)).toEqual({ status: 1, stderr: message });
      expect(check("production", { ...overrides, TF_VAR_production_marketplace_public_enabled: "false" }).status).toBe(
        0,
      );
    }
  });

  it.each([
    [{ PRODUCTION_TAX_PROVIDER_BACKED_QUOTES_REQUIRED_RAW: "" }, "TAX_PROVIDER_BACKED_QUOTES_REQUIRED"],
    [{ TF_VAR_notification_email_provider: "noop" }, "NOTIFICATION_EMAIL_PROVIDER=amazon-ses"],
    [{ TF_VAR_easypost_mode: "test" }, "EASYPOST_MODE=production"],
    [{ TF_VAR_stripe_api_base_url: "https://stripe.invalid" }, "STRIPE_API_BASE_URL to be unset"],
    [{ TF_VAR_easypost_api_base_url: "https://easypost.invalid" }, "EASYPOST_API_BASE_URL to be unset"],
    [{ TF_VAR_easypost_webhook_secret: "" }, "TF_VAR_easypost_webhook_secret"],
    [{ TF_VAR_admin_google_workspace_hosted_domains: "example.test" }, "TF_VAR_google_social_login_client_id"],
  ])("refuses production with %o", (overrides, named) => {
    const result = check("production", overrides);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(named);
  });

  it("asks a landing production for no marketplace provider", () => {
    const landing = {
      TF_VAR_production_runtime_profile: "",
      TF_VAR_production_marketplace_public_enabled: "false",
      TF_VAR_stripe_secret_key: "",
      TF_VAR_easypost_api_key: "",
    };
    expect(check("production", landing).status).toBe(0);
  });

  it("refuses an unknown or missing environment", () => {
    for (const argv of [[], ["--environment"], ["--environment", "toString"], ["--environment", "staging", "extra"]]) {
      let stderr = "";
      expect(runDeploymentConfigurationCli(argv, base, { stderr: { write: (text) => (stderr += text) } })).toBe(2);
      expect(stderr).toContain("preview|staging|production");
    }
  });
});

describe("deployment configuration command", () => {
  let release;
  beforeAll(() => {
    release = mkdtempSync(join(tmpdir(), "deployment-configuration-"));
    mkdirSync(join(release, "infrastructure/helm/platform"), { recursive: true });
  });
  afterAll(() => rmSync(release, { recursive: true, force: true }));

  // The runtime values belong to the release being deployed, not to the commit holding the checker.
  it("reads the control plane mode from the named release and fails without it", () => {
    const run = (env) =>
      spawnSync(
        process.execPath,
        [resolve("scripts/deployment-configuration.mjs"), "--environment", "production", "--release", release],
        { cwd: tmpdir(), env, encoding: "utf8" },
      );
    const withheld = { ...production, TF_VAR_scrydex_api_key: "" };
    expect(run(production).status).not.toBe(0);
    for (const [mode, status] of [
      ["open", 1],
      ["read-only", 0],
    ]) {
      writeFileSync(
        join(release, "infrastructure/helm/platform/runtime-values.json"),
        JSON.stringify({ productionEnvOverrides: { CATALOG_INTEGRATION_CONTROL_PLANE_MODE: mode } }),
      );
      expect(run(withheld).status, mode).toBe(status);
      expect(run(production).status, mode).toBe(0);
    }
  });
});
