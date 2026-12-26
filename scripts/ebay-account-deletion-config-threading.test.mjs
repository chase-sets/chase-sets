import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import {
  buildPlatformHelmValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmProductionValues,
} from "./render-platform-helm-values.mjs";
import { parseEbayApplicationKeyAuthorityConfiguration } from "../bounded-contexts/channels/features/ebay-account-deletion/domain/configuration.ts";
import { buildPlatformHelmLocalBootValues } from "./platform-helm-local-boot.mjs";
import {
  collectPlatformSecretKeys,
  buildPlatformSecretManifest,
  summarizePlatformSecret,
} from "./platform-kubernetes-secret.mjs";

const names = [
  "EBAY_ACCOUNT_DELETION_ENDPOINT",
  "EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN",
  "EBAY_APPLICATION_CLIENT_ID",
  "EBAY_APPLICATION_CLIENT_SECRET",
];
const workflows = [
  "platform-pr",
  "platform-merge-gate-verification",
  "platform-ephemeral-verification",
  "platform-production",
];
// Production reads the eBay application keys that GitHub already holds under their own names.
const productionSecretNames = {
  EBAY_APPLICATION_CLIENT_ID: "EBAY_PRODUCTION_APP_ID",
  EBAY_APPLICATION_CLIENT_SECRET: "EBAY_PRODUCTION_CERT_ID",
};
const read = (path) => readFileSync(path, "utf8");
describe("ebay-account-deletion-key-config", () => {
  it("threads all four secret refs through every keyring-carrying component and environment", () => {
    const runtime = JSON.parse(read("infrastructure/helm/platform/runtime-values.json"));
    const generated = parse(read("infrastructure/helm/platform/values.yaml"));
    const base = buildPlatformHelmValues();
    const staging = buildPlatformHelmStagingValues();
    for (const values of [runtime, generated, base, staging, buildPlatformHelmProductionValues()]) {
      for (const [id, component] of Object.entries(values.components)) {
        const env = component.env ?? base.components[id].env;
        if (!env.some((entry) => entry.name === "CHANNELS_CREDENTIAL_KEYRING_JSON")) continue;
        for (const name of names) {
          const sandboxKeys = {
            EBAY_APPLICATION_CLIENT_ID: "EBAY_SANDBOX_APP_ID",
            EBAY_APPLICATION_CLIENT_SECRET: "EBAY_SANDBOX_CERT_ID",
          };
          const sandbox = values === staging && ["platform-api", "platform-worker"].includes(id);
          const secretKey = sandbox ? (sandboxKeys[name] ?? name) : name;
          expect(env.filter((entry) => entry.name === name)).toEqual([{ name, secret: true, secretKey }]);
        }
      }
    }
    for (const name of names) {
      expect(read("deployables/platform-api/.env.example").split(/\r?\n/)).toContain(`${name}=`);
      expect(read("deployables/platform-api/src/config.ts")).toContain(`process.env.${name}`);
    }
    expect(read("deployables/platform-api/src/main.ts")).toContain(
      "ebayAccountDeletionConfiguration: config.ebayAccountDeletionConfiguration",
    );
  });
  it("keeps all five authority grants and withheld workflow values closed to the Secret-apply step", () => {
    let sinks = 0;
    for (const workflow of workflows) {
      const parsed = parse(read(`.github/workflows/${workflow}.yml`));
      for (const [jobId, job] of Object.entries(parsed.jobs)) {
        for (const step of job.steps ?? []) {
          if (!Object.hasOwn(step.env ?? {}, "CHANNELS_CREDENTIAL_KEYRING_JSON")) continue;
          sinks++;
          const authority = JSON.parse(read(`.github/authority/${workflow}/${jobId}.json`));
          const keyring = authority.grants.find((grant) => grant.secretName === "CHANNELS_CREDENTIAL_KEYRING_JSON");
          for (const name of names) {
            const secretName = jobId === "deploy-production" ? (productionSecretNames[name] ?? name) : name;
            expect(step.env[name]).toBe(`\${{ secrets.${secretName} || '' }}`);
            expect(step.run).not.toContain(name);
            expect(job.env ?? {}).not.toHaveProperty(name);
            expect(authority.grants.filter((grant) => grant.secretName === secretName)).toEqual([
              { ...keyring, secretName },
            ]);
            if (secretName !== name) expect(authority.grants.filter((grant) => grant.secretName === name)).toEqual([]);
          }
        }
      }
    }
    expect(sinks).toBe(5);
  });
  it.each([
    ["a usable pair", "synthetic-app-PRD-1", "PRD-synthetic", true],
    ["an ID with a trailing newline", "synthetic-app-PRD-1\n", "PRD-synthetic", false],
    ["an ID with a colon", "synthetic:app", "PRD-synthetic", false],
    ["a secret with a space", "synthetic-app-PRD-1", "PRD synthetic", false],
    ["a secret that is too long", "synthetic-app-PRD-1", "x".repeat(2049), false],
    ["an ID without its secret", "synthetic-app-PRD-1", "", false],
    ["a secret without its ID", "", "PRD-synthetic", false],
  ])("writes the Secret for %s only when the API can start on it", (_label, clientId, clientSecret, usable) => {
    const values = buildPlatformHelmValues();
    const env = {
      ...Object.fromEntries(collectPlatformSecretKeys(values).map((key) => [key, ""])),
      EBAY_APPLICATION_CLIENT_ID: clientId,
      EBAY_APPLICATION_CLIENT_SECRET: clientSecret,
    };
    const parse = () => parseEbayApplicationKeyAuthorityConfiguration(clientId, clientSecret, "production");
    const build = () => buildPlatformSecretManifest({ values, env });
    if (usable) {
      expect(parse()).toEqual({ clientId, clientSecret, environment: "production" });
      expect(Buffer.from(build().data.EBAY_APPLICATION_CLIENT_SECRET, "base64").toString()).toBe(clientSecret);
      return;
    }
    expect(parse).toThrow("ebay_application_key_authority_configuration_invalid");
    expect(build).toThrow(/^EBAY_APPLICATION_CLIENT_ID and EBAY_APPLICATION_CLIENT_SECRET are not a usable eBay/);
  });
  it("checks the keys staging's pods read, not the pair only previews and production read", () => {
    const keys = collectPlatformSecretKeys(undefined, { deploymentEnvironment: "staging", env: {} });
    const build = (overrides) =>
      buildPlatformSecretManifest({
        deploymentEnvironment: "staging",
        observabilityEnabled: false,
        env: { ...Object.fromEntries(keys.map((key) => [key, ""])), ...overrides },
      });
    expect(() => build({ EBAY_SANDBOX_APP_ID: "synthetic app", EBAY_SANDBOX_CERT_ID: "SBX-synthetic" })).toThrow(
      /^EBAY_SANDBOX_APP_ID and EBAY_SANDBOX_CERT_ID are not a usable eBay/,
    );
    expect(() => build({ EBAY_APPLICATION_CLIENT_ID: "synthetic app" })).not.toThrow();
  });
  it.each(names)("withholds %s without leaking values or preventing Secret construction", (name) => {
    const values = buildPlatformHelmValues();
    const keys = collectPlatformSecretKeys(values);
    expect(keys).toEqual(expect.arrayContaining(names));
    const env = Object.fromEntries(keys.map((key) => [key, ""]));
    const applicationKeys = Object.keys(productionSecretNames);
    const pair = applicationKeys.includes(name) ? applicationKeys : [name];
    for (const key of pair) env[key] = "synthetic-private-marker";
    expect(Buffer.from(buildPlatformSecretManifest({ values, env }).data[name], "base64").toString()).toBe(env[name]);
    expect(JSON.stringify(summarizePlatformSecret({ values }))).not.toContain(env[name]);
    for (const key of pair) env[key] = "";
    expect(buildPlatformSecretManifest({ values, env }).data[name]).toBe("");
    const local = buildPlatformHelmLocalBootValues({ values });
    for (const id of ["platform-api", "platform-worker"]) {
      expect(local.components[id].env.find((entry) => entry.name === name)).toEqual({ name, value: "" });
    }
  });
});
