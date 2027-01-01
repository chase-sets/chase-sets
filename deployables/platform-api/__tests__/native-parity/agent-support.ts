import { sameKept } from "./agent-call-logs";
import { call, expected, read, same } from "./agent-calls";
import {
  agentWith,
  content,
  counts,
  internal,
  is,
  misfitting,
  nobody,
  pagesOf,
  said,
  statusOf,
  underSettings,
  without,
  type Row,
} from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { alikeCases, caseId, drawnId, held, placed } from "./platform-operations-case-fixtures";

export { logs } from "./agent-reads";

const listRequests = "platform-operations.list-support-requests";
const getRequest = "platform-operations.get-support-request";
const requestAt = (accountId: string, supportRequestId: string) =>
  `chase-sets://platform-operations/${accountId}/support-requests/${supportRequestId}`;

const { owner, stranger } = accounts;
const another = "MCP tool accountId must match the authenticated actor account.";
const missing = "Support request not found.";
const its = { accountId: owner };

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const status = statusOf(bench, name, "support.view", "support:read");
    for (const accountId of [owner, stranger])
      for (const [what, ask] of [
        ["what was bought", call(listRequests, { accountId, limit: 2 }, headers)],
        ["what was sold", call(listRequests, { accountId, side: "seller", limit: 2 }, headers)],
        ["a request", call(getRequest, { accountId, supportRequestId: placed.quiet }, headers)],
        ["the address of a request", read(requestAt(accountId, placed.quiet), headers)],
      ] as const) {
        const title = `${what} of ${accountId} for ${name}`;
        const answers = await same(compare, title, status, ask);
        const words = what.startsWith("the address") ? another.replace("tool", "resource") : another;
        if (may === null) expected(bench, title, answers, nobody);
        else if (name === "owner") expected(bench, title, answers, accountId === owner ? null : words);
      }
  }
  const headers = await agentWith(bench, "support:read");
  for (const ask of [
    call(listRequests, its, headers),
    call(getRequest, { ...its, supportRequestId: placed.quiet }, headers),
    read(requestAt(owner, placed.quiet), headers),
  ])
    await said(bench, `what an agent of requests asks: ${JSON.stringify(ask.body)}`, ask, null);
  await sameKept(bench, "what was kept of every caller", 150);
}

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const one = { ...its, supportRequestId: placed.quiet };
  await misfitting(bench, { [listRequests]: its, [getRequest]: one }, headers);
  for (const accountId of ["", " ", ` ${owner} `, id("usr", 1), owner.toLowerCase(), "nothing"])
    for (const [tool, fit] of [
      [listRequests, its],
      [getRequest, one],
    ] as const) {
      const what = `${tool} of ${JSON.stringify(accountId)}`;
      await said(bench, what, call(tool, { ...fit, accountId }, headers), another);
    }
  for (const [supportRequestId, words] of [
    ["", "supportRequestId must start with sup_."],
    ["nothing", "supportRequestId must start with sup_."],
    [placed.quiet.toUpperCase(), "supportRequestId must start with sup_."],
    [` ${placed.quiet} `, null],
    ["sup_", missing],
    ["sup_a b/c", missing],
    ["sup_a\u0000b", internal],
  ] as const) {
    const what = `the request ${JSON.stringify(supportRequestId)}`;
    await said(bench, what, call(getRequest, { ...its, supportRequestId }, headers), words);
  }
  await sameKept(bench, "what was kept of what does not fit", 19);
}

export async function listed(bench: Bench) {
  const page = async (caller: "owner" | "stranger" | "recovery", given: Row, right: string | readonly number[]) => {
    const { headers } = bench.fixture.callers[caller];
    const what = `the requests of ${caller} given ${JSON.stringify(given)}`;
    const ask = call(listRequests, { accountId: accounts[caller], ...given }, headers);
    const told = content(await said(bench, what, ask, typeof right === "string" ? right : null));
    if (typeof right === "string") return;
    is(bench, what, counts(told), right);
    is(bench, what, [told?.accountId, told?.side], [accounts[caller], given.side ?? "buyer"]);
  };
  for (const caller of ["owner", "stranger"] as const)
    for (const [side, total] of [
      ["buyer", held[caller].purchases],
      ["seller", held[caller].sales],
    ] as const) {
      await page(caller, { side }, [50, total, 50]);
      for (const [asked, right] of pagesOf(total, 250)) await page(caller, { side, ...asked }, right);
    }
  await page("owner", {}, [50, held.owner.purchases, 50]);
  await page("recovery", {}, [0, 0, 0]);
  await sameKept(bench, "what was kept of lists", 42);
}

export async function single(bench: Bench) {
  const asked = async (caller: "owner" | "stranger", supportRequestId: string, words: string | null = null) => {
    const { headers } = bench.fixture.callers[caller];
    const accountId = accounts[caller];
    for (const [what, ask] of [
      ["request", call(getRequest, { accountId, supportRequestId }, headers)],
      ["address of request", read(requestAt(accountId, encodeURIComponent(supportRequestId)), headers)],
    ] as const) {
      const title = `the ${what} ${supportRequestId} for ${caller}`;
      const told = content(await said(bench, title, ask, words));
      if (words !== null) continue;
      const [request, status] = [(told?.supportRequest ?? {}) as Row, (told?.status ?? {}) as Row];
      is(bench, title, [told?.accountId, request.support_request_id], [accountId, supportRequestId]);
      is(bench, title, [status.supportRequestId, status.status], [supportRequestId, request.status]);
    }
  };
  // Some of those drawn, from both sides.
  const drawn = Array.from({ length: 40 }, (_, n) => drawnId(n * 12 + (n % 2)));
  for (const one of [...Object.values(placed), ...alikeCases, ...drawn]) await asked("owner", one);
  for (const one of [placed.quiet, ...drawn]) await asked("stranger", one);
  await asked("stranger", placed.both, missing);
  await asked("owner", caseId(999), missing);

  const { headers } = bench.fixture.callers.owner;
  for (const [name, words] of [
    ["nothing", missing],
    ["%20", missing],
    [`%20${placed.quiet}`, missing],
    [placed.quiet.toUpperCase(), missing],
    ["orders", missing],
    ["%F0%9F%90%89", missing],
    ["%00", internal],
  ] as const)
    await said(bench, `the address of the request ${name}`, read(requestAt(owner, name), headers), words);
  for (const uri of [requestAt(owner, ""), requestAt("", placed.quiet)])
    await same(bench.compare, `the address ${uri}`, 200, read(uri, headers));
  const more = read(`${requestAt(owner, placed.quiet)}/more`, headers);
  await same(bench.compare, "an address below a request", 200, more, { relayed: true });
  await sameKept(bench, "what was kept of requests", 200);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const asks: Readonly<Record<string, Ask>> = {
    list: call(listRequests, its, headers),
    request: call(getRequest, { ...its, supportRequestId: placed.quiet }, headers),
    address: read(requestAt(owner, placed.quiet), headers),
  };
  const relay = { relayed: true };
  const insights = call("platform-operations.get-seller-insight-summary", its, headers);
  await same(bench.compare, "how a seller is doing", 200, insights, relay);
  const requests = "GET /api/marketplace/support-requests";
  const except = (route: string) => ({ PLATFORM_API_NATIVE_EXCEPT: route });
  await underSettings(bench, asks, [
    ["without Platform Operations", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, Object.keys(asks)],
    ["with purchases left", except(`${requests}/purchases`), ["list"]],
    ["with sales left", except(`${requests}/sales`), ["list"]],
    ["with one request left", except(`${requests}/{id}`), ["request", "address"]],
    ["with every change left", except("platform-operations:writes"), []],
  ]);
  await sameKept(bench, "what was kept under every setting", 15);
}

/** Where they cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const request = call(getRequest, { ...its, supportRequestId: placed.quiet }, headers);
  await without(bench, "platform-operations", "support_request_pages", async () => {
    for (const [name, ask] of Object.entries({
      "what was bought": call(listRequests, its, headers),
      "what was sold": call(listRequests, { ...its, side: "seller" }, headers),
      "a request": request,
      "the address of a request": read(requestAt(owner, placed.quiet), headers),
    }))
      await said(bench, `${name}, which nobody can read`, ask, internal);
  });
  const on = (side: (typeof sides)[number]) => bench.databases.on(side, "platform-operations");
  const quiet = "support_request_pages WHERE support_request_id = $1";
  const { rows } = await on("native").query<{ was: string }>(`SELECT evidence::text AS was FROM ${quiet}`, [
    placed.quiet,
  ]);
  const change = async (evidence: string) => {
    for (const side of sides)
      await on(side).query("UPDATE support_request_pages SET evidence = $2 WHERE support_request_id = $1", [
        placed.quiet,
        evidence,
      ]);
  };
  // Nobody writes evidence that is no list.
  await change("{}");
  await said(bench, "a request with evidence that is no list", request, internal);
  await change(rows[0]!.was);
  await said(bench, "the request as it was", request, null);
  await sameKept(bench, "what was kept of failures", 6);
}
