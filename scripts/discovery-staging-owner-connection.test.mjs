import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import {
  openExportedDiscoveryStagingOwner,
  readExportedDiscoveryStagingOwner,
} from "./discovery-staging-owner-connection.mjs";
import { managedPostgresConnectionUrl } from "./terraform-state-database-urls.mjs";

const id = "22222222-2222-4222-8222-222222222222";
const host = "db.example.invalid";
const user = "cs_staging_discovery";
const database = "chase_sets_staging_discovery";
const password = "synthetic export";
const runnerTemp = join(tmpdir(), "discovery-owner-connection-test");
const ca = join(runnerTemp, "digitalocean-managed-postgres-ca.pem");
const connectionString = managedPostgresConnectionUrl(
  `postgresql://${user}:${encodeURIComponent(password)}@${host}:25060/${database}`,
  ca,
);

function fixture() {
  const authorityFile = { clusterId: id, connectionString };
  const env = {
    GITHUB_ACTIONS: "true",
    DEPLOYMENT_ENVIRONMENT: "staging",
    RUNNER_TEMP: runnerTemp,
  };
  return { authorityFile, env, read: vi.fn(async () => JSON.stringify(authorityFile)) };
}

it("accepts the exact direct export from a private file with no owner URL in the environment", async () => {
  const { env, read } = fixture();
  await expect(readExportedDiscoveryStagingOwner(id, env, read)).resolves.toEqual({ clusterId: id, connectionString });
  expect(read).toHaveBeenCalledExactlyOnceWith(join(runnerTemp, "discovery-staging-owner-authority.json"), "utf8");
});

it.each([
  { GITHUB_ACTIONS: "false" },
  { DEPLOYMENT_ENVIRONMENT: "production" },
  { KUBERNETES_SERVICE_HOST: "10.0.0.1" },
  { RUNNER_TEMP: "relative/runs" },
])("refuses an unbound runner without reading the private snapshot (%j)", async (override) => {
  const { env, read } = fixture();
  await expect(readExportedDiscoveryStagingOwner(id, { ...env, ...override }, read)).rejects.toThrow(
    /^discovery-staging-owner-export-runner-refused$/,
  );
  expect(read).not.toHaveBeenCalled();
});

it.each([
  (url) => url.replace("verify-full", "verify-ca"),
  (url) => url.replace("digitalocean-managed-postgres-ca.pem", "unrelated.pem"),
  (url) => url.replace(user, "other"),
  (url) => url.replace(database, "other"),
])("refuses a mismatched target or trust setting from the authority file", async (edit) => {
  const { authorityFile, env, read } = fixture();
  authorityFile.connectionString = edit(connectionString);
  await expect(readExportedDiscoveryStagingOwner(id, env, read)).rejects.toThrow(
    /^discovery-staging-owner-export-mismatch$/,
  );
});

it("refuses the wrong managed cluster even with the exact owner export", async () => {
  const { env, read } = fixture();
  await expect(readExportedDiscoveryStagingOwner("33333333-3333-4333-8333-333333333333", env, read)).rejects.toThrow(
    /^discovery-staging-owner-export-mismatch$/,
  );
});

it("refuses a global TLS verification override", async () => {
  const { env, read } = fixture();
  env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  await expect(readExportedDiscoveryStagingOwner(id, env, read)).rejects.toThrow(
    /^discovery-staging-owner-export-mismatch$/,
  );
});

it("opens one client and leaves its session available to the transaction caller", async () => {
  const client = { connect: vi.fn(async () => {}), end: vi.fn(async () => {}) };
  const create = vi.fn(() => client);
  await expect(openExportedDiscoveryStagingOwner({ connectionString }, create)).resolves.toBe(client);
  expect(create).toHaveBeenCalledExactlyOnceWith(connectionString, {
    application_name: "discovery-staging-suggestion-reader-install",
    connectionTimeoutMillis: 15_000,
  });
  expect(client.connect).toHaveBeenCalledTimes(1);
  expect(client.end).not.toHaveBeenCalled();
});

it("closes a refused client and never surfaces driver data", async () => {
  const client = {
    connect: vi.fn(async () => {
      throw new Error("synthetic driver detail");
    }),
    end: vi.fn(async () => {}),
  };
  const create = vi.fn(() => client);
  await expect(openExportedDiscoveryStagingOwner({ connectionString }, create)).rejects.toThrow(
    /^discovery-staging-owner-connection-refused$/,
  );
  expect(create).toHaveBeenCalledTimes(1);
  expect(client.end).toHaveBeenCalledTimes(1);
});
