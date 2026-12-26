import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments, stringify } from "yaml";
import {
  buildPlatformHelmPreviewValues,
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  nativeApiHost,
} from "./render-platform-helm-values.mjs";

const chart = "infrastructure/helm/platform";
const helmImage =
  "ghcr.io/chase-sets/ci-mirror-helm:3.15.4@sha256:105741fa6621ed9a3ea944066de78bb27d4b9bb93a56ce8e7cb4d621e1e4bbf2";
const nativeHelm = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0;
const scratch = mkdtempSync(path.join(tmpdir(), "native-api-host-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const image = `registry.example.invalid/app@sha256:${"a".repeat(64)}`;

/** The chart with an environment's values. The pipeline fills in the image digests and the ingress. */
function render(values) {
  const components = Object.fromEntries(
    Object.entries(values.components).map(([name, component]) => [
      name,
      "image" in component || component.useImageDefaultCommand ? { ...component, image } : component,
    ]),
  );
  const file = path.join(scratch, "values.yaml");
  writeFileSync(file, stringify({ ...values, components, doksIngress: { ...values.doksIngress, enabled: true } }));
  const args = (at) => ["template", "native-host", chart, "-f", at];
  return nativeHelm
    ? spawnSync("helm", args(file), { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
    : spawnSync(
        "docker",
        [
          ...["run", "--rm", "-w", "/repo", "-v", `${process.cwd()}:/repo:ro`, "-v", `${scratch}:/values:ro`],
          helmImage,
          ...args("/values/values.yaml"),
        ],
        { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      );
}

function documents(rendered) {
  expect(rendered.status, rendered.stderr).toBe(0);
  return parseAllDocuments(rendered.stdout)
    .map((document) => document.toJS())
    .filter(Boolean);
}

const isApi = (document) => document.metadata.labels?.["app.kubernetes.io/component"] === "platform-api";
const workload = (all) => all.find((one) => ["Deployment", "Rollout"].includes(one.kind) && isApi(one));
const withApi = (values, change) => ({
  ...values,
  components: { ...values.components, "platform-api": { ...values.components["platform-api"], ...change } },
});

describe("the platform API's native host in its pod", () => {
  it.each([
    ["staging", buildPlatformHelmStagingValues],
    ["preview", buildPlatformHelmPreviewValues],
  ])("stands in front of the TypeScript API in %s", (_environment, build) => {
    const all = documents(render(build()));
    const { containers, terminationGracePeriodSeconds } = workload(all).spec.template.spec;
    expect(containers.map(({ name }) => name)).toEqual(["platform-api", "platform-api-native"]);
    const [api, native] = containers;

    // The Service and the ingress keep the name and number they had, which are now the native host's.
    for (const service of all.filter((one) => one.kind === "Service" && isApi(one))) {
      expect(service.spec.ports).toEqual([{ name: "http", port: 8080, targetPort: "http", protocol: "TCP" }]);
    }
    expect(native.ports).toEqual([{ name: "http", containerPort: 8080, protocol: "TCP" }]);
    expect(native.image).toBe(api.image);
    expect(native.command).toEqual(["/usr/local/bin/chase-sets-platform-api"]);
    // It names no context and no database, so it only relays.
    expect(native.env).toEqual([
      { name: "HOST", value: "0.0.0.0" },
      { name: "PORT", value: "8080" },
      { name: "PLATFORM_API_UPSTREAM", value: "http://127.0.0.1:8081" },
    ]);
    expect(native.resources.requests).toEqual({ cpu: "25m", memory: "32Mi" });

    // The TypeScript API is still asked for itself, so the pod is ready only when its database is.
    expect(api.ports).toEqual([{ name: "upstream", containerPort: 8081, protocol: "TCP" }]);
    expect(api.env.filter(({ name }) => name === "PORT")).toEqual([{ name: "PORT", value: "8081" }]);
    expect(api.readinessProbe.httpGet).toEqual({ path: "/health/ready", port: "upstream" });
    expect(api.startupProbe.httpGet).toEqual({ path: "/health/live", port: "upstream" });
    expect(api.livenessProbe.httpGet).toEqual({ path: "/health/live", port: "upstream" });
    expect(native.readinessProbe.httpGet).toEqual({ path: "/native-host/ready", port: "http" });
    expect(native.livenessProbe.httpGet).toEqual({ path: "/native-host/live", port: "http" });

    // node replaces the shell, so the TypeScript API hears SIGTERM and drains.
    const { scripts } = JSON.parse(readFileSync("deployables/platform-api/package.json", "utf8"));
    expect(api.args).toEqual([`cd deployables/platform-api && exec ${scripts["start:production"]}`]);

    // The host stops taking requests first, and the TypeScript API's own 30 s drain still fits.
    const delay = (container) => Number(container.lifecycle.preStop.exec.command[1]);
    expect(delay(native)).toBeGreaterThan(0);
    expect(delay(api)).toBeGreaterThan(delay(native));
    expect(terminationGracePeriodSeconds).toBeGreaterThanOrEqual(delay(api) + 30);
  });

  it("leaves every path under /health to the TypeScript API, which the ingress and a canary's analysis ask", () => {
    const analysis = documents(render(buildPlatformHelmStagingValues())).find((one) => one.kind === "AnalysisTemplate");
    expect(analysis.spec.metrics[0].provider.web.url).toMatch(/:8080\/health\/ready$/);
    const relay = readFileSync("deployables/platform-api/native/src/relay.rs", "utf8");
    expect([...relay.matchAll(/^ {4}\("([^"]+)", "\/health\/\w+"\),$/gm)].map(([, asked]) => asked)).toEqual([
      "/native-host/live",
      "/native-host/ready",
    ]);
  });

  it("is absent from production and changes nothing where it is off", () => {
    const production = workload(documents(render(buildPlatformHelmProductionValues()))).spec.template.spec;
    expect(production.containers.map(({ name }) => name)).toEqual(["platform-api"]);
    expect(production.containers[0].ports[0]).toMatchObject({ name: "http", containerPort: 8080 });

    const staging = buildPlatformHelmStagingValues();
    const { nativeHost: _host, terminationGracePeriodSeconds: _grace, ...api } = staging.components["platform-api"];
    const without = { ...staging, components: { ...staging.components, "platform-api": api } };
    const off = withApi(without, { nativeHost: { ...nativeApiHost.nativeHost, enabled: false } });
    const before = render(without);
    expect(documents(before)).not.toHaveLength(0);
    expect(render(off).stdout).toBe(before.stdout);
  });

  it.each([
    ["its own port", { nativeHost: { ...nativeApiHost.nativeHost, upstreamPort: 8080 } }, "an upstreamPort other than"],
    ["no upstream port", { nativeHost: { ...nativeApiHost.nativeHost, upstreamPort: null } }, "an upstreamPort other"],
    [
      "both draining at once",
      { nativeHost: { ...nativeApiHost.nativeHost, upstreamDrainDelaySeconds: 5 } },
      "upstreamDrainDelaySeconds must be longer",
    ],
    ["no resources", { nativeHost: { ...nativeApiHost.nativeHost, resources: null } }, "resources is required"],
  ])("refuses %s", (_what, change, reason) => {
    const refused = render(withApi(buildPlatformHelmStagingValues(), change));
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(reason);
  });

  it("refuses the default grace period, which its drain would outlast", () => {
    const staging = buildPlatformHelmStagingValues();
    const { terminationGracePeriodSeconds: _grace, ...api } = staging.components["platform-api"];
    const refused = render({ ...staging, components: { ...staging.components, "platform-api": api } });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("nativeHost requires terminationGracePeriodSeconds");
  });
});
