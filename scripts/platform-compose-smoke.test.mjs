import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  buildComposeSmokeValues,
  composeSmokeAdminEmail,
  composeSmokeAdminPassword,
  composeSmokeComponentNames,
  composeSmokeInternalAuthSecret,
  composeSmokePlatformApiOrigin,
  composeSmokePostgresHost,
  composeSmokePostgresUrl,
  composeSmokePreviewAdminUrl,
  composeSmokeDatabaseUrl,
  renderComposeSmokeEnvFile,
} from "./platform-compose-smoke.mjs";
import { listContextManifests } from "./lib/repo.mjs";
import { buildPlatformSecretBundle } from "./platform-kubernetes-secret.mjs";
import {
  buildPlatformHelmValues,
  doksWorkerCategoryHostEnv,
  doksWorkerSearchHostEnv,
  platformHelmPreviewPostgresName,
} from "./render-platform-helm-values.mjs";
import {
  admitPostgresClientConnection,
  composePreviewPostgresHost,
  previewPostgresHostEnvName,
} from "../infrastructure/event-core-postgres/pool.ts";
import {
  categoryHostTargets,
  PREVIEW_POSTGRES_CA,
  previewHostUrl,
} from "../deployables/platform-worker/src/discovery-category-host.ts";
import { NATIVE_SHARED_GROUPS } from "../deployables/platform-worker/src/native-shared-groups.ts";

function envValue(component, name) {
  return component.env.find((entry) => entry.name === name)?.value;
}

function urlFor(component, name) {
  return new URL(envValue(component, name));
}

describe("platform-compose-smoke", () => {
  it("covers every enabled platform Helm component, matching the deployables the Dockerfile ships", () => {
    const names = composeSmokeComponentNames();
    expect(names).toEqual(expect.arrayContaining(["platform-api", "platform-worker", "platform-bootstrap"]));
    // The Corten apps serve admin, the marketplace and the public site from their own images.
    expect(names).not.toContain("admin-web");
    expect(names).not.toContain("marketplace");
    expect(names).not.toContain("public-web");
  });

  it("gives every DATABASE_URL-shaped secret its context's own preview role and database on the compose Postgres", () => {
    const values = buildComposeSmokeValues();
    for (const componentName of composeSmokeComponentNames({ values })) {
      const component = values.components[componentName];
      for (const entry of component.env) {
        if (entry.name.includes("DATABASE_URL") && entry.name !== "PLATFORM_PREVIEW_POSTGRES_ADMIN_URL") {
          const url = new URL(entry.value);
          expect(url.hostname, `${componentName}.${entry.name}`).toBe(composeSmokePostgresHost);
          expect(url.search, `${componentName}.${entry.name}`).toBe("?sslmode=disable");
          expect(url.username, `${componentName}.${entry.name}`).toMatch(/^cs_preview_[a-z0-9_]+$/);
          expect(url.pathname, `${componentName}.${entry.name}`).toBe(
            `/${url.username.replace(/^cs_preview_/, "chase_sets_preview_")}`,
          );
        }
      }
    }
    const worker = values.components["platform-worker"];
    expect(urlFor(worker, "DATABASE_URL_CATALOG").username).toBe("cs_preview_catalog");
    expect(urlFor(worker, "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL").username).toBe("cs_preview_control");
  });

  it("names each context's role and database exactly as a preview release's secret bundle does", () => {
    const values = buildPlatformHelmValues({ deploymentEnvironment: "preview" });
    const keys = [
      ...new Set(
        Object.values(values.components)
          .flatMap((component) => component.env ?? [])
          .filter((entry) => entry.secret && entry.name.includes("DATABASE_URL"))
          .map((entry) => entry.secretKey ?? entry.name),
      ),
    ].filter((key) => key !== "PLATFORM_PREVIEW_POSTGRES_ADMIN_URL");
    expect(keys.length).toBeGreaterThan(20);
    const { runtimeSecret } = buildPlatformSecretBundle({
      values,
      deploymentEnvironment: "preview",
      secretKeys: keys,
      env: {},
      release: "chase-sets-platform",
      superuserPassword: "compose-smoke-not-a-real-secret",
      applicationPassword: "compose-smoke-not-a-real-secret",
    });
    for (const key of keys) {
      const preview = Buffer.from(runtimeSecret.data[key], "base64").toString("utf8");
      expect(composeSmokeDatabaseUrl(key), key).toBe(preview);
    }
    // Each rendered entry, by its own name, carries the value its secret key holds in a preview release.
    const compose = buildComposeSmokeValues();
    for (const [componentName, component] of Object.entries(values.components)) {
      for (const entry of component.env ?? []) {
        if (!entry.secret || !keys.includes(entry.secretKey ?? entry.name)) continue;
        const preview = Buffer.from(runtimeSecret.data[entry.secretKey ?? entry.name], "base64").toString("utf8");
        expect(envValue(compose.components[componentName], entry.name), `${componentName}.${entry.name}`).toBe(preview);
      }
    }
  });

  it("renders a host the compose postgres service owns as a network alias", () => {
    const compose = parseYaml(readFileSync("docker-compose.pr-smoke.yml", "utf8"));
    expect(new URL(composeSmokePostgresUrl).hostname).toBe(composeSmokePostgresHost);
    expect(composeSmokePostgresHost).toBe(platformHelmPreviewPostgresName());
    // The runtime pool's fixed Compose alias is this host. Only the worker names it, for its native
    // Discovery host, and naming it there changes nothing the runtime pools resolve.
    expect(composeSmokePostgresHost).toBe(composePreviewPostgresHost);
    for (const [name, component] of Object.entries(buildComposeSmokeValues().components)) {
      expect(envValue(component, previewPostgresHostEnvName), name).toBe(
        name === "platform-worker" ? composePreviewPostgresHost : undefined,
      );
    }
    expect(compose.services.postgres.networks.default.aliases).toContain(composeSmokePostgresHost);
    for (const [name, service] of Object.entries(compose.services)) {
      if (name === "postgres") continue;
      expect(service.networks, name).toBeUndefined();
    }
    for (const dependent of ["platform-bootstrap", "platform-api", "platform-worker"]) {
      expect(compose.services[dependent].depends_on.postgres, dependent).toEqual({ condition: "service_healthy" });
    }
  });

  it("renders database URLs the runtime pool admits under the rendered preview environment only", () => {
    const values = buildComposeSmokeValues();
    for (const componentName of ["platform-bootstrap", "platform-api", "platform-worker"]) {
      const component = values.components[componentName];
      const deploymentEnvironment = envValue(component, "DEPLOYMENT_ENVIRONMENT");
      expect(deploymentEnvironment, componentName).toBe("preview");
      const env = { DEPLOYMENT_ENVIRONMENT: deploymentEnvironment };
      const named = envValue(component, previewPostgresHostEnvName);
      if (named !== undefined) env[previewPostgresHostEnvName] = named;
      for (const entry of component.env.filter(({ name, value }) => name.includes("DATABASE_URL") && value)) {
        expect(admitPostgresClientConnection(entry.value, env).transport, entry.name).toBe("plaintext-preview");
      }
    }
    expect(() => admitPostgresClientConnection(composeSmokePostgresUrl, { DEPLOYMENT_ENVIRONMENT: "staging" })).toThrow(
      "remote-postgres-sslmode-downgraded",
    );
  });

  it("provides a database URL for every context hosted by the public platform worker", () => {
    const worker = buildComposeSmokeValues().components["platform-worker"];
    const workerContextNames = listContextManifests()
      .filter(({ manifest }) => manifest.runtimeDeployables?.includes("platform-worker"))
      .filter(
        ({ manifest }) => !manifest.workerRuntimeProfiles?.length || manifest.workerRuntimeProfiles.includes("public"),
      )
      .map(({ manifest }) => manifest.contextName);

    for (const contextName of workerContextNames) {
      const envName = `DATABASE_URL_${contextName.toUpperCase().replaceAll("-", "_")}`;
      expect(urlFor(worker, envName).username, contextName).toBe(`cs_preview_${contextName.replaceAll("-", "_")}`);
    }
  });

  it("runs the worker's native Discovery host over verified TLS to the context roles, as a preview pod does", () => {
    const worker = buildComposeSmokeValues().components["platform-worker"];
    for (const { name, value } of [...doksWorkerCategoryHostEnv, ...doksWorkerSearchHostEnv]) {
      if (value !== undefined) expect(envValue(worker, name), name).toBe(value);
    }
    const inherited = {
      DEPLOYMENT_ENVIRONMENT: envValue(worker, "DEPLOYMENT_ENVIRONMENT"),
      [previewPostgresHostEnvName]: envValue(worker, previewPostgresHostEnvName),
    };
    const targets = categoryHostTargets(
      {
        catalog: envValue(worker, "BOOTSTRAP_DATABASE_URL_CATALOG"),
        discovery: envValue(worker, "BOOTSTRAP_DATABASE_URL_DISCOVERY"),
        control: envValue(worker, "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL"),
      },
      // The compose smoke worker leaves the Saved List picker and every shared group on TypeScript.
      false,
      [],
      inherited,
    );
    for (const target of Object.values(targets)) {
      const url = new URL(target.url);
      expect(url.hostname).toBe(composeSmokePostgresHost);
      expect(url.searchParams.get("sslmode")).toBe("verify-full");
      expect(url.searchParams.get("sslrootcert")).toBe(PREVIEW_POSTGRES_CA);
    }
    expect(previewHostUrl(envValue(worker, "DATABASE_URL_CATALOG"), inherited)).toContain("sslmode=verify-full");
    // The compose Postgres serves a certificate for that host from its own CA, mounted where the chart mounts it.
    const compose = parseYaml(readFileSync("docker-compose.pr-smoke.yml", "utf8"));
    const entrypoint = compose.services.postgres.entrypoint.join("\n");
    expect(entrypoint).toContain(`subjectAltName=DNS:${composeSmokePostgresHost}`);
    expect(compose.services.postgres.command).toEqual(expect.arrayContaining(["ssl=on"]));
    expect(compose.services["platform-worker"].volumes).toEqual([
      `preview-postgres-ca:${PREVIEW_POSTGRES_CA.replace(/\/ca\.crt$/, "")}:ro`,
    ]);
    expect(compose.services.postgres.volumes).toEqual(["preview-postgres-ca:/preview-postgres-ca"]);
  });

  it("never leaves a secret-flagged entry undefined", () => {
    const values = buildComposeSmokeValues();
    for (const componentName of composeSmokeComponentNames({ values })) {
      for (const entry of values.components[componentName].env) {
        expect(typeof entry.value, `${componentName}.${entry.name}`).toBe("string");
      }
    }
  });

  it("starts the worker with the chart's own shell command", () => {
    const compose = parseYaml(readFileSync("docker-compose.pr-smoke.yml", "utf8"));
    expect(compose.services["platform-worker"].command).toEqual([
      "sh",
      "-lc",
      buildComposeSmokeValues().components["platform-worker"].command,
    ]);
  });

  it("gives the worker without Node every list and database it needs, and changes nothing else", () => {
    const deployed = buildComposeSmokeValues().components;
    const without = buildComposeSmokeValues({ worker: "native" }).components;
    for (const name of Object.keys(deployed).filter((name) => name !== "platform-worker"))
      expect(without[name], name).toEqual(deployed[name]);
    const worker = without["platform-worker"];
    const names = worker.env.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    const own = names.filter((name) => /^DATABASE_URL_(?!.*_WAITER$)/u.test(name));
    expect(own.length).toBeGreaterThan(15);
    for (const name of own) expect(envValue(worker, `BOOTSTRAP_${name}`), name).toBe(envValue(worker, name));
    expect(envValue(worker, "WORKER_NATIVE_PROJECTION_GROUPS").split(",")).toEqual(
      expect.arrayContaining(Object.keys(NATIVE_SHARED_GROUPS)),
    );
    expect(envValue(worker, "WORKER_NATIVE_JOBS").split(",").length).toBeGreaterThan(90);
    // Neither a provider's key nor a bucket that exists.
    for (const entry of deployed["platform-worker"].env.filter(({ name }) => /KEY|SECRET/u.test(name)))
      if (!entry.name.startsWith("CATALOG_ASSET_S3_")) expect(envValue(worker, entry.name)).toBe(entry.value);
    expect(new URL(envValue(worker, "CATALOG_ASSET_S3_ENDPOINT")).hostname).toBe("bucket.invalid");
    expect(() => buildComposeSmokeValues({ worker: "deno" })).toThrow("Name a worker: node or native.");
  });

  it("starts the worker without Node where no provider can be reached", () => {
    const { services } = parseYaml(readFileSync("docker-compose.pr-smoke.yml", "utf8"));
    expect(parseYaml(readFileSync("docker-compose.native-worker.yml", "utf8")).services).toEqual({
      "platform-worker": {
        image: services["platform-worker"].image,
        command: ["/usr/local/bin/chase-sets-discovery-projections", "--worker"],
        dns: ["127.0.0.1"],
        healthcheck: { disable: true },
      },
    });
  });

  it("points platform-api's internal API origin at the compose platform-api service", () => {
    // platform-worker talks to Postgres directly and never calls
    // platform-api over HTTP, so it (correctly) has no
    // CHASE_SETS_INTERNAL_API_ORIGIN entry in the Helm chart -- only
    // platform-api itself does.
    const values = buildComposeSmokeValues();
    expect(envValue(values.components["platform-api"], "CHASE_SETS_INTERNAL_API_ORIGIN")).toBe(
      composeSmokePlatformApiOrigin,
    );
  });

  it("wires consistent bootstrap admin credentials and internal auth secret across bootstrap and api", () => {
    const values = buildComposeSmokeValues();
    expect(envValue(values.components["platform-bootstrap"], "PLATFORM_ADMIN_EMAIL")).toBe(composeSmokeAdminEmail);
    expect(envValue(values.components["platform-bootstrap"], "PLATFORM_ADMIN_PASSWORD")).toBe(
      composeSmokeAdminPassword,
    );
    for (const componentName of ["platform-bootstrap", "platform-api"]) {
      expect(envValue(values.components[componentName], "PLATFORM_INTERNAL_AUTH_SECRET")).toBe(
        composeSmokeInternalAuthSecret,
      );
    }
  });

  it("narrows the local bootstrap to critical data without duplicating the base chart entry", () => {
    const values = buildComposeSmokeValues();
    expect(
      values.components["platform-bootstrap"].env.filter((entry) => entry.name === "PLATFORM_DATA_PROFILES"),
    ).toEqual([{ name: "PLATFORM_DATA_PROFILES", value: "critical-bootstrap" }]);
  });

  it("provisions the context databases through the preview admin URL, as a preview release's bootstrap does", () => {
    const values = buildComposeSmokeValues();
    expect(envValue(values.components["platform-bootstrap"], "PLATFORM_PREVIEW_POSTGRES_ADMIN_URL")).toBe(
      composeSmokePreviewAdminUrl,
    );
    expect(new URL(composeSmokePreviewAdminUrl).hostname).toBe(composeSmokePostgresHost);
    expect(
      admitPostgresClientConnection(composeSmokePreviewAdminUrl, { DEPLOYMENT_ENVIRONMENT: "preview" }).transport,
    ).toBe("plaintext-preview");
  });

  it("renders a component's env as KEY=value lines usable as a docker compose env_file", () => {
    const rendered = renderComposeSmokeEnvFile("platform-api");
    const lines = rendered.trim().split("\n");
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) {
      expect(line).toMatch(/^[A-Z0-9_]+=.*$/);
    }
    expect(rendered).toContain(`PLATFORM_INTERNAL_AUTH_SECRET=${composeSmokeInternalAuthSecret}`);
  });

  it("throws for an unknown component", () => {
    expect(() => renderComposeSmokeEnvFile("does-not-exist")).toThrow(/Unknown platform Helm component/);
  });

  it("gives the ingress-fronted platform-api the rendered forwarded-headers switch through its env file only", () => {
    const switchName = "CHASE_SETS_TRUST_FORWARDED_HEADERS";
    const rendered = buildPlatformHelmValues();
    const compose = parseYaml(readFileSync(new URL("../docker-compose.pr-smoke.yml", import.meta.url), "utf8"));

    expect(compose.services).not.toHaveProperty("public-web");
    expect(compose.services).not.toHaveProperty("admin-web");
    for (const componentName of ["platform-api"]) {
      const runtimeEntries = rendered.components[componentName].env.filter((entry) => entry.name === switchName);
      expect(runtimeEntries, componentName).toEqual([{ name: switchName, value: "true" }]);
      const switchLines = renderComposeSmokeEnvFile(componentName)
        .split("\n")
        .filter((line) => line.startsWith(`${switchName}=`));
      expect(switchLines, componentName).toEqual([`${switchName}=${runtimeEntries[0].value}`]);
      expect(compose.services[componentName].env_file, componentName).toMatch(new RegExp(`/${componentName}\\.env$`));
      expect(compose.services[componentName], componentName).not.toHaveProperty("environment");
    }
  });
});
