import { createVerify, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as discoveryModule } from "@chase-sets/discovery";
import { createGoogleShoppingJobRunners } from "@chase-sets/discovery/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createGoogleMerchantApiClient,
  createGoogleMerchantServiceAccountAccessTokenProvider,
  createGoogleShoppingMerchantClient,
  loadGoogleMerchantConfig,
} from "@chase-sets/google-merchant";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { createWorkerRunnerLeaseName } from "@chase-sets/platform-runtime/worker-lease";
import { NATIVE_JOBS } from "../src/native-jobs";
import {
  all,
  barred,
  counts,
  gone,
  jobConfiguration,
  leased,
  payloadOf,
  putFeedRows,
  setUpJobs,
  target,
  withNativeJobs,
  type FeedRow,
} from "./native-google-shopping-jobs-test-support";

const lanes = {
  full: "discovery.google-shopping-full-sync-jobs",
  incremental: "discovery.google-shopping-incremental-sync-jobs",
  refresh: "discovery.google-shopping-diagnostics-jobs",
} as const;
type Lane = keyof typeof lanes;
/** How far the worker may go: nowhere, to a prepared request, or to Google. */
type Reach = "off" | "dry-run" | "live";
type Mode = "dry-run" | "live";
const tables = {
  jobsTable: "discovery_google_shopping_sync_jobs",
  eventsTable: "discovery_google_shopping_sync_job_events",
  notifyChannel: "discovery_google_shopping_sync_job_events",
};
/** All the lanes need of Discovery's tables. */
const grants = `GRANT SELECT,UPDATE ON discovery_google_shopping_feed_rows TO ${target};
    GRANT SELECT,UPDATE,DELETE ON discovery_google_shopping_incremental_sync_requests TO ${target};
    GRANT SELECT,INSERT,UPDATE ON discovery_google_shopping_sync_jobs TO ${target};
    GRANT SELECT,INSERT ON discovery_google_shopping_sync_job_events TO ${target}`;

// How the fixture reaches its Google. No row, job or event may hold any of it.
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const merchantAccountId = "5550001117";
const apiDataSourceId = "8880002229";
const credentialSecretName = "PARITY_MERCHANT_CREDENTIAL";
const approval = "parity-fixture-record";
const email = "parity@fixture.iam.gserviceaccount.test";
const token = "ya29." + randomBytes(24).toString("hex");
const secrets = [merchantAccountId, apiDataSourceId, credentialSecretName, email, token, privateKey.split("\n")[1]!];
const credentialAt = (base: string) =>
  JSON.stringify({ client_email: email, private_key: privateKey, token_uri: `${base}/token` });
/** Who asks for the jobs. */
const operator = {
  tenantId: "tnt_parity",
  audit: { performedByUserId: "usr_operator", forAccountId: "acc_operator" },
} as unknown as EventStoreContext;

/** What the stand-in answers to one request, beside what it usually would, once `first` is done. */
type Reply = Readonly<{
  status?: number;
  headers?: Readonly<Record<string, string>>;
  /** A text as it is, anything else as JSON. */
  body?: unknown;
  /** Without a word, or in the middle of the body. */
  hangsUp?: "at once" | "halfway";
  first?: () => Promise<unknown>;
}>;
/** Replies by request, such as "POST r1" or "sign-in", each list in the order they are asked for. */
type Script = Readonly<Record<string, readonly Reply[]>>;
type Asked = Readonly<{ about: string; url: string; headers: readonly (string | undefined)[]; body: unknown }>;

/** The row a question is about, from the product's id or the body. */
function rowOf(url: string, body: unknown) {
  const id = /\/accounts\/[^/]+\/product(?:Input)?s\/([^?]+)/u.exec(url)?.[1];
  const offer = id
    ? Buffer.from(id, "base64url").toString("utf8").replace("en~US~", "")
    : String((body as { offerId?: unknown } | null)?.offerId);
  return offer.replace("offer-", "");
}

/** Stands in for Google on this machine: it keeps what it was asked and answers from its script. */
async function startGoogle() {
  const asked: Asked[] = [];
  const signedIn: Record<string, unknown>[] = [];
  const failures: Error[] = [];
  let signIns = 0;
  let script: Script = {};
  let left = new Map<string, Reply[]>();

  /** A sign-in as any runtime should make it. */
  const signIn = ({ method, headers }: IncomingMessage, text: string) => {
    const form = new URLSearchParams(text);
    const [header = "", claims = "", signature = ""] = (form.get("assertion") ?? "").split(".");
    const read = (part: string) =>
      JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
    const { iat, exp, ...claimed } = read(claims);
    signIns += 1;
    signedIn.push({
      method,
      type: headers["content-type"],
      fields: [...form.keys()].sort(),
      grant: form.get("grant_type"),
      header: read(header),
      claimed,
      lasts: Number(exp) - Number(iat),
      now: Math.abs(Date.now() / 1_000 - Number(iat)) < 5,
      signed: createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, signature, "base64url"),
    });
    return { access_token: token, expires_in: 3_599, token_type: "Bearer" };
  };
  const usual = (method: string, row: string) => {
    const named = (kind: string) => `accounts/${merchantAccountId}/${kind}/en~US~offer-${row}`;
    if (method === "DELETE") return {};
    if (method !== "GET") return { name: named("productInputs"), product: named("products"), version: "12" };
    const destinationStatuses = [{ reportingContext: "SHOPPING_ADS", approvedCountries: ["US"] }];
    return { name: named("products"), productStatus: { destinationStatuses } };
  };
  const answer = async (request: IncomingMessage, text: string, response: ServerResponse) => {
    const { method = "", url = "", headers } = request;
    let [about, body]: [string, unknown] = ["sign-in", undefined];
    if (url === "/token") body = signIn(request, text);
    else {
      const said: unknown = text ? JSON.parse(text) : null;
      const row = rowOf(url, said);
      about = `${method} ${row}`;
      const signed = headers.authorization?.replace(token, "[token]");
      asked.push({ about, url, headers: [signed, headers["content-type"]], body: said });
      body = usual(method, row);
    }
    const reply = left.get(about)?.shift();
    await reply?.first?.();
    if (reply?.hangsUp === "at once") return request.socket.destroy();
    if (reply && "body" in reply) body = reply.body;
    const words = typeof body === "string" ? body : JSON.stringify(body);
    const length = { "content-length": String(Buffer.byteLength(words) + (reply?.hangsUp ? 100 : 0)) };
    response.writeHead(reply?.status ?? 200, { "content-type": "application/json", ...length, ...reply?.headers });
    if (reply?.hangsUp) return response.write(words, () => request.socket.destroy());
    response.end(words);
  };
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      answer(request, Buffer.concat(parts).toString("utf8"), response).catch((error: Error) => {
        failures.push(error);
        request.socket.destroy();
      });
    });
  });
  // A connection the incumbent keeps for longer than a test takes to come back to it.
  server.keepAliveTimeout = 120_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rewind = () => {
    left = new Map(Object.entries(script).map(([about, replies]) => [about, [...replies]]));
  };
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    says: (next: Script) => {
      script = next;
      rewind();
    },
    /** What was asked since the last look, and how often someone signed in. The script starts over. Throws what `first` did. */
    look: () => {
      rewind();
      if (failures[0]) throw failures[0];
      const seen = { asked: asked.splice(0), signIns };
      signIns = 0;
      return seen;
    },
    signedIn,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
type Google = Awaited<ReturnType<typeof startGoogle>>;
const questions = (asked: readonly Asked[]) => asked.map(({ about }) => about).join(", ") || "nothing asked";

/** One runtime's own copy of everything. */
const sideOf = (db: PgTransactionalPool, control: PgTransactionalPool) => ({
  db,
  control,
  services: discoveryModule.createServices(createProjectionAwarePool(db), {}),
});
type Side = ReturnType<typeof sideOf>;

/** The worker's own runner of a lane, which reaches this Google. */
function incumbent(lane: Lane, reach: Reach, { services }: Side, { base }: Google) {
  const secretResolver = (name: string) => (name === credentialSecretName ? credentialAt(base) : undefined);
  const googleMerchant = loadGoogleMerchantConfig({
    syncEnabled: reach !== "off",
    dryRun: reach === "dry-run",
    merchantAccountId,
    apiDataSourceId,
    targetCountry: "US",
    contentLanguage: "en",
    feedLabel: "US",
    credentialSecretName,
    productionSyncApprovalReference: reach === "live" ? approval : null,
  });
  const runners = createGoogleShoppingJobRunners({
    services: { discovery: services },
    config: {
      googleMerchant,
      googleShoppingMaintenanceIntervalMs: null,
      googleShoppingMaintenanceBatchSize: 100,
      googleShoppingRefreshWindowDays: 25,
      googleShoppingDiagnosticsIntervalMs: null,
      googleShoppingDiagnosticsBatchSize: 100,
      googleShoppingDiagnosticsPreviousIssueChunkSize: 2,
      workerId: "google-shopping-lanes-incumbent",
      leaseTtlMs: 20_000,
    },
    ports: {
      googleShoppingMerchantClientForMode: (mode: Mode) => {
        // The worker's own binding decides what is allowed. A live one names Google's address itself, so the
        // same client is made again for the stand-in's.
        const client = createGoogleShoppingMerchantClient(googleMerchant, mode, undefined, secretResolver);
        if (mode === "dry-run" || !googleMerchant.syncEnabled) return client;
        return createGoogleMerchantApiClient({
          config: googleMerchant,
          baseUrl: base,
          accessTokenProvider: createGoogleMerchantServiceAccountAccessTokenProvider({
            credentialSecretName,
            secretResolver,
          }),
        });
      },
    },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual(
    Object.values(lanes).map((name) => ({ name: `job:${name}.lane-1`, kind: "job", leaseName: undefined })),
  );
  return runners[Object.keys(lanes).indexOf(lane)]!;
}

const iso = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
// Every column of each job but its name, its owner's and its times, which are judged by whether they are there.
const jobsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(job)-ARRAY['job_id','claim_owner_id','claimed_until','next_eligible_at','created_at','started_at','completed_at','updated_at'] AS job,
        claim_owner_id IS NULL AS unowned,claimed_until IS NULL AS unclaimed,started_at IS NULL AS unstarted,completed_at IS NULL AS uncompleted
        FROM discovery_google_shopping_sync_jobs AS job ORDER BY created_at,job_id`,
  );
// What a job's readers were told of it, whose times must be the job's own.
const eventsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT event.sequence,event.event_name,event.snapshot-ARRAY['jobId','createdAt','startedAt','completedAt','updatedAt'] AS snapshot,
        event.snapshot->>'jobId'=job.job_id AS own,
        event.snapshot->>'createdAt'=to_char(job.created_at AT TIME ZONE 'UTC',${iso}) AS created,
        event.snapshot->>'startedAt'=to_char(job.started_at AT TIME ZONE 'UTC',${iso}) AS started,
        event.snapshot->>'completedAt'=to_char(job.completed_at AT TIME ZONE 'UTC',${iso}) AS completed,
        event.snapshot->>'updatedAt'~'^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' AS updated
        FROM discovery_google_shopping_sync_job_events AS event JOIN discovery_google_shopping_sync_jobs AS job USING (job_id)
        ORDER BY job.created_at,job_id,event.sequence`,
  );
/** A time of this test, in microseconds. */
const recent = (value: unknown) => {
  const time = typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:]+(?:\.(\d+))?(?:Z|[+-]\d\d:\d\d)$/u.exec(value);
  if (!time) return null;
  const at = Date.parse(time[0]);
  return Date.now() - at < 600_000 ? at * 1_000 + Number((time[1] ?? "").slice(3).padEnd(3, "0")) : null;
};
/** Every column of the feed, a row's own times of this test by their order. */
async function feedOf(db: PgQueryable) {
  const rows = await all(
    db,
    "SELECT to_jsonb(feed)-'created_at' AS feed FROM discovery_google_shopping_feed_rows AS feed ORDER BY row_id",
  );
  return rows.map(({ feed }) => {
    const times = new Set<number>();
    JSON.stringify(feed, (_, value: unknown) => {
      const at = recent(value);
      if (at !== null) times.add(at);
      return value;
    });
    const order = [...times].sort((a, b) => a - b);
    return JSON.parse(
      JSON.stringify(feed, (_, value: unknown) => {
        const at = recent(value);
        return at === null ? value : `now ${order.indexOf(at) + 1}`;
      }),
    ) as Record<string, unknown>;
  });
}
const requestsOf = (db: PgQueryable) =>
  all(
    db,
    "SELECT listing_id,reasons FROM discovery_google_shopping_incremental_sync_requests ORDER BY requested_at,listing_id",
  );

/** Each number there is, by its name. */
const numbers = (of: unknown) =>
  Object.entries((of ?? {}) as Record<string, unknown>).flatMap(([name, n]) =>
    typeof n === "number" && n > 0 ? [`${name} ${n}`] : [],
  );
/** Each job, with what became of its rows, and of those Google was asked about in brackets. */
async function jobsSaid(db: PgQueryable) {
  const jobs = await all(
    db,
    `SELECT job_kind,status,attempt_count,payload->>'mode' AS mode,progress,result->'diagnostics' AS checks,error_message
      FROM discovery_google_shopping_sync_jobs ORDER BY created_at,job_id`,
  );
  return jobs
    .map(({ job_kind, status, attempt_count, mode, progress, checks, error_message }) => {
      const { completed, total, ...done } = progress as Record<string, unknown>;
      return [
        ...[job_kind, mode, status, `${String(completed)}/${String(total)}`, ...numbers(done)],
        ...(checks ? [`[${numbers(checks).join(" ")}]`] : []),
        ...(attempt_count === 1 ? [] : [`attempt ${String(attempt_count)}`]),
        ...(error_message ? [`"${String(error_message)}"`] : []),
      ].join(" ");
    })
    .join("; ");
}
/** Each row written in this test: what it says, and of those asked about the issues there are, ? behind a new code, and were. */
async function rowsSaid(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT row_id,sync_status,diagnostic_status,last_sync_error_code,diagnostic_issues,
        COALESCE(last_diagnostic_at>now()-interval '10 minutes',false) AS checked
      FROM discovery_google_shopping_feed_rows WHERE updated_at>now()-interval '10 minutes' ORDER BY row_id`,
  );
  return rows
    .map(({ row_id, sync_status, diagnostic_status, last_sync_error_code, diagnostic_issues, checked }) => {
      const known = Array.isArray(diagnostic_issues)
        ? (diagnostic_issues as { code: string; known: boolean; resolvedAt: string | null }[])
        : [];
      const issues = checked
        ? known.map(({ code, known, resolvedAt }) => (resolvedAt ? "-" : "+") + code + (known ? "" : "?"))
        : [];
      const code = (last_sync_error_code as string | null)?.slice(0, 40);
      const says = [row_id, checked ? diagnostic_status : sync_status, code, ...issues];
      return says.filter(Boolean).join(" ");
    })
    .join("; ");
}

/** Hears of each job event as those who wait for one do. */
async function hearJobs(raw: PgTransactionalPool) {
  const listener = (await raw.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
    on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
  };
  const heard: { payload?: { jobId: string }; drain?: number; emittedAt?: string }[] = [];
  let wake = () => {};
  listener.on("notification", (message) => {
    heard.push(JSON.parse(message.payload ?? "null") as (typeof heard)[number]);
    wake();
  });
  await listener.query("LISTEN " + tables.notifyChannel);
  let drains = 0;
  return {
    /** What the runtime of these tables notified since the last look, its jobs by their place. */
    since: async (db: PgQueryable) => {
      // Notifications arrive in the order of their commits, so those before this one have arrived with it.
      const drain = ++drains;
      await raw.query("SELECT pg_notify($1,$2)", [tables.notifyChannel, JSON.stringify({ drain })]);
      while (!heard.some((message) => message.drain === drain))
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      const ids = await all(db, "SELECT job_id FROM discovery_google_shopping_sync_jobs ORDER BY created_at,job_id");
      return heard
        .splice(0)
        .filter((message) => message.drain === undefined)
        .map(({ emittedAt, payload, ...message }) => ({
          ...message,
          payload: { ...payload, jobId: ids.findIndex(({ job_id }) => job_id === payload?.jobId) },
          iso: new Date(String(emittedAt)).toISOString() === emittedAt,
        }));
    },
    close: () => listener.release(),
  };
}

const everyLane = Object.keys(lanes) as Lane[];
/** What a lane asks of a row whose price changed. */
const about = (lane: Lane, id: string) => `${{ full: "POST", incremental: "PATCH", refresh: "GET" }[lane]} ${id}`;
/** Of a row whose payload is not the one Google was sent. */
const newer = { hash: "newer" };
/** What Google tells of a product when it is asked once. */
const product = (row: string, productStatus: unknown): Script => ({
  [`GET ${row}`]: [{ body: { name: `accounts/${merchantAccountId}/products/en~US~offer-${row}`, productStatus } }],
});
const issue = (code: unknown, more: Readonly<Record<string, unknown>> = {}) => ({
  code,
  severity: "DEMOTED",
  resolution: "merchant_action",
  attribute: "price",
  reportingContext: "SHOPPING_ADS",
  description: "Missing value [price]",
  detail: "Add a price to the product",
  documentation: "https://support.google.test/merchants/answer/6324371",
  applicableCountries: ["US", "CA"],
  ...more,
});
/** An issue as a row holds it since an earlier look. */
const held = (code: unknown, more: Readonly<Record<string, unknown>> = {}) =>
  issue(code, {
    firstSeenAt: "2026-11-01T08:00:00.000Z",
    lastSeenAt: "2026-12-01T08:00:00.000Z",
    resolvedAt: null,
    known: true,
    ...more,
  });
const ended = { resolvedAt: "2026-12-02T08:00:00.000Z" };
/** What the native lanes write to a row whose outcome the database refused. */
const unsaid = {
  sync: "Google Shopping sync row failed.",
  refresh: "Google Shopping diagnostics refresh failed.",
};
/** A listing to sync, and why. */
type Wanted = readonly [listing: string, reasons?: readonly string[]];

const config = jobConfiguration();
it.skipIf(!config)(
  "tells and asks Google of the feed natively with the incumbent's questions, rows, jobs, events, notifications, refusals and handback",
  async () => {
    if (!config) throw new Error("missing Google Shopping sync fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const heard = await hearJobs(pools.admin);
    const google = await startGoogle();
    const actualFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (address: string, request?: RequestInit) => {
      if (!address.startsWith(google.base + "/")) throw new Error("the incumbent asked someone else");
      return actualFetch(address, request);
    });
    try {
      const { native, control, inc, otherControl, logins } = await setUpJobs(pools.admin, config, grants);
      const [ours, theirs] = [sideOf(native, control), sideOf(inc, otherControl)];
      const sides = [ours, theirs];
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const { db } of sides) await db.query(sql, values);
      };
      const rows = async (...given: FeedRow[]) => {
        const now = Date.now();
        for (const { db } of sides) await putFeedRows(db, given, now);
      };
      const receipts: string[] = [];
      const note = (tag: string, ...parts: string[]) => {
        receipts.push(`${tag}=${parts.filter(Boolean).join(" | ")}`);
        console.info(receipts.at(-1));
      };

      /** Queues a lane's job as those who ask for one do, which here is saved after every row. */
      const queue = async (lane: Lane, mode: Mode, wanted: readonly Wanted[] = [], batchSize = 1) => {
        for (const { db, services } of sides) {
          const sync = services.googleShoppingSync;
          if (lane === "full") await sync.enqueueFullSyncJob({ mode, batchSize }, operator);
          else if (lane === "refresh") await sync.enqueueDiagnosticsRefreshJob({ mode, batchSize }, operator);
          else
            await createPostgresDurableJobStore<unknown, unknown, unknown>(db, tables).enqueue({
              jobId: `job_${randomUUID()}`,
              jobKind: "incremental-sync",
              payload: {
                mode,
                batchSize,
                listingIds: wanted.map(([listing]) => listing),
                reasonsByListingId: Object.fromEntries(wanted.filter(([, reasons]) => reasons)),
                requestedByUserId: operator.audit.performedByUserId,
                requestedForAccountId: operator.audit.forAccountId,
              },
              progress: {
                phase: "queued",
                completed: 0,
                total: wanted.length,
                currentRowId: null,
                submitted: 0,
                skipped: 0,
                deleted: 0,
                failed: 0,
                excluded: 0,
                message: "Google Shopping incremental sync queued.",
              },
              eventContext: operator,
            });
        }
      };
      /** A live job of three rows whose price changed. */
      const three = async (lane: Lane, letter: string, batchSize?: number) => {
        const ids = [1, 2, 3].map((n) => `${letter}${n}`);
        await rows(...ids.map((id) => ({ id, ...newer })));
        await queue(
          lane,
          "live",
          ids.map((id) => [id, ["price"]]),
          batchSize,
        );
      };
      /** Changes that ask for a sync, each due in so many minutes. */
      const changed = async (...given: (readonly [listing: string, reasons: unknown, minutes?: number])[]) => {
        for (const [listing, reasons, minutes = -1] of given)
          await onBoth(
            `INSERT INTO discovery_google_shopping_incremental_sync_requests (listing_id,reasons,not_before)
              VALUES ($1,$2::jsonb,now()+$3*interval '1 minute')`,
            [listing, JSON.stringify(reasons), minutes],
          );
      };
      const merchant = (reach: Reach) => ({
        reach,
        account: merchantAccountId,
        dataSource: apiDataSourceId,
        country: "US",
        language: "en",
        feedLabel: "US",
        secretName: credentialSecretName,
        approval,
        credential: credentialAt(google.base),
        base: google.base,
      });

      const sample = { job: "full", interval: 1, merchant: merchant("off") };
      await withNativeJobs(config, logins, { input: sample, secrets }, async (probe) => {
        /** A pass of the native lane. Its receipt names jobs by their place. */
        const run = async (lane: Lane, reach: Reach = "live", more: Readonly<Record<string, unknown>> = {}) => {
          // The worker asks this first, and gives the host no pass without a row.
          const asked = await all(native, NATIVE_JOBS[`job:${lanes[lane]}.lane-1`].pendingSql);
          const receipt = await probe.run({ job: lane, interval: 1, merchant: merchant(reach), ...more });
          if (receipt.startsWith("ran ")) expect(asked.length, receipt).toBe(receipt === "ran 0 0 0" ? 0 : 1);
          const jobs = await all(
            native,
            "SELECT job_id FROM discovery_google_shopping_sync_jobs ORDER BY created_at,job_id",
          );
          return jobs.reduce((said, { job_id }, i) => said.replace(String(job_id), `job ${i + 1}`), receipt);
        };
        /** The incumbent's lane under its lease, until it finds nothing to do or is told to stop. */
        const ts = async (lane: Lane, reach: Reach = "live", side = theirs, stop?: AbortSignal) => {
          const runner = incumbent(lane, reach, side, google);
          const lease = createWorkerRunnerLeaseName(runner);
          const ran = await leased(side.control, lease, `incumbent-${randomUUID()}`, async (context) => {
            const signals = [context.signal, stop].filter((signal) => signal !== undefined);
            const given = { ...context, signal: AbortSignal.any(signals) };
            for (let processed = 0; ; ) {
              const turn = await runner.runOnce(given);
              if (turn.processed === 0) return processed;
              processed += turn.processed;
            }
          });
          return ran ? `processed ${ran.done}` : "contended";
        };
        /** Whose pass Google is hearing of. */
        let now = ours;
        const worker = (lane: Lane) => (now === ours ? run(lane) : ts(lane));
        /** No row, job or event may tell how Google is reached. */
        const discreet = async (tag: string) => {
          const told = await all(
            native,
            `SELECT said FROM (SELECT to_jsonb(feed)::text AS said FROM discovery_google_shopping_feed_rows AS feed
                UNION ALL SELECT to_jsonb(job)::text FROM discovery_google_shopping_sync_jobs AS job
                UNION ALL SELECT to_jsonb(event)::text FROM discovery_google_shopping_sync_job_events AS event) AS every
              WHERE EXISTS (SELECT FROM unnest($1::text[]) AS secret WHERE position(secret IN said)>0)`,
            [secrets],
          );
          expect(told.length, tag).toBe(0);
        };
        const signIns: number[] = [];
        const signedIn = (...times: number[]) => {
          signIns.push(...times);
          return `signed in ${times.join(" ")}`;
        };
        /** The native lane's pass and the incumbent's over the same rows: they ask, write and tell the same. */
        const both = async (tag: string, lane: Lane, reach: Reach = "live", eventful = true) => {
          await heard.since(native);
          now = ours;
          const ran = await run(lane, reach);
          const mine = { ...google.look(), told: await heard.since(native) };
          now = theirs;
          const processed = await ts(lane, reach);
          const its = { ...google.look(), told: await heard.since(inc) };
          now = ours;
          google.says({});
          note(
            tag,
            ran,
            processed,
            signedIn(mine.signIns, its.signIns),
            questions(mine.asked),
            await jobsSaid(native),
            await rowsSaid(native),
          );
          expect(mine.asked, tag).toEqual(its.asked);
          for (const read of [jobsOf, feedOf, requestsOf, ...(eventful ? [eventsOf, counts] : [])])
            expect(await read(native), tag).toEqual(await read(inc));
          if (eventful) expect(mine.told, tag).toEqual(its.told);
          await discreet(tag);
        };
        /** What passes over the native tables alone came to, where the two differ or take turns. */
        const left = async (tag: string, ...ran: string[]) => {
          const seen = google.look();
          google.says({});
          note(
            tag,
            ...ran,
            signedIn(seen.signIns),
            questions(seen.asked),
            await jobsSaid(native),
            await rowsSaid(native),
          );
          await discreet(tag);
        };
        /** A worker that ended is gone, and what it held has lapsed. */
        const later = async () => {
          // The server notices a process that died only when it answers it.
          while ((await all(native, "SELECT FROM pg_stat_activity WHERE usename=$1", [target])).length) await delay(20);
          await control.query("DELETE FROM platform_control_leases");
          await native.query(
            `UPDATE discovery_google_shopping_sync_jobs SET next_eligible_at=now(),claimed_until=claimed_until-interval '1 hour'
              WHERE status IN ('queued','running')`,
          );
        };

        // One worker runs a lane at a time, and no job is nothing to do.
        for (const lane of everyLane) {
          const lease = `job:job:${lanes[lane]}.lane-1`;
          const mine = await leased(control, lease, "another-worker", () => run(lane));
          const its = await leased(otherControl, lease, "another-worker", () => ts(lane));
          note(`a-${lane}-held`, mine!.done, its!.done);
          await both(`a-${lane}-empty`, lane);
        }

        // Only a live job of a worker that may send does. Every other one sends nothing and writes to no row but
        // the live one that finds the sync turned off, and one that may only prepare refuses a live job.
        for (const lane of everyLane)
          for (const [reach, mode] of [
            ["off", "dry-run"],
            ["off", "live"],
            ["dry-run", "dry-run"],
            ["dry-run", "live"],
            ["live", "dry-run"],
          ] as const) {
            await rows(
              { id: "r1", sent: null },
              { id: "r2" },
              { id: "r3", ...newer },
              { id: "r4", ...gone },
              { id: "r5", ...barred, sent: null },
              { id: "r6", hash: null },
            );
            const listings = ["r1", "r2", "r3", "r4", "r5", "r6", "nobody"];
            await queue(
              lane,
              mode,
              listings.map((id) => [id, ["image"]]),
              2,
            );
            await both(`b-${lane}-${reach}-${mode}`, lane, reach);
          }
        console.info("b: how far a worker may go");

        // What a full sync does with a row, by what Google was last told of it.
        await rows(
          { id: "c01", sent: null },
          { id: "c02" },
          { id: "c03", ...newer },
          { id: "c04", deleted: 2 },
          { id: "c05", ...gone },
          { id: "c06", ...barred },
          { id: "c07", ...gone, ...barred },
          { id: "c08", ...gone, deleted: 2 },
          { id: "c09", ...barred, sent: null },
          { id: "c10", payload: null },
          { id: "c11", hash: null },
          { id: "c12", hash: "" },
          { id: "c13", ...newer, payload: JSON.stringify(payloadOf("c13")) },
          { id: "c14", sent: "" },
          { id: "c15", ...gone, sent: "" },
          { id: "c16", ...gone, payload: null },
          { id: "c17", ...newer },
        );
        await queue("full", "live");
        // A row that is gone from the feed since the job was queued.
        await onBoth("DELETE FROM discovery_google_shopping_feed_rows WHERE row_id='c17'");
        await both("c-which", "full");
        await queue("full", "live");
        await both("c-again", "full");
        console.info("c: which rows");

        // What a product says, and the amounts that are none.
        const payload = (id: string, more: Readonly<Record<string, unknown>>) => ({
          id,
          ...newer,
          payload: { ...payloadOf(id), ...more },
        });
        const priced = (id: string, priceAmount: string) => payload(id, { priceAmount });
        await rows(
          payload("d01", {
            availability: "out of stock",
            condition: "new",
            brand: "Nintendo",
            gtin: "0820650853449",
            mpn: "PKM-58",
            identifierExists: true,
            productType: "Trading Cards > Pokemon",
            googleProductCategory: "216",
            productDetails: [{ sectionName: "Card", attributeName: "Set", attributeValue: "Base Set" }],
            shipping: { country: "US", service: "Standard", price: { amount: "4.99", currencyCode: "USD" } },
            returnPolicyLabel: "thirty_days",
          }),
          payload("d02", { shipping: { country: "US" } }),
          priced("d03", "12"),
          priced("d04", " 7.5 "),
          priced("d05", "0"),
          priced("d06", "0.000001"),
          priced("d07", "123456789012345678901"),
          payload("d08", { description: null, brand: null, gtin: null, productDetails: null, shipping: null }),
          payload("d09", { title: 'ピカチュウ 😀 "58\\102" \u2028', condition: "refurbished", gtin: "" }),
          ...["12.", ".5", "-1", "1,000.00", "1.1234567", ""].map((amount, i) => priced(`d${10 + i}`, amount)),
          payload("d16", { shipping: { country: "US", price: { amount: "free", currencyCode: "USD" } } }),
        );
        await queue("full", "live");
        await both("d-payloads", "full");
        console.info("d: payloads");

        // An incremental sync goes by its listings in their order, and by why each was asked for.
        const listed = (id: string, row: Partial<FeedRow> = {}) => ({ id, listing: "listing-" + id, ...row });
        await rows(
          listed("e01"),
          listed("e02", newer),
          listed("e03", { ...newer, payload: { ...payloadOf("e03"), availability: "out of stock" } }),
          listed("e04", newer),
          listed("e05", newer),
          listed("e06", newer),
          listed("e07", newer),
          listed("e08"),
          listed("e09", { sent: null }),
          listed("e10", { deleted: 2 }),
          listed("e11", gone),
          listed("e12", { ...barred, sent: null }),
          listed("e13", { ...newer, payload: { ...payloadOf("e13"), priceAmount: "free" } }),
          listed("e14", { payload: null }),
        );
        await queue("incremental", "live", [
          ["listing-e07"],
          ["listing-e02", ["price"]],
          ["nobody", ["price"]],
          ["listing-e11", ["price"]],
          ["listing-e05", ["price", "image"]],
          ["listing-e01", ["price"]],
          ["listing-e13", ["price"]],
          ["listing-e03", ["availability"]],
          ["listing-e09", ["price"]],
          ["listing-e12", ["price"]],
          ["listing-e04", ["seller-availability", "price"]],
          ["listing-e14", ["price"]],
          ["listing-e08", ["scheduled-refresh"]],
          ["listing-e10", ["price"]],
          ["listing-e06", []],
        ]);
        await both("e-reasons", "incremental");
        console.info("e: reasons");

        // With no job to do, the incremental lane queues what changed and is due.
        await rows({ id: "f4", ...newer });
        await changed(["f4", ["price"], 60]);
        await both("f-none-due", "incremental");
        for (const reach of ["live", "dry-run", "off"] as const) {
          await rows(...["f1", "f2", "f3", "f4"].map((id) => ({ id, ...newer })));
          await changed(
            ["f1", ["price", "bogus", "price"]],
            ["f2", JSON.stringify(["image", "availability"])],
            ["f3", { price: true }],
            ["f4", ["price"], 60],
          );
          await both(`f-due-${reach}`, "incremental", reach);
        }
        await rows({ id: "f1", ...newer }, { id: "f5", ...newer });
        await queue("incremental", "live", [["f5", ["image"]]]);
        await changed(["f1", ["price"]]);
        await both("f-after-another", "incremental");
        console.info("f: changes that are due");

        // Whatever Google answers, a row says what became of it.
        const changedRows = (letter: string, many: number) =>
          Array.from({ length: many }, (_, i) => ({ id: letter + String(i + 1).padStart(2, "0"), ...newer }));
        await rows(...changedRows("g", 14), { id: "g15", ...gone }, { id: "g16", ...gone });
        await queue("full", "live");
        const named = `accounts/${merchantAccountId}/dataSources/${apiDataSourceId}`;
        google.says({
          "POST g01": [
            {
              status: 400,
              headers: { "x-request-id": "request-1", "x-google-request-id": "request-2" },
              body: {
                error: {
                  code: 400,
                  status: "INVALID_ARGUMENT",
                  message: `${named} refused ${credentialSecretName}, account ${merchantAccountId}.`,
                  details: [
                    {
                      "@type": "type.google.test/ErrorInfo",
                      reason: "BAD_OFFER",
                      metadata: { source: named, body: named },
                    },
                    [named, 1.0, null, true],
                    credentialSecretName,
                  ],
                },
              },
            },
          ],
          "POST g02": [
            {
              status: 401,
              headers: { "x-google-request-id": "request-3" },
              body: { error: { code: 401, status: "UNAUTHENTICATED", message: "The token is not valid." } },
            },
          ],
          "POST g03": [{ status: 403, headers: { "content-type": "text/plain" }, body: " Not for this account.\n" }],
          "POST g04": [{ status: 404, body: { error: { code: " Not Found / 404! ", message: "  " } } }],
          "POST g05": [{ status: 410, body: { status: "GONE", message: "It was here.", details: "not a list" } }],
          "POST g06": [{ status: 422, body: { error: "unprocessable", message: "Not an object." } }],
          "POST g07": [{ status: 400, body: "" }],
          "POST g08": [{ body: "" }],
          "POST g09": [{ body: "<html>Fine</html>" }],
          "POST g10": [{ body: null }],
          "POST g11": [{ body: [{ name: "listed" }] }],
          "POST g12": [
            { status: 400, body: { error: { status: "code_".repeat(50), message: "x".repeat(999) + "😀" } } },
          ],
          "POST g13": [{ hangsUp: "at once" }],
          "POST g14": [{ hangsUp: "halfway" }],
          "DELETE g15": [{ status: 404, body: { error: { code: 404, status: "NOT_FOUND", message: "Unknown." } } }],
          "DELETE g16": [{ hangsUp: "at once" }],
        });
        await both("g-answers", "full");
        console.info("g: answers");

        // A refusal that may pass is met with the same request, three times at most.
        await rows(...changedRows("h", 4));
        await queue("full", "live");
        google.says({
          "POST h01": [{ status: 503 }, { status: 429, body: { error: { status: "RESOURCE_EXHAUSTED" } } }, {}],
          "POST h02": [{ status: 500, body: "" }, {}],
          "POST h03": [{ status: 502 }, { status: 504 }, { status: 503 }],
          "POST h04": [{ status: 408 }, { status: 400, body: "" }],
        });
        await both("h-again", "full");
        console.info("h: refusals that pass");

        // No sign-in, no question: each row says why, and the next one tries again.
        for (const [tag, reply] of Object.entries<Reply>({
          "no-token": { body: { expires_in: 3_599 } },
          "empty-token": { body: { access_token: "", expires_in: 3_599 } },
          failed: { status: 500, body: "" },
          refused: { status: 400, body: { error: "invalid_grant" } },
          page: { body: "<html>Sign in</html>" },
          "hung-up": { hangsUp: "at once" },
          // A token is not used in its last five minutes, and lasts an hour when nothing is said.
          short: { body: { access_token: token, expires_in: 60 } },
          unsaid: { body: { access_token: token } },
        })) {
          await rows(...changedRows("i", 2));
          await queue("full", "live");
          google.says({ "sign-in": [reply, reply] });
          await both(`i-${tag}`, "full");
        }
        console.info("i: sign-ins");

        // What maintenance found, asked for by an operator.
        await rows({ id: "j1" }, { id: "j2", ...gone, updated: 3 }, { id: "j3", ...barred, updated: 2 });
        for (const { services } of sides)
          await services.googleShoppingSync.enqueueMaintenanceSyncJob({ mode: "live" }, operator);
        await both("j-maintenance", "incremental");
        console.info("j: maintenance");

        // What Google makes of a product, beside the issues its row held.
        const stored = [
          "text",
          null,
          {},
          [],
          held(5),
          held(" missing_price ", { known: "yes" }),
          held("ended", { ...ended, known: undefined }),
        ];
        await rows(
          { id: "k01", ...gone },
          { id: "k02" },
          { id: "k03" },
          { id: "k04" },
          { id: "k05" },
          { id: "k06", issues: [held("missing_shipping"), held("image_too_small", ended)] },
          {
            id: "k07",
            issues: [held("image_too_small", ended), held("missing_shipping", { applicableCountries: ["CA", "US"] })],
          },
          { id: "k08", issues: stored },
          { id: "k09", diagnosed: "approved" },
          { id: "k10" },
          { id: "k11", issues: JSON.stringify([held("missing_price"), held("invalid_gtin")]) },
          { id: "k12" },
          { id: "k13", sent: null },
          { id: "k14", ...gone, deleted: 2 },
        );
        await queue("refresh", "live");
        const listing = { reportingContext: "SHOPPING_ADS", approvedCountries: ["US"] };
        const odd = '"score":1.0,"large":12345678901234567890,"small":1e-7,"round":1E3,"none":-0,"half":0.50';
        google.says({
          ...product("k02", { destinationStatuses: [{ reportingContext: "SHOPPING_ADS", pendingCountries: ["US"] }] }),
          ...product("k03", {
            destinationStatuses: [listing],
            itemLevelIssues: [issue("policy_violation", { severity: "disapproved", applicableCountries: ["US", 7] })],
          }),
          ...product("k04", {
            destinationStatuses: [listing],
            itemLevelIssues: ["text", null, issue("  brand_new_code "), issue(" Invalid_GTIN ", { detail: " " })],
          }),
          ...product("k05", undefined),
          ...product("k07", {
            destinationStatuses: [listing],
            itemLevelIssues: [issue("missing_shipping"), issue("image_too_small")],
          }),
          "GET k09": [{ status: 404, body: { error: { code: 404, status: "NOT_FOUND", message: "Unknown." } } }],
          "GET k10": [{ hangsUp: "at once" }],
          "GET k12": [
            {
              body: `{"name":"listed","productStatus":{"destinationStatuses":[{"reportingContext":"SHOPPING_ADS",${odd}}]}}`,
            },
          ],
        });
        await both("k-look", "refresh");
        await queue("refresh", "live");
        await both("k-again", "refresh");
        console.info("k: diagnostics");

        // More rows than a page has. How often a job is saved here depends on the time it takes.
        await rows(
          ...Array.from({ length: 120 }, (_, i) => ({
            id: `l${1_000 + i}`,
            ...[{}, newer, { ...barred, sent: null }][i % 3],
          })),
        );
        for (const lane of ["full", "refresh"] as const) {
          await queue(lane, "dry-run", [], 100);
          await both(`l-${lane}-pages`, lane, "dry-run", false);
        }
        console.info("l: pages");

        // A job that was tried ten times is not tried again.
        await rows({ id: "m1", ...newer });
        for (let n = 0; n < 3; n++) await queue("full", "live");
        const place = (n: number) =>
          `(SELECT job_id FROM discovery_google_shopping_sync_jobs ORDER BY created_at OFFSET ${n} LIMIT 1)`;
        await onBoth(`UPDATE discovery_google_shopping_sync_jobs SET attempt_count=10 WHERE job_id=${place(0)}`);
        await onBoth(
          `UPDATE discovery_google_shopping_sync_jobs SET attempt_count=10,status='running',started_at=created_at,
            claim_owner_id='lost-worker',claimed_until=created_at WHERE job_id=${place(1)}`,
        );
        await both("m-spent", "full");
        console.info("m: attempts");

        // A change waits for no job that the lane could not take: not for one whose time has not come, nor for one
        // another worker has.
        await rows({ id: "m1", ...newer }, { id: "m2", ...newer });
        for (let n = 0; n < 2; n++) await queue("incremental", "live", [["m2", ["price"]]]);
        await onBoth(
          `UPDATE discovery_google_shopping_sync_jobs SET attempt_count=1,next_eligible_at=now()+interval '1 hour' WHERE job_id=${place(0)}`,
        );
        await onBoth(
          `UPDATE discovery_google_shopping_sync_jobs SET attempt_count=1,status='running',started_at=created_at,
            claim_owner_id='another-worker',claimed_until=now()+interval '1 hour' WHERE job_id=${place(1)}`,
        );
        await changed(["m1", ["price"]]);
        await both("m-elsewhere", "incremental");
        console.info("m: attempts and jobs nobody can take");

        // Another worker takes the claim while Google answers: nothing more is written for it.
        for (const lane of everyLane) {
          await three(lane, "n");
          const taken = () =>
            now.db.query("UPDATE discovery_google_shopping_sync_jobs SET claim_owner_id='another-worker'");
          google.says({ [about(lane, "n2")]: [{ first: taken }] });
          await both(`n-${lane}-taken`, lane);
        }
        console.info("n: lost claims");

        // Each runtime goes on with a job the other left at its second row.
        for (const lane of everyLane) {
          await three(lane, "o");
          const stop = new AbortController();
          google.says({ [about(lane, "o2")]: [{ first: async () => stop.abort() }] });
          const stopped = await ts(lane, "live", ours, stop.signal);
          await later();
          await left(`o-${lane}-stopped`, stopped, await run(lane));

          for (const [tag, next] of [
            ["crashed", () => run(lane)],
            ["handed-back", () => ts(lane, "live", ours)],
          ] as const) {
            await three(lane, "o");
            google.says({ [about(lane, "o2")]: [{ first: async () => probe.crash() }] });
            const crashed = await run(lane);
            await later();
            await left(`o-${lane}-${tag}`, crashed, await next());
          }
        }
        console.info("o: stops, crashes and handback");

        // While a lane waits for Google it holds no transaction, no other worker runs it, and the other lanes go on.
        await rows({ id: "x1", ...newer });
        await queue("full", "live");
        await queue("incremental", "live", [["x1", ["price"]]]);
        const meanwhile: string[] = [];
        const others = async () => {
          const working = "SELECT FROM pg_stat_activity WHERE usename=$1 AND state<>'idle'";
          expect(await all(native, working, [target])).toEqual([]);
          meanwhile.push(await worker("full"), await worker("incremental"));
        };
        google.says({ "POST x1": [{ first: others }] });
        await both("x-together", "full");
        note("x-meanwhile", ...meanwhile);
        console.info("x: lanes at once");

        // Of a row whose outcome the database will not take, only the row fails. It is refused in the
        // words the native lane has for that.
        const refusing = (when: string, state: string, words = "refused", first = "") =>
          `CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
              ${first} RAISE EXCEPTION '${words}' USING ERRCODE='${state}'; END $$;
            CREATE TRIGGER refuse BEFORE UPDATE ON discovery_google_shopping_feed_rows FOR EACH ROW
              WHEN (${when}) EXECUTE FUNCTION refuse()`;
        const accepting = "DROP FUNCTION refuse() CASCADE";
        for (const lane of everyLane) {
          await three(lane, "r");
          await onBoth(
            lane === "refresh"
              ? refusing("NEW.row_id='r2' AND NEW.last_sync_error_code IS NULL", "P0001", unsaid.refresh)
              : refusing("NEW.row_id='r2' AND NEW.sync_status<>'failed'", "23514", unsaid.sync),
          );
          await both(`r-${lane}`, lane);
          await onBoth(accepting);
        }
        // Likewise of a delete, and of what Google itself refused.
        await rows({ id: "r1", ...gone }, { id: "r2", ...newer }, { id: "r3", ...newer });
        await queue("full", "live");
        await onBoth(
          refusing(
            "NEW.sync_status='deleted' OR NEW.last_sync_error_code IS NOT DISTINCT FROM 'bad_offer'",
            "22001",
            unsaid.sync,
          ),
        );
        google.says({ "POST r2": [{ status: 400, body: { error: { status: "BAD_OFFER" } } }] });
        await both("r-others", "full");
        await onBoth(accepting);
        console.info("r: outcomes the database refuses");

        // From here on only the native lanes run. One that lost its lease writes down what Google did, and no
        // more.
        await three("full", "p");
        const leaseTaken = async () => {
          await control.query("UPDATE platform_control_leases SET owner_id='another-worker'");
          // Longer than it takes to find out.
          await delay(2_500);
        };
        google.says({ "POST p2": [{ first: leaseTaken }] });
        await left("p-lease-taken", await run("full"));
        await later();
        await left("p-next", await run("full"));

        // What stops the lane and not the row is tried again, on the next attempt: a refusal for now, a statement
        // out of time, a connection that ends. A row that cannot even say that it failed ends its job.
        for (const [tag, state, first] of [
          ["passing", "40001"],
          ["out-of-time", "57014"],
          ["cut-off", "P0001", "PERFORM pg_terminate_backend(pg_backend_pid());"],
          ["lasting", "P0001"],
        ] as const) {
          await three("full", "q");
          await native.query(refusing("NEW.row_id='q2'", state, "refused", first));
          await left(`q-${tag}`, await run("full"));
          await native.query(accepting);
          await later();
          await left(`q-${tag}-next`, await run("full"));
        }

        // A worker that is told to stop gives the job back as if it had not been tried. One whose time is up
        // keeps it for its next pass, and the incumbent leaves it alone.
        await three("full", "s");
        google.says({ "POST s2": [{ first: () => delay(4_000) }] });
        await left("s-stopped", await run("full", "live", { stopAfter: 3_000 }));
        await later();
        await left("s-stopped-next", await run("full"));
        await three("full", "s");
        google.says({ "POST s1": [{ first: () => delay(5_500) }] });
        await left("s-paused", await run("full"), await ts("full", "live", ours));
        await left("s-paused-next", await run("full"));
        // A change that is due by then gets a job of its own once that one has ended.
        await three("incremental", "s");
        await changed(["s1", ["price"]]);
        let queued = 0;
        const counting = async () => {
          queued = (await all(native, "SELECT FROM discovery_google_shopping_sync_jobs")).length;
        };
        google.says({ "PATCH s1": [{ first: () => delay(5_500) }], "PATCH s2": [{ first: counting }] });
        await left("s-changes", await run("incremental"), await run("incremental"), `jobs ${queued}`);

        // Six seconds into its pass a lane asks nothing more, or a slow Google and a slow database could together
        // outlast it. It saves what it has not yet, and the next pass goes on after that.
        const slowly = (table: string, column: string, seconds: number, when = "true") =>
          `CREATE FUNCTION take_time() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${seconds}); RETURN NEW; END $$;
            CREATE TRIGGER take_time BEFORE UPDATE OF ${column} ON ${table} FOR EACH ROW WHEN (${when})
              EXECUTE FUNCTION take_time()`;
        const promptly = "DROP FUNCTION take_time() CASCADE";
        await three("full", "s");
        await control.query(slowly("platform_scheduled_runners", "last_started_at", 6.1));
        const late = await run("full");
        await control.query(promptly);
        await left("s-late", late);
        await left("s-late-next", await run("full"));
        // A job this large does not say at once that its second row is done.
        await three("full", "s", 100);
        await control.query(slowly("platform_scheduled_runners", "last_started_at", 4.6));
        await native.query(slowly("discovery_google_shopping_feed_rows", "sync_status", 1.6, "NEW.row_id='s2'"));
        const unsaved = await run("full");
        await control.query(promptly);
        await native.query(promptly);
        await left("s-unsaved", unsaved);
        await left("s-unsaved-next", await run("full"));
        console.info("p, q, s: lost leases, refusals, stops, pauses and late passes");

        /** Words a row keeps, as JSON writes them. */
        const kept = async (id: string, what = "last_sync_error_message") =>
          JSON.stringify(
            (
              await all(native, `SELECT ${what} AS kept FROM discovery_google_shopping_feed_rows WHERE row_id=$1`, [id])
            )[0]!.kept,
          );
        // No text fails its write, and a payload without a price says so.
        await rows(
          { id: "t1", ...newer },
          { id: "t2", ...newer },
          { id: "t3", ...newer, payload: { offerId: "offer-t3" } },
        );
        await queue("full", "live");
        google.says({
          "POST t1": [
            { status: 400, body: { error: { status: "bad\0code", message: "a\0b", details: [{ "c\0d": "e\0f" }] } } },
          ],
          "POST t2": [{ body: { name: "g\0h" } }],
        });
        await left("t-answers", await run("full"));
        note("t-kept", await kept("t1"), await kept("t3"));
        note(
          "t-replies",
          await kept("t1", "last_provider_response->'error'->'details'"),
          await kept("t2", "last_provider_response->'productInputName'"),
        );

        // No answer's body is kept, wherever it is.
        await rows({ id: "u1" });
        await queue("refresh", "live");
        google.says(product("u1", { destinationStatuses: [{ reportingContext: "SHOPPING_ADS", body: "a page" }] }));
        await left("u-body", await run("refresh"));
        note("u-kept", await kept("u1", "diagnostic_destination_statuses"));

        // A sign-in that is cut short is the connection's failure.
        await rows({ id: "v1", ...newer });
        await queue("full", "live");
        google.says({ "sign-in": [{ hangsUp: "halfway" }] });
        await left("v-cut-short", await run("full"), await kept("v1"));
        console.info("t, u, v: what is kept of an answer");

        // A job nobody could have asked for fails before anything is asked.
        for (const lane of everyLane) {
          await rows({ id: "w1", ...newer });
          await queue(lane, "later" as Mode, [["w1", ["price"]]]);
          await left(`w-${lane}-mode`, await run(lane));
        }
        await queue("incremental", "live", [["w1", ["price"]]]);
        await native.query(
          "UPDATE discovery_google_shopping_sync_jobs SET payload=payload-'listingIds' WHERE status='queued'",
        );
        await left("w-no-listings", await run("incremental"));
        // A change whose reasons nobody can read still syncs its listing, in full.
        await rows({ id: "w1", ...newer }, { id: "w2", ...newer });
        await changed(["w1", "not json"], ["w2", ["price"]]);
        await left("w-reasons", await run("incremental"));
        // Changes are taken together with the job that names them. When the database does not take it they wait on,
        // and the lane does not ask again for half a minute, whether that was for good or for now.
        const schedule = [`job:${lanes.incremental}.lane-1`];
        for (const [tag, state] of [
          ["refused", "P0001"],
          ["unavailable", "40001"],
        ] as const) {
          await rows({ id: "w1", ...newer });
          await changed(["w1", ["price"]]);
          await native.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
              RAISE EXCEPTION 'refused' USING ERRCODE='${state}'; END $$;
            CREATE TRIGGER refuse BEFORE INSERT ON discovery_google_shopping_sync_jobs FOR EACH ROW EXECUTE FUNCTION refuse()`);
          const unstored = await run("incremental");
          const waiting = (await requestsOf(native)).length;
          await native.query(accepting);
          const resting = await all(
            control,
            `SELECT next_run_at-now() BETWEEN interval '15 seconds' AND interval '30 seconds' AS rests
              FROM platform_scheduled_runners WHERE runner_name=$1`,
            schedule,
          );
          expect(resting, tag).toEqual([{ rests: true }]);
          await left(`w-unstored-${tag}`, unstored, `waiting ${waiting}`, await run("incremental"));
          await control.query("UPDATE platform_scheduled_runners SET next_run_at=now() WHERE runner_name=$1", schedule);
          await left(`w-unstored-${tag}-next`, await run("incremental"));
        }
        console.info("w: jobs and changes nobody can read");

        // Everyone signed in as Google asks, each time.
        expect(google.signedIn).toHaveLength(signIns.reduce((sum, times) => sum + times, 0));
        for (const signIn of google.signedIn)
          expect(signIn).toEqual({
            method: "POST",
            type: expect.stringMatching(/^application\/x-www-form-urlencoded(?:;charset=UTF-8)?$/u) as unknown,
            fields: ["assertion", "grant_type"],
            grant: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            header: { alg: "RS256", typ: "JWT" },
            claimed: { iss: email, scope: "https://www.googleapis.com/auth/content", aud: `${google.base}/token` },
            lasts: 3_600,
            now: true,
            signed: true,
          });
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      heard.close();
      await google.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native lane found due, ran and got further with, and the jobs it failed or left for another attempt or
// why it could queue none; how many jobs the incumbent went through; how often each signed in; what each asked
// Google; the jobs there are afterwards, with what became of their rows and, in brackets, of the products a refresh
// asked about; and the rows written, with what became of them or, once asked about, what Google makes of them,
// + before an issue there is, - before one that ended, ? behind a code nobody knows.
const RECEIPTS = `
a-full-held=contended | contended
a-full-empty=ran 0 0 0 | processed 0 | signed in 0 0 | nothing asked
a-incremental-held=contended | contended
a-incremental-empty=ran 0 0 0 | processed 0 | signed in 0 0 | nothing asked
a-refresh-held=contended | contended
a-refresh-empty=ran 0 0 0 | processed 0 | signed in 0 0 | nothing asked
b-full-off-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | full-sync dry-run completed 6/6 failed 4 skipped 1 excluded 1
b-full-off-live=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | full-sync live completed 6/6 failed 4 skipped 1 excluded 1 | r1 failed google_merchant_sync_disabled; r3 failed google_merchant_sync_disabled; r4 failed google_merchant_sync_disabled; r6 failed google_shopping_missing_payload
b-full-dry-run-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | full-sync dry-run completed 6/6 failed 1 deleted 1 skipped 1 excluded 1 submitted 2
b-full-dry-run-live=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | full-sync live failed 0/6 "Google Shopping live sync requested while GOOGLE_MERCHANT_DRY_RUN=true."
b-full-live-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | full-sync dry-run completed 6/6 failed 1 deleted 1 skipped 1 excluded 1 submitted 2
b-incremental-off-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | incremental-sync dry-run completed 7/7 failed 4 skipped 1 excluded 2
b-incremental-off-live=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | incremental-sync live completed 7/7 failed 4 skipped 1 excluded 2 | r1 failed google_merchant_sync_disabled; r3 failed google_merchant_sync_disabled; r4 failed google_merchant_sync_disabled; r6 failed google_shopping_missing_payload
b-incremental-dry-run-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | incremental-sync dry-run completed 7/7 failed 1 deleted 1 skipped 1 excluded 2 submitted 2
b-incremental-dry-run-live=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | incremental-sync live failed 0/7 "Google Shopping live sync requested while GOOGLE_MERCHANT_DRY_RUN=true."
b-incremental-live-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | incremental-sync dry-run completed 7/7 failed 1 deleted 1 skipped 1 excluded 2 submitted 2
b-refresh-off-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | diagnostics-refresh dry-run completed 4/4 failed 4 [total 4 failed 4]
b-refresh-off-live=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | diagnostics-refresh live completed 4/4 failed 4 [total 4 failed 4] | r2 unknown google_merchant_sync_disabled; r3 unknown google_merchant_sync_disabled; r4 unknown google_merchant_sync_disabled; r6 unknown google_merchant_sync_disabled
b-refresh-dry-run-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | diagnostics-refresh dry-run completed 4/4 submitted 4 [total 4]
b-refresh-dry-run-live=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | diagnostics-refresh live failed 0/4 "Google Shopping live sync requested while GOOGLE_MERCHANT_DRY_RUN=true."
b-refresh-live-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | diagnostics-refresh dry-run completed 4/4 submitted 4 [total 4]
c-which=ran 1 1 1 | processed 1 | signed in 1 1 | POST c01, POST c03, POST c04, DELETE c05, DELETE c06, DELETE c07, POST c13, POST c14, DELETE c16 | full-sync live completed 16/16 failed 3 deleted 4 skipped 1 excluded 3 submitted 5 | c01 submitted; c03 submitted; c04 submitted; c05 deleted; c06 deleted; c07 deleted; c10 failed google_shopping_missing_payload; c11 failed google_shopping_missing_payload; c12 failed google_shopping_missing_payload; c13 submitted; c14 submitted; c16 deleted
c-again=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | full-sync live completed 16/16 failed 3 deleted 4 skipped 1 excluded 3 submitted 5; full-sync live completed 16/16 failed 3 skipped 6 excluded 7 | c01 submitted; c03 submitted; c04 submitted; c05 deleted; c06 deleted; c07 deleted; c10 failed google_shopping_missing_payload; c11 failed google_shopping_missing_payload; c12 failed google_shopping_missing_payload; c13 submitted; c14 submitted; c16 deleted
d-payloads=ran 1 1 1 | processed 1 | signed in 1 1 | POST d01, POST d02, POST d03, POST d04, POST d05, POST d06, POST d07, POST d08, POST d09 | full-sync live completed 16/16 failed 7 submitted 9 | d01 submitted; d02 submitted; d03 submitted; d04 submitted; d05 submitted; d06 submitted; d07 submitted; d08 submitted; d09 submitted; d10 failed google_shopping_sync_exception; d11 failed google_shopping_sync_exception; d12 failed google_shopping_sync_exception; d13 failed google_shopping_sync_exception; d14 failed google_shopping_sync_exception; d15 failed google_shopping_sync_exception; d16 failed google_shopping_sync_exception
e-reasons=ran 1 1 1 | processed 1 | signed in 1 1 | POST e07, PATCH e02, DELETE e11, POST e05, PATCH e03, POST e09, PATCH e04, POST e08, POST e10, POST e06 | incremental-sync live completed 15/15 failed 2 deleted 1 skipped 1 excluded 2 submitted 9 | e02 submitted; e03 submitted; e04 submitted; e05 submitted; e06 submitted; e07 submitted; e08 submitted; e09 submitted; e10 submitted; e11 deleted; e13 failed google_shopping_sync_exception; e14 failed google_shopping_missing_payload
f-none-due=ran 0 0 0 | processed 0 | signed in 0 0 | nothing asked
f-due-live=ran 1 1 1 | processed 1 | signed in 1 1 | PATCH f1, POST f2, POST f3 | incremental-sync live completed 3/3 submitted 3 | f1 submitted; f2 submitted; f3 submitted
f-due-dry-run=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | incremental-sync dry-run completed 3/3 submitted 3
f-due-off=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | incremental-sync dry-run completed 3/3 failed 3
f-after-another=ran 2 2 2 | processed 2 | signed in 1 2 | POST f5, PATCH f1 | incremental-sync live completed 1/1 submitted 1; incremental-sync live completed 1/1 submitted 1 | f1 submitted; f5 submitted
g-answers=ran 1 1 1 | processed 1 | signed in 2 1 | POST g01, POST g02, POST g03, POST g04, POST g05, POST g06, POST g07, POST g08, POST g09, POST g10, POST g11, POST g12, POST g13, POST g14, DELETE g15, DELETE g16 | full-sync live completed 16/16 failed 12 submitted 4 | g01 failed invalid_argument; g02 failed unauthenticated; g03 failed http_403; g04 failed not_found_404; g05 failed gone; g06 failed http_422; g07 failed http_400; g08 submitted; g09 submitted; g10 submitted; g11 submitted; g12 failed code_code_code_code_code_code_code_code_; g13 failed google_shopping_sync_exception; g14 failed google_shopping_sync_exception; g15 failed not_found; g16 failed google_shopping_sync_exception
h-again=ran 1 1 1 | processed 1 | signed in 1 1 | POST h01, POST h01, POST h01, POST h02, POST h02, POST h03, POST h03, POST h03, POST h04, POST h04 | full-sync live completed 4/4 failed 2 submitted 2 | h01 submitted; h02 submitted; h03 failed http_503; h04 failed http_400
i-no-token=ran 1 1 1 | processed 1 | signed in 2 2 | nothing asked | full-sync live completed 2/2 failed 2 | i01 failed google_shopping_sync_exception; i02 failed google_shopping_sync_exception
i-empty-token=ran 1 1 1 | processed 1 | signed in 2 2 | nothing asked | full-sync live completed 2/2 failed 2 | i01 failed google_shopping_sync_exception; i02 failed google_shopping_sync_exception
i-failed=ran 1 1 1 | processed 1 | signed in 2 2 | nothing asked | full-sync live completed 2/2 failed 2 | i01 failed google_shopping_sync_exception; i02 failed google_shopping_sync_exception
i-refused=ran 1 1 1 | processed 1 | signed in 2 2 | nothing asked | full-sync live completed 2/2 failed 2 | i01 failed google_shopping_sync_exception; i02 failed google_shopping_sync_exception
i-page=ran 1 1 1 | processed 1 | signed in 2 2 | nothing asked | full-sync live completed 2/2 failed 2 | i01 failed google_shopping_sync_exception; i02 failed google_shopping_sync_exception
i-hung-up=ran 1 1 1 | processed 1 | signed in 2 2 | nothing asked | full-sync live completed 2/2 failed 2 | i01 failed google_shopping_sync_exception; i02 failed google_shopping_sync_exception
i-short=ran 1 1 1 | processed 1 | signed in 2 2 | POST i01, POST i02 | full-sync live completed 2/2 submitted 2 | i01 submitted; i02 submitted
i-unsaid=ran 1 1 1 | processed 1 | signed in 1 1 | POST i01, POST i02 | full-sync live completed 2/2 submitted 2 | i01 submitted; i02 submitted
j-maintenance=ran 1 1 1 | processed 1 | signed in 1 1 | DELETE j2, DELETE j3, POST j1 | incremental-sync live completed 3/3 deleted 2 submitted 1 | j1 submitted; j2 deleted; j3 deleted
k-look=ran 1 1 1 | processed 1 | signed in 1 1 | GET k01, GET k02, GET k03, GET k04, GET k05, GET k06, GET k07, GET k08, GET k09, GET k10, GET k11, GET k12 | diagnostics-refresh live completed 12/12 failed 2 excluded 1 submitted 9 [total 12 failed 2 checked 10 pending 1 approved 5 disapproved 1 resolvedIssues 7 unknownIssueCodes 3 approvedWithIssues 2] | k01 approved; k02 pending; k03 disapproved +policy_violation; k04 approved_with_issues +unknown_issue? +unknown_issue? +brand_new_code? +Invalid_GTIN; k05 unknown; k06 approved -missing_shipping -image_too_small; k07 approved_with_issues +missing_shipping +image_too_small; k08 approved -unknown_issue? -unknown_issue? -unknown_issue -missing_price -ended?; k09 approved not_found; k10 unknown google_shopping_diagnostics_exception; k11 approved -missing_price -invalid_gtin; k12 approved
k-again=ran 1 1 1 | processed 1 | signed in 1 1 | GET k01, GET k02, GET k03, GET k04, GET k05, GET k06, GET k07, GET k08, GET k09, GET k10, GET k11, GET k12 | diagnostics-refresh live completed 12/12 failed 2 excluded 1 submitted 9 [total 12 failed 2 checked 10 pending 1 approved 5 disapproved 1 resolvedIssues 7 unknownIssueCodes 3 approvedWithIssues 2]; diagnostics-refresh live completed 12/12 submitted 12 [total 12 checked 12 approved 12 resolvedIssues 7] | k01 approved; k02 approved; k03 approved -policy_violation; k04 approved -unknown_issue? -unknown_issue? -brand_new_code? -Invalid_GTIN; k05 approved; k06 approved -missing_shipping -image_too_small; k07 approved -missing_shipping -image_too_small; k08 approved -unknown_issue? -unknown_issue? -unknown_issue -missing_price -ended?; k09 approved; k10 approved; k11 approved -missing_price -invalid_gtin; k12 approved
l-full-pages=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | full-sync dry-run completed 120/120 skipped 40 excluded 40 submitted 40
l-refresh-pages=ran 1 1 1 | processed 1 | signed in 0 0 | nothing asked | full-sync dry-run completed 120/120 skipped 40 excluded 40 submitted 40; diagnostics-refresh dry-run completed 80/80 submitted 80 [total 80]
m-spent=ran 3 1 1 job 1:- job 2:- | processed 1 | signed in 1 1 | POST m1 | full-sync live failed 0/1 attempt 10 "Durable job retry attempts exhausted."; full-sync live failed 0/1 attempt 10 "Durable job retry attempts exhausted."; full-sync live completed 1/1 submitted 1 | m1 submitted
m-elsewhere=ran 1 1 1 | processed 1 | signed in 1 1 | PATCH m1 | incremental-sync live queued 0/1; incremental-sync live running 0/1; incremental-sync live completed 1/1 submitted 1 | m1 submitted
n-full-taken=ran 1 0 0 | processed 0 | signed in 1 1 | POST n1, POST n2 | full-sync live running 1/3 submitted 1 | n1 submitted
n-incremental-taken=ran 1 0 0 | processed 0 | signed in 1 1 | PATCH n1, PATCH n2 | incremental-sync live running 1/3 submitted 1 | n1 submitted
n-refresh-taken=ran 1 0 0 | processed 0 | signed in 1 1 | GET n1, GET n2 | diagnostics-refresh live running 1/3 submitted 1 [total 3 checked 1 approved 1] | n1 approved
o-full-stopped=processed 0 | ran 1 1 1 | signed in 2 | POST o1, POST o2, POST o2, POST o3 | full-sync live completed 3/3 submitted 3 attempt 2 | o1 submitted; o2 submitted; o3 submitted
o-full-crashed=gone | ran 1 1 1 | signed in 2 | POST o1, POST o2, POST o2, POST o3 | full-sync live completed 3/3 submitted 3 attempt 2 | o1 submitted; o2 submitted; o3 submitted
o-full-handed-back=gone | processed 1 | signed in 2 | POST o1, POST o2, POST o2, POST o3 | full-sync live completed 4/4 skipped 1 submitted 3 attempt 2 | o1 submitted; o2 submitted; o3 submitted
o-incremental-stopped=processed 0 | ran 1 1 1 | signed in 2 | PATCH o1, PATCH o2, PATCH o2, PATCH o3 | incremental-sync live completed 3/3 submitted 3 attempt 2 | o1 submitted; o2 submitted; o3 submitted
o-incremental-crashed=gone | ran 1 1 1 | signed in 2 | PATCH o1, PATCH o2, PATCH o2, PATCH o3 | incremental-sync live completed 3/3 submitted 3 attempt 2 | o1 submitted; o2 submitted; o3 submitted
o-incremental-handed-back=gone | processed 1 | signed in 2 | PATCH o1, PATCH o2, PATCH o2, PATCH o3 | incremental-sync live completed 4/4 skipped 1 submitted 3 attempt 2 | o1 submitted; o2 submitted; o3 submitted
o-refresh-stopped=processed 0 | ran 1 1 1 | signed in 2 | GET o1, GET o2, GET o2, GET o3 | diagnostics-refresh live completed 3/3 submitted 3 [total 3 checked 3 approved 3] attempt 2 | o1 approved; o2 approved; o3 approved
o-refresh-crashed=gone | ran 1 1 1 | signed in 2 | GET o1, GET o2, GET o2, GET o3 | diagnostics-refresh live completed 3/3 submitted 3 [total 3 checked 3 approved 3] attempt 2 | o1 approved; o2 approved; o3 approved
o-refresh-handed-back=gone | processed 1 | signed in 2 | GET o1, GET o2, GET o1, GET o2, GET o3 | diagnostics-refresh live completed 4/4 submitted 4 [total 3 checked 3 approved 3] attempt 2 | o1 approved; o2 approved; o3 approved
x-together=ran 1 1 1 | processed 1 | signed in 2 2 | POST x1, PATCH x1 | full-sync live completed 1/1 submitted 1; incremental-sync live completed 1/1 submitted 1 | x1 submitted
x-meanwhile=contended | ran 1 1 1 | contended | processed 1
r-full=ran 1 1 1 | processed 1 | signed in 1 1 | POST r1, POST r2, POST r3 | full-sync live completed 3/3 failed 1 submitted 2 | r1 submitted; r2 failed google_shopping_sync_exception; r3 submitted
r-incremental=ran 1 1 1 | processed 1 | signed in 1 1 | PATCH r1, PATCH r2, PATCH r3 | incremental-sync live completed 3/3 failed 1 submitted 2 | r1 submitted; r2 failed google_shopping_sync_exception; r3 submitted
r-refresh=ran 1 1 1 | processed 1 | signed in 1 1 | GET r1, GET r2, GET r3 | diagnostics-refresh live completed 3/3 failed 1 submitted 2 [total 3 failed 1 checked 2 approved 2] | r1 approved; r2 unknown google_shopping_diagnostics_exception; r3 approved
r-others=ran 1 1 1 | processed 1 | signed in 1 1 | DELETE r1, POST r2, POST r3 | full-sync live completed 3/3 failed 2 submitted 1 | r1 failed google_shopping_sync_exception; r2 failed google_shopping_sync_exception; r3 submitted
p-lease-taken=lease lost | signed in 1 | POST p1, POST p2 | full-sync live running 2/3 submitted 2 | p1 submitted; p2 submitted
p-next=ran 1 1 1 | signed in 1 | POST p3 | full-sync live completed 3/3 submitted 3 attempt 2 | p1 submitted; p2 submitted; p3 submitted
q-passing=ran 1 0 0 job 1:- | signed in 1 | POST q1, POST q2 | full-sync live queued 1/3 submitted 1 | q1 submitted
q-passing-next=ran 1 1 1 | signed in 1 | POST q2, POST q3 | full-sync live completed 3/3 submitted 3 attempt 2 | q1 submitted; q2 submitted; q3 submitted
q-out-of-time=ran 1 0 0 job 1:- | signed in 1 | POST q1, POST q2 | full-sync live queued 1/3 submitted 1 | q1 submitted
q-out-of-time-next=ran 1 1 1 | signed in 1 | POST q2, POST q3 | full-sync live completed 3/3 submitted 3 attempt 2 | q1 submitted; q2 submitted; q3 submitted
q-cut-off=drain unconfirmed | signed in 1 | POST q1, POST q2 | full-sync live running 1/3 submitted 1 | q1 submitted
q-cut-off-next=ran 1 1 1 | signed in 1 | POST q2, POST q3 | full-sync live completed 3/3 submitted 3 attempt 2 | q1 submitted; q2 submitted; q3 submitted
q-lasting=ran 1 0 0 job 1:- | signed in 1 | POST q1, POST q2 | full-sync live failed 1/3 submitted 1 "Google Shopping full sync job failed." | q1 submitted
q-lasting-next=ran 0 0 0 | signed in 0 | nothing asked | full-sync live failed 1/3 submitted 1 "Google Shopping full sync job failed." | q1 submitted
s-stopped=ran 1 1 1 | signed in 1 | POST s1, POST s2 | full-sync live queued 2/3 submitted 2 attempt 0 | s1 submitted; s2 submitted
s-stopped-next=ran 1 1 1 | signed in 1 | POST s3 | full-sync live completed 3/3 submitted 3 | s1 submitted; s2 submitted; s3 submitted
s-paused=ran 1 1 1 | processed 0 | signed in 1 | POST s1 | full-sync live running 1/3 submitted 1 | s1 submitted
s-paused-next=ran 1 1 1 | signed in 1 | POST s2, POST s3 | full-sync live completed 3/3 submitted 3 | s1 submitted; s2 submitted; s3 submitted
s-changes=ran 1 1 1 | ran 2 2 2 | jobs 1 | signed in 2 | PATCH s1, PATCH s2, PATCH s3 | incremental-sync live completed 3/3 submitted 3; incremental-sync live completed 1/1 skipped 1 | s1 submitted; s2 submitted; s3 submitted
s-late=ran 1 1 1 | signed in 0 | nothing asked | full-sync live running 0/3
s-late-next=ran 1 1 1 | signed in 1 | POST s1, POST s2, POST s3 | full-sync live completed 3/3 submitted 3 | s1 submitted; s2 submitted; s3 submitted
s-unsaved=ran 1 1 1 | signed in 1 | POST s1, POST s2 | full-sync live running 2/3 submitted 2 | s1 submitted; s2 submitted
s-unsaved-next=ran 1 1 1 | signed in 1 | POST s3 | full-sync live completed 3/3 submitted 3 | s1 submitted; s2 submitted; s3 submitted
t-answers=ran 1 1 1 | signed in 1 | POST t1, POST t2 | full-sync live completed 3/3 failed 2 submitted 1 | t1 failed bad_code; t2 submitted; t3 failed google_shopping_sync_exception
t-kept="a\ufffdb" | "Invalid Google Merchant money amount: "
t-replies=[{"c\ufffdd":"e\ufffdf"}] | "g\ufffdh"
u-body=ran 1 1 1 | signed in 1 | GET u1 | diagnostics-refresh live completed 1/1 submitted 1 [total 1 checked 1 approved 1] | u1 approved
u-kept=[{"body":"[omitted]","reportingContext":"SHOPPING_ADS"}]
v-cut-short=ran 1 1 1 | "terminated" | signed in 1 | nothing asked | full-sync live completed 1/1 failed 1 | v1 failed google_shopping_sync_exception
w-full-mode=ran 1 0 0 job 1:- | signed in 0 | nothing asked | full-sync later failed 0/1 "Google Shopping full sync job failed."
w-incremental-mode=ran 1 0 0 job 1:- | signed in 0 | nothing asked | incremental-sync later failed 0/1 "Google Shopping incremental sync job failed."
w-refresh-mode=ran 1 0 0 job 1:- | signed in 0 | nothing asked | diagnostics-refresh later failed 0/1 "Google Shopping diagnostics refresh job failed."
w-no-listings=ran 1 0 0 job 2:- | signed in 0 | nothing asked | diagnostics-refresh later failed 0/1 "Google Shopping diagnostics refresh job failed."; incremental-sync live failed 0/1 "Google Shopping incremental sync job failed."
w-reasons=ran 1 1 1 | signed in 1 | POST w1, PATCH w2 | incremental-sync live completed 2/2 submitted 2 | w1 submitted; w2 submitted
w-unstored-refused=ran 0 0 0 incremental-sync:record-refused | waiting 1 | not due | signed in 0 | nothing asked
w-unstored-refused-next=ran 1 1 1 | signed in 1 | PATCH w1 | incremental-sync live completed 1/1 submitted 1 | w1 submitted
w-unstored-unavailable=ran 0 0 0 incremental-sync:record-unavailable | waiting 1 | not due | signed in 0 | nothing asked
w-unstored-unavailable-next=ran 1 1 1 | signed in 1 | PATCH w1 | incremental-sync live completed 1/1 submitted 1 | w1 submitted
`
  .trim()
  .split("\n");
