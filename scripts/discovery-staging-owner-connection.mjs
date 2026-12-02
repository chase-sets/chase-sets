import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { admitPostgresClientConnection, createPgClient } from "../infrastructure/event-core-postgres/pool.ts";
import { discoveryStagingOwnerAuthorityPath, isDiscoveryStagingOwnerTarget } from "./terraform-state-database-urls.mjs";

/** Consume only the private single-target file already verified by the canonical direct exporter. */
export async function readExportedDiscoveryStagingOwner(expectedId, env = process.env, read = readFile) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.DEPLOYMENT_ENVIRONMENT !== "staging" ||
    env.KUBERNETES_SERVICE_HOST ||
    !env.RUNNER_TEMP ||
    !isAbsolute(env.RUNNER_TEMP)
  ) {
    throw new Error("discovery-staging-owner-export-runner-refused");
  }

  try {
    const { clusterId, connectionString } = JSON.parse(
      await read(discoveryStagingOwnerAuthorityPath(env.RUNNER_TEMP), "utf8"),
    );
    if (
      clusterId !== expectedId ||
      typeof connectionString !== "string" ||
      !isDiscoveryStagingOwnerTarget(connectionString) ||
      admitPostgresClientConnection(connectionString, env).transport !== "verified-managed"
    ) {
      throw new Error();
    }
    return { clusterId, connectionString };
  } catch {
    // Connection strings and arbitrary parse/driver details must never reach logs.
    throw new Error("discovery-staging-owner-export-mismatch");
  }
}

/** Use one pinned-CA client so the lifecycle lock and transaction stay on the same session. */
export async function openExportedDiscoveryStagingOwner(authority, create = createPgClient) {
  let client;
  try {
    client = create(authority.connectionString, {
      application_name: "discovery-staging-suggestion-reader-install",
      connectionTimeoutMillis: 15_000,
    });
    await client.connect();
    return client;
  } catch {
    if (client) await client.end().catch(() => undefined);
    throw new Error("discovery-staging-owner-connection-refused");
  }
}
