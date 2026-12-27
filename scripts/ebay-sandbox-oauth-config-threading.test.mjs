import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import {
  buildPlatformHelmValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmProductionValues,
} from "./render-platform-helm-values.mjs";
import {
  buildPlatformSecretManifest,
  collectPlatformSecretKeys,
  summarizePlatformSecret,
} from "./platform-kubernetes-secret.mjs";
const read = (path) => readFileSync(path, "utf8");
const mapping = {
  EBAY_APPLICATION_CLIENT_ID: "EBAY_SANDBOX_APP_ID",
  EBAY_APPLICATION_CLIENT_SECRET: "EBAY_SANDBOX_CERT_ID",
  EBAY_OAUTH_RUNAME: "EBAY_SANDBOX_RUNAME",
};
describe("ebay-sandbox-oauth-config-threading", () => {
  it("maps existing Sandbox secrets into the API and the worker that keeps their access current, nowhere else", () => {
    const base = buildPlatformHelmValues();
    const staging = buildPlatformHelmStagingValues();
    for (const [id, component] of Object.entries(staging.components)) {
      const env = component.env ?? base.components[id].env;
      for (const [name, secretKey] of Object.entries(mapping)) {
        expect(env.filter((entry) => entry.secretKey === secretKey)).toEqual(
          ["platform-api", "platform-worker"].includes(id) ? [{ name, secret: true, secretKey }] : [],
        );
        if (id === "platform-worker") expect(env.filter((entry) => entry.name === name)).toHaveLength(1);
      }
    }
    for (const values of [base, buildPlatformHelmProductionValues()])
      for (const component of Object.values(values.components)) {
        const env = component.env ?? [];
        expect(env.some((entry) => Object.values(mapping).includes(entry.secretKey))).toBe(false);
        expect(env.some((entry) => entry.name === "EBAY_OAUTH_RUNAME")).toBe(false);
      }
    for (const deployable of ["platform-api", "platform-worker"]) {
      expect(read(`deployables/${deployable}/src/main.ts`)).toContain(
        "ebayOAuthConfiguration: config.ebayOAuthConfiguration",
      );
      const example = read(`deployables/${deployable}/.env.example`).split(/\r?\n/);
      for (const name of Object.keys(mapping)) {
        expect(read(`deployables/${deployable}/src/config.ts`)).toContain(`process.env.${name}`);
        expect(example).toContain(`${name}=`);
      }
      expect(example).toContain("EBAY_PRODUCTION_CONNECTION_ENABLED=false");
    }
  });
  it("leaves real seller accounts off in every rendered environment", () => {
    for (const values of [
      buildPlatformHelmValues(),
      buildPlatformHelmStagingValues(),
      buildPlatformHelmProductionValues(),
    ])
      expect(JSON.stringify(values)).not.toContain("EBAY_PRODUCTION_CONNECTION_ENABLED");
  });
  it("uses only the existing staging secrets in the owning secret-apply step", () => {
    const workflow = parse(read(".github/workflows/platform-production.yml"));
    const authority = JSON.parse(read(".github/authority/platform-production/deploy-staging.json"));
    const manifest = JSON.parse(read("scripts/managed-postgres-authority-manifest.json"));
    const steps = workflow.jobs["deploy-staging"].steps;
    const owners = steps.filter((step) => step.name === "Apply staging Kubernetes runtime secrets");
    expect(owners).toHaveLength(1);
    const [step] = owners;
    for (const secretName of Object.values(mapping)) {
      expect(step.env[secretName]).toBe(`\${{ secrets.${secretName} || '' }}`);
      const grant = {
        file: ".github/workflows/platform-production.yml",
        jobId: "deploy-staging",
        stepAnchor: `name:${step.name}#${steps.indexOf(step) + 1}`,
        secretName,
        purpose: "application-runtime",
      };
      for (const source of [authority, manifest]) {
        expect(source.grants.filter((entry) => entry.secretName === secretName)).toEqual([grant]);
      }
      for (const [jobId, job] of Object.entries(workflow.jobs)) {
        expect(job.env ?? {}).not.toHaveProperty(secretName);
        for (const other of job.steps ?? [])
          if (jobId !== "deploy-staging" || other.name !== step.name)
            expect(other.env ?? {}).not.toHaveProperty(secretName);
      }
    }
  });
  it("withholds each mapped value without diagnostics exposing the sentinel", () => {
    const values = buildPlatformHelmValues({ deploymentEnvironment: "staging" }),
      names = collectPlatformSecretKeys(values);
    const applicationKeys = [mapping.EBAY_APPLICATION_CLIENT_ID, mapping.EBAY_APPLICATION_CLIENT_SECRET];
    for (const name of Object.values(mapping)) {
      const env = Object.fromEntries(names.map((key) => [key, ""]));
      const together = applicationKeys.includes(name) ? applicationKeys : [name];
      for (const key of together) env[key] = "synthetic-private-sentinel";
      expect(Buffer.from(buildPlatformSecretManifest({ values, env }).data[name], "base64").toString()).toBe(env[name]);
      expect(JSON.stringify(summarizePlatformSecret({ values }))).not.toContain(env[name]);
      for (const key of together) env[key] = "";
      expect(buildPlatformSecretManifest({ values, env }).data[name]).toBe("");
    }
  });
  it.each([mapping.EBAY_APPLICATION_CLIENT_ID, mapping.EBAY_APPLICATION_CLIENT_SECRET])(
    "refuses a staging Secret that sets only %s, without exposing it",
    (name) => {
      const values = buildPlatformHelmValues({ deploymentEnvironment: "staging" });
      const env = Object.fromEntries(collectPlatformSecretKeys(values).map((key) => [key, ""]));
      env[name] = "synthetic-private-sentinel";
      expect(() => buildPlatformSecretManifest({ values, env })).toThrow(
        /^EBAY_SANDBOX_APP_ID and EBAY_SANDBOX_CERT_ID are not a usable eBay application key pair\. The Kubernetes Secret was not changed\.$/,
      );
    },
  );
});
