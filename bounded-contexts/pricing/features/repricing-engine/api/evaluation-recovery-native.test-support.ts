import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";

export const recoveryDatabaseScope = "synthetic_evaluated_decision";

const databases = ["pricing", "catalog", "inventory", "marketplace", "control"] as const;
type Database = (typeof databases)[number];
type Owner = Exclude<Database, "control">;

/** All the native job's role may do in each database. */
const grants: Readonly<Record<Database, string>> = {
  pricing: `GRANT SELECT, INSERT, UPDATE ON pricing_evaluated_decision_recovery_cursor TO $role;
    GRANT SELECT, UPDATE ON pricing_evaluated_decisions, pricing_repricing_daily_change_budgets,
      event_configuration_store_identity, event_owner_stream_reservations TO $role`,
  catalog: "GRANT SELECT, UPDATE ON event_configuration_store_identity, event_owner_stream_reservations TO $role",
  inventory: "GRANT SELECT, UPDATE ON event_configuration_store_identity, event_owner_stream_reservations TO $role",
  marketplace: `GRANT SELECT, UPDATE ON event_configuration_store_identity, event_owner_stream_reservations,
      event_request_terminal_witnesses TO $role;
    GRANT SELECT, INSERT, UPDATE ON event_request_terminals TO $role`,
  control: `GRANT SELECT, INSERT, UPDATE, DELETE ON platform_control_leases, platform_control_lease_fencing_tokens TO $role;
    GRANT SELECT, INSERT, UPDATE ON platform_scheduled_runners TO $role`,
};

export type NativeRecoveryPass = Readonly<{ due: number; recovered: number; failed: readonly string[] }>;

/** The runner's example binary and the mark its databases carry, or nothing when the opt-in fixture is not configured. */
export function nativeRecoveryConfiguration() {
  const marker = process.env.EVALUATED_DECISION_RECOVERY_RUNNER_MARKER;
  const binary = process.env.EVALUATED_DECISION_RECOVERY_RUNNER_BINARY;
  if (marker === undefined && binary === undefined) return undefined;
  if (!marker || !/^[a-f0-9]{64}$/u.test(marker) || !binary || !isAbsolute(binary) || /^[/\\]{2}/u.test(binary))
    throw new Error("Invalid Evaluated Decision recovery runner fixture.");
  return { marker, binary };
}

/** Runs the native recovery job over the suite's own databases, through TLS and as roles that hold only its grants. */
export async function startNativeRecovery(
  { marker, binary }: NonNullable<ReturnType<typeof nativeRecoveryConfiguration>>,
  adminUrl: string,
  owners: Readonly<Record<Owner, string>>,
) {
  const controlUrls = createMultiContextTestDatabaseUrls(adminUrl, ["control"], recoveryDatabaseScope);
  await ensureMultiContextTestDatabases(adminUrl, controlUrls);
  const controlPools = createMultiContextTestPools(controlUrls);
  const { control } = controlPools;
  const urls: Readonly<Record<Database, string>> = { ...owners, ...controlUrls };
  const nameOf = (database: Database) => new URL(urls[database]).pathname.slice(1);
  const roleOf = (database: Database) => `${nameOf(database)}_recovery`;
  const passwords = Object.fromEntries(databases.map((name) => [name, randomBytes(32).toString("hex")]));
  const { admin } = createMultiContextTestPools({ admin: adminUrl });
  try {
    for (const name of databases) {
      await admin.query(`CREATE ROLE ${roleOf(name)} LOGIN PASSWORD '${passwords[name]}'`);
      await admin.query(`COMMENT ON DATABASE ${nameOf(name)} IS 'evaluated-decision-recovery-parity:${marker}'`);
    }
  } finally {
    await closeMultiContextTestPools({ admin });
  }
  const grant = (pool: PgTransactionalPool, name: Database) =>
    pool.query(grants[name].replaceAll("$role", roleOf(name)));
  await control.query(platformControlPlaneSchemaSql);
  await grant(control, "control");

  const directory = await mkdtemp(join(tmpdir(), "evaluated-decision-recovery-"));
  const trusted = join(directory, "digitalocean-managed-postgres-ca.pem");
  const certificates = await createCertificates(directory);
  const { hostname, port } = new URL(adminUrl);
  const proxy = await startTlsProxy(certificates.serverA, { host: hostname, port: Number(port) });
  const logins = Object.fromEntries(
    databases.map((name) => {
      const url = new URL(urls[name]);
      url.username = roleOf(name);
      url.password = passwords[name]!;
      url.hostname = "localhost";
      url.port = String(proxy.port);
      url.search = new URLSearchParams({
        sslmode: "verify-full",
        uselibpqcompat: "true",
        sslrootcert: trusted,
      }).toString();
      return [name, url.href];
    }),
  );

  /** What the binary says of one pass that is due once in `intervalMs`. */
  async function receipt(intervalMs = 1): Promise<string> {
    const child = spawn(binary, [], {
      env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: directory, SystemRoot: process.env.SystemRoot },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 55_000,
      windowsHide: true,
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > 4_096) child.kill();
    });
    const finished = new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
    child.stdin.on("error", () => child.kill());
    child.stdin.end(JSON.stringify({ ...logins, marker, interval: intervalMs }));
    if (!(await finished)) throw new Error("The Evaluated Decision recovery runner exited without a receipt.");
    const said: unknown = JSON.parse(output);
    if (typeof said !== "string") throw new Error("Invalid Evaluated Decision recovery receipt.");
    return said;
  }

  // An endpoint signed by an untrusted authority is refused before any session.
  await copyFile(certificates.caB, trusted);
  if ((await receipt()) !== "pass refused") throw new Error("The recovery runner trusted another authority.");
  await copyFile(certificates.caA, trusted);

  return {
    control,
    receipt,
    /** The suite's reset drops the tables, and the grants on them. */
    async grant(pools: Readonly<Record<Owner, PgTransactionalPool>>) {
      for (const name of databases) if (name !== "control") await grant(pools[name], name);
    },
    async run(): Promise<NativeRecoveryPass> {
      const said = await receipt();
      const pass = /^ran (?<due>\d+) (?<ran>\d+) (?<acted>\d+)(?<failed>(?: decision\.[0-9a-f]{64})*)$/u.exec(
        said,
      )?.groups;
      if (!pass) throw new Error(`The recovery runner did not finish its pass: ${said}`);
      const failed = pass.failed!.split(" decision.").slice(1);
      if (Number(pass.due) > 32 || Number(pass.ran) + failed.length !== Number(pass.due))
        throw new Error(`The recovery runner left part of its page: ${said}`);
      return { due: Number(pass.due), recovered: Number(pass.acted), failed };
    },
    async close() {
      await proxy.close();
      await rm(directory, { recursive: true, force: true });
      await closeMultiContextTestPools(controlPools);
    },
  };
}
