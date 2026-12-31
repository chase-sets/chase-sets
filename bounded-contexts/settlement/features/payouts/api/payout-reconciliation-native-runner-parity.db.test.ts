import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { AccountId, LedgerEntryId, PayoutId } from "@chase-sets/primitives/typed-ids";
import { createStripeConnectMoneyMovementGateway } from "@chase-sets/stripe-connect";
import { module as settlementModule } from "../../../index";
import type { LedgerEntryKind } from "../../../support/runtime-support/common";
import type { SettlementServices } from "../../../support/runtime-support/services";
import {
  createSettlementJobRunners,
  createSettlementPayoutReconciliationRunners,
} from "../../../support/runtime-support/worker-jobs";
import {
  createKeptWalletFundingFactStore,
  type WalletFundingFact,
} from "../../wallets/integrations/wallet-funding-source/wallet-funding-source-projection";
import type { PayoutCommand, PayoutFailureCause } from "../domain/domain";
import {
  recordSettlementProviderIdempotencyKey,
  recordSettlementProviderOperationFailed,
  recordSettlementProviderOperationPending,
  recordSettlementProviderOperationSucceeded,
} from "../read-model/queries";

const name = "settlement_payout_reconciliation_runner_parity";
const job = "settlement.payout-reconciliation";
/** The one that does what sellers and operators ask for. */
const lane = "job:settlement.payout-reconciliation-jobs.lane-1";
const intervalMs = 300_000;
const stripeKey = "sk_test_payout_reconciliation_fixture";
const webhookSecret = "whsec_fixture";
const roles = ["payout_reconciliation_target_writer", "payout_reconciliation_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = [
  "payout_reconciliation_native",
  "payout_reconciliation_control",
  "payout_reconciliation_incumbent",
  "incumbent_control",
] as const;
/** Whoever wrote the facts that neither job did. */
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
} as unknown as EventStoreContext;

function configuration() {
  const url = process.env.PAYOUT_RECONCILIATION_RUNNER_URL,
    marker = process.env.PAYOUT_RECONCILIATION_RUNNER_MARKER,
    binary = process.env.PAYOUT_RECONCILIATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYOUT_RECONCILIATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_payout_reconciliation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_payout_reconciliation_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid payout reconciliation runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "payout-reconciliation-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const pool = (schema: (typeof schemas)[number]) => schemaPool(raw, schema);
  const [native, inc] = [pool("payout_reconciliation_native"), pool("payout_reconciliation_incumbent")];
  const [control, otherControl] = [pool("payout_reconciliation_control"), pool("incumbent_control")];
  // The context's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(settlementModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT ON settlement_payout_pages,settlement_ledger_entry_pages,settlement_payout_readiness_pages TO payout_reconciliation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON settlement_work_claims,settlement_provider_operations,settlement_provider_idempotency_keys,event_store_streams TO payout_reconciliation_target_writer;
        GRANT SELECT,INSERT ON settlement_reconciliation_runs,event_store_events TO payout_reconciliation_target_writer;
        GRANT SELECT,UPDATE ON settlement_payout_reconciliation_jobs TO payout_reconciliation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON settlement_payout_reconciliation_work_units TO payout_reconciliation_target_writer;
        GRANT SELECT,INSERT ON settlement_payout_reconciliation_job_events TO payout_reconciliation_target_writer;
        GRANT SELECT,UPDATE,DELETE ON settlement_wallet_funding_kept_facts TO payout_reconciliation_target_writer;
        GRANT INSERT ON settlement_wallet_funding_kept_fact_actions TO payout_reconciliation_target_writer;
        GRANT USAGE ON SEQUENCE settlement_wallet_funding_kept_fact_actions_action_sequence_seq TO payout_reconciliation_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO payout_reconciliation_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO payout_reconciliation_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO payout_reconciliation_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The name a payout, its seller or anything of theirs has here: what follows its last `_`, less a count or a month. */
const named = (id: string) => id.slice(id.lastIndexOf("_") + 1).replace(/(\.\d+|-\d{4}-\d\d)$/u, "");
/** What leaves for a payout's bank. One from before there were fees sends all of it. */
const net = (name: string) => (name === "old" ? "100.00" : "95.00");

type Metadata = Record<string, string>;
type Transfer = {
  id: string;
  amount: number;
  currency: string;
  created: number;
  destination: string;
  transfer_group: string;
  metadata: Metadata;
  amount_reversed: number;
  /** All of it came back. */
  reversed: boolean;
  reversals: { data: { id: string }[] };
};
type BankPayout = {
  id: string;
  amount: number;
  currency: string;
  created: number;
  /** `gone` when Stripe does not know it any more. */
  status: string;
  failure_code: string | null;
  failure_message: string | null;
  metadata: Metadata;
  account: string;
};

/** What Stripe is asked, marked `?` for a list and `!` for something to do. */
const verbs = [
  [/^GET \/v1\/transfers\?/u, "transfers?"],
  [/^POST \/v1\/transfers$/u, "transfer!"],
  [/^GET \/v1\/transfers\/[^/?]+$/u, "transfer"],
  [/^POST \/v1\/transfers\/[^/?]+\/reversals$/u, "return!"],
  [/^GET \/v1\/payouts\?/u, "payouts?"],
  [/^POST \/v1\/balance_settings$/u, "manual!"],
  [/^POST \/v1\/payouts$/u, "payout!"],
  [/^GET \/v1\/payouts\/[^/?]+$/u, "payout"],
] as const;
type Verb = (typeof verbs)[number][1];
/** What happens once instead of the usual answer. */
type Turn = Readonly<{
  status?: number;
  says?: unknown;
  /** The connection drops before or after Stripe did what it was asked. */
  cut?: "before" | "after";
  waits?: number;
  /** The status of the payout it makes. */
  born?: string;
  /** What else happens before the answer arrives. */
  then?: () => Promise<unknown>;
}>;
/** Turns by payout and verb, such as "late payout!". Of several, each request takes the next. */
type Turns = Readonly<Record<string, Turn | readonly Turn[]>>;
type Asked = {
  name: string;
  verb: Verb;
  /** Answered from an earlier request with the same key. */
  replayed: boolean;
  request: Readonly<Record<string, string>>;
};

/** Stands in for Stripe on this machine: it moves money as asked, keeps what it was asked, and answers a key it knows with what it said before. */
async function startStripe() {
  let transfers: Transfer[] = [];
  let payouts: BankPayout[] = [];
  /** The accounts that pay out only when asked. */
  const manual = new Set<string>();
  const answered = new Map<string, Readonly<{ about: string; says: string }>>();
  const asked: Asked[] = [];
  const failures: unknown[] = [];
  let turns = new Map<string, Turn[]>();
  /** The most it lists at once. */
  let page = 100;

  const seconds = () => Math.floor(Date.now() / 1000);
  /** A payout's second transfer is its `.2`. */
  const minted = (kind: string, name: string, others: readonly { id: string }[]) => {
    const before = others.filter(({ id }) => named(id) === name).length;
    return `${kind}_${name}` + (before ? `.${before + 1}` : "");
  };
  const makes = {
    transfer: (name: string, values: Partial<Transfer> = {}) => {
      const made: Transfer = {
        id: minted("tr", name, transfers),
        amount: Number(net(name)) * 100,
        currency: "usd",
        created: seconds(),
        destination: "acct_" + name,
        transfer_group: "payout:pyo_" + name,
        metadata: { payout_id: "pyo_" + name },
        amount_reversed: 0,
        reversed: false,
        reversals: { data: [] },
        ...values,
      };
      transfers.push(made);
      return made;
    },
    payout: (name: string, values: Partial<BankPayout> = {}) => {
      const made: BankPayout = {
        id: minted("po", name, payouts),
        amount: Number(net(name)) * 100,
        currency: "usd",
        created: seconds(),
        status: "pending",
        failure_code: null,
        failure_message: null,
        metadata: { payout_id: "pyo_" + name },
        account: "acct_" + name,
        ...values,
      };
      payouts.push(made);
      return made;
    },
    /** A transfer comes back. */
    return: (made: Transfer, amount = made.amount) => {
      const back = { id: minted("trr", named(made.id), made.reversals.data) };
      made.amount_reversed += amount;
      made.reversed = made.amount_reversed >= made.amount;
      made.reversals.data.unshift(back);
      return back;
    },
  };
  /** Does what it is asked. Nothing comes of what it does not know. */
  const act = (
    verb: Verb,
    name: string,
    id: string,
    account: string,
    query: URLSearchParams,
    form: URLSearchParams,
  ) => {
    const list = (all: readonly { id: string }[]) => {
      const from = 1 + all.findIndex(({ id }) => id === query.get("starting_after"));
      return { object: "list", data: all.slice(from, from + page), has_more: from + page < all.length };
    };
    const metadata = [...form].flatMap(([field, value]) => {
      const key = /^metadata\[(.+)\]$/u.exec(field)?.[1];
      return key ? [[key, value] as const] : [];
    });
    const values = {
      amount: Number(form.get("amount")),
      currency: form.get("currency") ?? "",
      metadata: Object.fromEntries(metadata),
    };
    const transfer = transfers.find((one) => one.id === id);
    switch (verb) {
      case "transfers?":
        return list(transfers.filter((one) => one.transfer_group === query.get("transfer_group")));
      case "transfer!":
        return makes.transfer(name, {
          ...values,
          destination: form.get("destination") ?? "",
          transfer_group: form.get("transfer_group") ?? "",
        });
      case "transfer":
        return transfer;
      case "return!":
        return transfer && makes.return(transfer, values.amount);
      case "payouts?":
        return list(
          payouts.filter((one) => one.account === account && one.created >= Number(query.get("created[gte]"))),
        );
      case "manual!":
        manual.add(account);
        return { object: "balance_settings" };
      case "payout!":
        return makes.payout(name, { ...values, account });
      case "payout":
        return payouts.find((one) => one.id === id && one.account === account && one.status !== "gone");
    }
  };

  const server = createServer((request, response) => {
    void (async () => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const { pathname, searchParams } = new URL(request.url ?? "/", "http://stripe.test");
      const header = (field: string) => String(request.headers[field] ?? "");
      const [account, key, form] = [header("stripe-account"), header("idempotency-key"), new URLSearchParams(body)];
      const about = `${request.method} ${request.url}`;
      const verb = verbs.find(([route]) => route.test(about))?.[1];
      if (!verb) throw new Error("Stripe was asked for something else: " + about);
      const id = pathname.split("/")[3] ?? "";
      const name = named(form.get("metadata[payout_id]") ?? searchParams.get("transfer_group") ?? (id || account));
      const one: Asked = {
        name,
        verb,
        replayed: false,
        request: {
          about,
          body,
          account,
          key,
          authorization: header("authorization"),
          version: header("stripe-version"),
          type: header("content-type"),
        },
      };
      asked.push(one);
      const turn = turns.get(`${name} ${verb}`)?.shift() ?? {};
      if (turn.waits) await sleep(turn.waits);
      if (turn.cut === "before") return response.destroy();
      const before = answered.get(key);
      let status = turn.status ?? 200;
      let says = JSON.stringify(turn.says ?? {});
      if (turn.status === undefined && turn.says === undefined) {
        if (before) {
          one.replayed = before.about === about + body;
          [status, says] = one.replayed ? [200, before.says] : [400, "{}"];
        } else {
          const made = act(verb, name, id, account, searchParams, form);
          if (made && "status" in made && turn.born) made.status = turn.born;
          [status, says] = made ? [200, JSON.stringify(made)] : [404, "{}"];
          if (made && key) answered.set(key, { about: about + body, says });
        }
      }
      await turn.then?.();
      if (turn.cut === "after") return response.destroy();
      response.writeHead(status, { "content-type": "application/json", connection: "close" });
      response.end(says);
    })().catch((error: unknown) => {
      failures.push(error);
      response.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  /** What Stripe has for a payout, which a test may change. */
  const the = <Kept extends { id: string }>(kept: readonly Kept[], name: string) => {
    const found = kept.find(({ id }) => named(id) === name);
    if (!found) throw new Error("Stripe has nothing for " + name);
    return found;
  };
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    makes,
    transfer: (name: string) => the(transfers, name),
    payout: (name: string) => the(payouts, name),
    /** Stripe does not know a payout's transfer. */
    losesTransfer: (name: string) => {
      transfers = transfers.filter(({ id }) => named(id) !== name);
    },
    /** Stripe drops the keys it was asked under, as it may after a day. */
    forgets: () => answered.clear(),
    /** Stripe lists no more than this at once. */
    lists: (most: number) => {
      page = most;
    },
    says: (next: Turns) => {
      turns = new Map(Object.entries(next).map(([about, turn]) => [about, [turn].flat()]));
    },
    /** What was asked since the last look. What was to happen has to have happened. */
    took: () => {
      if (failures.length) throw failures[0];
      expect([...turns].filter(([, left]) => left.length)).toEqual([]);
      return asked.splice(0);
    },
    /** How many transfers and payouts there are for a payout, and how much of its transfers came back. */
    count: (name: string) => {
      const own = transfers.filter(({ id }) => named(id) === name);
      return [
        own.length,
        payouts.filter(({ id }) => named(id) === name).length,
        own.reduce((sum, one) => sum + one.amount_reversed, 0),
      ];
    },
    /** Everything it has, but when it was made. */
    world: () => {
      const timeless = (kept: readonly { id: string }[]) =>
        kept.map((one) => ({ ...one, created: 0 })).sort((a, b) => a.id.localeCompare(b.id));
      return { transfers: timeless(transfers), payouts: timeless(payouts), manual: [...manual].sort() };
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
type Stripe = Awaited<ReturnType<typeof startStripe>>;

/** One runtime: its database, its control plane, what stands in for Stripe, and the context's own services over them. */
function runtime(db: PgTransactionalPool, control: PgTransactionalPool, stripe: Stripe) {
  const moneyMovementGateway = createStripeConnectMoneyMovementGateway({
    secretKey: stripeKey,
    webhookSecret,
    apiBaseUrl: stripe.base,
  });
  const services: SettlementServices = settlementModule.createServices(createProjectionAwarePool(db), {
    moneyMovementGateway,
  });
  return { db, control, stripe, services };
}
type Runtime = ReturnType<typeof runtime>;

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

type Counted = Readonly<{ checked: number; reconciled: number; ignored: number; errors: readonly unknown[] }>;
/** A leased pass of the worker's own scheduled runner: how many it checked, reconciled and ignored, and its errors. */
async function incumbent({ control, services }: Pick<Runtime, "control" | "services">) {
  const logged: Counted[] = [];
  const [runner, ...others] = createSettlementPayoutReconciliationRunners({
    services: { settlement: services },
    config: {
      payoutReconciliationIntervalMs: intervalMs,
      workerId: "payout-reconciliation-incumbent",
      leaseTtlMs: 30_000,
    },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: {
      info: (_message, fields) => {
        logged.push(fields?.result as Counted);
      },
      warn: () => {},
      error: () => {},
    },
  });
  expect([runner?.name, runner?.kind, runner?.leaseName, others]).toEqual([job, "job", undefined, []]);
  const { processed } = await leased(control, "job:" + job, "payout-reconciliation-incumbent", () =>
    runner!.runOnce({} as never),
  );
  const [counted] = logged;
  if (!counted) return "not due";
  expect(processed).toBe(counted.checked);
  return [counted.checked, counted.reconciled, counted.ignored, counted.errors.length].join(" ");
}

/** The incumbent's turns at what was asked for, until it finds nothing or had that many. How many units it did. */
async function incumbentChecks({ control, services }: Pick<Runtime, "control" | "services">, most = Infinity) {
  const [runner, ...others] = createSettlementJobRunners({
    services: { settlement: services },
    config: {
      settlementPayoutReconciliationJobLaneCount: 1,
      settlementPayoutReconciliationJobWorkflowMaxActiveClaims: 1,
      settlementPayoutReconciliationJobMaxActiveClaimsPerJob: 1,
      workerId: "payout-reconciliation-incumbent",
      leaseTtlMs: 30_000,
    },
  });
  expect([runner?.name, runner?.kind, runner?.leaseName, others]).toEqual([lane, "job", undefined, []]);
  let did = 0;
  while (did < most) {
    const { processed } = await leased(control, "job:" + lane, "payout-reconciliation-incumbent", (context) =>
      runner!.runOnce(context),
    );
    if (!processed) break;
    did += processed;
  }
  return did;
}

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

/** One pass of the native job, or of its lane, in a process of its own that a signal kills. */
type Probe = (
  options?: Readonly<{ interval?: number; signal?: AbortSignal; owner?: string; requested?: boolean }>,
) => Promise<string>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  stripe: Stripe,
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "payout-reconciliation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const probe: Probe = async ({
        interval = intervalMs,
        signal,
        owner = "payout-reconciliation-native",
        requested = false,
      } = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 75_000,
          killSignal: "SIGKILL",
          windowsHide: true,
        });
        const kill = () => proc.kill("SIGKILL");
        signal?.addEventListener("abort", kill, { once: true });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 2048) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            target,
            control,
            marker: config.marker,
            interval,
            owner,
            job: requested ? "requested" : "scheduled",
            prepaid: process.env.SETTLEMENT_PREPAID_BALANCE_ENABLED === "true",
            key: stripeKey,
            base: stripe.base,
          }),
        );
        const finished = await done;
        signal?.removeEventListener("abort", kill);
        if (signal?.aborted) return "killed";
        if (!finished) throw new Error("payout reconciliation runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        // Names and fixed codes only: nothing that Stripe or a seller wrote.
        if (
          typeof receipt !== "string" ||
          !/^[a-z0-9]+(?: [\w.-]+(?::[a-z0-9-]+)?)*(?: underReviewAmount:\d+\.\d\d)?$/iu.test(receipt)
        )
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const payoutOf = (name: string) => ("pyo_" + name) as PayoutId;
/** The seller of a payout. A name that ends in `.2` and so on is another payout of the same one. */
const sellerOf = (name: string) => ("acc_" + named(name)) as AccountId;

const tell = ({ services }: Runtime, name: string, command: PayoutCommand) =>
  services.payouts.commandHandler({ streamId: "settlement.payout-" + payoutOf(name), command, context });

/** An entry in the seller's wallet, a debit or a credit by its sign. */
const post = (
  { services }: Runtime,
  name: string,
  at: string,
  entry: string,
  kind: LedgerEntryKind,
  amount: `${"+" | "-"}${string}`,
  more: Readonly<{ payoutId?: PayoutId; description?: string; allowNegativeBalance?: boolean }> = {},
) =>
  services.wallets.postEntry(
    {
      accountId: sellerOf(name),
      ledgerEntryId: entry as LedgerEntryId,
      kind,
      direction: amount.startsWith("-") ? "debit" : "credit",
      amount: amount.slice(1),
      postedAt: at,
      ...more,
    },
    context,
  );

/** Facts no command writes any more, or that come with others. */
const append = ({ db }: Runtime, streamId: string, facts: readonly (readonly [string, JsonObject])[]) =>
  createPostgresEventStore({ pool: db }).appendToStream({
    streamId,
    expectedVersion: "any",
    context,
    events: facts.map(([eventType, payload]) => ({ eventType, payload })),
  });

/** What the month's count of a seller's payouts says of one. */
const inMonth = (side: Runtime, name: string, at: string, facts: readonly (readonly [string, JsonObject])[]) =>
  append(
    side,
    `settlement.payout-month-${sellerOf(name)}-${at.slice(0, 7)}`,
    facts.map(([fact, more]) => ["settlement.payout.monthly-" + fact, { accountId: sellerOf(name), ...more }]),
  );

const connect = ({ db }: Runtime, name: string, at: string, connected: string | null) =>
  db.query(
    `INSERT INTO settlement_payout_readiness_pages (account_id, status, provider_reference, updated_at)
      VALUES ($1, 'ready', $2, $3)
      ON CONFLICT (account_id) DO UPDATE SET provider_reference = EXCLUDED.provider_reference`,
    [sellerOf(name), connected, at],
  );

/** A seller who sold for a thousand, has an account at Stripe, and is counted as paid out this month. */
const open = async (side: Runtime, name: string, at: string, counted = true) => {
  await post(side, name, at, "led_sale_" + name, "sale", "+1000.00");
  await connect(side, name, at, "acct_" + name);
  if (counted)
    await inMonth(side, name, at, [
      ["baseline-recorded", { activePayoutIds: [], recordedAt: at }],
      ["request-counted", { payoutId: payoutOf(name), requestedAt: at }],
    ]);
};
const ask = (side: Runtime, name: string, at: string) =>
  tell(side, name, {
    type: "RequestPayout",
    payoutId: payoutOf(name),
    accountId: sellerOf(name),
    requestedAmount: "100.00",
    feeAmount: "5.00",
    netAmount: "95.00",
    currencyCode: "usd",
    notificationEmail: "seller@example.test",
    requestedAt: at,
  });
const request = async (side: Runtime, name: string, at: string) => {
  await open(side, name, at);
  await ask(side, name, at);
};
const complete = (side: Runtime, name: string, at: string) =>
  tell(side, name, { type: "CompletePayout", providerStatus: "paid", completedAt: at });
const fail = (side: Runtime, name: string, at: string, cause?: PayoutFailureCause) =>
  tell(side, name, {
    type: "FailPayout",
    failureReason: "Stopped.",
    providerStatus: "failed",
    failedAt: at,
    ...(cause ? { cause } : {}),
  });
const debit = (side: Runtime, name: string, at: string, entry = "led_payout_" + payoutOf(name)) =>
  post(side, name, at, entry, "payout", `-${net(name)}`, { payoutId: payoutOf(name) });
const credit = (side: Runtime, name: string, at: string) =>
  post(side, name, at, "led_payout_reversal_" + payoutOf(name), "payout-reversal", `+${net(name)}`, {
    payoutId: payoutOf(name),
    description: "Given back.",
  });
/** When others do something while a job is at it. */
const meanwhileAt = "2026-11-20T00:00:00.000Z";
/** Someone stops a payout, whatever else is being done for it. */
const stop = ({ services }: Runtime, name: string) =>
  services.payouts.failPayout(
    {
      payoutId: payoutOf(name),
      accountId: sellerOf(name),
      failureReason: "Stopped.",
      providerStatus: "failed",
      failedAt: meanwhileAt,
    },
    context,
  );

const operations = {
  transfer: "platform-transfer-create",
  payout: "connected-account-payout-create",
  "transfer-reversal": "platform-transfer-reversal",
} as const;
/** What the incumbent writes down before it asks Stripe for something. */
const begin = async ({ db }: Runtime, name: string, part: keyof typeof operations, at: string) => {
  const operationKey = `payout:${payoutOf(name)}:${part}`;
  const operation = {
    operationKey,
    providerName: "stripe",
    operationKind: operations[part],
    accountId: sellerOf(name),
    payoutId: payoutOf(name),
    idempotencyKey: "settlement:" + operationKey,
  };
  const own = { payoutId: payoutOf(name), accountId: sellerOf(name), amount: net(name) };
  const request =
    part === "transfer-reversal"
      ? { ...own, providerTransferReference: "tr_" + name, idempotencyKey: operation.idempotencyKey }
      : { ...own, providerReference: "acct_" + name, currencyCode: "usd" };
  await recordSettlementProviderOperationPending(db, { ...operation, request, createdAt: at });
  return operation;
};
/** And what it writes once Stripe has done it. */
const did = async (side: Runtime, name: string, part: keyof typeof operations, reference: string, at: string) => {
  const operation = await begin(side, name, part, at);
  await recordSettlementProviderOperationSucceeded(side.db, {
    operationKey: operation.operationKey,
    providerObjectReference: reference,
    completedAt: at,
  });
  await recordSettlementProviderIdempotencyKey(side.db, {
    ...operation,
    providerObjectReference: reference,
    createdAt: at,
  });
};
/** Or once it has not. */
const tried = async (side: Runtime, name: string, part: keyof typeof operations, at: string) => {
  const { operationKey } = await begin(side, name, part, at);
  await recordSettlementProviderOperationFailed(side.db, {
    operationKey,
    errorMessage: "Stripe could not be reached.",
    completedAt: at,
  });
};
const moved = (side: Runtime, name: string, at: string) =>
  did(side, name, "transfer", side.stripe.makes.transfer(name).id, at);
const paidOut = (side: Runtime, name: string, at: string) =>
  did(side, name, "payout", side.stripe.makes.payout(name).id, at);

/** Someone else took a payout, until then. */
const claims = ({ db }: Runtime, name: string, kind: string, until: string, attempts = 1) =>
  db.query(
    `INSERT INTO settlement_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
      SELECT $1, $2, 'another-worker', until, $4::int, least(until, now()) FROM (SELECT now() + $3::text::interval AS until) AS taken`,
    [kind, payoutOf(name), until, attempts],
  );

type Word = (side: Runtime, name: string, at: string) => unknown;
const stands =
  (status: string, failure_code: string | null = null, failure_message: string | null = null): Word =>
  ({ stripe }, name) =>
    Object.assign(stripe.payout(name), { status, failure_code, failure_message });
const transferred: Word = async (side, name, at) => {
  await moved(side, name, at);
  await tell(side, name, {
    type: "RecordPayoutProviderReferences",
    providerTransferReference: "tr_" + name,
    recordedAt: at,
  });
};
/** Its transfer is in the seller's account, and it is on its way from there. */
const goesOut: Word = async (side, name, at) => {
  await paidOut(side, name, at);
  const references = {
    providerTransferReference: "tr_" + name,
    providerPayoutReference: "po_" + name,
    providerStatus: "pending",
  };
  await tell(side, name, { type: "RecordPayoutProviderReferences", ...references, recordedAt: at });
  await tell(side, name, { type: "MarkPayoutInTransit", ...references, sentAt: at });
};
/** It failed, and nobody counts it any more. */
const failed =
  (cause?: PayoutFailureCause): Word =>
  async (side, name, at) => {
    await inMonth(side, name, at, [["request-released", { payoutId: payoutOf(name), failedAt: at }]]);
    await fail(side, name, at, cause);
  };
/** What a payout has been through, each step a word. First what Chase Sets has of it, last what Stripe has. */
const words: Readonly<Record<string, Word>> = {
  requested: request,
  /** Just now. */
  fresh: request,
  /** From before payouts had fees. */
  old: async (side, name, at) => {
    await open(side, name, at);
    const asked = {
      payoutId: payoutOf(name),
      accountId: sellerOf(name),
      amount: net(name),
      currencyCode: "usd",
      destinationReference: null,
      note: null,
      requestedAt: at,
    };
    await append(side, "settlement.payout-" + payoutOf(name), [["settlement.payout.requested", asked]]);
    await debit(side, name, at);
  },
  /** From before months were counted, with one that completed, one that failed, and one of the month before. */
  uncounted: async (side, name, at) => {
    await open(side, name, at, false);
    await ask(side, name, at);
    for (const [other, asked, ends] of [
      [".2", at, complete],
      [".3", at, fail],
      [".4", "2026-10-31T23:59:59.999Z", complete],
    ] as const) {
      await ask(side, name + other, asked);
      await ends(side, name + other, at);
    }
  },
  held: async (side, name, at) => {
    await debit(side, name, at);
    await post(side, name, at, "led_payout_fee_" + payoutOf(name), "fee", "-5.00", { payoutId: payoutOf(name) });
  },
  "net-only": (side, name, at) => debit(side, name, at),
  /** Under a name of its own, as debits once were. */
  "old-debit": (side, name, at) => debit(side, name, at, "led_" + name),
  "in-debt": (side, name, at) =>
    post(side, name, at, "led_debt_" + name, "adjustment", "-950.00", { allowNegativeBalance: true }),
  /** The wallet was credited as much as one ever can be. */
  full: (side, name, at) => post(side, name, at, "led_full_" + name, "adjustment", "+9999998999.99"),
  /** A later release wrote something to the wallet that this one does not know. */
  unknown: (side, name, at) =>
    append(side, "settlement.wallet-" + sellerOf(name), [
      ["settlement.wallet.from-a-later-release", { accountId: sellerOf(name), recordedAt: at }],
    ]),
  /** The seller lost a card dispute on money they had added, and the wallet has not paid for it yet. */
  disputed: (side, name) => {
    const now = new Date().toISOString();
    const own = { accountId: sellerOf(name), fundingId: "wfp_" + name, currencyCode: "usd" };
    const added = { ledgerEntryId: "led_wallet_funding_wfp_" + name, requestedAmount: "5.00", feeAmount: "0.50" };
    const lost = { disputeId: "dp_" + name, disputeAmount: "8.00", disputeFeeAmount: "15.00" };
    return append(side, "settlement.wallet-" + sellerOf(name), [
      ["settlement.wallet.prepaid-funded.v1", { ...own, ...added, grossAmount: "5.50", capturedAt: now }],
      ["settlement.wallet.prepaid-dispute-lost-recorded.v1", { ...own, ...lost, recordedAt: now }],
    ]);
  },
  "net-back": credit,
  refunded: async (side, name, at) => {
    await credit(side, name, at);
    const payoutId = payoutOf(name);
    await post(side, name, at, "led_payout_fee_reversal_" + payoutId, "fee", "+5.00", { payoutId });
  },
  /** Done and written down, but not yet on the payout itself. */
  "transfer-kept": moved,
  "payout-kept": paidOut,
  transferred,
  sent: async (side, name, at) => {
    await transferred(side, name, at);
    await goesOut(side, name, at);
  },
  /** Another of Stripe's payouts is the one on record now. */
  replaced: (side, name, at) =>
    tell(side, name, {
      type: "RecordPayoutProviderReferences",
      providerPayoutReference: side.stripe.makes.payout(name).id,
      recordedAt: at,
    }),
  /** By an operator, who names nothing of Stripe's. */
  marked: (side, name, at) => tell(side, name, { type: "MarkPayoutInTransit", sentAt: at }),
  completed: complete,
  /** Paid just now, so its bank may still return it. */
  "completed-now": (side, name) => complete(side, name, new Date().toISOString()),
  failed: failed(),
  /** Stripe would not make its transfer or its payout, and whoever recorded that got no further. */
  "transfer-refused": failed("transfer-refused"),
  "payout-refused": failed("payout-refused"),
  returned: (side, name, at) => {
    const back = side.stripe.makes.return(side.stripe.transfer(name));
    return did(side, name, "transfer-reversal", back.id, at);
  },
  "transfer-tried": (side, name, at) => tried(side, name, "transfer", at),
  /** So lately that Stripe may still get it. */
  "transfer-tried-now": (side, name) => tried(side, name, "transfer", new Date().toISOString()),
  "payout-tried": (side, name, at) => tried(side, name, "payout", at),
  /** Its transfer went to another of the seller's accounts than its payout. */
  split: ({ db }, name) =>
    db.query(
      `UPDATE settlement_provider_operations SET request_json=request_json || '{"providerReference":"acct_someone"}'
        WHERE payout_id=$1 AND operation_kind=$2`,
      [payoutOf(name), operations.transfer],
    ),
  /** What was asked of Stripe was for another amount than the payout. */
  "asked-otherwise": ({ db }, name) =>
    db.query(
      `UPDATE settlement_provider_operations SET request_json=request_json || '{"amount":"94.00"}'
        WHERE payout_id=$1 AND operation_kind<>'payout-review-required'`,
      [payoutOf(name)],
    ),
  /** Its transfer was asked for without saying on which account. */
  "transfer-unrecorded": ({ db }, name) =>
    db.query(
      "UPDATE settlement_provider_operations SET request_json=request_json-'providerReference' WHERE payout_id=$1 AND operation_kind=$2",
      [payoutOf(name), operations.transfer],
    ),
  /** What was asked of Stripe did not say on which account. */
  unrecorded: ({ db }, name) =>
    db.query(
      "UPDATE settlement_provider_operations SET request_json=request_json-'providerReference' WHERE payout_id=$1",
      [payoutOf(name)],
    ),
  /** A person was asked why it was not sent, and that was answered. */
  answered: ({ db }, name, at) =>
    db.query(
      `INSERT INTO settlement_provider_operations (operation_key,provider_name,operation_kind,account_id,payout_id,
          idempotency_key,request_json,status,provider_object_reference,created_at,updated_at,completed_at)
        SELECT key,'stripe','payout-review-required',$1,$2::text,key,jsonb_build_object('reason',$3::text),'succeeded',
          'po_earlier',$4::timestamptz,$4::timestamptz,$4::timestamptz
        FROM (SELECT 'payout:'||$2::text||':review:'||left(encode(sha256(convert_to($3::text,'UTF8')),'hex'),16) AS key) AS asked`,
      [sellerOf(name), payoutOf(name), "A payout has not been sent after repeated attempts.", at],
    ),
  unconnected: (side, name, at) => connect(side, name, at, null),
  connected: (side, name, at) => connect(side, name, at, "acct_" + name),
  /** The seller connected another account since. */
  reconnected: (side, name, at) => connect(side, name, at, "acct_someone"),
  /** By another worker, for an hour. */
  taken: ({ db }, name) =>
    db.query(
      `INSERT INTO settlement_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
        VALUES ('payout-reconciliation', $1, 'another-worker', now() + interval '1 hour', 1, now())`,
      [payoutOf(name)],
    ),
  /** Someone else may be sending it, for another hour. */
  sending: (side, name) => claims(side, name, "payout-provider-attempt", "+1 hour"),
  /** Whoever was sending it is gone. */
  "sending-before": (side, name) => claims(side, name, "payout-provider-attempt", "-1 minute"),
  /** A pass got to it then. */
  "reached-yesterday": (side, name) => claims(side, name, "payout-reconciliation", "-25 hours"),
  "reached-today": (side, name) => claims(side, name, "payout-reconciliation", "-23 hours"),
  /** One of the incumbent's took it then, and ended before its turn. */
  "taken-in-vain": (side, name) => claims(side, name, "payout-reconciliation", "-1 minute", 0),
  paid: stands("paid"),
  pending: stands("pending"),
  "on-its-way": stands("in_transit"),
  canceled: stands("canceled"),
  gone: stands("gone"),
  bounced: stands("failed", "account_closed", "The bank account has been closed."),
  "bounced-unsaid": stands("failed", "could_not_process"),
};

/** Stripe tells of the end of a payout itself, signed as it does. */
const webhook = ({ services, stripe }: Runtime, name: string) => {
  const object = stripe.payout(name);
  const rawBody = JSON.stringify({
    id: "evt_" + name,
    type: object.status === "paid" ? "payout.paid" : "payout.failed",
    created: Date.UTC(2026, 10, 20) / 1000,
    data: { object },
  });
  const now = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", webhookSecret).update(`${now}.${rawBody}`).digest("hex");
  return services.payouts.processMoneyMovementWebhook(
    { rawBody, signatureHeader: `t=${now},v1=${signature}` },
    context,
  );
};

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const position = async (db: PgQueryable) =>
  String((await all(db, "SELECT coalesce(max(global_position), 0) AS at FROM event_store_events"))[0]!.at);

const kinds: Readonly<Record<string, string>> = {
  "settlement.payout.provider-references-recorded": "referenced",
  "settlement.payout.in-transit-recorded": "in-transit",
  "settlement.payout.completed": "completed",
  "settlement.payout.failed": "failed",
  "settlement.payout.monthly-baseline-recorded": "month",
  "settlement.payout.monthly-request-released": "released",
  "settlement.wallet.negative-balance-recovered": "recovered",
  "settlement.wallet.opened": "opened",
  "settlement.wallet.prepaid-funded.v1": "funded",
  "settlement.wallet.prepaid-clawed-back.v1": "clawed-back",
  "settlement.wallet.from-a-later-release": "unknown",
};
/** When each of these was written says nothing about the others. */
const alone = new Set(["referenced", "in-transit", "completed"]);
/**
 * The facts since a position, each under its payout, with `*` when the job did not write it. A time the job wrote has
 * to be new, and becomes the number of times it wrote before, so that what it wrote as one moment has to stay one.
 */
async function factsSince(db: PgQueryable, since: string, began: number) {
  const rows = await all(
    db,
    `SELECT stream_id,stream_version::int,event_type,payload,metadata,tenant_id,performed_by_user_id,for_account_id,
        stream_context_name,stream_category,concat(trace_id,span_id,parent_span_id,trace_state) AS traces,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS at_once,
        recorded_at>=to_timestamp($2::float8/1000) AS recent
        FROM event_store_events WHERE global_position>$1 ORDER BY global_position`,
    [since, began],
  );
  const moments = new Map<string, unknown[]>();
  return rows.map(({ payload, ...row }) => {
    const name = named(String(row.stream_id));
    const own = row.tenant_id === "tnt_identity";
    const data = payload as Record<string, unknown>;
    const kind = kinds[String(row.event_type)] ?? `${String(data.direction ?? row.event_type)}ed`;
    const wrote = moments.get(name) ?? [];
    moments.set(name, wrote);
    const timeless = Object.entries(data).map(([field, value]) => {
      if (!own || !field.endsWith("At")) return [field, value];
      expect(value, name).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
      expect(Date.parse(String(value)), name).toBeGreaterThanOrEqual(began);
      if (alone.has(kind)) return [field, "now"];
      if (!wrote.includes(value)) wrote.push(value);
      return [field, wrote.indexOf(value)];
    });
    return { name, kind: kind + (own ? "" : "*"), data: Object.fromEntries(timeless) as unknown, row };
  });
}

/** What the incumbent says went wrong, in the native job's words where those are its own. */
const said = (message: unknown) => {
  if (message === "fetch failed") return "Stripe could not be reached.";
  return String(message).startsWith("Stripe did not return") ? "Stripe's answer could not be read." : message;
};
// The row count of every table: a job that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
/** A stored job, unit or snapshot without its times, and with the native lane's words where those are its own. */
const undated = (of: unknown): unknown => {
  if (Array.isArray(of)) return of.map(undated);
  if (typeof of !== "object" || of === null || of instanceof Date) return of;
  return Object.fromEntries(
    Object.entries(of).map(([field, value]) => {
      if (/(?:_at|_until|At|Until)$/u.test(field)) return [field, value && "then"];
      if (field === "message" || field === "error_message" || field === "errorMessage")
        return [field, value && said(value)];
      return [field, undated(value)];
    }),
  );
};
/** The checks that were asked for: each job, its units, and what its readers were told. */
async function requests(db: PgQueryable) {
  const of = async (table: string, order: string) =>
    (await all(db, `SELECT to_jsonb(t) AS row FROM settlement_payout_reconciliation_${table} t ORDER BY ${order}`)).map(
      ({ row }) => undated(row) as Record<string, unknown>,
    );
  return {
    jobs: await of("jobs", "job_id"),
    units: await of("work_units", "job_id,unit_id"),
    events: await of("job_events", "job_id,sequence"),
  };
}

/** Everything a pass can leave behind but its facts, which are compared as they come, and who it says it was. */
async function kept({ db, control, stripe }: Runtime, began: number) {
  const since = new Date(began).toISOString();
  const when = (...columns: string[]) =>
    columns.map((at) => `CASE WHEN ${at}>=$1 THEN 'now' ELSE ${at}::text END AS ${at}`).join(",");
  const runs = await all(
    db,
    `SELECT kind,checked_count,reconciled_count,ignored_count,skipped_count,error_count,status,summary,
        regexp_replace(reconciliation_run_id,'^rec_[0-9A-HJKMNP-TV-Z]{26}$','minted') AS run,started_at>=$1 AND started_at<=completed_at AS ordered,
        date_trunc('milliseconds',started_at)=started_at AND date_trunc('milliseconds',completed_at)=completed_at AS whole
        FROM settlement_reconciliation_runs ORDER BY completed_at,reconciliation_run_id`,
    [since],
  );
  type Failure = { payoutId: string; message: unknown };
  return {
    heads: await all(db, "SELECT stream_id,current_version::int FROM event_store_streams ORDER BY 1"),
    operations: (
      await all(
        db,
        `SELECT operation_key,provider_name,operation_kind,account_id,payout_id,idempotency_key,request_json,status,
          provider_object_reference,error_message,${when("created_at", "updated_at", "completed_at")}
          FROM settlement_provider_operations ORDER BY 1`,
        [since],
      )
    ).map((one) => ({ ...one, error_message: said(one.error_message ?? "") })),
    keys: await all(
      db,
      `SELECT operation_key,provider_name,operation_kind,account_id,payout_id,provider_object_reference,idempotency_key,
        ${when("created_at")} FROM settlement_provider_idempotency_keys ORDER BY 1`,
      [since],
    ),
    // The two may check payouts in a different order.
    runs: runs.map(({ summary, ...run }) => {
      const { errors, ...rest } = summary as { errors: Failure[] };
      const failures = errors.map((one) => ({ ...one, message: said(one.message) }));
      return { ...run, ...rest, errors: failures.sort((a, b) => a.payoutId.localeCompare(b.payoutId)) };
    }),
    claims: await all(
      db,
      `SELECT work_kind,entity_id,attempts,(claim_expires_at-updated_at)::text AS lasts,
        updated_at>=$1 AS recent FROM settlement_work_claims ORDER BY 2,1`,
      [since],
    ),
    counts: await counts(db),
    schedules: await all(
      control,
      `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners WHERE runner_name=$1`,
      [job],
    ),
    requests: await requests(db),
    world: stripe.world(),
  };
}

/** What a pass did for each payout it checked, or that it asked or wrote about: `asked > wrote : code`. */
async function look({ db, stripe }: Runtime, since: string, began: number) {
  const asked = stripe.took();
  const facts = await factsSince(db, since, began);
  // Its own claims, which last two minutes from when it made or renewed them.
  const claimed = await all(
    db,
    `SELECT entity_id FROM settlement_work_claims
        WHERE work_kind='payout-reconciliation' AND claim_expires_at=updated_at+interval '2 minutes' ORDER BY 1`,
  );
  return {
    asked,
    facts,
    claimed: claimed.map(({ entity_id }) => named(String(entity_id))),
    lines: (codes: ReadonlyMap<string, string> = new Map()) => {
      const of = [...claimed.map(({ entity_id }) => named(String(entity_id))), ...codes.keys()];
      const met = new Set([...of, ...[...asked, ...facts].map(({ name }) => name)]);
      const line = (name: string) => {
        const own = <T extends { name: string }>(some: readonly T[]) => some.filter((one) => one.name === name);
        const code = codes.get(name);
        const said = [
          ...own(asked).map(({ verb, replayed }) => verb + (replayed ? "=" : "")),
          ...own(facts).map(({ kind }, i) => (i ? "" : "> ") + kind),
          ...(code ? [": " + code] : []),
        ];
        return said.join(" ") || "-";
      };
      return Object.fromEntries([...met].map((name) => [name, line(name)]));
    },
    /** Every request about each payout, as it was sent. */
    requests: Object.fromEntries(
      [...new Set(asked.map(({ name }) => name))]
        .sort()
        .map((name) => [name, asked.filter((one) => one.name === name).map(({ request }) => request)]),
    ),
  };
}

/** The projections that keep the pages this job reads. */
const paging = ["settlement-payout-projection", "settlement-wallet-projection"];
/** What a receipt counts, the code it has for each payout it names, and what those that a person was asked about are worth. */
const read = (receipt: string) => {
  const [pass = "", worth] = receipt.split(" underReviewAmount:");
  const [ran, ...failed] = pass.split(/ (?=pyo_)/u);
  const codes = failed.map((one) => {
    const [id = "", code = ""] = one.split(":");
    return [named(id), code] as const;
  });
  return { ran, codes: new Map(codes), worth };
};
/** A receipt when there was nothing to check and nobody was asked about anything. */
const idle = "ran 0 0 0 underReviewAmount:0.00";
/** What the payouts are worth that a person is still asked about, each counted once. All of it was in the last week. */
const underReview = async ({ db }: Runtime) => {
  const [sum] = await all(
    db,
    `SELECT coalesce(sum(net_amount),0.00)::text AS worth FROM settlement_payout_pages WHERE payout_id IN
      (SELECT payout_id FROM settlement_provider_operations WHERE operation_kind='payout-review-required' AND status='pending')`,
  );
  return String(sum!.worth);
};
/** Stripe's last word on a transfer or a payout: the seller has to change their account first. */
const refuses = (code: string): Turn => ({
  status: 400,
  says: { error: { type: "invalid_request_error", code, message: " This bank account cannot be paid. " } },
});

const config = configuration();
it.skipIf(!config)(
  "settles payouts with Stripe natively as the incumbent does, and never sends one twice",
  async () => {
    if (!config) throw new Error("missing payout reconciliation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const stripes = [await startStripe(), await startStripe()] as const;
    const prepaid = (on: boolean) => vi.stubEnv("SETTLEMENT_PREPAID_BALANCE_ENABLED", String(on));
    prepaid(false);
    try {
      const databases = await setup(pools.admin, config.marker, config.major);
      const native = runtime(databases.native, databases.control, stripes[0]);
      const inc = runtime(databases.inc, databases.otherControl, stripes[1]);
      let sides = [native, inc];
      const began = Date.now();

      const projected = new Map<Runtime, string>();
      /** Brings the pages up to what happened. */
      const project = async () => {
        for (const side of sides) {
          const facts = await all(
            side.db,
            `SELECT event_type,payload AS data,stream_version::int AS "streamVersion",global_position::text AS at
              FROM event_store_events WHERE global_position>$1 ORDER BY global_position`,
            [projected.get(side) ?? "0"],
          );
          const projectors = side.services.projectors.filter(({ projectionName }) => paging.includes(projectionName));
          expect(projectors).toHaveLength(paging.length);
          for (const fact of facts)
            for (const { handlers } of projectors) await handlers[String(fact.event_type)]?.(fact as never);
          if (facts.length) projected.set(side, String(facts.at(-1)!.at));
        }
      };
      let minutes = 0;
      const later = () => new Date(Date.UTC(2026, 10, 10) + 60_000 * minutes++).toISOString();
      /**
       * Puts payouts through their words on both sides, each a minute after the last. What follows a bar happens once
       * the pages are up to date, so that they say less than the facts. When each was requested.
       */
      const have = async (payouts: Readonly<Record<string, string>>) => {
        const through = Object.entries(payouts).map(([name, said]) => {
          const at = said.startsWith("fresh") ? new Date().toISOString() : later();
          return { name, at, parts: said.split(" | ").map((part) => part.split(" ")) };
        });
        for (const part of [0, 1]) {
          for (const { name, at, parts } of through)
            for (const word of parts[part] ?? []) for (const side of sides) await words[word]!(side, name, at);
          if (part === 0) await project();
        }
        return Object.fromEntries(through.map(({ name, at }) => [name, at]));
      };
      /** The pages catch up and claims run out, and after a long while nothing about a payout is new any more. */
      const rest = async (long = true) => {
        await project();
        for (const { db } of sides) {
          if (long)
            await db.query(
              "UPDATE settlement_payout_pages SET updated_at=now()-interval '1 hour' WHERE status='requested'",
            );
          await db.query("UPDATE settlement_work_claims SET claim_expires_at=updated_at");
        }
      };
      /** Leaves nothing to check. */
      const clear = async () => {
        await rest();
        for (const { db } of sides) await db.query("DELETE FROM settlement_payout_pages");
      };

      await withProbe(config, databases.passwords, native.stripe, async (probe) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(native.stripe.took()).toEqual([]);
        const comeDue = ({ control }: Runtime) =>
          control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        /** One job's pass over what is due by now, and what came of it. */
        const passes = async (side: Runtime, turns: Turns, run: () => Promise<string>) => {
          const since = await position(side.db);
          await comeDue(side);
          side.stripe.says(turns);
          const receipt = await run();
          return { receipt, ...(await look(side, since, began)) };
        };
        /**
         * A pass of each job over the same payouts: how many were checked, reconciled, ignored and in error, and what
         * was done for each. Both must ask and leave the same. Only the native one has codes for what it left.
         */
        const both = async (
          tag: string,
          counts: string,
          expected: Readonly<Record<string, string>>,
          turns: (side: Runtime) => Turns = () => ({}),
          /** How many of those reconciled are named as well. */
          alsoNamed = 0,
        ) => {
          const its = await passes(native, turns(native), () => probe());
          const theirs = await passes(inc, turns(inc), () => incumbent(inc));
          console.info(`${tag}: ${its.receipt} | ${theirs.receipt}`);
          const { ran, codes, worth } = read(its.receipt);
          const [checked = 0, reconciled = 0] = counts.split(" ").map(Number);
          // The worker reads no receipt that counts a payout as run and names it too.
          expect.soft(ran, tag).toBe(`ran ${checked} ${checked - codes.size} ${reconciled - alsoNamed}`);
          expect.soft(worth, tag).toBe(await underReview(native));
          expect.soft(theirs.receipt, tag).toBe(counts);
          expect.soft(its.lines(codes), tag).toEqual(expected);
          const uncoded = Object.entries(expected).map(([name, line]) => [name, line.replace(/ ?: .*$/u, "") || "-"]);
          expect.soft(theirs.lines(), tag).toEqual(Object.fromEntries(uncoded));
          expect.soft(its.claimed, tag).toEqual(theirs.claimed);
          // The two may check payouts in a different order.
          const byPayout = ({ facts }: typeof its) => [...facts].sort((a, b) => a.name.localeCompare(b.name));
          expect.soft(byPayout(its), tag).toEqual(byPayout(theirs));
          expect.soft(its.requests, tag).toEqual(theirs.requests);
          expect.soft(await kept(native, began), tag).toEqual(await kept(inc, began));
          return its;
        };

        // One worker runs the job at a time, at most once in its interval.
        expect(await leased(native.control, "job:" + job, "another-worker", () => probe())).toBe("contended");
        expect([await probe(), await incumbent(inc)]).toEqual([idle, "0 0 0 0"]);
        expect([await probe(), await incumbent(inc)]).toEqual(["not due", "not due"]);
        expect(await probe({ interval: 60_000 })).toBe("not due");
        expect(await kept(native, began)).toEqual(await kept(inc, began));
        for (const { stripe } of sides) expect(stripe.took()).toEqual([]);
        console.info("a: schedule");

        // Payouts on their way to a bank: paid, still going, failed, canceled, or nothing Stripe will say.
        const unnamed = "01KBV5E2ZQ4M8N7P6R5S4T3V2W";
        const back = "payout transfer return! > released failed credited credited";
        await have({
          paid: "requested held sent paid",
          old: "old sent paid",
          pending: "requested held sent",
          transit: "requested held sent on-its-way",
          "late-done": "requested held sent paid | completed",
          failed: "requested held sent bounced",
          [unnamed]: "requested held sent canceled",
          "late-back": "requested held sent bounced | completed",
          "not-back": "requested held sent bounced",
          missing: "requested held sent gone",
          down: "requested held sent paid",
          cut: "requested held sent paid",
          odd: "requested held sent paid",
          unconnected: "requested held sent paid unconnected",
          "paid-anyway": "requested held sent failed paid",
          // Another of Stripe's payouts was put on record since the page was written.
          "other-paid": "requested held sent paid | replaced",
          "other-failed": "requested held sent bounced | replaced",
          taken: "requested held sent paid taken",
        });
        const sent = await both(
          "b1",
          "17 7 6 4",
          {
            paid: "payout > completed",
            old: "payout > completed",
            pending: "payout",
            transit: "payout",
            "late-done": "payout",
            failed: back,
            [unnamed]: back,
            "late-back": back,
            "not-back": "payout transfer return! > released failed : transfer-not-returned",
            // It was requested long enough ago for a person to look at it.
            missing: "payout : payout-not-found",
            down: "payout : stripe-refused-500",
            cut: "payout : stripe-unreachable",
            odd: "payout : stripe-unreadable",
            // It was sent from the account that the seller had then.
            unconnected: "payout > completed",
            "paid-anyway": "payout : paid-after-failure",
            "other-paid": "payout : another-payout",
            "other-failed": "payout : another-payout",
          },
          () => ({
            "not-back return!": { status: 400 },
            "down payout": { status: 500 },
            "cut payout": { cut: "before" },
            "odd payout": { says: {} },
          }),
          1,
        );
        // The worker logs eight names at most, so those that a person is asked about lead, each as it was checked.
        const receipt = read(sent.receipt);
        expect
          .soft([...receipt.codes.keys()])
          .toEqual(["paid-anyway", "not-back", "missing", "other-paid", "down", "cut", "odd", "other-failed"]);
        expect.soft(receipt.worth).toBe("380.00");
        const signed = {
          authorization: "Basic " + Buffer.from(stripeKey + ":").toString("base64"),
          version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}\.[a-z]+$/u),
        };
        const asks = { ...signed, body: "", key: "", type: "" };
        const does = { ...signed, type: "application/x-www-form-urlencoded" };
        expect.soft(sent.requests.failed).toEqual([
          { ...asks, about: "GET /v1/payouts/po_failed", account: "acct_failed" },
          { ...asks, about: "GET /v1/transfers/tr_failed", account: "" },
          {
            ...does,
            about: "POST /v1/transfers/tr_failed/reversals",
            account: "",
            key: "settlement:payout:pyo_failed:transfer-reversal",
            body: "amount=9500&metadata%5Bpayout_id%5D=pyo_failed&metadata%5Baccount_id%5D=acc_failed",
          },
        ]);
        await have({
          pending: "paid",
          transit: "bounced-unsaid",
          missing: "pending",
          "paid-anyway": "bounced",
        });
        await rest();
        await both("b2", "11 8 3 0", {
          pending: "payout > completed",
          transit: back,
          "not-back": "payout transfer return! > credited credited",
          missing: "payout",
          down: "payout > completed",
          cut: "payout > completed",
          odd: "payout > completed",
          "paid-anyway": "payout transfer return! > credited credited",
          "other-paid": "payout",
          "other-failed": "payout",
          taken: "payout > completed",
        });
        await clear();

        // Stripe is asked on the account that a payout was sent from. When it will not tell, a person is asked once the
        // payout is an hour old, but not about one that was paid. A bank can return those for ten days.
        await have({
          "moved-on": "requested held sent paid reconnected",
          "from-two": "requested held sent paid split",
          refused: "requested held sent",
          "missing-unnamed": "requested held sent gone unrecorded",
          "refused-unnamed": "requested held sent unrecorded",
          "nowhere-out": "requested held sent paid unrecorded unconnected",
          "sent-again": "requested held sent bounced sending",
          "failed-since": "requested held sent paid | failed",
          "from-the-bank": "requested held sent completed-now bounced",
          "still-paid": "requested held sent completed-now paid",
          "paid-gone": "requested held sent completed-now gone",
          "paid-yesterday": "requested held sent completed-now paid reached-yesterday",
          "paid-today": "requested held sent completed-now paid reached-today",
          "paid-long-ago": "requested held sent completed paid",
          "missing-now": "fresh held sent gone",
          "refused-now": "fresh held sent",
          "nowhere-now": "fresh held sent paid unrecorded unconnected",
        });
        await both(
          "b3",
          "15 4 8 3",
          {
            "moved-on": "payout > completed",
            "from-two": "payout > completed : accounts-differ",
            refused: "payout : payout-not-told",
            "missing-unnamed": "payout : payout-not-found",
            "refused-unnamed": "payout : payout-not-told",
            "nowhere-out": ": account-missing",
            // Someone else may be sending it, so its money waits.
            "sent-again": "payout > released failed",
            "failed-since": "payout : paid-after-failure",
            "from-the-bank": back,
            "still-paid": "payout",
            "paid-gone": "payout",
            "paid-yesterday": "payout",
            "missing-now": "payout : stripe-refused-404",
            "refused-now": "payout : stripe-refused-403",
            "nowhere-now": ": account-missing",
          },
          () => ({
            "refused payout": { status: 403 },
            "refused-unnamed payout": { status: 401 },
            "refused-now payout": { status: 403 },
          }),
          1,
        );
        await have({
          refused: "paid",
          "missing-unnamed": "pending",
          "refused-unnamed": "paid",
          "nowhere-out": "connected",
          "missing-now": "pending",
          "refused-now": "paid",
          "nowhere-now": "connected",
        });
        await rest();
        await both("b4", "9 6 3 0", {
          refused: "payout > completed",
          "missing-unnamed": "payout",
          "refused-unnamed": "payout > completed",
          "nowhere-out": "payout > completed",
          "sent-again": "payout transfer return! > credited credited",
          "failed-since": "payout",
          "missing-now": "payout",
          "refused-now": "payout > completed",
          "nowhere-now": "payout > completed",
        });
        await clear();
        console.info("b: payouts that were sent");

        // Where Stripe or the payout's own records say something else than the payout, a person has to look. Nothing is
        // sent and no money is given back. That Stripe paid what was asked for is still recorded.
        await have({
          "other-amount-paid": "requested held sent paid",
          "other-amount-failed": "requested held sent bounced",
          "other-currency": "requested held sent paid",
          "of-another": "requested held sent canceled",
          "still-on-its-way": "requested held sent on-its-way",
          "asked-then-paid": "requested held sent paid asked-otherwise",
          "asked-then-failed": "requested held sent bounced asked-otherwise",
          "two-then-failed": "requested held sent bounced split",
          "asked-before": "requested held transfer-tried asked-otherwise",
          "asked-and-failed": "requested held transfer-tried asked-otherwise | failed",
          "two-before": "requested held transfer-tried payout-tried split",
          "bound-elsewhere": "requested held transfer-tried payout-tried transfer-unrecorded reconnected",
        });
        for (const { stripe } of sides) {
          for (const name of ["other-amount-paid", "other-amount-failed", "still-on-its-way"])
            stripe.payout(name).amount = 9_400;
          stripe.payout("other-currency").currency = "cad";
          stripe.payout("of-another").metadata = { payout_id: "pyo_someone" };
        }
        await both(
          "b5",
          "12 1 11 0",
          {
            "other-amount-paid": "payout : payout-mismatch",
            "other-amount-failed": "payout : payout-mismatch",
            "other-currency": "payout : payout-mismatch",
            "of-another": "payout : payout-mismatch",
            "still-on-its-way": "payout",
            "asked-then-paid": "payout > completed : request-differs",
            "asked-then-failed": "payout : request-differs",
            "two-then-failed": "payout : accounts-differ",
            "asked-before": ": request-differs",
            "asked-and-failed": ": request-differs",
            "two-before": ": accounts-differ",
            "bound-elsewhere": ": accounts-differ",
          },
          undefined,
          1,
        );
        await clear();
        console.info("b: records that differ");

        // Payouts that were never sent, or only half way, and those that must not be.
        const sends = "transfer! manual! payout!";
        const leaves = sends + " > referenced referenced in-transit";
        const newAt = await have({
          new: "requested held",
          instant: "requested held",
          "no-transfer": "requested held",
          "no-payout": "requested held",
          "no-setting": "requested held",
          "kept-transfer": "requested held transfer-kept",
          "kept-both": "requested held transfer-kept payout-kept",
          unpaid: "requested",
          refunded: "requested held refunded",
          "unpaid-out": "requested transferred",
          "late-sent": "requested held | sent",
          "late-paid": "requested held | sent paid completed",
          "late-failed": "requested held | failed",
          "operator-sent": "requested held marked",
          uncounted: "uncounted",
          nowhere: "requested held unconnected",
          // The seller connected another account since.
          "other-account": "requested held transfer-tried reconnected",
          "paid-from-another": "requested held transferred reconnected",
          "two-accounts": "requested held transfer-kept payout-tried split",
          sending: "requested held sending",
          "sent-before": "requested held sending-before",
          "asked-again": "requested held answered",
          fresh: "fresh held",
        });
        const unsent = await both(
          "c1",
          "22 10 12 0",
          {
            new: leaves,
            instant: sends + " > referenced referenced completed",
            // They were requested long enough ago for a person to look at them.
            "no-transfer": "transfer! : not-sent",
            "no-payout": sends + " > referenced : not-sent",
            "no-setting": "transfer! manual! > referenced : not-sent",
            "kept-transfer": "manual! payout! > referenced referenced in-transit",
            "kept-both": "> referenced referenced",
            unpaid: "> released failed",
            refunded: "> released failed",
            "unpaid-out": ": transfer-on-record",
            "late-sent": "-",
            "late-paid": "-",
            "late-failed": "> credited credited",
            "operator-sent": sends + " > referenced referenced",
            uncounted: "> month released failed",
            nowhere: ": account-missing",
            "other-account": "transfers? " + leaves,
            "paid-from-another": "manual! payout! > referenced in-transit",
            "two-accounts": "> referenced : accounts-differ",
            sending: "-",
            "sent-before": leaves,
            "asked-again": "transfer! : not-sent",
          },
          () => ({
            "instant payout!": { born: "paid" },
            "no-transfer transfer!": { status: 400 },
            "no-payout payout!": { status: 400 },
            "no-setting manual!": { status: 403 },
            "asked-again transfer!": { status: 400 },
          }),
        );
        const strategy = "metadata%5Bfunds_strategy%5D=platform-held-on-demand-payout";
        const names = "metadata%5Bpayout_id%5D=pyo_new&metadata%5Baccount_id%5D=acc_new";
        expect.soft(unsent.requests.new).toEqual([
          {
            ...does,
            about: "POST /v1/transfers",
            account: "",
            key: "settlement:payout:pyo_new:transfer",
            body: `amount=9500&currency=usd&destination=acct_new&transfer_group=payout%3Apyo_new&${strategy}&${names}&metadata%5Bsource_balance%5D=platform`,
          },
          {
            ...does,
            about: "POST /v1/balance_settings",
            account: "acct_new",
            key: "settlement:payout:pyo_new:payout:manual-payouts",
            body: "payments%5Bpayouts%5D%5Bschedule%5D%5Binterval%5D=manual",
          },
          {
            ...does,
            about: "POST /v1/payouts",
            account: "acct_new",
            key: "settlement:payout:pyo_new:payout",
            body: `amount=9500&currency=usd&${strategy}&metadata%5Btransfer_group%5D=payout%3Apyo_new&${names}`,
          },
        ]);
        await have({ new: "paid", "kept-both": "paid", nowhere: "connected" });
        await rest();
        const again = await both("c2", "17 9 8 0", {
          new: "payout > completed",
          "kept-both": "payout > completed",
          "no-transfer": "transfers? " + leaves,
          nowhere: leaves,
          fresh: leaves,
          "no-payout": "payouts? manual!= payout! > referenced in-transit",
          "no-setting": "payouts? manual! payout! > referenced in-transit",
          "kept-transfer": "payout",
          "operator-sent": "payout",
          "late-sent": "payout",
          "other-account": "payout",
          "paid-from-another": "payout",
          sending: leaves,
          "sent-before": "payout",
          "asked-again": "transfers? " + leaves,
          // A person was asked about these already.
          "unpaid-out": "-",
          "two-accounts": "-",
        });
        // What was tried before is looked for first. Nothing was sent a day before the payout was requested.
        expect.soft([again.requests["no-transfer"]?.[0], again.requests["no-payout"]?.[0]]).toEqual([
          { ...asks, about: "GET /v1/transfers?transfer_group=payout%3Apyo_no-transfer&limit=100", account: "" },
          {
            ...asks,
            about: `GET /v1/payouts?created%5Bgte%5D=${Date.parse(newAt["no-payout"]!) / 1000 - 86_400}&limit=100`,
            account: "acct_no-payout",
          },
        ]);
        // What a person was asked about these is answered as they are paid.
        const arrives = [
          ...["no-transfer", "no-payout", "no-setting", "kept-transfer", "late-sent", "operator-sent", "nowhere"],
          ...["fresh", "other-account", "paid-from-another", "sending", "sent-before", "asked-again"],
        ];
        await have(Object.fromEntries(arrives.map((name) => [name, "paid"])));
        await rest();
        await both("c3", "15 13 2 0", {
          ...Object.fromEntries(arrives.map((name) => [name, "payout > completed"])),
          "unpaid-out": "-",
          "two-accounts": "-",
        });
        await clear();
        console.info("c: payouts that were not sent");

        // Failed ones whose money the wallet has not back yet. It gets it once the platform has it.
        const settles = "transfer return! > credited credited";
        await have({
          unsent: "requested held failed",
          "back-already": "requested held transferred returned failed",
          out: "requested held transferred failed",
          "maybe-paid": "requested held transferred payout-tried failed",
          tried: "requested held transfer-tried failed",
          "credited-out": "requested held transferred failed refunded",
          "no-return": "requested held transferred failed",
          "lost-return": "requested held transferred failed",
          "other-amount": "requested held transferred failed",
          gone: "requested held transferred failed",
          "old-debit": "requested old-debit failed",
          "in-debt": "requested held in-debt failed",
          disputed: "requested held failed disputed",
          // Nobody heard whether Stripe made the transfer of these.
          "tried-found": "requested held transfer-tried failed",
          "tried-now": "requested held transfer-tried-now failed",
          "tried-twice": "requested held transfer-tried failed",
          "tried-nowhere": "requested held transfer-tried unrecorded unconnected failed",
          "tried-silent": "requested held transfer-tried failed",
          "tried-silent-now": "fresh held transfer-tried failed",
          "fee-only": "requested held failed net-back",
          "no-fee": "requested net-only failed",
          "sent-failed": "requested held sent failed bounced",
          // Stripe had the last word on these, and the payout's record says which.
          "kept-no-transfer": "requested held transfer-tried transfer-refused",
          "kept-no-payout": "requested held transferred payout-tried payout-refused",
          "kept-contradicted": "requested held transferred payout-kept payout-refused",
        });
        for (const { stripe } of sides) {
          stripe.transfer("other-amount").amount = 9_400;
          stripe.losesTransfer("gone");
          for (const name of ["tried-found", "tried-twice", "tried-twice"]) stripe.makes.transfer(name);
        }
        await both(
          "d1",
          "25 12 12 1",
          {
            unsent: "> credited credited",
            "back-already": "> credited credited",
            out: settles,
            "maybe-paid": ": transfer-on-record",
            // Stripe has none, and it had long enough to get it.
            tried: "transfers? > credited credited",
            "tried-found": "transfers? " + settles,
            "tried-now": "transfers?",
            "tried-twice": "transfers? : transfer-unclear",
            "tried-nowhere": ": account-missing",
            "tried-silent": "transfers? : transfer-unknown",
            "tried-silent-now": "transfers? : stripe-refused-500",
            "credited-out": ": transfer-still-out",
            "no-return": "transfer return! : transfer-not-returned",
            "lost-return": "transfer return! : transfer-not-returned",
            "other-amount": "transfer : transfer-not-returned",
            gone: "transfer : transfer-not-returned",
            "old-debit": ": debit-unmatched",
            "in-debt": "> credited recovered credited",
            // Its wallet pays for the dispute first, in entries that are not the payout's.
            disputed: "> clawed-back debited debited credited credited",
            "fee-only": "> credited",
            "no-fee": "> credited",
            "sent-failed": "payout " + settles,
            "kept-no-transfer": "> credited credited",
            "kept-no-payout": settles,
            "kept-contradicted": ": transfer-on-record",
          },
          () => ({
            "no-return return!": { status: 400 },
            "lost-return return!": { cut: "after" },
            "tried-silent transfers?": { status: 500 },
            "tried-silent-now transfers?": { status: 500 },
          }),
        );
        await have({ "tried-nowhere": "connected" });
        await rest();
        // A person was asked about each of these once. After that only what Stripe answers is told. Those that no pass
        // can settle are left to that person.
        await both("d2", "11 4 7 0", {
          "maybe-paid": "-",
          "tried-now": "transfers?",
          "tried-twice": "transfers?",
          "tried-nowhere": "transfers? > credited credited",
          "tried-silent": "transfers? > credited credited",
          "tried-silent-now": "transfers?",
          "no-return": settles,
          // It came back the first time, so it is not asked for again.
          "lost-return": "transfer > credited credited",
          "other-amount": "transfer : transfer-mismatch",
          gone: "transfer : stripe-refused-404",
          "kept-contradicted": "-",
        });
        await clear();
        console.info("d: failed payouts whose money was held");

        // Stripe tells of a payout itself, before the job asks or while it does. What it brought about has a star.
        await have({
          bank: "requested held sent completed bounced",
          "paid-told": "requested held sent paid",
          "failed-told": "requested held sent bounced",
          "paid-fast": "requested held",
          "failed-fast": "requested held",
          stopped: "requested held",
          "marked-fast": "requested held",
        });
        for (const side of sides) {
          side.stripe.says({ "bank return!": { status: 500 } });
          await webhook(side, "bank");
          side.stripe.took();
        }
        await project();
        await both(
          "e1",
          "7 3 4 0",
          {
            // Returned days after it was paid.
            bank: "payout " + settles,
            "paid-told": "payout > completed*",
            "failed-told": "payout transfer return! > released* failed* credited* credited*",
            "paid-fast": sends + " > referenced referenced* completed*",
            // Others leave the money to whoever is sending it, which looks how it stands and gives it back.
            "failed-fast":
              sends + " payout transfer return! > referenced referenced* released* failed* credited credited",
            stopped: "transfer! transfer return! > released* failed* credited credited",
            // Someone else is sending this one.
            "marked-fast": "transfer! > in-transit* referenced",
          },
          (side) => ({
            "paid-told payout": { then: () => webhook(side, "paid-told") },
            "failed-told payout": { then: () => webhook(side, "failed-told") },
            "paid-fast payout!": { born: "paid", then: () => webhook(side, "paid-fast") },
            "failed-fast payout!": {
              then: async () => {
                await words.bounced!(side, "failed-fast", "");
                await webhook(side, "failed-fast");
              },
            },
            "stopped transfer!": { then: () => stop(side, "stopped") },
            "marked-fast transfer!": { then: async () => words.marked!(side, "marked-fast", meanwhileAt) },
          }),
        );
        await rest();
        await both("e2", "1 0 1 0", { "marked-fast": "manual! payout! > referenced" });
        await clear();
        console.info("e: what Stripe tells meanwhile");

        // Stripe did what it was asked, but its answer was lost, and by the next pass it dropped the keys as well.
        // What it made is looked for, and nothing is made twice.
        const lost = { cut: "after" } as const;
        await have({
          "lost-transfer": "requested held",
          "lost-payout": "requested held",
          "lost-setting": "requested held",
          "lost-just-now": "fresh held",
          "down-just-now": "fresh held transfer-tried",
          "nowhere-just-now": "fresh held unconnected",
        });
        await rest();
        await both(
          "f1",
          "6 0 4 2",
          {
            "lost-transfer": "transfer! : not-sent",
            "lost-payout": sends + " > referenced : not-sent",
            "lost-setting": "transfer! manual! > referenced : not-sent",
            // Nobody has to look at one that was only just requested.
            "lost-just-now": "transfer! : stripe-unreachable",
            "down-just-now": "transfers? : stripe-refused-500",
            "nowhere-just-now": ": account-missing",
          },
          () => ({
            "down-just-now transfers?": { status: 500 },
            "lost-transfer transfer!": lost,
            "lost-payout payout!": lost,
            "lost-setting manual!": lost,
            "lost-just-now transfer!": lost,
          }),
        );
        for (const { stripe } of sides) stripe.forgets();
        await have({ "nowhere-just-now": "connected" });
        await rest();
        const foundTransfer = "transfers? manual! payout! > referenced referenced in-transit";
        await both("f2", "6 6 0 0", {
          "lost-transfer": foundTransfer,
          "lost-payout": "payouts? > referenced in-transit",
          "lost-setting": "payouts? manual! payout! > referenced in-transit",
          "lost-just-now": foundTransfer,
          "down-just-now": "transfers? " + leaves,
          "nowhere-just-now": leaves,
        });
        for (const { stripe } of sides)
          for (const name of ["lost-transfer", "lost-payout", "lost-setting", "lost-just-now"])
            expect.soft([name, stripe.count(name)]).toEqual([name, [1, 1, 0]]);
        await clear();

        // Something was asked of Stripe before, and nobody knows what came of it. Only what Stripe surely made is
        // taken for it, and only what it surely did not make is asked for again.
        await have({
          "found-paid": "requested held transferred payout-tried",
          "found-far": "requested held transferred payout-tried",
          "found-no-end": "requested held transferred payout-tried",
          "two-transfers": "requested held transfer-tried",
          "sent-elsewhere": "requested held transfer-tried",
          "less-sent": "requested held transfer-tried",
          unmarked: "requested held transfer-tried",
          "part-back": "requested held transfer-tried",
          "many-transfers": "requested held transfer-tried",
          "two-payouts": "requested held transferred payout-tried",
          "less-paid": "requested held transferred payout-tried",
          "many-payouts": "requested held transferred payout-tried",
          "list-down": "requested held transfer-tried",
          "list-cut": "requested held transfer-tried",
          // Others are quicker, while Stripe is asked.
          "stopped-first": "requested held transfer-tried",
          "sent-first": "requested held transfer-tried",
          "marked-first": "requested held transferred payout-tried",
          "back-first": "requested held transfer-tried",
        });
        for (const { stripe } of sides) {
          const { makes } = stripe;
          makes.payout("found-paid", { status: "paid" });
          for (const [name, before] of [
            ["found-far", 2],
            ["found-no-end", 21],
          ] as const) {
            for (let made = 0; made < before; made++) makes.payout("someone", { account: "acct_" + name });
            makes.payout(name);
          }
          for (const [name, values] of [
            ["two-transfers", {}],
            ["two-transfers", {}],
            ["sent-elsewhere", { destination: "acct_someone" }],
            ["less-sent", { amount: 9_400 }],
            ["unmarked", { metadata: {} }],
          ] as const)
            makes.transfer(name, values);
          makes.return(makes.transfer("part-back"), 100);
          for (const [name, amount] of [
            ["two-payouts", 9_500],
            ["two-payouts", 9_500],
            ["less-paid", 9_400],
          ] as const)
            makes.payout(name, { amount });
          stripe.lists(2);
        }
        const more = { says: { object: "list", data: [], has_more: true } };
        const [unclearTransfer, unclearPayout] = ["transfers? : transfer-unclear", "payouts? : payout-unclear"];
        const meanwhileOf = (side: Runtime, name: string, word: string): Turn => ({
          then: async () => words[word]!(side, name, meanwhileAt),
        });
        await both(
          "f3",
          "18 3 15 0",
          {
            "found-paid": "payouts? > referenced completed",
            "found-far": "payouts? payouts? > referenced in-transit",
            // It is not among the first ten pages.
            "found-no-end": "payouts? ".repeat(10) + ": payout-unclear",
            "two-transfers": unclearTransfer,
            "sent-elsewhere": unclearTransfer,
            "less-sent": unclearTransfer,
            unmarked: unclearTransfer,
            "part-back": unclearTransfer,
            "many-transfers": unclearTransfer,
            "two-payouts": unclearPayout,
            "less-paid": unclearPayout,
            "many-payouts": unclearPayout,
            "list-down": "transfers? : not-sent",
            "list-cut": "transfers? : not-sent",
            // It must not be sent any more, and Stripe has no transfer to return.
            "stopped-first": "transfers? transfers? > released* failed* credited credited",
            "sent-first": "transfers? > referenced*",
            "marked-first": "payouts? > in-transit*",
            "back-first": "transfers? > credited* credited* : transfer-on-record",
          },
          (side) => ({
            "many-transfers transfers?": more,
            "many-payouts payouts?": more,
            "list-down transfers?": { status: 500 },
            "list-cut transfers?": { cut: "before" },
            "stopped-first transfers?": { then: () => stop(side, "stopped-first") },
            "sent-first transfers?": meanwhileOf(side, "sent-first", "transferred"),
            "marked-first payouts?": meanwhileOf(side, "marked-first", "marked"),
            "back-first transfers?": meanwhileOf(side, "back-first", "refunded"),
          }),
        );
        await rest();
        // Now Stripe lists all it has.
        for (const { stripe } of sides) stripe.lists(100);
        const [looked, lookedOut] = ["transfers?", "payouts?"];
        await both("f4", "16 6 10 0", {
          "found-far": "payout",
          "found-no-end": "payouts? > referenced in-transit",
          "two-transfers": looked,
          "sent-elsewhere": looked,
          "less-sent": looked,
          unmarked: looked,
          "part-back": looked,
          "many-transfers": "transfers? " + leaves,
          "two-payouts": lookedOut,
          "less-paid": lookedOut,
          "many-payouts": "payouts? manual! payout! > referenced in-transit",
          "list-down": "transfers? " + leaves,
          "list-cut": "transfers? " + leaves,
          "sent-first": "manual! payout! > referenced in-transit",
          "marked-first": "payouts? manual! payout! > referenced",
          "back-first": "-",
        });
        await clear();
        console.info("f: lost answers");

        // Stripe's last word closes a payout: its transfer comes back, and then the wallet has its money.
        await have({
          "no-transfer-ever": "requested held",
          "no-payout-ever": "requested held",
          "no-setting-ever": "requested held",
          "not-yet-back": "requested held",
          "no-payout-late": "requested held transferred payout-tried",
          "marked-refused": "requested held marked",
          "stopped-refused": "requested held",
          "other-code": "requested held",
          "other-type": "requested held",
          "other-status": "requested held",
        });
        const closes = "released failed credited credited";
        await both(
          "g1",
          "10 6 4 0",
          {
            "no-transfer-ever": "transfer! > " + closes,
            "no-payout-ever": sends + " transfer return! > referenced " + closes,
            "no-setting-ever": "transfer! manual! transfer return! > referenced " + closes,
            "not-yet-back": sends + " transfer return! > referenced released failed : transfer-not-returned",
            "no-payout-late": "payouts? manual! payout! transfer return! > " + closes,
            // An operator says that it was sent, so a person has to look.
            "marked-refused": sends + " > referenced : refusal-contradicted",
            "stopped-refused": "transfer! > released* failed* credited credited",
            // All else may be different next time.
            "other-code": "transfer! : not-sent",
            "other-type": "transfer! : not-sent",
            "other-status": "transfer! : not-sent",
          },
          (side) => {
            const other = (status: number, type: string, code: string): Turn => ({
              status,
              says: { error: { type, code } },
            });
            return {
              "no-transfer-ever transfer!": refuses("insufficient_capabilities_for_transfer"),
              "no-payout-ever payout!": refuses("bank_account_unusable"),
              "no-setting-ever manual!": refuses("payouts_not_allowed"),
              "not-yet-back payout!": refuses("payouts_not_allowed"),
              "not-yet-back return!": { status: 500 },
              "no-payout-late payout!": refuses("payouts_not_allowed"),
              "marked-refused payout!": refuses("payouts_not_allowed"),
              "stopped-refused transfer!": {
                ...refuses("payouts_not_allowed"),
                then: () => stop(side, "stopped-refused"),
              },
              "other-code transfer!": other(400, "invalid_request_error", "balance_insufficient"),
              "other-type transfer!": other(400, "api_error", "payouts_not_allowed"),
              "other-status transfer!": other(403, "invalid_request_error", "payouts_not_allowed"),
            };
          },
          1,
        );
        await rest();
        await both("g2", "5 4 1 0", {
          // Its record says that no payout was made, so its transfer can still come back.
          "not-yet-back": settles,
          "marked-refused": "payouts? manual!= payout! > referenced",
          "other-code": "transfers? " + leaves,
          "other-type": "transfers? " + leaves,
          "other-status": "transfers? " + leaves,
        });
        await clear();
        console.info("g: what Stripe refuses for good");

        // More than one pass can take. Half of it is for those whose money is neither with the seller nor on its way.
        const crowd = Array.from({ length: 60 }, (_, i) => i + 10);
        await have(
          Object.fromEntries([
            ...crowd.map((i) => ["out" + i, "requested held sent"] as const),
            ...crowd.map((i) => ["failed" + i, "requested held failed"] as const),
          ]),
        );
        const crowded = await both(
          "g3",
          "100 50 50 0",
          Object.fromEntries(
            crowd.slice(0, 50).flatMap((i) => [
              ["out" + i, "payout"],
              ["failed" + i, "> credited credited"],
            ]),
          ),
        );
        expect(crowded.asked.map(({ name }) => name)).toEqual(crowd.slice(0, 50).map((i) => "out" + i));
        for (const { db } of sides) {
          const [run] = await all(
            db,
            `SELECT (completed_at-started_at)::text AS took FROM settlement_reconciliation_runs
              ORDER BY completed_at DESC,reconciliation_run_id DESC LIMIT 1`,
          );
          console.info("g3: a hundred payouts took " + String(run!.took));
        }
        await clear();

        // What a seller or an operator asks for: one job, with a unit for each payout that was due then.
        /** Whoever asks, for the payouts of one seller. */
        const asker = (name: string) =>
          ({
            tenantId: "tnt_identity",
            audit: { performedByUserId: "usr_asker", forAccountId: sellerOf(name) },
          }) as unknown as EventStoreContext;
        /** Asks on one side, adds a unit for each other payout as if one seller had them all, and copies that. */
        const ordered = async (name: string, ...more: string[]) => {
          const [from = native, ...copies] = [...sides].reverse();
          const { jobId } = await from.services.payouts.enqueuePayoutReconciliationJob({ limit: 10 }, asker(name));
          await from.db.query(
            `INSERT INTO settlement_payout_reconciliation_work_units (job_id,unit_id,unit_kind,state,payload,created_at,updated_at)
              SELECT $1,payout_id,'payout-reconciliation','queued',
                jsonb_build_object('payoutId',payout_id,'providerPayoutReference',provider_payout_reference),at,at
              FROM settlement_payout_pages,(SELECT clock_timestamp() AS at) AS now WHERE payout_id=ANY($2)`,
            [jobId, more.map(payoutOf)],
          );
          for (const { db } of copies)
            for (const table of ["jobs", "work_units", "job_events"].map(
              (of) => "settlement_payout_reconciliation_" + of,
            )) {
              const rows = await all(from.db, `SELECT to_jsonb(t) AS row FROM ${table} t WHERE job_id=$1`, [jobId]);
              await db.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)`, [
                JSON.stringify(rows.map(({ row }) => row)),
              ]);
            }
          return jobId;
        };
        /** The native lane's passes until one finds nothing: what they counted, and the jobs they name. */
        const checks = async (options: Parameters<Probe>[0] = {}) => {
          const sums = [0, 0, 0];
          const names: string[] = [];
          for (;;) {
            await comeDue(native);
            const [ran, ...counted] = (await probe({ ...options, requested: true })).split(" ");
            if (ran !== "ran") return [ran, ...counted].join(" ");
            const counts = counted.slice(0, 3).map(Number);
            names.push(...counted.slice(3));
            if (!counts.some(Boolean)) return ["ran", ...sums, ...names].join(" ");
            for (const [i, count] of counts.entries()) sums[i]! += count;
          }
        };
        /** Both lanes over the same jobs. They must ask, record and tell the same. */
        const bothCheck = async (
          tag: string,
          expected: Readonly<{ ran: string; did: number; lines: Readonly<Record<string, string>> }>,
          turns: (side: Runtime) => Turns = () => ({}),
        ) => {
          const its = await passes(native, turns(native), () => checks());
          const theirs = await passes(inc, turns(inc), async () => String(await incumbentChecks(inc)));
          console.info(`${tag}: ${its.receipt} | ${theirs.receipt}`);
          expect.soft([its.receipt, theirs.receipt], tag).toEqual([expected.ran, String(expected.did)]);
          expect.soft(theirs.lines(), tag).toEqual(expected.lines);
          expect.soft(its.lines(), tag).toEqual(expected.lines);
          const byPayout = ({ facts }: typeof its) => [...facts].sort((a, b) => a.name.localeCompare(b.name));
          expect.soft(byPayout(its), tag).toEqual(byPayout(theirs));
          expect.soft(its.requests, tag).toEqual(theirs.requests);
          expect.soft(await kept(native, began), tag).toEqual(await kept(inc, began));
          return its;
        };
        await have({
          "ask-paid": "requested held sent paid",
          "ask-failed": "requested held sent bounced",
          "ask-back": "requested held transferred payout-kept bounced",
          "ask-pending": "requested held sent",
          "ask-settled": "requested held sent paid | completed",
          "ask-down": "requested held sent paid",
          "ask-cut": "requested held sent paid",
          "ask-gone": "requested held sent gone",
          "ask-nowhere": "requested held sent paid unrecorded unconnected",
          "ask-replaced": "requested held sent paid | replaced",
          "ask-unsent": "requested held",
        });
        const many = await ordered(
          "ask-paid",
          "ask-failed",
          "ask-back",
          "ask-pending",
          "ask-settled",
          "ask-down",
          "ask-cut",
          "ask-gone",
          "ask-nowhere",
          "ask-replaced",
          "ask-unsent",
        );
        const checked = await bothCheck(
          "r1",
          {
            // Those that Stripe does not have yet were skipped, and all the others were asked about.
            ran: "ran 11 11 9",
            did: 11,
            lines: {
              "ask-paid": "payout > completed",
              "ask-failed": back,
              "ask-pending": "payout",
              "ask-settled": "payout",
              "ask-down": "payout",
              "ask-cut": "payout",
              "ask-gone": "payout",
              "ask-replaced": "payout",
            },
          },
          () => ({
            "ask-down payout": { status: 500 },
            "ask-cut payout": { cut: "before" },
          }),
        );
        // It is on record for whoever asked, and for their account.
        expect(
          new Set(checked.facts.map(({ row }) => [row.performed_by_user_id, row.for_account_id].join(" "))),
        ).toEqual(new Set(["usr_asker " + sellerOf("ask-paid")]));
        expect((await requests(native.db)).jobs.find(({ job_id }) => job_id === many)).toMatchObject({
          status: "completed",
        });
        await clear();
        // Nobody to do it for.
        await have({ "ask-nobody": "requested held sent paid" });
        const nobody = await ordered("ask-nobody");
        for (const { db } of sides)
          await db.query("UPDATE settlement_payout_reconciliation_jobs SET event_context=NULL WHERE job_id=$1", [
            nobody,
          ]);
        await bothCheck("r2", { ran: "ran 1 1 1", did: 1, lines: {} });
        await clear();
        console.info("r: what was asked for");

        // What was kept of added funds is applied before the payouts, once this worker holds such funds. The payout's
        // own record says nothing about it.
        const keepFact = async (name: string, type: string, data: object) => {
          const own = { fundingId: "wfp_" + name, accountId: sellerOf(name), currencyCode: "usd" };
          const amounts = { requestedAmount: "10.00", feeAmount: "0.89", grossAmount: "10.89" };
          const fact = {
            eventId: `evt_${type}_${name}`,
            eventType: "payments.wallet-funding-" + type,
            accountId: own.accountId,
            fundingId: own.fundingId,
            data: { ...own, ...amounts, processorPaymentReference: null, occurredAt: later(), ...data },
            context,
          } as unknown as WalletFundingFact;
          for (const { db } of sides) await createKeptWalletFundingFactStore(db).keep(fact);
        };
        const stillKept = async ({ db }: Runtime) =>
          (
            await all(
              db,
              `SELECT event_id,attempt_count,last_failure_reason,held_reason FROM settlement_wallet_funding_kept_facts
                ORDER BY kept_sequence`,
            )
          ).map((row) => Object.values(row).join(" ").trim());
        await keepFact("added", "captured", {});
        await keepFact("unasked", "captured", {});
        await keepFact("unasked", "refund-failed", {
          refundId: "wfr_unasked",
          refundAmount: "4.00",
          reservationId: "prr_wfp_unasked_wfr_unasked",
          processorRefundReference: "re_unasked",
          factId: "fact_unasked",
          failureReason: "expired_or_canceled_card",
          failureBalanceTransactionReference: null,
        });
        const unasked =
          "evt_refund-failed_unasked 1 A failed refund is not returned to the balance while Payments cannot be asked.";
        const untouched = ["evt_captured_added 0", "evt_captured_unasked 0", "evt_refund-failed_unasked 0"];
        const applied = ["added funded*", "unasked opened*", "unasked funded*", "added completed"];
        for (const [tag, on, said, facts, left] of [
          ["s-off", false, [idle, "0 0 0 0"], [], untouched],
          [
            "s-on",
            true,
            ["ran 3 2 2 acc_unasked:kept-funding-waits underReviewAmount:0.00", "1 1 0 0"],
            applied,
            [unasked],
          ],
          // Its payout aside, nothing is left but what is not due yet.
          ["s-again", true, [idle, "0 0 0 0"], [], [unasked]],
        ] as const) {
          prepaid(on);
          if (tag === "s-on") await have({ added: "requested held sent paid" });
          const its = await passes(native, {}, () => probe());
          const theirs = await passes(inc, {}, () => incumbent(inc));
          console.info(`${tag}: ${its.receipt} | ${theirs.receipt}`);
          expect.soft([its.receipt, theirs.receipt], tag).toEqual(said);
          expect.soft(its.facts, tag).toEqual(theirs.facts);
          expect
            .soft(
              its.facts.map(({ name, kind }) => name + " " + kind),
              tag,
            )
            .toEqual(facts);
          expect.soft(its.requests, tag).toEqual(theirs.requests);
          expect.soft([await stillKept(native), await stillKept(inc)], tag).toEqual([left, left]);
          expect.soft(await kept(native, began), tag).toEqual(await kept(inc, began));
          await clear();
        }
        prepaid(false);
        console.info("s: what was kept of added funds");

        // From here on only the native job's database has payouts.
        sides = [native];
        const { stripe } = native;
        /** A pass of the native job: its receipt but for the codes, and what it did for each payout. */
        const alone = async (
          tag: string,
          ran: string,
          expected: Readonly<Record<string, string>>,
          turns: Turns = {},
        ) => {
          const its = await passes(native, turns, () => probe());
          console.info(`${tag}: ${its.receipt}`);
          const said = read(its.receipt);
          expect.soft([said.ran, its.lines(said.codes)], tag).toEqual([ran, expected]);
          // Every pass that ends as it should says this.
          expect.soft(said.worth, tag).toBe(ran.startsWith("ran ") ? await underReview(native) : undefined);
          return { ...its, ...said };
        };
        const runs = async () => (await all(native.db, "SELECT FROM settlement_reconciliation_runs")).length;
        /** What other workers did while Stripe was about to answer. */
        const others: string[] = [];
        const meanwhile = (run: () => Promise<string>): Turn => ({ then: async () => others.push(await run()) });

        // Two workers over the same payouts. One lease keeps the job to one of them. Where they hold different ones,
        // each payout is taken by one, and paid once.
        const neighbour = runtime(native.db, inc.control, stripe);
        await have({ first: "requested held sent paid", second: "requested held" });
        await alone(
          "h1",
          "ran 2 1 1",
          { first: "payout > completed", second: leaves },
          {
            "second transfer!": meanwhile(async () => {
              const same = await probe({ owner: "another-worker" });
              await comeDue(neighbour);
              return `${same} | ${await incumbent(neighbour)}`;
            }),
          },
        );
        await clear();
        await have({ third: "requested held sent paid", fourth: "requested held" });
        const inside = meanwhile(async () => {
          await comeDue(native);
          return probe();
        });
        const around = await passes(neighbour, { "third payout": inside }, () => incumbent(neighbour));
        expect([around.receipt, around.lines()]).toEqual(["2 2 0 0", { third: "payout > completed", fourth: leaves }]);
        expect(others.splice(0)).toEqual(["contended | 1 1 0 0", idle]);
        expect(["second", "fourth"].map(stripe.count)).toEqual([
          [1, 1, 0],
          [1, 1, 0],
        ]);
        await clear();
        // Nothing is asked when the payouts cannot be read.
        await native.db.query("ALTER TABLE settlement_payout_pages RENAME TO gone");
        await alone("h2", "database refused", {});
        await native.db.query("ALTER TABLE gone RENAME TO settlement_payout_pages");
        // During a handover both know the job, and one runs each interval.
        await comeDue(native);
        expect([await probe(), await incumbent(native)]).toEqual([idle, "not due"]);
        await comeDue(native);
        expect([await incumbent(native), await probe()]).toEqual(["0 0 0 0", "not due"]);
        console.info("h: two workers");

        /** What a job says of itself, what it counted, and what became of its units. */
        const outcome = async (jobId: string) => {
          const [one] = await all(
            native.db,
            `SELECT status||' '||(progress->>'phase')||' '||(progress->>'completed')||'/'||(progress->>'total')||' '||
                COALESCE(error_message,progress->>'message') AS said,result
              FROM settlement_payout_reconciliation_jobs WHERE job_id=$1`,
            [jobId],
          );
          const units = await all(
            native.db,
            "SELECT unit_id||' '||state AS said FROM settlement_payout_reconciliation_work_units WHERE job_id=$1 ORDER BY created_at,unit_id",
            [jobId],
          );
          const result = one!.result as Record<string, unknown> | null;
          const counted = ["checked", "reconciled", "ignored", "skipped", "errors"].map(
            (of) => `${of}:${String(result?.[of])}`,
          );
          return [one!.said, result && counted.join(" "), ...units.map(({ said }) => said)];
        };
        /** A pass of the lane over what was asked for: what it did for each payout. */
        const check = async (tag: string, turns: Turns = {}, run = () => checks()) => {
          const its = await passes(native, turns, run);
          console.info(`${tag}: ${its.receipt}`);
          return [its.receipt, its.lines()];
        };
        const completes = (units: number) => `completed completed ${units}/${units} Payout reconciliation completed.`;
        // Nothing was due when it was asked for.
        const none = await ordered("ask-none");
        expect.soft([await check("r3"), await outcome(none)]).toEqual([
          ["ran 1 1 1", {}],
          [completes(0), "checked:0 reconciled:0 ignored:0 skipped:0 errors:"],
        ]);
        // Whoever asked for these stopped before their units were written. What was never sent waits for the other job.
        await have({
          "ask-uncut": "requested held sent paid",
          "ask-unsent-uncut": "requested held",
          "ask-unowned": "requested held sent paid",
        });
        const uncut = await ordered("ask-uncut");
        const waiting = await ordered("ask-unsent-uncut");
        const unowned = await ordered("ask-unowned");
        await native.db.query("DELETE FROM settlement_payout_reconciliation_work_units WHERE job_id=ANY($1)", [
          [uncut, waiting, unowned],
        ]);
        await native.db.query("UPDATE settlement_payout_reconciliation_jobs SET event_context=NULL WHERE job_id=$1", [
          unowned,
        ]);
        expect.soft([await check("r4"), await outcome(uncut), await outcome(waiting), await outcome(unowned)]).toEqual([
          ["ran 5 5 4", { "ask-uncut": "payout > completed" }],
          [completes(1), "checked:1 reconciled:1 ignored:0 skipped:0 errors:", "pyo_ask-uncut completed"],
          [completes(1), "checked:1 reconciled:0 ignored:0 skipped:1 errors:", "pyo_ask-unsent-uncut skipped"],
          ["failed failed 0/1 Payout reconciliation job is missing event context.", null],
        ]);
        await clear();
        // The process ends as Stripe answers. Its claim runs out, and the next pass asks again and records it once.
        await have({ "ask-killed": "requested held sent bounced", "ask-after": "requested held sent paid" });
        const halted = await ordered("ask-killed", "ask-after");
        const halts = new AbortController();
        const cutShort = await check("r5", { "ask-killed return!": { then: async () => halts.abort() } }, () =>
          probe({ requested: true, signal: halts.signal }),
        );
        await native.control.query("DELETE FROM platform_control_leases");
        await native.db.query(
          "UPDATE settlement_payout_reconciliation_work_units SET claimed_until=now()-interval '1 second' WHERE state='running'",
        );
        expect.soft([cutShort, await check("r6"), await outcome(halted), stripe.count("ask-killed")]).toEqual([
          ["killed", { "ask-killed": "payout transfer return! > released failed" }],
          ["ran 2 2 2", { "ask-killed": "payout transfer > credited credited", "ask-after": "payout > completed" }],
          [
            completes(2),
            "checked:2 reconciled:2 ignored:0 skipped:0 errors:",
            "pyo_ask-killed completed",
            "pyo_ask-after completed",
          ],
          [1, 1, 9_500],
        ]);
        await clear();
        // Either lane goes on with a job that the other began.
        await have({ "ask-first": "requested held sent paid", "ask-second": "requested held sent paid" });
        const shared = await ordered("ask-first", "ask-second");
        expect
          .soft([
            await check("r7", {}, async () => String(await incumbentChecks(native, 1))),
            await check("r8"),
            await outcome(shared),
          ])
          .toEqual([
            ["1", { "ask-first": "payout > completed" }],
            ["ran 1 1 1", { "ask-second": "payout > completed" }],
            [
              completes(2),
              "checked:2 reconciled:2 ignored:0 skipped:0 errors:",
              "pyo_ask-first completed",
              "pyo_ask-second completed",
            ],
          ]);
        await clear();
        // One lease keeps the lane to one worker, and it does not wait for the scheduled job.
        await have({ "ask-twice": "requested held sent paid" });
        const twice = await ordered("ask-twice");
        await comeDue(native);
        expect
          .soft([
            await leased(native.control, "job:" + lane, "another-worker", () => probe({ requested: true })),
            await leased(native.control, "job:" + job, "another-worker", () => check("r9")),
            await outcome(twice),
          ])
          .toEqual([
            "contended",
            ["ran 1 1 1", { "ask-twice": "payout > completed" }],
            [completes(1), "checked:1 reconciled:1 ignored:0 skipped:0 errors:", "pyo_ask-twice completed"],
          ]);
        await clear();
        console.info("r: what was asked for, alone");

        // The process ends as Stripe does what it was asked, and nobody records it. The next pass finds it.
        const before = await runs();
        for (const [name, said, at, line] of [
          ["killed-transfer", "requested held", "transfer!", "transfer!"],
          ["killed-payout", "requested held", "payout!", sends + " > referenced"],
          ["killed-return", "requested held transferred failed", "return!", "transfer return!"],
        ] as const) {
          await have({ [name]: said });
          const ends = new AbortController();
          const dies = { [`${name} ${at}`]: { then: async () => ends.abort() } };
          const its = await passes(native, dies, () => probe({ signal: ends.signal }));
          expect([its.receipt, its.lines()[name]]).toEqual(["killed", line]);
          // Its lease would run out in ten seconds.
          await native.control.query("DELETE FROM platform_control_leases");
        }
        expect(await runs()).toBe(before);
        await rest();
        await alone("i1", "ran 3 3 3", {
          "killed-transfer": foundTransfer,
          "killed-payout": "payouts? > referenced in-transit",
          "killed-return": "transfer > credited credited",
        });
        expect(["killed-transfer", "killed-payout", "killed-return"].map(stripe.count)).toEqual([
          [1, 1, 0],
          [1, 1, 0],
          [1, 0, 9_500],
        ]);
        await clear();

        // A worker that loses its lease records what Stripe just did, does no more, and has no run to show for it.
        await have({ lapsed: "requested held" });
        const usurped = meanwhile(async () => {
          await native.control.query("DELETE FROM platform_control_leases");
          await comeDue(native);
          const other = await probe({ owner: "another-worker" });
          // Until the first one notices.
          await sleep(2_500);
          return other;
        });
        await alone("i2", "lease lost", { lapsed: "transfer! > referenced" }, { "lapsed transfer!": usurped });
        expect([others.splice(0), await runs()]).toEqual([[idle], before + 2]);
        await rest();
        await alone("i3", "ran 1 1 1", { lapsed: "manual! payout! > referenced in-transit" });
        await clear();

        // A pass ends after it asked a person about a payout, and nobody learns its name. The money is back, so the
        // payout is not checked again either. What it is worth is told by every pass after that.
        await have({
          "asked-unheard": "requested held sent paid | failed returned refunded",
          "killed-next": "requested held sent",
        });
        const stops = new AbortController();
        const unheard = await passes(native, { "killed-next payout": { then: async () => stops.abort() } }, () =>
          probe({ signal: stops.signal }),
        );
        expect([unheard.receipt, unheard.lines()]).toEqual([
          "killed",
          { "asked-unheard": "payout", "killed-next": "payout" },
        ]);
        await native.control.query("DELETE FROM platform_control_leases");
        await rest();
        const after = await alone("i4", "ran 1 1 0", { "killed-next": "payout" });
        expect(after.worth).toBe("95.00");
        await clear();
        console.info("i: a worker that ends early");

        // Where Stripe or the records say something else than the payout, a person has to look. Nothing is sent, and
        // nothing is settled.
        const differ = {
          "amount-differs": "requested held sent paid",
          "currency-differs": "requested held sent paid",
          "names-another": "requested held sent paid",
          "failed-differs": "requested held sent bounced",
          "other-request": "requested held transfer-tried",
          // Nobody knows on which of two accounts its transfer would be.
          "no-one-account": "requested held transfer-tried payout-tried split",
        };
        await have(differ);
        for (const name of ["amount-differs", "failed-differs"]) stripe.payout(name).amount = 9_400;
        stripe.payout("currency-differs").currency = "cad";
        stripe.payout("names-another").metadata = { payout_id: "pyo_someone" };
        await native.db.query(
          `UPDATE settlement_provider_operations SET request_json=request_json || '{"amount":"94.00"}' WHERE payout_id=$1`,
          [payoutOf("other-request")],
        );
        await alone("j1", "ran 6 0 0", {
          "amount-differs": "payout : payout-mismatch",
          "currency-differs": "payout : payout-mismatch",
          "names-another": "payout : payout-mismatch",
          "failed-differs": "payout : payout-mismatch",
          "other-request": ": request-differs",
          "no-one-account": ": accounts-differ",
        });
        /** The last run, and what it left of what was to be asked of Stripe. */
        const left = async (...payouts: string[]) => {
          const [run] = await all(
            native.db,
            `SELECT checked_count AS checked,ignored_count AS ignored,error_count AS errors,status
              FROM settlement_reconciliation_runs ORDER BY completed_at DESC,reconciliation_run_id DESC LIMIT 1`,
          );
          const operations = await all(
            native.db,
            `SELECT payout_id,status,error_message FROM settlement_provider_operations
              WHERE payout_id=ANY($1) AND status<>'succeeded' AND operation_kind<>'payout-review-required' ORDER BY 1`,
            [payouts.map(payoutOf)],
          );
          return [
            Object.values(run!).join(" "),
            ...operations.map((one) => `${named(String(one.payout_id))} ${one.status} ${one.error_message ?? "-"}`),
          ];
        };
        // Nothing went wrong in the pass itself, and nothing new was begun.
        expect(await left(...Object.keys(differ))).toEqual([
          "6 6 0 completed",
          "no-one-account failed Stripe could not be reached.",
          "no-one-account failed Stripe could not be reached.",
          "other-request failed Stripe could not be reached.",
        ]);
        expect(Object.keys(differ).map((name) => stripe.count(name)[2])).toEqual(Object.keys(differ).map(() => 0));
        await clear();
        console.info("j: what does not fit");

        // Stripe's own words can name a seller. They are not kept unless they are its last.
        await have({ told: "fresh held" });
        await rest();
        const told = { status: 402, says: { error: { message: "Jane Seller was refused." } } };
        await alone("j2", "ran 1 0 0", { told: "transfer! : stripe-refused-402" }, { "told transfer!": told });
        expect(await left("told")).toEqual(["1 1 0 completed", "told failed Stripe request failed with status 402."]);
        expect(JSON.stringify(await kept(native, began))).not.toContain("Jane");
        await clear();

        // A webhook is about to commit when the job writes the same payout. The job waits, and then has nothing to add.
        await have({ raced: "requested held sent paid" });
        /** Until the job's database session waits for something. */
        const waits = async (event: "Lock" | "Timeout") => {
          for (let tries = 0; tries < 400; tries++) {
            const sql = "SELECT FROM pg_stat_activity WHERE usename=$1 AND wait_event_type=$2";
            if ((await all(native.db, sql, [roles[0], event])).length) return;
            await sleep(25);
          }
          throw new Error("the job did not wait: " + event);
        };
        let webhooked: Promise<unknown> | undefined;
        await alone(
          "j3",
          "ran 1 1 0",
          { raced: "payout > completed*" },
          {
            "raced payout": {
              then: () =>
                new Promise<void>((answer) => {
                  let commits = 0;
                  const connect = async () => {
                    const client = await native.db.connect();
                    return {
                      async query<Row>(sql: string, values?: readonly unknown[]) {
                        if (sql === "COMMIT" && commits++ === 0) {
                          answer();
                          await waits("Lock");
                        }
                        return client.query<Row>(sql, values);
                      },
                      release: (error?: unknown) => client.release(error),
                    };
                  };
                  webhooked = webhook(runtime({ ...native.db, connect }, native.control, stripe), "raced");
                }),
            },
          },
        );
        expect(await webhooked).toEqual({ received: true, ignored: false });
        await clear();

        // Someone stops a payout after the job saw its money in the wallet and before it wrote down that it sends it.
        // They have to wait for that, and then find that someone else is sending it, so they give the wallet nothing. The
        // job finds the payout stopped, has its transfer returned, and then does.
        await have({ torn: "requested held" });
        await native.db.query(
          `CREATE FUNCTION slowly() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(1); RETURN NEW; END'`,
        );
        await native.db.query(
          "CREATE TRIGGER slowly BEFORE INSERT ON settlement_provider_operations FOR EACH ROW EXECUTE FUNCTION slowly()",
        );
        const stopping = waits("Timeout").then(() => stop(native, "torn"));
        await alone(
          "j4",
          "ran 1 1 1",
          { torn: "transfer! transfer return! > released* failed* credited credited" },
          { "torn transfer!": { then: () => stopping } },
        );
        expect(await stopping).toMatchObject({ changed: true, needsReview: true });
        await native.db.query("DROP FUNCTION slowly CASCADE");
        await rest();
        await alone("j5", "ran 0 0 0", {});
        expect(stripe.count("torn")).toEqual([1, 0, 9_500]);
        await clear();

        // A wallet that cannot be credited does not keep a failure from being recorded. A person is asked about it, and
        // what is in the seller's account stays there until the wallet can be.
        await have({
          "full-bounced": "requested held sent bounced full",
          "unknown-bounced": "requested held sent bounced unknown",
          "unknown-refused": "requested held",
          "unknown-returned": "requested held transferred failed",
          // This one can still be sent, so it is left as it is.
          "unknown-unsent": "requested held unknown",
        });
        await alone(
          "j6",
          "ran 5 0 0",
          {
            "full-bounced": "payout > released failed : credit-refused",
            "unknown-bounced": "payout > released failed : credit-refused",
            "unknown-refused": "transfer! > unknown* released failed : credit-refused",
            "unknown-returned": "transfer return! > unknown* : credit-refused",
            "unknown-unsent": ": wallet-refused",
          },
          {
            "unknown-refused transfer!": {
              ...refuses("insufficient_capabilities_for_transfer"),
              ...meanwhileOf(native, "unknown-refused", "unknown"),
            },
            "unknown-returned return!": meanwhileOf(native, "unknown-returned", "unknown"),
          },
        );
        expect(["full-bounced", "unknown-bounced", "unknown-returned"].map((name) => stripe.count(name)[2])).toEqual([
          0, 0, 9_500,
        ]);
        // A release that knows it goes on from there.
        await project();
        await native.db.query(
          `UPDATE event_store_events SET event_type='settlement.wallet.spend-hold-expiry-set.v1'
            WHERE event_type='settlement.wallet.from-a-later-release'`,
        );
        await rest();
        const credited = await alone("j7", "ran 5 5 4", {
          "full-bounced": "payout",
          "unknown-bounced": "payout " + settles,
          "unknown-refused": "> credited credited",
          "unknown-returned": "> credited credited",
          "unknown-unsent": leaves,
        });
        // Nobody is asked any longer about those that have their money.
        expect(credited.worth).toBe("95.00");
        await clear();

        /** Another session keeps a payout to itself until the job waits for it and `meanwhile` is done. */
        const keep = async (name: string, meanwhile: () => unknown) => {
          const client = await native.db.connect();
          await client.query("BEGIN");
          await client.query("SELECT FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", [
            "settlement.payout-" + payoutOf(name),
          ]);
          const letGo = async () => {
            try {
              await waits("Lock");
              await meanwhile();
            } finally {
              await client.query("COMMIT");
              client.release();
            }
          };
          return { letGo: letGo() };
        };
        // What is on record of a failed payout is read only once the job has it to itself. Somebody else writes down
        // its transfer just before, so the job has that returned and asks nobody where the money is.
        await have({ "noted-meanwhile": "requested held replaced bounced" });
        const noting = await keep("noted-meanwhile", () =>
          words["transfer-kept"]!(native, "noted-meanwhile", meanwhileAt),
        );
        await alone("j8", "ran 1 1 1", {
          "noted-meanwhile": "payout transfer return! > released failed credited credited",
        });
        await noting.letGo;
        expect(stripe.count("noted-meanwhile")).toEqual([1, 1, 9_500]);
        await clear();
        // Somebody starts to send a payout just before its failure is on record, so its money waits for a later pass.
        await have({ "sent-meanwhile": "requested held sent bounced" });
        const taking = await keep("sent-meanwhile", () => words.sending!(native, "sent-meanwhile", meanwhileAt));
        await alone("j9", "ran 1 1 1", { "sent-meanwhile": "payout > released failed" });
        await taking.letGo;
        expect(stripe.count("sent-meanwhile")).toEqual([1, 1, 0]);
        await rest();
        await alone("j10", "ran 1 1 1", { "sent-meanwhile": "payout " + settles });
        await clear();
        console.info("j: other surprises");

        // Failed payouts and the others take turns, and in each the one that a pass got to longest ago is first.
        await have({
          "sent-an-hour-ago": "requested held sent",
          "sent-never": "requested held sent",
          "sent-two-hours-ago": "requested held sent",
          "sent-unreached": "requested held sent taken-in-vain",
          "failed-an-hour-ago": "requested held transferred failed",
          "failed-two-hours-ago": "requested held transferred failed",
        });
        for (const [name, hours] of [
          ["sent-an-hour-ago", 1],
          ["sent-two-hours-ago", 2],
          ["failed-an-hour-ago", 1],
          ["failed-two-hours-ago", 2],
        ] as const)
          await native.db.query(
            `INSERT INTO settlement_work_claims (work_kind,entity_id,owner_id,claim_expires_at,attempts,updated_at)
              SELECT 'payout-reconciliation',$1,'an-earlier-pass',at,1,at FROM (SELECT now()-$2*interval '1 hour' AS at) AS tried`,
            [payoutOf(name), hours],
          );
        const inTurn = await alone("k1", "ran 6 6 2", {
          "sent-an-hour-ago": "payout",
          "sent-never": "payout",
          "sent-two-hours-ago": "payout",
          "sent-unreached": "payout",
          "failed-an-hour-ago": settles,
          "failed-two-hours-ago": settles,
        });
        expect([...new Set(inTurn.asked.map(({ name }) => name))]).toEqual([
          "failed-two-hours-ago",
          "sent-never",
          "failed-an-hour-ago",
          "sent-unreached",
          "sent-two-hours-ago",
          "sent-an-hour-ago",
        ]);
        await clear();

        // An answer that takes too long is not waited for, and nothing else is begun. What was left is next.
        await have({ slow: "requested held sent paid", untried: "requested held sent paid" });
        await alone("k2", "ran 2 0 0", { slow: "payout : stripe-unreachable" }, { "slow payout": { waits: 10_500 } });
        await rest();
        const next = await alone("k3", "ran 2 2 2", { slow: "payout > completed", untried: "payout > completed" });
        expect(next.asked.map(({ name }) => name)).toEqual(["untried", "slow"]);
        await clear();
        // Late in a pass a payout stops at its transfer. That is news of it, so a pass goes on from there once it is not
        // new any more.
        await have({ "slow-back": "requested held transferred failed", "slow-sent": "requested held transfer-tried" });
        await alone(
          "k4",
          "ran 2 2 2",
          { "slow-back": settles, "slow-sent": "transfers? transfer! > referenced" },
          {
            "slow-back transfer": { waits: 8_500 },
            "slow-sent transfers?": { waits: 6_000 },
            "slow-sent transfer!": { waits: 6_000 },
          },
        );
        await rest(false);
        await alone("k5", "ran 0 0 0", {});
        await rest();
        await alone("k6", "ran 1 1 1", { "slow-sent": "manual! payout! > referenced in-transit" });
        await clear();
        // Or at its failure, and the next pass brings the transfer back.
        await have({
          "slow-back-too": "requested held transferred failed",
          "slow-refused": "requested held transferred payout-tried",
        });
        await alone(
          "k7",
          "ran 2 2 2",
          {
            "slow-back-too": settles,
            "slow-refused": "payouts? manual! payout! > released failed",
          },
          {
            "slow-back-too transfer": { waits: 8_500 },
            "slow-refused payouts?": { waits: 5_000 },
            "slow-refused manual!": { waits: 4_000 },
            "slow-refused payout!": { ...refuses("payouts_not_allowed"), waits: 4_000 },
          },
        );
        await rest(false);
        await alone("k8", "ran 1 1 1", { "slow-refused": settles });
        await clear();
        // Others keep a payout to themselves until it is too late in the pass to send it. That it was about to be sent
        // is on record, so a later pass asks Stripe first.
        await have({ "held-up": "requested held" });
        const holding = await keep("held-up", () => sleep(24_000));
        await alone("k9", "ran 1 1 0", { "held-up": "-" });
        await holding.letGo;
        await rest();
        await alone("k10", "ran 1 1 1", { "held-up": "transfers? " + leaves });
        await clear();
        console.info("k: turns and time");

        // Every pass tells what the payouts are worth that a person is still asked about: each once, until it is settled
        // and for a week after it was last asked about.
        const week: Readonly<Record<string, readonly [said: string, daysAgo: readonly number[], counts: boolean]>> = {
          "to-be-sent": ["requested held", [8], true],
          "being-sent": ["requested held sent", [8], true],
          "wallet-waits": ["requested held failed", [8], true],
          "transfer-out": ["requested held transferred failed refunded", [8], true],
          "all-back": ["requested held failed refunded", [8], false],
          done: ["requested held sent completed", [8], false],
          "done-lately": ["requested held sent completed", [6], true],
          "asked-twice": ["requested held sent completed", [9, 6], true],
          "never-asked": ["requested held", [], false],
          answered: ["requested held answered", [], false],
        };
        // Another worker has them all, so that nothing is checked.
        await have(Object.fromEntries(Object.entries(week).map(([name, [said]]) => [name, said + " taken"])));
        let worth = 0;
        for (const [i, [name, [, daysAgo, counts]]] of Object.entries(week).entries()) {
          await native.db.query("UPDATE settlement_payout_pages SET net_amount=$2 WHERE payout_id=$1", [
            payoutOf(name),
            2 ** i,
          ]);
          for (const days of daysAgo)
            await native.db.query(
              `INSERT INTO settlement_provider_operations (operation_key,provider_name,operation_kind,account_id,payout_id,
                  idempotency_key,request_json,status,created_at,updated_at)
                SELECT key,'stripe','payout-review-required',$1,$2::text,key,'{"reason":"Look at it."}','pending',at,at
                FROM (SELECT 'payout:'||$2::text||':review:'||$3::text AS key,now()-$3::text::int*interval '1 day' AS at) AS asked`,
              [sellerOf(name), payoutOf(name), String(days)],
            );
          if (counts) worth += 2 ** i;
        }
        await comeDue(native);
        expect(await probe()).toBe(`ran 0 0 0 underReviewAmount:${worth}.00`);
        console.info("l: what a person was asked about");
      });
    } finally {
      vi.unstubAllEnvs();
      for (const stripe of stripes) await stripe.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
