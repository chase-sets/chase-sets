import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { classifyDeploymentRootCause, STAGING_VERIFICATION_STEPS } from "./platform-deploy-incident.mjs";
import {
  DEFAULT_BUDGET_MS,
  hardLimitMs,
  DEFAULT_NAMES,
  DEFAULT_POLL_INTERVAL_MS,
  EVIDENCE_PATH,
  REPORT_BUDGET_MS,
  REPORT_TITLE,
  runStagingReadersGate,
  STAGING_ADMIN_ORIGIN,
} from "./staging-readers-gate.mjs";

const sub = (source, at, head, extra = {}) => ({
  sourceContextName: source,
  lastGlobalPosition: String(at),
  sourceHeadGlobalPosition: String(head),
  initialized: true,
  recoveryRequired: false,
  ...extra,
});
const group = (projectionName, targetContextName, subscriptions, extra = {}) => ({
  projectionName,
  targetContextName,
  subscriptions: subscriptions?.map((one) => ({
    checkpointKey: `${projectionName}:${one.sourceContextName}:v1`,
    ...one,
  })),
  ...extra,
});
const status = (...projectionGroups) => ({ projectionStatusSource: "live-refresh", projectionGroups });
const search = (at, head, extra) =>
  group("discovery-search-item-projection", "discovery", [sub("catalog", at, head, extra)]);
const session = (at, head) => group("checkout.session-projection", "checkout", [sub("checkout", at, head)]);

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Runs the gate against answers given in order; the last one repeats. A number is an HTTP status, an Error a
 * lost request and a text a body that is not JSON.
 */
async function gate(answers, env = {}, signIn = (count) => ({ sessionToken: `session-${count}` })) {
  const root = mkdtempSync(join(tmpdir(), "staging-readers-gate-"));
  roots.push(root);
  const requests = [];
  const sleeps = [];
  const out = [];
  const err = [];
  let time = 0;
  let read = 0;
  const respond = (code, body) => ({ ok: code >= 200 && code < 300, status: code, json: async () => body });
  const exit = await runStagingReadersGate(
    {
      PLATFORM_ADMIN_EMAIL: "operator@example.test",
      PLATFORM_ADMIN_PASSWORD: "not-a-real-password",
      GITHUB_STEP_SUMMARY: join(root, "summary.md"),
      ...env,
    },
    {
      root,
      now: () => time,
      sleep: async (ms) => {
        sleeps.push(ms);
        time += ms;
      },
      io: { stdout: { write: (line) => out.push(line) }, stderr: { write: (line) => err.push(line) } },
      fetchImpl: async (url, init) => {
        const { origin, pathname: path } = new URL(url);
        const authorization = init.headers.Authorization ?? null;
        requests.push({ origin, path, authorization, signal: init.signal, redirect: init.redirect });
        if (path === "/api/auth/password-sign-in") return respond(200, signIn(requests.length));
        const answer = answers[Math.min(read, answers.length - 1)];
        read += 1;
        if (answer instanceof Error) throw answer;
        if (typeof answer === "string") return { ...respond(200), json: () => Promise.reject(new SyntaxError(answer)) };
        return typeof answer === "number" ? respond(answer, {}) : respond(200, answer);
      },
    },
  );
  const record = JSON.parse(readFileSync(join(root, EVIDENCE_PATH), "utf8"));
  const summary = readFileSync(join(root, "summary.md"), "utf8");
  const reads = requests.filter(({ path }) => path === "/api/platform/projections/refresh");
  const signIns = requests.length - reads.length;
  return { exit, record, summary, requests, reads, signIns, sleeps, out: out.join(""), err: err.join("") };
}

describe("staging readers gate", () => {
  it("lets a release go on at once when every projection is at its source's head", async () => {
    const run = await gate([status(search(100, 100), session(7, 7))]);

    expect(run.exit).toBe(0);
    expect(run).toMatchObject({ signIns: 1, sleeps: [], err: "" });
    expect(run.reads).toHaveLength(1);
    // No request may wait for an answer without end, or follow a redirect with what it carries.
    expect(run.reads[0].signal).toBeInstanceOf(AbortSignal);
    expect(run.requests.map(({ redirect }) => redirect)).toEqual(["error", "error"]);
    expect(run.record).toMatchObject({
      result: "level",
      promotionDecision: "proceed",
      reason: null,
      projectionNames: DEFAULT_NAMES,
      overridden: false,
      subscriptionsWaitedFor: 2,
      behind: [],
    });
    expect(run.out).toContain("2 subscriptions had applied");
    expect(run.out).not.toContain("::warning");
    expect(run.summary).toContain("Staging's projections are level");
  });

  it("asks staging's own admin address only, whatever the environment names", async () => {
    const run = await gate([status(search(100, 100))], { ADMIN_DOMAIN: "elsewhere.example", ADMIN_BASE_URL: "x" });

    expect(STAGING_ADMIN_ORIGIN).toBe("https://admin.staging.chasesets.com");
    expect(run.requests.map(({ origin }) => origin)).toEqual([STAGING_ADMIN_ORIGIN, STAGING_ADMIN_ORIGIN]);
  });

  it.each([307, 308])("follows no redirect with the password or the session (HTTP %i)", async (code) => {
    // Two loopback servers: one stands in for staging and redirects, and the other must never hear of it.
    const heard = [];
    const other = createServer((request, response) => {
      heard.push(`${request.method} ${request.url}`);
      request.resume();
      response.end("{}");
    });
    let redirected = "sign-in";
    const admin = createServer((request, response) => {
      request.resume();
      if (request.url === "/api/auth/password-sign-in" && redirected !== "sign-in") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ sessionToken: "session-1" }));
        return;
      }
      response.writeHead(code, { Location: `http://127.0.0.1:${other.address().port}${request.url}` });
      response.end();
    });
    await Promise.all([admin, other].map((server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))));
    try {
      for (const [where, said] of [
        ["sign-in", "the sign-in got no answer"],
        ["status", "the projection status got no answer"],
      ]) {
        redirected = where;
        const root = mkdtempSync(join(tmpdir(), "staging-readers-gate-redirect-"));
        roots.push(root);
        const exit = await runStagingReadersGate(
          {
            PLATFORM_ADMIN_EMAIL: "operator@example.test",
            PLATFORM_ADMIN_PASSWORD: "not-a-real-password",
            PROJECTION_CONVERGENCE_BUDGET_MS: "0",
          },
          {
            root,
            io: { stdout: { write: () => {} }, stderr: { write: () => {} } },
            // The real fetch with every option the script gave it, sent to the stand-in instead of staging.
            fetchImpl: (url, init) =>
              fetch(url.replace(STAGING_ADMIN_ORIGIN, `http://127.0.0.1:${admin.address().port}`), init),
          },
        );

        expect(exit).toBe(1);
        expect(JSON.parse(readFileSync(join(root, EVIDENCE_PATH), "utf8")).lastStatusProblem).toContain(said);
      }
      expect(heard).toEqual([]);
    } finally {
      await Promise.all([admin, other].map((server) => new Promise((resolve) => server.close(resolve))));
    }
  });

  it("waits for the head that was read first, not for events that arrive during the wait", async () => {
    const run = await gate([status(search(90, 100)), status(search(95, 140)), status(search(100, 180))]);

    expect(run.exit).toBe(0);
    expect(run.sleeps).toEqual([DEFAULT_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS]);
    expect(run.signIns).toBe(1);
  });

  it("stops the release after the budget and names each projection, how far behind it is and whether it moved", async () => {
    const stuck = group("checkout-catalog-item-projection", "checkout", [sub("catalog", 62, 100)]);
    const run = await gate([
      status(search(90, 100), stuck, session(7, 7)),
      status(search(94, 130), stuck, session(9, 9)),
    ]);

    expect(run.exit).toBe(1);
    expect(run.reads).toHaveLength(DEFAULT_BUDGET_MS / DEFAULT_POLL_INTERVAL_MS + 1);
    expect(run.out).toBe("");
    expect(run.err).toContain(
      "Staging projection convergence timed out after 300 s: 2 subscriptions of 2 projection groups",
    );
    expect(run.err).toContain(
      "- checkout-catalog-item-projection (checkout) from catalog: 38 events behind position 100, did not move during the wait",
    );
    expect(run.err).toContain(
      "- discovery-search-item-projection (discovery) from catalog: 6 events behind position 100, moved 4 during the wait",
    );
    expect(run.err).not.toContain("checkout.session-projection");
    expect(run.err).toContain("Production is not deployed by this run. Find out what holds the projections");
    expect(run.err).not.toContain("still working through events");
    expect(run.record).toMatchObject({ result: "behind", promotionDecision: "abort", subscriptionsWaitedFor: 3 });
    expect(run.record.behind.map((one) => [one.projectionName, one.eventsBehind, one.movedDuringWait])).toEqual([
      ["checkout-catalog-item-projection", "38", "0"],
      ["discovery-search-item-projection", "6", "4"],
    ]);
    expect(run.summary).toContain("38 events behind position 100");
  });

  it("says that nothing is stuck, and not to rebuild or retry, when every projection that holds the release moved", async () => {
    const working = "The projections are still working through events: each of them moved during the wait.";
    const moving = [status(search(40, 100), session(7, 7)), status(search(70, 130), session(9, 9))];
    const run = await gate(moving);

    expect(run.exit).toBe(1);
    expect(run.err).toContain("discovery-search-item-projection (discovery) from catalog: 30 events behind");
    expect(run.err).toContain(
      `Production is not deployed by this run. ${working} Do not rebuild or retry them. The next merge to ` +
        "main releases again, or dispatch Platform Deploy once they are level.",
    );
    expect(run.err).not.toContain("Find out what holds the projections");
    expect(run.summary).toContain(working);

    // One that moved but still has to be rebuilt or recovered is not just slow, and one that is gone did not move.
    const rebuilding = (at) =>
      group("revised-projection", "discovery", [sub("catalog", at, 100)], { revisionStale: true });
    const recovering = (at) => search(at, 100, { recoveryRequired: true });
    for (const answers of [
      [status(search(40, 100), rebuilding(40)), status(search(70, 100), rebuilding(70))],
      [status(recovering(40)), status(recovering(70))],
      [status(search(40, 100), session(3, 7)), status(search(70, 100))],
    ]) {
      const other = await gate(answers);
      expect(other.exit).toBe(1);
      expect(other.err).toContain("Find out what holds the projections before another release");
      expect(other.err).not.toContain("still working through events");
    }
  });

  it("files a stopped release as a refused staging verification", async () => {
    const { record } = await gate([status(search(90, 100))], { PROJECTION_CONVERGENCE_BUDGET_MS: "0" });

    expect(classifyDeploymentRootCause({ phase: "staging-deploy", diagnostics: [record] })).toMatchObject({
      rootCauseCode: "blocking-staging-verification",
      blocking: true,
    });
  });

  it.each([
    ["the native host", { state: "degraded", caughtUp: false, blockedStreamCount: 2, applicableLagEstimate: null }],
    ["the TypeScript host", { state: "degraded", caughtUp: false, blockedStreamCount: 2, processedEvents: 12 }],
  ])("judges by positions alone what %s answers, also for a group with a blocked stream", async (_host, extra) => {
    const blocked = (at) =>
      group("ordering-marketplace-offer-acceptance", "ordering", [sub("marketplace", at, 240, extra)], extra);

    expect((await gate([status(blocked(240))])).exit).toBe(0);
    const behind = await gate([status(blocked(239))], { PROJECTION_CONVERGENCE_BUDGET_MS: "0" });
    expect(behind.exit).toBe(1);
    expect(behind.err).toContain("ordering-marketplace-offer-acceptance (ordering) from marketplace: 1 events behind");
  });

  it("holds a projection that never started or lost its checkpoint, and not one whose source holds nothing", async () => {
    const never = group("never-run-projection", "pricing", [sub("catalog", 0, 5, { initialized: false })]);
    const lost = group("lost-projection", "catalog", [sub("catalog", 0, 0, { recoveryRequired: true })]);
    const empty = group("quiet-projection", "channels", [sub("channels", 0, 0, { initialized: false })]);
    const none = group("reads-nothing", "identity", []);

    expect((await gate([status(empty, none, session(7, 7))])).record).toMatchObject({
      result: "level",
      subscriptionsWaitedFor: 2,
    });
    const run = await gate([status(never, lost, empty, none)], { PROJECTION_CONVERGENCE_BUDGET_MS: "0" });
    expect(run.exit).toBe(1);
    expect(run.err).toContain("never-run-projection (pricing) from catalog: 5 events behind position 5, never started");
    expect(run.err).toContain("lost-projection (catalog) from catalog: 0 events behind position 0, needs recovery");
    expect(run.err).not.toContain("quiet-projection");
    expect(run.record.behind).toHaveLength(2);
  });

  it("holds a group that has to be recovered or rebuilt as a whole, although its checkpoints are at the head", async () => {
    const emptied = group("emptied-projection", "pricing", [sub("catalog", 9, 9)], { recoveryRequired: true });
    const stale = group("revised-projection", "discovery", [sub("catalog", 9, 9)], { revisionStale: true });
    const rebuilt = group("revised-projection", "discovery", [sub("catalog", 9, 9)], { revisionStale: false });

    const run = await gate([status(emptied, stale)], { PROJECTION_CONVERGENCE_BUDGET_MS: "0" });
    expect(run.exit).toBe(1);
    expect(run.err).toContain("emptied-projection (pricing) from catalog: 0 events behind position 9, needs recovery");
    expect(run.err).toContain(
      "revised-projection (discovery) from catalog: 0 events behind position 9, " +
        "its rebuild for this release's revision has not finished",
    );
    expect(run.record.behind.map((one) => [one.needsRecovery, one.needsRebuild])).toEqual([
      [true, false],
      [false, true],
    ]);

    expect(await gate([status(stale), status(rebuilt)])).toMatchObject({ exit: 0, sleeps: [DEFAULT_POLL_INTERVAL_MS] });
    const recovered = group("emptied-projection", "pricing", [sub("catalog", 9, 9)]);
    expect(await gate([status(emptied), status(recovered)])).toMatchObject({
      exit: 0,
      sleeps: [DEFAULT_POLL_INTERVAL_MS],
    });
  });

  it("holds a group whose rebuild a blocked stream keeps open, and says that the stream is the cause", async () => {
    const blocked = { blockedStreamCount: 1, state: "degraded", caughtUp: false };
    const open = group("revised-projection", "discovery", [sub("catalog", 10, 10)], {
      ...blocked,
      revisionStale: true,
    });
    const current = group("revised-projection", "discovery", [sub("catalog", 10, 10)], blocked);

    const run = await gate([status(open)]);
    expect(run.exit).toBe(1);
    expect(run.err).toContain(
      "revised-projection (discovery) from catalog: 0 events behind position 10, its rebuild for this " +
        "release's revision has not finished and cannot while 1 of its streams are blocked",
    );
    expect(run.record.behind).toMatchObject([{ needsRebuild: true, blockedStreamCount: 1 }]);

    // The same blocked stream holds nothing once the group's revision is the release's.
    expect((await gate([status(current)])).exit).toBe(0);
  });

  it("holds a projection that is no longer in the status, although it was level when last seen", async () => {
    const run = await gate([status(search(90, 100), session(7, 7)), status(search(100, 100))]);

    expect(run.exit).toBe(1);
    expect(run.err).toContain("1 subscriptions of 1 projection groups");
    expect(run.err).toContain(
      "- checkout.session-projection (checkout) from checkout: 0 events behind position 7, missing from the last status",
    );
  });

  it("names the forty projections that are furthest behind and counts the rest", async () => {
    const many = Array.from({ length: 45 }, (_, index) =>
      group(`projection-${index}`, "pricing", [sub("catalog", index, 100)]),
    );
    const run = await gate([status(...many)], { PROJECTION_CONVERGENCE_BUDGET_MS: "0" });

    expect(run.err).toContain("45 subscriptions of 45 projection groups");
    expect(run.err).toContain("- projection-0 (pricing) from catalog: 100 events behind");
    expect(run.err).not.toContain("- projection-40 (pricing)");
    expect(run.err).toContain("- and 5 more, in the evidence file");
    expect(run.record.behind).toHaveLength(45);
  });

  it("reads again within the budget when the status cannot be read, and goes on once it is level", async () => {
    const run = await gate([503, new TypeError("fetch failed"), status(search(100, 100))]);

    expect(run.exit).toBe(0);
    expect(run.record).toMatchObject({ result: "level", statusReads: 3, failedStatusReads: 2 });
  });

  it.each([
    ["never answers", 503, "the projection status answered HTTP 503"],
    ["is not JSON", "<html>", "the projection status answered something that is not JSON"],
    ["was not read live", { ...status(search(100, 100)), projectionStatusSource: "mixed" }, "was not read live"],
    ["lists no group", status(), "lists no projection group"],
    ["lists no subscription", status(group("reads-nothing", "identity", [])), "no subscription to wait for"],
    ["lists a subscription twice", status(search(100, 100), search(100, 100)), "lists a subscription twice"],
    ["lacks a position", status(search(undefined, 100)), "a subscription has no position"],
    ["lacks a source head", status(search(100, undefined)), "a subscription has no source head"],
    ["has a group without a name", status({ ...search(1, 1), projectionName: "" }), "a projection group has no name"],
    [
      "has a subscription without a name",
      status(group("nameless", "identity", [sub("auth", 1, 1, { checkpointKey: null })])),
      "a subscription has no name",
    ],
    [
      "has a group without its subscriptions",
      status({ ...search(1, 1), subscriptions: null }),
      "lists no subscriptions",
    ],
  ])("never passes on a status that %s", async (_name, answer, problem) => {
    const run = await gate([answer]);

    expect(run.exit).toBe(1);
    expect(run.reads).toHaveLength(DEFAULT_BUDGET_MS / DEFAULT_POLL_INTERVAL_MS + 1);
    expect(run.record).toMatchObject({ result: "unreadable", promotionDecision: "abort", behind: [] });
    expect(run.err).toContain(
      "Staging projection convergence failed: the projection status could not be read in 300 s",
    );
    expect(run.err).toContain(problem);
  });

  it("never passes when the sign-in gives no session", async () => {
    const run = await gate([status(search(100, 100))], { PROJECTION_CONVERGENCE_BUDGET_MS: "10000" }, () => ({}));

    expect(run.exit).toBe(1);
    expect(run).toMatchObject({ signIns: 3, reads: [] });
    expect(run.err).toContain("could not be read in 10 s (the sign-in gave no session)");
  });

  it("does not pass on an earlier reading when the last status cannot be read", async () => {
    const run = await gate([status(search(90, 100)), 503], { PROJECTION_CONVERGENCE_BUDGET_MS: "5000" });

    expect(run.exit).toBe(1);
    expect(run.record).toMatchObject({
      result: "behind",
      lastStatusProblem: "the projection status answered HTTP 503",
    });
    expect(run.err).toContain("The last status read failed: the projection status answered HTTP 503.");
  });

  it("signs in once for the whole wait, and again only after the session is refused", async () => {
    expect((await gate([status(search(90, 100))], { PROJECTION_CONVERGENCE_BUDGET_MS: "20000" })).signIns).toBe(1);

    const refused = await gate([status(search(90, 100)), 401, status(search(100, 100))]);
    expect(refused).toMatchObject({ exit: 0, signIns: 2 });
    expect(new Set(refused.reads.map(({ authorization }) => authorization)).size).toBe(2);
  });

  it("warns when the names are overridden, waits only for those, and still says what else is behind", async () => {
    const run = await gate([status(search(90, 100), session(7, 7))], {
      PROJECTION_CONVERGENCE_PROJECTION_NAMES: "checkout.session-projection",
    });

    expect(run.exit).toBe(0);
    expect(run).toMatchObject({ reads: [expect.anything()], sleeps: [] });
    expect(run.out).toContain("::warning title=Staging readers gate overridden::");
    expect(run.out).toContain("STAGING_PROJECTION_CONVERGENCE_PROJECTION_NAMES is set");
    expect(run.out).toContain("Delete the variable once the release that needed it is through");
    expect(run.out).toContain("Behind, but not waited for because of the override (1):");
    expect(run.out).toContain("- discovery-search-item-projection (discovery) from catalog: 10 events behind");
    expect(run.summary).toContain("**Overridden: it waits only for checkout.session-projection");
    expect(run.record).toMatchObject({
      result: "level",
      overridden: true,
      projectionNames: ["checkout.session-projection"],
      subscriptionsWaitedFor: 1,
    });
    expect(run.record.behindButNotWaitedFor.map((one) => one.projectionName)).toEqual([
      "discovery-search-item-projection",
    ]);
  });

  it("warns when the budget is overridden, and still stops a release whose projections are behind", async () => {
    const run = await gate([status(search(90, 100))], { PROJECTION_CONVERGENCE_BUDGET_MS: "10000" });

    expect(run.exit).toBe(1);
    expect(run.reads).toHaveLength(3);
    expect(run.out).toContain("it waits up to 10000 ms instead of 300000 ms");
    expect(run.out).toContain("STAGING_PROJECTION_CONVERGENCE_BUDGET_MS is set");
    expect(run.record).toMatchObject({ overridden: true, budgetMs: 10_000 });
  });

  it("leaves out the groups named with a minus, waits for every other one, and says so", async () => {
    const env = { PROJECTION_CONVERGENCE_PROJECTION_NAMES: "all, -discovery-search-item-projection" };
    const run = await gate([status(search(90, 100), session(7, 7))], env);

    expect(run.exit).toBe(0);
    expect(run.out).toContain("::warning title=Staging readers gate overridden::");
    expect(run.out).toContain("it does not wait for discovery-search-item-projection because");
    expect(run.out).toContain("Behind, but not waited for because of the override (1):");
    expect(run.record).toMatchObject({
      result: "level",
      overridden: true,
      projectionNames: DEFAULT_NAMES,
      projectionNamesLeftOut: ["discovery-search-item-projection"],
      subscriptionsWaitedFor: 1,
    });

    // Every group that is not left out still stops the release, and "all" may be left unsaid.
    const others = { ...env, PROJECTION_CONVERGENCE_BUDGET_MS: "0" };
    expect((await gate([status(search(90, 100), session(6, 7))], others)).exit).toBe(1);
    const short = { PROJECTION_CONVERGENCE_PROJECTION_NAMES: "-discovery-search-item-projection" };
    expect((await gate([status(search(90, 100), session(7, 7))], short)).record.subscriptionsWaitedFor).toBe(1);
  });

  describe("as a report", () => {
    const report = { STAGING_READERS_GATE_MODE: "report" };
    const warning = `::warning title=${REPORT_TITLE}::`;

    it("says which projections would have stopped the release, and lets it go on", async () => {
      const stuck = group("checkout-catalog-item-projection", "checkout", [sub("catalog", 62, 100)]);
      const run = await gate([status(search(90, 100), stuck)], report);

      expect(run.exit).toBe(0);
      expect(run.err).toBe("");
      expect(run.reads).toHaveLength(REPORT_BUDGET_MS / DEFAULT_POLL_INTERVAL_MS + 1);
      expect(run.out).toContain(
        `${warning}The staging readers gate would have stopped this release: 2 subscriptions of 2 projection ` +
          "groups had not applied what staging held once it was deployed, after 100 s. The release goes on",
      );
      expect(run.out).toContain("- checkout-catalog-item-projection (checkout) from catalog: 38 events behind");
      expect(run.out).toContain("As a stop it would have kept this release from production");
      expect(run.out).not.toContain("Production is not deployed by this run");
      expect(run.summary).toContain("38 events behind position 100");
      expect(run.record).toMatchObject({
        mode: "report",
        result: "behind",
        wouldHaveStopped: true,
        promotionDecision: "proceed",
      });
      expect(run.record.behind).toHaveLength(2);
    });

    it("warns about nothing when staging is level", async () => {
      const run = await gate([status(search(100, 100))], report);

      expect(run.exit).toBe(0);
      expect(run.out).not.toContain("::warning");
      expect(run.record).toMatchObject({ mode: "report", result: "level", wouldHaveStopped: false });
    });

    it.each([
      ["it cannot sign in", [status(search(100, 100))], {}, () => ({}), "the sign-in gave no session"],
      ["the status cannot be read", [503], {}, undefined, "the projection status answered HTTP 503"],
      [
        "a setting cannot be followed",
        [status(search(100, 100))],
        { PROJECTION_CONVERGENCE_BUDGET_MS: "five minutes" },
        undefined,
        "PROJECTION_CONVERGENCE_BUDGET_MS is not a whole number",
      ],
    ])("says that it could not check when %s, and lets the release go on", async (_, answers, env, signIn, why) => {
      const run = await gate(answers, { ...report, ...env }, signIn);

      expect(run.exit).toBe(0);
      expect(run.err).toBe("");
      expect(run.out).toContain(`${warning}The staging readers gate could not check this release (`);
      expect(run.out).toContain(
        "). As a stop this would have failed the release. It says nothing about staging's projections. " +
          "The release goes on",
      );
      expect(run.summary).toContain("As a stop this would have failed the release.");
      expect(run.out).toContain(why);
      expect(run.out).not.toContain("would have stopped");
      expect(run.record).toMatchObject({ mode: "report", wouldHaveStopped: true, promotionDecision: "proceed" });
    });

    it("waits its own short time as a report, whatever the variable asks for", async () => {
      const long = { PROJECTION_CONVERGENCE_BUDGET_MS: "3600000" };
      const run = await gate([status(search(90, 100))], { ...report, ...long });

      expect(run.exit).toBe(0);
      expect(run.reads).toHaveLength(REPORT_BUDGET_MS / DEFAULT_POLL_INTERVAL_MS + 1);
      expect(run.out).toContain("As a report it waits up to 100000 ms. As a stop it would wait up to 3600000 ms.");
      expect(run.out).not.toContain("Staging readers gate overridden");
      expect(run.record.budgetMs).toBe(REPORT_BUDGET_MS);
      expect(hardLimitMs({ ...report, ...long })).toBe(REPORT_BUDGET_MS + 35_000);
      expect(hardLimitMs({ ...report, PROJECTION_CONVERGENCE_BUDGET_MS: "10000" })).toBe(45_000);
      expect(hardLimitMs({ ...report, PROJECTION_CONVERGENCE_BUDGET_MS: "five minutes" })).toBe(
        REPORT_BUDGET_MS + 35_000,
      );

      // A stop waits as long as an operator asked for.
      const stop = await gate([status(search(90, 100))], { PROJECTION_CONVERGENCE_BUDGET_MS: "600000" });
      expect(stop.reads).toHaveLength(600_000 / DEFAULT_POLL_INTERVAL_MS + 1);
      expect(hardLimitMs(long)).toBe(3_635_000);
      expect(hardLimitMs({})).toBe(DEFAULT_BUDGET_MS + 35_000);
    });

    it("stops the release with the same readings once the mode is stop, or is not given", async () => {
      for (const env of [{ STAGING_READERS_GATE_MODE: "stop" }, {}, { STAGING_READERS_GATE_MODE: "Report" }]) {
        const run = await gate([status(search(90, 100))], { ...env, PROJECTION_CONVERGENCE_BUDGET_MS: "0" });

        expect(run.exit).toBe(1);
        expect(run.out).not.toContain(REPORT_TITLE);
        expect(run.record).toMatchObject({ mode: "stop", wouldHaveStopped: false, promotionDecision: "abort" });
      }
    });
  });

  it.each([
    [
      { PROJECTION_CONVERGENCE_PROJECTION_NAMES: "no-such-projection" },
      "no projection group named no-such-projection",
      1,
    ],
    [{ PROJECTION_CONVERGENCE_PROJECTION_NAMES: " , " }, "names no projection group", 0],
    [{ PROJECTION_CONVERGENCE_PROJECTION_NAMES: "all,-" }, "names no projection group", 0],
    [{ PROJECTION_CONVERGENCE_PROJECTION_NAMES: "all,-no-such-projection" }, "no projection group named", 1],
    [
      { PROJECTION_CONVERGENCE_PROJECTION_NAMES: "checkout.session-projection,-discovery-search-item-projection" },
      "names groups to wait for and also says all or leaves some out",
      0,
    ],
    [{ PROJECTION_CONVERGENCE_BUDGET_MS: "five minutes" }, "PROJECTION_CONVERGENCE_BUDGET_MS is not a whole number", 0],
    [
      { PROJECTION_CONVERGENCE_POLL_INTERVAL_MS: "0" },
      "PROJECTION_CONVERGENCE_POLL_INTERVAL_MS is not a whole number",
      0,
    ],
    [{ PLATFORM_ADMIN_PASSWORD: "" }, "PLATFORM_ADMIN_PASSWORD is missing", 0],
  ])("refuses settings it cannot follow instead of waiting for less: %o", async (env, problem, reads) => {
    const run = await gate([status(search(100, 100))], env);

    expect(run.exit).toBe(1);
    expect(run.reads).toHaveLength(reads);
    expect(run.sleeps).toEqual([]);
    expect(run.out).not.toContain("NaN");
    expect(run.record).toMatchObject({ result: "refused", promotionDecision: "abort" });
    expect(run.err).toContain("Staging projection convergence failed: ");
    expect(run.err).toContain(problem);
  });
});

describe("the gate in a release", () => {
  const { jobs } = parse(readFileSync(".github/workflows/platform-production.yml", "utf8"));
  const steps = jobs["deploy-staging"].steps;
  const gateAt = steps.findIndex((step) => step.id === "staging_readers_gate");
  const gateStep = steps[gateAt];
  const GIT_LIMIT = "timeout -k 5 15 git ";
  const gitBash = "C:/Program Files/Git/bin/bash.exe";
  const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";

  /** Runs the step's own shell with a node that ends as told, and a git that never ends where asked. */
  function runStep(mode, { node = 0, hangs = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), "staging-readers-gate-step-"));
    roots.push(root);
    const here = root.replaceAll("\\", "/");
    writeFileSync(join(root, "node"), `#!/bin/sh\necho "node $*" >> "${here}/calls"\nexit ${node}\n`);
    chmodSync(join(root, "node"), 0o755);
    let run = gateStep.run;
    if (hangs) {
      // Named by its path, because Git Bash looks for git in its own folders first.
      writeFileSync(join(root, "git"), "#!/bin/sh\nexec sleep 120\n");
      chmodSync(join(root, "git"), 0o755);
      // The same shell, with one second instead of its fifteen for the read that hangs.
      expect(run).toContain(GIT_LIMIT);
      run = run.replace(GIT_LIMIT, () => `timeout -k 2 1 "${here}/git" `);
    }
    const result = spawnSync(bash, ["-c", run], {
      cwd: root,
      encoding: "utf8",
      // A shell that hangs fails its test instead of holding the whole run.
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: `${root}${delimiter}${process.env.PATH}`,
        RUNNER_TEMP: root,
        GITHUB_WORKSPACE: process.cwd(),
        GITHUB_SHA: "HEAD",
        STAGING_READERS_GATE_MODE: mode,
        PLATFORM_ADMIN_EMAIL: "",
        PLATFORM_ADMIN_PASSWORD: "",
      },
    });
    const calls = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8") : "";
    return { status: result.status, out: result.stdout, calls };
  }

  it("runs from the workflow's commit with the gate's own defaults, unless a variable says otherwise", () => {
    const setting = (name, fallback) => `\${{ vars.STAGING_PROJECTION_CONVERGENCE_${name} || '${fallback}' }}`;
    expect(gateStep.env).toMatchObject({
      PROJECTION_CONVERGENCE_BUDGET_MS: setting("BUDGET_MS", DEFAULT_BUDGET_MS),
      PROJECTION_CONVERGENCE_POLL_INTERVAL_MS: setting("POLL_INTERVAL_MS", DEFAULT_POLL_INTERVAL_MS),
      PROJECTION_CONVERGENCE_PROJECTION_NAMES: setting("PROJECTION_NAMES", DEFAULT_NAMES),
    });
    expect(gateStep.run).toContain(
      `${GIT_LIMIT}-C "$GITHUB_WORKSPACE" archive "$GITHUB_SHA" scripts/staging-readers-gate.mjs | tar -x -C "$gate"`,
    );
    expect(gateStep.run).toContain('node scripts/staging-readers-gate.mjs "$GITHUB_WORKSPACE"');
    // Only this one file is extracted, so it can import nothing else of the repository.
    const imports = readFileSync("scripts/staging-readers-gate.mjs", "utf8").matchAll(/^import .* from "([^"]+)";$/gm);
    expect([...imports].map(([, from]) => from).filter((from) => !from.startsWith("node:"))).toEqual([]);
  });

  it("stops the release, ahead of the wait before the Buy Now probes, which stays as it was", () => {
    expect(gateStep.env.STAGING_READERS_GATE_MODE).toBe("stop");
    expect(gateStep["continue-on-error"]).toBeUndefined();
    const wait = steps[gateAt + 2];
    expect(wait).toMatchObject({ id: "projection_convergence_gate", name: "Await staging projection convergence" });
    expect(wait.run).toContain("pnpm run guest-buy-now:freshness-probe -- \\\n  --convergence-gate");
    expect(wait.env.PROJECTION_CONVERGENCE_PROJECTION_NAMES).toContain("|| 'checkout.session-projection'");
    expect(steps.findIndex((step) => step.id === "staging_kubernetes_deploy")).toBeLessThan(gateAt);
    expect(steps.findIndex((step) => step.id === "buy_now_probes")).toBeGreaterThan(gateAt);
  });

  it("is ended by the runner only well after the script ends itself, also with the longest wait the runbook names", () => {
    expect(gateStep["timeout-minutes"]).toBe(20);
    // The git read, the wait, and the last sign-in and status read.
    const longestMs = (budget) =>
      15_000 + 5_000 + hardLimitMs({ STAGING_READERS_GATE_MODE: "stop", PROJECTION_CONVERGENCE_BUDGET_MS: budget });
    expect(longestMs(undefined)).toBe(355_000);
    const runbook = readFileSync("docs/runbooks/projection-operations.md", "utf8");
    const [, longestBudget] = runbook.match(/a value above (\d+) \(18 minutes\) fails the release/);
    expect(longestMs(longestBudget)).toBeLessThanOrEqual(gateStep["timeout-minutes"] * 60_000 - 25_000);
  });

  it("is given the admin's sign-in and no other secret", () => {
    const secrets = Object.entries(gateStep.env).filter(([, value]) => String(value).includes("secrets."));
    expect(secrets.map(([name]) => name)).toEqual(["PLATFORM_ADMIN_EMAIL", "PLATFORM_ADMIN_PASSWORD"]);
    expect(gateStep["working-directory"]).toBeUndefined();
    expect(gateStep.run).not.toContain("terraform");
    const grants = JSON.parse(readFileSync(".github/authority/platform-production/deploy-staging.json", "utf8"));
    expect(Object.keys(grants[`name:${gateStep.name}`])).toEqual(["PLATFORM_ADMIN_EMAIL", "PLATFORM_ADMIN_PASSWORD"]);
  });

  it("never fails the release as a report, whatever goes wrong, and fails it as a stop", () => {
    const warning = `::warning title=${REPORT_TITLE}::The check of staging's projections did not run to its end`;
    const asStop = "As a stop this would have failed the release. It says nothing about staging's projections.";

    const fine = runStep("report");
    expect(fine).toMatchObject({ status: 0 });
    expect(fine.out).not.toContain("::warning");
    expect(fine.calls).toContain(`node scripts/staging-readers-gate.mjs ${process.cwd()}`);

    const crashed = runStep("report", { node: 3 });
    expect(crashed.status).toBe(0);
    expect(crashed.out).toContain(`${warning} (exit 3). ${asStop}`);

    expect(runStep("stop", { node: 1 })).toMatchObject({ status: 1 });
    expect(runStep("stop")).toMatchObject({ status: 0 });
  });

  it("ends a git read that hangs, instead of hanging the release", () => {
    // A read that is not ended outlasts the shell's time here, and one that ends by itself gives no exit 70.
    const reported = runStep("report", { hangs: true });
    expect(reported.status).toBe(0);
    expect(reported.out).toContain("did not run to its end (exit 70)");
    expect(reported.calls).not.toContain("node ");
    expect(runStep("stop", { hangs: true }).status).toBe(70);
  }, 240_000);

  it("ends by itself when the script fails, as a report without failing and as a stop with a failure", () => {
    // The folder for the evidence cannot be made inside a file.
    const root = mkdtempSync(join(tmpdir(), "staging-readers-gate-crash-"));
    roots.push(root);
    writeFileSync(join(root, "artifacts"), "");
    const run = (mode) =>
      spawnSync(process.execPath, ["scripts/staging-readers-gate.mjs", root], {
        encoding: "utf8",
        // Without the admin's sign-in, whatever this machine's environment holds: the script must not reach staging.
        env: { ...process.env, STAGING_READERS_GATE_MODE: mode, PLATFORM_ADMIN_EMAIL: "", PLATFORM_ADMIN_PASSWORD: "" },
      });

    const reported = run("report");
    expect(reported.status).toBe(0);
    expect(reported.stdout).toContain(`::warning title=${REPORT_TITLE}::The staging readers gate could not check this`);
    expect(reported.stdout).toContain("As a stop this would have failed the release.");
    const stopped = run("stop");
    expect(stopped.status).toBe(1);
    expect(stopped.stderr).toContain("Staging projection convergence failed: ");
  });

  it("uploads its record by itself, where a missing one fails nothing, and keeps it out of other evidence", () => {
    const upload = steps[gateAt + 1];
    expect(upload).toMatchObject({
      name: "Upload staging readers report",
      if: "${{ !cancelled() && steps.staging_readers_gate.conclusion != 'skipped' }}",
      "continue-on-error": true,
      "timeout-minutes": 1,
      with: { name: "staging-readers-gate", path: EVIDENCE_PATH, "if-no-files-found": "ignore" },
    });
    const using = (name) => JSON.stringify(steps.find((step) => step.name === name));
    // The Buy Now evidence is required, so a report that did not get to write its file must not be part of it.
    expect(using("Upload staging Buy Now probe evidence")).not.toContain(EVIDENCE_PATH);
    // A report's record names what is behind, which must not explain a failure of another step.
    expect(using("Classify staging deployment failure")).not.toContain(EVIDENCE_PATH);
    expect(STAGING_VERIFICATION_STEPS).toContain(gateStep.name);
  });

  it("cannot deploy production once the gate stops a release", () => {
    // Production starts on an output that only a later step writes, and that step runs after no failure.
    const writers = steps.filter((step) => /\bdeployed=/.test(step.run ?? ""));
    expect(writers.map((step) => step.id)).toEqual(["staging_applied"]);
    expect(steps.indexOf(writers[0])).toBeGreaterThan(gateAt);
    expect(writers[0].if).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
    expect(jobs["deploy-staging"].outputs.deployed).toContain("steps.staging_applied.outputs.deployed");
    const production = jobs["deploy-production"];
    expect(production.needs).toContain("deploy-staging");
    expect(production.if).toContain("needs.deploy-staging.outputs.deployed == 'true'");
    expect(production.if).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)|\|\|/);
  });
});
