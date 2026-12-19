import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createPgClient } from "../infrastructure/event-core-postgres/pool.ts";
import { createDiscoveryStagingReaderCredentialPorts } from "./discovery-staging-reader-credential.mjs";
import { createBoundDiscoveryReaderSecretPort } from "./discovery-staging-reader-kubernetes.mjs";
import { readDiscoveryStagingReaderAcl } from "./discovery-staging-reader-preflight.mjs";
import { provisionDiscoveryStagingReader } from "./discovery-staging-reader-provision.mjs";
import { protectedDiscoveryTempDispatch } from "./discovery-staging-temp-plan.mjs";
import { runBoundDiscoveryStagingOwner } from "./discovery-staging-temp-preserve.mjs";

const workflow = ".github/workflows/platform-discovery-staging-reader-provision.yml";
const confirmation = "provision staging Discovery suggestion reader once";
const applicationName = "discovery-staging-reader-provision";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// The immutable create-only Secret is the reservation, even if SQL later rolls back.
const credentialRevision = "discovery-suggestion-reader-0000000000000001";
const refusal = (reason) => ({ outcome: "refused", reason });

function parseDispatch(event) {
  const { inputs } = event ?? {};
  if (
    event?.repository?.full_name !== "chase-sets/chase-sets" ||
    !["main", "refs/heads/main"].includes(event.ref) ||
    !inputs ||
    Object.keys(inputs).sort().join(",") !==
      "confirm,staging_doks_id,staging_postgres_id,writer_attempt,writer_head,writer_run" ||
    Object.values(inputs).some((value) => typeof value !== "string") ||
    inputs.confirm !== confirmation ||
    !uuid.test(inputs.staging_doks_id) ||
    !uuid.test(inputs.staging_postgres_id) ||
    !/^[0-9a-f]{40}$/.test(inputs.writer_head) ||
    !/^[1-9][0-9]{0,19}$/.test(inputs.writer_run) ||
    !/^[1-9][0-9]{0,2}$/.test(inputs.writer_attempt) ||
    Number(inputs.writer_attempt) > 100
  ) {
    return null;
  }
  return {
    mode: "apply",
    credentialRevision,
    clusterId: inputs.staging_postgres_id,
    doksId: inputs.staging_doks_id,
    head: inputs.writer_head,
    runId: inputs.writer_run,
    runAttempt: Number(inputs.writer_attempt),
  };
}

export async function runProtectedDiscoveryReaderProvision(argv, env, dependencies = {}) {
  if (!protectedDiscoveryTempDispatch(argv, env, workflow) || env.GITHUB_RUN_ATTEMPT !== "1") {
    return refusal("dispatch-context-refused");
  }
  const { read = readFile, kubeCommand, create = createPgClient } = dependencies;
  let input;
  let createSecret;
  try {
    input = parseDispatch(JSON.parse(await read(env.GITHUB_EVENT_PATH, "utf8")));
    if (!input) return refusal("dispatch-input-refused");
    createSecret = createBoundDiscoveryReaderSecretPort(input.doksId, input.credentialRevision, env, kubeCommand);
  } catch {
    return refusal(input ? "secret-binding-refused" : "dispatch-input-refused");
  }

  let secretAttempted = false;
  let credential;
  const result = (receipt) => ({
    ...receipt,
    secretDisposition: credential ? "confirmed" : secretAttempted ? "unconfirmed" : "not-attempted",
    ...(credential ? { credential } : {}),
  });
  const failClosed = (receipt, reason) => ({
    outcome:
      receipt?.outcome === "provisioned" || receipt?.outcome === "committed-unverified"
        ? "committed-unverified"
        : secretAttempted || receipt?.outcome === "uncertain"
          ? "uncertain"
          : "refused",
    reason,
  });

  const receipt = await runBoundDiscoveryStagingOwner(
    input,
    env,
    {
      purpose: "discovery-staging-reader-provision/v1",
      applicationName,
      failClosed,
      async execute({ client, target, endpoint, caPath, clientEnv, revalidateScope }) {
        const scope = Object.freeze({
          approvedClusterId: input.clusterId,
          credentialRevision: input.credentialRevision,
          scopeRevision: target.scopeRevision,
        });
        let ports;
        try {
          ports = createDiscoveryStagingReaderCredentialPorts(
            { scope, target: { ...target, ...endpoint }, runnerCaPath: caPath },
            {
              createImmutableSecret(manifest) {
                secretAttempted = true;
                return createSecret(manifest);
              },
              async connectReader(url) {
                const reader = create(
                  url,
                  {
                    application_name: "discovery-staging-reader-login-proof",
                    connectionTimeoutMillis: 10_000,
                    query_timeout: 18_000,
                    options: "-c default_transaction_read_only=on -c search_path=pg_catalog,pg_temp",
                  },
                  clientEnv,
                );
                let readerFailed = false;
                reader.on("error", () => {
                  readerFailed = true;
                });
                try {
                  await reader.connect();
                  return {
                    query: (...args) => reader.query(...args),
                    async end() {
                      await reader.end();
                      if (readerFailed) throw new Error("reader-close-unconfirmed");
                    },
                  };
                } catch {
                  await reader.end();
                  throw new Error("reader-connection-unconfirmed");
                }
              },
            },
          );
        } catch {
          try {
            await client.end();
          } catch {
            return failClosed(undefined, "connection-close-unconfirmed");
          }
          return refusal("credential-binding-refused");
        }

        let provisioned;
        try {
          provisioned = await provisionDiscoveryStagingReader(scope, {
            openOwner: async () => ({ client, target: { ...target, principal: target.ownerRole } }),
            readAcl: readDiscoveryStagingReaderAcl,
            createReaderRole: ports.createReaderRole,
            revalidateScope,
            openReader: ports.openReader,
            openReaderSibling: ports.openReaderSibling,
          });
        } finally {
          credential = ports.secretReceipt();
        }
        // A confirmed SQL rollback does not undo an attempted Secret creation.
        if (provisioned.outcome === "refused" && secretAttempted) {
          return { ...provisioned, outcome: "credential-reconciliation-required" };
        }
        return provisioned;
      },
    },
    dependencies,
  );
  return result(receipt);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const receipt = await runProtectedDiscoveryReaderProvision(process.argv.slice(2), process.env);
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  process.exitCode = receipt.outcome === "provisioned" ? 0 : 1;
}
