import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { buildDiscoverySuggestionStagingReleaseValues } from "./render-platform-helm-values.mjs";

const chart = "infrastructure/helm/platform";
const name = "isolated-reader";
const image = "registry.example.invalid/reader@sha256:" + "a".repeat(64);
const prefix = `components.${name}`;
const nativeHelm = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0;

function render(extra = [], release = "image-command", input) {
  const args = ["template", release, chart, ...extra];
  const result = spawnSync(
    nativeHelm ? "helm" : "docker",
    nativeHelm
      ? args
      : [
          "run",
          "--rm",
          ...(input ? ["-i"] : []),
          "-v",
          `${process.cwd()}:/repo:ro`,
          "-w",
          "/repo",
          "ghcr.io/chase-sets/ci-mirror-helm:3.15.4@sha256:105741fa6621ed9a3ea944066de78bb27d4b9bb93a56ce8e7cb4d621e1e4bbf2",
          ...args,
        ],
    { encoding: "utf8", input, maxBuffer: 2 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  return result;
}

function workloadArgs(overrides = {}) {
  return Object.entries({
    enabled: true,
    kind: "service",
    image,
    replicas: 1,
    port: 8080,
    "service.type": "ClusterIP",
    "service.port": 8080,
    healthPath: "/health/ready",
    livenessPath: "/health/live",
    useImageDefaultCommand: true,
    ...overrides,
  }).flatMap(([key, value]) => ["--set", `${prefix}.${key}=${value}`]);
}

function documents(rendered) {
  expect(rendered.status, rendered.stderr).toBe(0);
  return parseAllDocuments(rendered.stdout).map((document) => document.toJS());
}

function component(documents, kind, name) {
  return documents.find((doc) => doc.kind === kind && doc.metadata.labels["app.kubernetes.io/component"] === name);
}

describe("shell-free platform services", () => {
  it("keeps the service's image defaults, probes and ClusterIP without altering existing resources", () => {
    const baseline = documents(render());
    const expanded = documents(render(workloadArgs()));
    const deployment = component(expanded, "Deployment", name);
    const service = component(expanded, "Service", name);
    expect(service.spec.type).toBe("ClusterIP");
    const [container] = deployment.spec.template.spec.containers;
    expect(container.image).toBe(image);
    expect(container).not.toHaveProperty("command");
    expect(container).not.toHaveProperty("args");
    expect(container.readinessProbe.httpGet.path).toBe("/health/ready");
    expect(container.livenessProbe.httpGet.path).toBe("/health/live");
    expect(expanded.filter((doc) => ![deployment, service].includes(doc))).toEqual(baseline);

    const bootstrap = component(baseline, "Job", "platform-bootstrap");
    expect(bootstrap.spec.template.spec.containers[0].command).toEqual(["sh", "-lc"]);
  });

  it("does not render any objects for a disabled image-default service", () => {
    const baseline = render();
    expect(baseline.status, baseline.stderr).toBe(0);
    const disabled = render(workloadArgs({ enabled: false }));
    expect(disabled.status, disabled.stderr).toBe(0);
    expect(disabled.stdout).toBe(baseline.stdout);
  });

  it("keeps the shell and configured script when the opt-in is false", () => {
    const resources = documents(
      render(workloadArgs({ useImageDefaultCommand: false, command: "run-existing-script" })),
    );
    const [container] = component(resources, "Deployment", name).spec.template.spec.containers;
    expect(container.command).toEqual(["sh", "-lc"]);
    expect(container.args).toEqual(["run-existing-script"]);
  });

  it.each([{ kind: "worker" }, { image: "" }, { image: 1 }, { command: "echo-unsafe-combination" }])(
    "refuses invalid image-default configuration: %j",
    (override) => {
      const result = render(workloadArgs(override));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        "useImageDefaultCommand requires a service with its own image and no command override",
      );
    },
  );

  it("does not let the bootstrap job bypass its command", () => {
    const result = render(["--set", "components.platform-bootstrap.useImageDefaultCommand=true"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "useImageDefaultCommand requires a service with its own image and no command override",
    );
  });

  it("refuses a quoted flag instead of treating it as truthy", () => {
    const result = render([...workloadArgs(), "--set-string", `${prefix}.useImageDefaultCommand=false`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("useImageDefaultCommand must be a boolean");
  });
});

describe("isolated Discovery suggestions staging release", () => {
  const digest = "b".repeat(64);
  const input = {
    environment: "staging",
    image: `registry.digitalocean.com/chase-sets/chase-sets-corten-discovery-api@sha256:${"c".repeat(64)}`,
    managedPostgresCaSha256: digest,
    readerSecretName: "discovery-suggestion-reader-0123456789abcdef",
  };

  it.each([
    [{ environment: "production" }, /staging-only/],
    [{ environment: "preview" }, /staging-only/],
    [{ image: "registry.digitalocean.com/chase-sets/chase-sets-corten-discovery-api:latest" }, /registry digest/],
    [{ image: input.image.replace("corten-discovery-api", "platform") }, /registry digest/],
    [{ image: input.image.replace("/chase-sets/", "/another-registry/") }, /platform registry/],
    [{ managedPostgresCaSha256: "" }, /CA digest/],
    [{ readerSecretName: "discovery-suggestion-reader" }, /revision-specific/],
    [{ readerSecretName: "unrelated-reader-0123456789abcdef" }, /revision-specific/],
  ])("refuses an unsupported staging rollout input: %j", (override, reason) => {
    expect(() => buildDiscoverySuggestionStagingReleaseValues({ ...input, ...override })).toThrow(reason);
  });

  const cliArgs = [
    "--image",
    input.image,
    "--managed-postgres-ca-sha256",
    digest,
    "--reader-secret-name",
    input.readerSecretName,
  ];
  function renderValues(args = cliArgs) {
    return spawnSync(
      process.execPath,
      ["scripts/render-platform-helm-values.mjs", "--discovery-suggestion-staging", ...args],
      { encoding: "utf8" },
    );
  }

  it.each([
    ["missing digest", [...cliArgs.slice(0, 2), ...cliArgs.slice(4)]],
    ["missing reader Secret", cliArgs.slice(0, 4)],
    ["duplicate reader Secret", [...cliArgs, "--reader-secret-name", input.readerSecretName]],
    ["duplicate image", [...cliArgs, "--image", input.image]],
    ["unknown option", [...cliArgs, "--production"]],
    ["extra argument", [...cliArgs, "unexpected-input-marker"]],
  ])("rejects %s before emitting values", (_scenario, args) => {
    const result = renderValues(args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage:");
    expect(result.stderr).not.toContain("unexpected-input-marker");
  });

  it("refuses to install the proof in the main platform release", () => {
    const values = renderValues();
    expect(values.status, values.stderr).toBe(0);
    const result = render(["--values", "-"], "chase-sets-platform", values.stdout);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("these values require the separate Helm release discovery-suggestion-proof");
  });

  it("renders only the internal service and restricted deployment in its own release", () => {
    const name = "discovery-suggestion-corten";
    const values = renderValues();
    expect(values.status, values.stderr).toBe(0);
    expect(parseAllDocuments(values.stdout).map((document) => document.toJS())).toEqual([
      buildDiscoverySuggestionStagingReleaseValues(input),
    ]);
    const enabled = documents(render(["--values", "-"], "discovery-suggestion-proof", values.stdout));
    const deployment = component(enabled, "Deployment", name);
    const service = component(enabled, "Service", name);
    expect(enabled).toHaveLength(2);
    expect(enabled).toEqual(expect.arrayContaining([deployment, service]));
    expect(service.metadata.name).toContain("discovery-suggestion-proof");
    expect(service.spec.type).toBe("ClusterIP");
    const { spec, metadata } = deployment.spec.template;
    expect(metadata.labels).toMatchObject({
      "app.kubernetes.io/instance": "discovery-suggestion-proof",
      "app.kubernetes.io/component": name,
    });
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.serviceAccountName).toBe("default");
    expect(spec.imagePullSecrets).toEqual([{ name: "chase-sets" }]);
    expect(metadata.annotations["chase-sets.com/managed-postgres-ca-sha256"]).toBe(digest);
    expect(spec.volumes).toEqual([
      expect.objectContaining({
        name: "managed-postgres-ca",
        secret: expect.objectContaining({
          secretName: "chase-sets-platform-runtime",
          items: [{ key: "managed-postgres-ca.crt", path: "ca.crt" }],
        }),
      }),
    ]);
    const [container] = spec.containers;
    expect(spec.containers).toHaveLength(1);
    expect(container.name).toBe(name);
    expect(container.image).toBe(input.image);
    expect(container).not.toHaveProperty("command");
    expect(container).not.toHaveProperty("args");
    expect(container).not.toHaveProperty("envFrom");
    expect(container.volumeMounts).toEqual([
      { name: "managed-postgres-ca", mountPath: "/var/run/secrets/chase-sets/managed-postgres", readOnly: true },
    ]);
    expect(container.env.filter(({ valueFrom }) => valueFrom)).toEqual([
      {
        name: "DISCOVERY_SUGGESTION_DATABASE_URL",
        valueFrom: { secretKeyRef: { name: input.readerSecretName, key: "DISCOVERY_SUGGESTION_DATABASE_URL" } },
      },
    ]);
    expect(container.env).toContainEqual({
      name: "OTEL_EXPORTER_OTLP_ENDPOINT",
      value: "http://chase-sets-platform-chase-sets-platform-observability-collector:4318",
    });
  });
});
