import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createCertificates,
  startSentinel,
  startTlsProxy,
  type TlsProxy,
} from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  disposableSuggestionLogin,
  fixtureCaPath,
  proveNativeSuggestionListener,
  withNativeProbe,
} from "./native-suggestion-probe.test-support";
import {
  discoverySearchReaderViewsInstalledSql,
  discoverySuggestionReaderViewLockKey,
  installDiscoverySuggestionReaderView,
  lockDiscoverySuggestionReaderViewLifecycle,
  lockDiscoverySuggestionReaderViewSql,
} from "./suggestion-reader-view";
import { assertVocabularyReaderBoundary } from "./suggestion-vocabulary-reader-view.test-support";
import { discoverySuggestionVocabularyReaderViewSql } from "./suggestion-vocabulary-reader-view";
import { queryVocabularyPolicy } from "../domain/query-vocabulary-policy";

type Sample = Readonly<{ path: string; response: unknown }>;
export type SuggestionViewPublication = Readonly<{ kind: "readable"; title: string } | { kind: "locked" }>;
const firstRevisionAt = "2026-01-01T00:00:00.000Z";
const nextRevisionAt = "2026-06-01T00:00:00.000Z";
const unicode17Alias = "\u{1e6c0}";
const unicode17AliasPath = `/suggest?${new URLSearchParams({ q: unicode17Alias })}`;
const rankingStatement = "ts_rank(search_text,";
const rankingRelation = "FROM public.discovery_suggestion_items";

async function proveNativeSuggestionStallRecovery(
  setup: PgQueryable,
  owner: PgTransactionalPool,
  role: string,
  url: URL,
  expected: unknown,
  connections: () => number,
) {
  // Not wait_event_type: it is empty for a moment each time PostgreSQL wakes a waiting session.
  async function observe(statement: string, blocker: number) {
    const { rows } = await setup.query<{ pid: number; state: string; blocked: boolean }>(
      `SELECT pid, state, COALESCE($3::integer = ANY(pg_blocking_pids(pid))
         AND strpos(query, $2::text) > 0, false) AS blocked
       FROM pg_stat_activity
       WHERE datname = current_database() AND usename = $1::text AND backend_type = 'client backend'`,
      [role, statement, blocker],
    );
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  async function observeRecovery(after: string) {
    const { rows } = await setup.query<{ pid: number; state: string; fresh_ranking_read: boolean }>(
      `SELECT pid, state, COALESCE(query_start > $2::timestamptz
         AND strpos(query, $3::text) > 0
         AND strpos(query, $4::text) > 0, false) AS fresh_ranking_read
       FROM pg_stat_activity
       WHERE datname = current_database() AND usename = $1::text AND backend_type = 'client backend'`,
      [role, after, rankingStatement, rankingRelation],
    );
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  const reader = await observe("", 0);
  expect(reader.state).toBe("idle");
  const blankUrl = new URL(url);
  blankUrl.search = "";
  const phases = [
    {
      name: "cold vocabulary / framework deadline",
      lock: "LOCK TABLE public.discovery_suggestion_vocabulary_candidates IN ACCESS EXCLUSIVE MODE",
      statement: "FROM public.discovery_suggestion_vocabulary_candidates",
      callerMs: 40_000,
      minimumMs: 29_000,
      frameworkDeadline: true,
    },
    {
      name: "ranking query / caller deadline",
      lock: lockDiscoverySuggestionReaderViewSql,
      statement: rankingStatement,
      callerMs: 10_000,
      minimumMs: 9_000,
      frameworkDeadline: false,
    },
  ];
  for (const phase of phases) {
    const observation = await withPgTransaction(owner, async (db) => {
      await db.query("SET LOCAL lock_timeout = '3s'");
      await db.query("SET LOCAL idle_in_transaction_session_timeout = '50s'");
      const { rows } = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const blocker = rows[0]!.pid;
      await db.query(phase.lock);

      const started = performance.now();
      const deadline = AbortSignal.timeout(phase.callerMs);
      const cleanup = new AbortController();
      const pending = fetch(url, { redirect: "error", signal: AbortSignal.any([deadline, cleanup.signal]) })
        .then(async (response) => {
          const elapsed = Math.round(performance.now() - started);
          let problemStatus: number | null = null;
          if (phase.frameworkDeadline && response.status === 503) {
            const problem: unknown = await response.json();
            if (
              typeof problem === "object" &&
              problem !== null &&
              "status" in problem &&
              typeof problem.status === "number"
            ) {
              problemStatus = problem.status;
            }
          } else {
            await response.body?.cancel();
          }
          return {
            kind: "http" as const,
            status: response.status,
            contentType: response.headers.get("content-type"),
            problemStatus,
            elapsed,
          };
        })
        .catch((error: unknown) => ({
          kind:
            deadline.aborted && error === deadline.reason ? ("caller timeout" as const) : ("transport error" as const),
          elapsed: Math.round(performance.now() - started),
        }));
      try {
        // Observe the restricted connection independently of the HTTP request or writer transaction.
        await expect
          .poll(() => observe(phase.statement, blocker), { interval: 50, timeout: 4_000 })
          .toEqual({
            pid: reader.pid,
            state: "active",
            blocked: true,
          });
        // A stalled database read must not hold up the no-database response.
        const blank = await fetch(blankUrl, { redirect: "error", signal: AbortSignal.timeout(3_000) });
        expect(blank.status).toBe(200);
        expect(await blank.json()).toEqual({ items: [], count: 0 });
        expect(await observe(phase.statement, blocker)).toEqual({
          pid: reader.pid,
          state: "active",
          blocked: true,
        });

        const outcome = await pending;
        if (phase.frameworkDeadline) {
          expect(outcome).toMatchObject({
            kind: "http",
            status: 503,
            contentType: expect.stringMatching(/^application\/problem\+json(?:;|$)/),
            problemStatus: 503,
          });
          // Keep the framework deadline distinct from the 40s transport fallback.
          expect(outcome.elapsed).toBeLessThanOrEqual(33_000);
        } else {
          expect(outcome.kind).toBe("caller timeout");
        }
        expect(outcome.elapsed).toBeGreaterThanOrEqual(phase.minimumMs);
        const sql = await observe(phase.statement, blocker);
        expect(sql.pid).toBe(reader.pid);
        expect(sql.state).toBe(sql.blocked ? "active" : "idle");
        return { elapsed: outcome.elapsed, stillBlocked: sql.blocked };
      } finally {
        cleanup.abort();
        await pending;
      }
    });

    // The abandoned statement may still run once its lock is released, so the session settles first.
    // Compare on the database's clock at full precision.
    let afterRelease = "";
    const settled = async () => {
      const { rows } = await setup.query<{ now: string }>("SELECT clock_timestamp()::text AS now");
      afterRelease = rows[0]!.now;
      return await observeRecovery(afterRelease);
    };
    await expect
      .poll(settled, { interval: 20, timeout: 4_000 })
      .toEqual({ pid: reader.pid, state: "idle", fresh_ranking_read: false });
    const recovered = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3_000) });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual(expected);
    expect(await observeRecovery(afterRelease)).toEqual({ pid: reader.pid, state: "idle", fresh_ranking_read: true });
    expect(connections()).toBe(1);
    console.log(
      `Discovery disposable ${phase.name}: HTTP settled in ${observation.elapsed}ms, SQL ${observation.stillBlocked ? "still blocked" : "idle"} before release, same session recovered.`,
    );
  }
}

export async function proveNativeSuggestions(options: {
  executable: string;
  httpExecutable: string;
  serviceExecutable: string;
  imageId?: string;
  setup: PgTransactionalPool;
  owner: PgTransactionalPool;
  backend: { host: string; port: number };
  database: string;
  samples: readonly Sample[];
  vocabulary: Readonly<Record<string, string>>;
  exerciseRebuild: (
    assertRead: (samples: readonly Sample[]) => Promise<void>,
    assertViewPublication: (expected: SuggestionViewPublication) => Promise<void>,
  ) => Promise<void>;
  readHonoAt: (path: string, atMs: number) => Promise<unknown>;
}) {
  const setup: PgTransactionalPool = options.setup;
  const owner: PgTransactionalPool = options.owner;
  const { database, backend } = options;
  if (
    !["localhost", "127.0.0.1"].includes(backend.host) ||
    !/^cursor_pagination_discovery_[0-9a-f]{8}$/.test(database)
  ) {
    throw new Error("Native suggestion parity requires its generated loopback fixture.");
  }
  expect((await setup.query("SELECT current_database() AS database")).rows).toEqual([{ database }]);
  expect((await owner.query("SELECT current_user AS owner, current_database() AS database")).rows).toEqual([
    { owner: database, database },
  ]);
  expect((await owner.query(discoverySearchReaderViewsInstalledSql)).rows).toEqual([
    { suggestions: false, similar: false },
  ]);
  await assertVocabularyReaderBoundary(setup, database);
  const role = `suggest_reader_${randomUUID().replaceAll("-", "")}`;
  const policyDocuments = [role + "_v1", role + "_v2"];
  const password = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), "discovery-native-reader-"));
  let installed = false;
  try {
    const certs = await createCertificates(directory);
    const ca = fixtureCaPath(directory);
    await withPgTransaction(owner, async (db: PgQueryable) => {
      await installDiscoverySuggestionReaderView(db);
      // A second connection cannot cross the lifecycle lock before commit.
      const lock = await setup.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0)) AS acquired", [
        discoverySuggestionReaderViewLockKey,
      ]);
      expect(lock.rows).toEqual([{ acquired: false }]);
      await db.query(discoverySuggestionVocabularyReaderViewSql);
      await db.query(
        `INSERT INTO public.platform_policy_documents
          (document_id, policy_key, context_name, schema_summary, status, value,
           effective_from, effective_until, created_at, updated_at)
         VALUES
          ($1, $3, 'discovery', 'test', 'active', $4, $6, $7, $6, $6),
          ($2, $3, 'discovery', 'test', 'active', $5, $7, NULL, $6, $7)`,
        [
          ...policyDocuments,
          queryVocabularyPolicy.policyKey,
          { expansions: options.vocabulary },
          { expansions: { ...options.vocabulary, parityalias: "charizard", [unicode17Alias]: "charizard" } },
          firstRevisionAt,
          nextRevisionAt,
        ],
      );
    });
    installed = true;
    // This LOGIN must be visible to another connection; unlike SET LOCAL ROLE,
    // a role created in a rolled-back transaction cannot exercise database login.
    await setup.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`).catch(() => {
      throw new Error("Could not create the disposable reader login.");
    });
    try {
      await setup.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await setup.query(`GRANT SELECT ON public.discovery_suggestion_items TO ${role}`);
      await setup.query(`GRANT SELECT ON public.discovery_suggestion_vocabulary_candidates TO ${role}`);
      // Use an independent transaction with exactly the reader role here. The
      // Rust checks inspect both generations, so running them while the writer
      // holds the retired-table lock would test the wrong wait.
      const assertViewPublication = (expected: SuggestionViewPublication) =>
        withPgTransaction(setup, async (db) => {
          await db.query(`SET LOCAL ROLE ${role}`);
          await db.query("SET LOCAL lock_timeout = '500ms'");
          await db.query("SET LOCAL statement_timeout = '3s'");
          const read = () => db.query("SELECT title FROM public.discovery_suggestion_items WHERE status = 'active'");
          if (expected.kind === "readable") {
            expect((await read()).rows).toEqual([{ title: expected.title }]);
          } else {
            await db.query("SAVEPOINT publication_probe");
            await expect(read()).rejects.toMatchObject({ code: "55P03" });
            await db.query("ROLLBACK TO SAVEPOINT publication_probe");
          }
        });
      const sentinel = await startSentinel();
      const proxies: TlsProxy[] = [];
      try {
        async function open(certificate: typeof certs.serverA) {
          const proxy = await startTlsProxy(certificate, backend);
          proxies.push(proxy);
          return proxy;
        }
        // Keep endpoint addresses identical on both sides of the trust change.
        const a = await open(certs.serverA);
        const b = await open(certs.serverB);
        const wrongName = await open(certs.serverWrongName);
        const login = (proxy: TlsProxy, secret: string) => ({ port: proxy.port, database, role, password: secret });
        await withNativeProbe(options.executable, directory, sentinel.port, async (probe) => {
          async function through(
            proxy: TlsProxy,
            secret: string,
            expected: "read" | "login-refusal" | "no-socket" | "unready",
            samples = options.samples,
            atMs = Date.parse(firstRevisionAt),
            read = probe,
          ) {
            const previous = proxy.connections();
            const result = read({
              database_url: disposableSuggestionLogin(directory, login(proxy, secret)).url.href,
              reader_role: role,
              database,
              uris: samples.map(({ path }) => path),
              policy_at_ms: atMs,
            });
            if (expected === "read") expect(await result).toEqual(samples.map(({ response }) => response));
            else if (expected === "unready") await expect(result).rejects.toThrow(/^suggestion reader unready$/);
            else await expect(result).rejects.toThrow(/^verified login refused$/);
            if (expected === "no-socket") expect(proxy.connections()).toBe(previous);
            else expect(proxy.connections()).toBeGreaterThan(previous);
          }
          await through(a, password, "no-socket");
          await copyFile(certs.caA, ca);
          await through(a, password, "read");
          await through(b, password, "login-refusal");
          await through(wrongName, password, "login-refusal");
          await through(a, randomUUID(), "login-refusal");
          await copyFile(certs.caB, ca);
          await through(b, password, "read");
          await through(a, password, "login-refusal");
          const aliasPath = "/suggest?q=parityalias";
          const switchAt = Date.parse(nextRevisionAt);
          const paths = [aliasPath, unicode17AliasPath, "/suggest?q=charizard"];
          const samplesAt = (atMs: number) =>
            Promise.all(paths.map(async (path) => ({ path, response: await options.readHonoAt(path, atMs) })));
          const before = await samplesAt(switchAt - 1);
          const after = await samplesAt(switchAt);
          for (const { response } of before.slice(0, 2)) expect(response).toEqual({ items: [], count: 0 });
          for (const { response } of after) {
            expect(response).toMatchObject({ items: expect.arrayContaining([expect.any(Object)]) });
          }
          expect(after[2]).toEqual(before[2]);
          await through(b, password, "read", before, switchAt - 1);
          const fallback = await options.readHonoAt("/suggest?q=zard", Date.parse(firstRevisionAt) - 1);
          expect(fallback).not.toEqual({ items: [], count: 0 });
          await through(b, password, "read", after, switchAt);
          await through(
            b,
            password,
            "read",
            [{ path: "/suggest?q=zard", response: fallback }],
            Date.parse(firstRevisionAt) - 1,
          );
          await withNativeProbe(options.httpExecutable, directory, sentinel.port, async (http) => {
            for (const view of ["discovery_suggestion_items", "discovery_suggestion_vocabulary_candidates"]) {
              await setup.query(`REVOKE SELECT ON public.${view} FROM ${role}`);
              try {
                await through(b, password, "unready", options.samples, Date.parse(firstRevisionAt), http);
              } finally {
                await setup.query(`GRANT SELECT ON public.${view} TO ${role}`);
              }
            }
            await through(b, password, "read", options.samples, Date.parse(firstRevisionAt), http);
            await through(b, randomUUID(), "login-refusal", options.samples, Date.parse(firstRevisionAt), http);
            await through(b, password, "read", before, switchAt - 1, http);
            await through(b, password, "read", after, switchAt, http);
            await assertServing(async (samples) => {
              await through(b, password, "read", samples);
              await through(b, password, "read", samples, Date.parse(firstRevisionAt), http);
            });
          });
        });
        async function assertServing(assertFreshRead: (samples: readonly Sample[]) => Promise<void>) {
          // Compare before rebuilding, while the test's actual ranked rows still exist.
          const path = "/suggest?q=zard";
          const atMs = Date.now();
          const activated = await Promise.all(
            [path, unicode17AliasPath, "/suggest?q=syntheticalias"].map(async (path) => ({
              path,
              response: await options.readHonoAt(path, atMs),
            })),
          );
          for (const { response } of activated) {
            expect(response).toMatchObject({
              items: expect.arrayContaining([expect.objectContaining({ title: expect.any(String) })]),
            });
          }
          const connection = await startTlsProxy(certs.serverB, backend);
          let disconnected = false;
          async function disconnect() {
            if (disconnected) return;
            disconnected = true;
            await connection.close();
          }
          try {
            await proveNativeSuggestionListener(
              options.serviceExecutable,
              login(connection, password),
              directory,
              async (base) => {
                const request = (path: string, method = "GET") =>
                  fetch(new URL(path, base), { method, redirect: "error", signal: AbortSignal.timeout(3_000) });
                const ready = await request("/health/ready");
                expect(ready.status).toBe(200);
                await ready.text();
                const url = `/api/marketplace/items${path}`;
                // Readiness does not load the vocabulary; this must be the first nonblank request.
                const known = activated[0];
                if (!known) throw new Error("Expected a nonempty incumbent suggestion sample.");
                await proveNativeSuggestionStallRecovery(setup, owner, role, new URL(url, base), known.response, () =>
                  connection.connections(),
                );
                for (const { path, response } of activated) {
                  const get = await request(`/api/marketplace/items${path}`);
                  expect(get.status).toBe(200);
                  expect(get.headers.get("content-type")).toContain("application/json");
                  expect(await get.json()).toEqual(response);
                }
                const head = await request(url, "HEAD");
                expect(head.status).toBe(200);
                expect(head.headers.get("content-type")).toContain("application/json");
                expect(await head.text()).toBe("");
                const neighbor = await request("/api/marketplace/items/bulk-cart-preview");
                expect(neighbor.status).toBe(404);
                await neighbor.text();
                expect(connection.connections()).toBe(1);

                await options.exerciseRebuild(async (samples) => {
                  await assertFreshRead(samples);
                  for (const { path, response } of samples) {
                    const get = await request(`/api/marketplace/items${path}`);
                    expect(get.status).toBe(200);
                    expect(get.headers.get("content-type")).toContain("application/json");
                    expect(await get.json()).toEqual(response);
                  }
                  expect(connection.connections()).toBe(1);
                }, assertViewPublication);
              },
              disconnect,
              options.imageId,
            );
          } finally {
            await disconnect();
          }
        }
        expect(sentinel.connections()).toBe(0);
      } finally {
        await Promise.all([sentinel, ...proxies].map((proxy) => proxy.close()));
      }
    } finally {
      // Only grants to this newly created random role, and only in this database.
      await setup.query(`REVOKE ALL PRIVILEGES ON public.discovery_suggestion_items FROM ${role}`);
      await setup.query(`REVOKE ALL PRIVILEGES ON public.discovery_suggestion_vocabulary_candidates FROM ${role}`);
      await setup.query(`REVOKE USAGE ON SCHEMA public FROM ${role}`);
      await setup.query(`DROP ROLE ${role}`);
    }
  } finally {
    try {
      if (installed) {
        await withPgTransaction(owner, async (db: PgQueryable) => {
          await lockDiscoverySuggestionReaderViewLifecycle(db);
          await db.query(
            "DROP VIEW public.discovery_suggestion_items, public.discovery_suggestion_vocabulary_candidates",
          );
          await db.query("DELETE FROM public.platform_policy_documents WHERE document_id = ANY($1::text[])", [
            policyDocuments,
          ]);
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
