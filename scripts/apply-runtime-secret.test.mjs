import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { applyRuntimeSecret, runtimeSecretEnv } from "./apply-runtime-secret.mjs";
import { publicSigningKeys, publicSigningKeysName } from "./lib/ucp-public-signing-keys.mjs";
import { collectPlatformSecretKeys } from "./platform-kubernetes-secret.mjs";
import { isDatabaseSecretKey } from "./render-platform-helm-values.mjs";

const { jobs } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
const environments = ["staging", "production"];
const defaults = { UCP_BUSINESS_SIGNING_ALG: "ES256", UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS: "[]" };

it("applies the defaults and leaves every other value that is not set empty", () => {
  const names = Object.keys(runtimeSecretEnv({}));
  const unset = Object.fromEntries(names.map((name) => [name, defaults[name] ?? ""]));
  const variables = Object.keys({ ...jobs["deploy-staging"].env, ...jobs["deploy-production"].env });

  expect(runtimeSecretEnv({})).toEqual(unset);
  expect(runtimeSecretEnv(Object.fromEntries(variables.map((name) => [name, ""])))).toEqual(unset);
});

describe.each(environments)("%s runtime Secret", (environment) => {
  const apply = (env, result = { status: 0 }) => {
    const calls = [];
    const spawn = (...call) => {
      calls.push(call);
      return result;
    };
    applyRuntimeSecret(environment, env, { root: "/release", spawn });
    return calls;
  };

  it.each([
    [undefined, "true"],
    ["", "true"],
    ["false", "false"],
  ])("runs the release's own tool once with observability %j", (enabled, expected) => {
    const env = {
      CHASE_SETS_KUBERNETES_NAMESPACE: "synthetic-namespace",
      TF_VAR_stripe_secret_key: "synthetic-key",
      ...(enabled !== undefined && { TF_VAR_observability_enabled: enabled }),
    };
    expect(apply(env)).toEqual([
      [
        "node",
        [
          ...["./scripts/platform-kubernetes-secret.mjs", "--namespace", "synthetic-namespace"],
          ...["--deployment-environment", environment, "--observability-enabled", expected],
        ],
        {
          cwd: "/release",
          env: { ...env, ...runtimeSecretEnv(env), STRIPE_SECRET_KEY: "synthetic-key" },
          stdio: "inherit",
        },
      ],
    ]);
  });

  it.each([
    [{ status: 1 }, 1],
    [{ status: null, signal: "SIGTERM" }, "SIGTERM"],
    [{ status: null, error: { code: "ENOENT" } }, "ENOENT"],
  ])("stops the release when the tool ends with %j", (result, exit) => {
    expect(() => apply({}, result)).toThrow(`The ${environment} runtime Secret was not applied (exit ${exit}).`);
  });
});

it("knows only staging and production, and needs the workspace", () => {
  for (const environment of ["preview", "", undefined]) {
    expect(() => applyRuntimeSecret(environment, {}, { root: "/release" })).toThrow("Usage:");
  }
  expect(() => applyRuntimeSecret("staging", {}, { root: "" })).toThrow("Usage:");
});

// The stand-in commands are shell scripts, which Windows cannot start by these names.
describe.skipIf(process.platform === "win32").each(environments)(
  "Apply %s Kubernetes runtime secrets",
  (environment) => {
    const job = jobs[`deploy-${environment}`];
    const step = job.steps.find(({ name }) => name === `Apply ${environment} Kubernetes runtime secrets`);
    const prepareStorage = job.steps.find(({ name }) => name === "Validate staging runtime storage credentials");
    const storage = environment === "staging" ? "STAGING_RUNTIME_" : "";
    const token = "synthetic-collector-token";
    const headers = `X-Chase-Sets-Observability-Token=${token}`;
    // Every variable holds the name of the GitHub secret the workflow binds to it.
    const secretBindings = (env, values) =>
      Object.fromEntries(
        Object.entries(env).flatMap(([name, value]) => {
          const secret = /secrets\.(\w+)/.exec(value)?.[1];
          return secret ? [[name, values[secret] ?? secret]] : [];
        }),
      );
    // Staging's public keys are worked out from the private one, which has to be a key for that.
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const signing = environment === "staging" && {
      ...defaults,
      UCP_BUSINESS_SIGNING_PRIVATE_JWK: JSON.stringify(privateKey.export({ format: "jwk" })),
    };
    const keys = collectPlatformSecretKeys(undefined, {
      deploymentEnvironment: environment,
      env: { STRIPE_WEBHOOK_SECRET_PREVIOUS: "set" },
    });

    function applied(overrides = {}, stagingBundle = "") {
      const root = mkdtempSync(join(tmpdir(), "apply-runtime-secret-"));
      try {
        const bin = join(root, "bin");
        const manifests = join(root, "manifests");
        mkdirSync(bin);
        const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        stub("git", '[ "$1 $2" = "archive $GITHUB_SHA" ] || exit 9; shift 2; exec tar -c -C "$GITHUB_WORKSPACE" "$@"');
        stub("kubectl", 'cat >> "$RUNNER_TEMP/manifests"');
        const run = (body, env) =>
          spawnSync("bash", ["-e", "-c", body], {
            cwd: resolve("."),
            encoding: "utf8",
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              GITHUB_SHA: "a".repeat(40),
              GITHUB_WORKSPACE: resolve("."),
              RUNNER_TEMP: root,
              ...env,
            },
          });
        const secretValues = { STAGING_RUNTIME_SPACES_BUNDLE: stagingBundle };
        if (environment === "staging") {
          const prepared = run(prepareStorage.run, secretBindings(prepareStorage.env, secretValues));
          expect(prepared.status, prepared.stderr).toBe(0);
          expect(existsSync(manifests)).toBe(false);
        }
        const result = run(step.run, {
          CHASE_SETS_KUBERNETES_NAMESPACE: "synthetic-namespace",
          TF_VAR_observability_enabled: "true",
          // An earlier step exports the database URLs under the names the apps use.
          ...Object.fromEntries(keys.filter(isDatabaseSecretKey).map((key) => [key, key])),
          ...secretBindings({ ...job.env, ...step.env }, secretValues),
          ...Object.fromEntries(
            Object.entries(signing || {}).map(([name, value]) => [`TF_VAR_${name.toLowerCase()}`, value]),
          ),
          TF_VAR_observability_otlp_headers: headers,
          ...overrides,
        });
        const documents = existsSync(manifests)
          ? readFileSync(manifests, "utf8").trim().split("\n").map(JSON.parse)
          : [];
        return { ...result, documents };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    it("gives every app key the GitHub secret of its own name, with these exceptions", () => {
      const { status, stderr, documents } = applied();

      expect(status, stderr).toBe(0);
      expect(documents.map(({ kind, metadata }) => [kind, metadata.namespace ?? metadata.name])).toEqual([
        ["Namespace", "synthetic-namespace"],
        ["Secret", "synthetic-namespace"],
      ]);
      const data = Object.entries(documents[1].data).map(([key, value]) => [
        key,
        Buffer.from(value, "base64").toString(),
      ]);
      expect(data.map(([key]) => key)).toEqual(keys);
      expect(Object.fromEntries(data.filter(([key, value]) => key !== value))).toEqual({
        CATALOG_ASSET_S3_ACCESS_KEY_ID: `${storage}SPACES_ACCESS_ID`,
        CATALOG_ASSET_S3_SECRET_ACCESS_KEY: `${storage}SPACES_SECRET_KEY`,
        CHASE_SETS_OTLP_TOKEN: token,
        OTEL_EXPORTER_OTLP_HEADERS: headers,
        PLATFORM_PREVIEW_POSTGRES_ADMIN_URL: "",
        ...signing,
        ...(signing && {
          [publicSigningKeysName]: publicSigningKeys({
            ...signing,
            UCP_BUSINESS_SIGNING_KEY_ID: "UCP_BUSINESS_SIGNING_KEY_ID",
          }),
        }),
        ...(environment === "production" && {
          EBAY_APPLICATION_CLIENT_ID: "EBAY_PRODUCTION_APP_ID",
          EBAY_APPLICATION_CLIENT_SECRET: "EBAY_PRODUCTION_CERT_ID",
        }),
      });
    });

    it.skipIf(environment !== "staging")("maps both bound storage values from one bundle, not the legacy pair", () => {
      const pair = { accessKeyId: "synthetic-bundled-id", secretAccessKey: "synthetic-bundled-secret" };
      const { status, stderr, documents } = applied({}, JSON.stringify(pair));
      expect(status, stderr).toBe(0);
      const data = documents.find(({ kind }) => kind === "Secret").data;
      expect(Buffer.from(data.CATALOG_ASSET_S3_ACCESS_KEY_ID, "base64").toString()).toBe(pair.accessKeyId);
      expect(Buffer.from(data.CATALOG_ASSET_S3_SECRET_ACCESS_KEY, "base64").toString()).toBe(pair.secretAccessKey);
    });

    it("applies nothing and prints no value when one cannot be used", () => {
      const { status, stdout, stderr, documents } = applied({ TF_VAR_observability_otlp_headers: "unusable-value" });

      expect(status).toBe(1);
      expect(stderr).toContain(`The ${environment} runtime Secret was not applied (exit 1).`);
      expect(stdout + stderr).not.toContain("unusable-value");
      expect(documents).toEqual([]);
    });

    it.each([
      ["CATALOG_ASSET_S3_ACCESS_KEY_ID", "STAGING_RUNTIME_SPACES_ACCESS_ID"],
      ["CATALOG_ASSET_S3_SECRET_ACCESS_KEY", "STAGING_RUNTIME_SPACES_SECRET_KEY"],
    ])("applies nothing without %s", (name, stagingName) => {
      const field = environment === "staging" ? stagingName : name;
      const { status, stderr, documents } = applied({ [field]: "" });

      expect(status).toBe(1);
      expect(stderr).toContain(
        environment === "staging"
          ? `${field} must be non-empty printable text without spaces.`
          : `${field} must be set. The Kubernetes Secret was not changed.`,
      );
      expect(documents).toEqual([]);
    });

    it.each(["", undefined])("applies nothing when the namespace is %j", (namespace) => {
      const { status, stderr, documents } = applied({ CHASE_SETS_KUBERNETES_NAMESPACE: namespace });

      expect(status).toBe(1);
      expect(stderr).toContain("--namespace requires a value.");
      expect(documents).toEqual([]);
    });
  },
);
