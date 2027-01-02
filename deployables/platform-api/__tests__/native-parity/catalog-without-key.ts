import { randomUUID } from "node:crypto";
import { prepare } from "./catalog-batch-confirms";
import { chosen, names } from "./catalog-batch-previews";
import { admin, authority, desk, history, site, type Quotes } from "./catalog-counts";
import { never, sameHost, withScrydex } from "./catalog-readiness";
import { jobs } from "./catalog-overview";
import { page, surfaces } from "./catalog-workbench";
import { sides, type Side } from "./databases";

export const noKey = { SCRYDEX_API_KEY: "", SCRYDEX_TEAM_ID: "", NATIVE_SCRYDEX_CREDENTIALS: "missing" } as const;
const plane = "/source-observations/integration-control-plane";
const daily = "/catalog/integrations";
const counting = "/scope-sync-batches/counts";
const location = (surface: string, of: string) => `${surfaces}/daily/${surface}?location=${encodeURIComponent(of)}`;
const paidUnit = "scrydex:one-piece:single-card:source-observation-import";
const aPaidSet = new URLSearchParams({
  providerKey: "scrydex",
  unitKey: paidUnit,
  languageCode: "en",
  expansionId: "OP01",
  expansionName: "Romance Dawn",
});

/** With no key for Scrydex the native host answers by itself in every environment, and nobody is asked. */
export const withoutAKey = withScrydex(async (bench, scrydex) => {
  const it = desk(bench, scrydex);
  const { both, asks, ask, quote, confirm, looked, gone } = it;
  const { compare, at, databases } = bench;
  scrydex.answer({ status: 500, text: "{}" });
  const begin = (environment: string) => it.start({ ...noKey, DEPLOYMENT_ENVIRONMENT: environment });
  await prepare({ ...it, start: () => begin("test") });
  // Of the jobs that other phases leave, some are in a shape that only the TypeScript API tells.
  await both(`DELETE FROM ${jobs}`);
  const same = (name: string, path: string) => compare.same(name, 200, at(path, admin), { told: sameHost });
  const checks = async (side: Side) => {
    const sql = `SELECT count(*)::int AS n FROM ${history} WHERE event_kind = 'usage'`;
    const { rows } = await databases.on(side, "catalog").query<{ n: number }>(sql);
    return rows[0]!.n;
  };

  for (const environment of ["production", "staging", "test"]) {
    await begin(environment);
    await both(`DELETE FROM ${history}`);
    await both(`DELETE FROM ${authority}`);
    await gone();
    const named = (what: string) => `${what} in ${environment}`;
    for (const [what, path] of [
      ["the readiness", `${plane}/readiness`],
      ["the page of all providers", `${plane}/overview`],
      ["what waits for an operator", "/attention-queue"],
      ["the daily page", page(daily, "daily")],
      ["the daily page of Scrydex", page(`${daily}?providerKey=scrydex`, "daily")],
      ["the settings", page(`${daily}/settings`)],
      ["Scrydex's own page", page("/catalog/providers/scrydex", "health")],
      ["the lists of a set", location("source-options", `${daily}?${aPaidSet}`)],
      ["what importing a set would ask for", location("import-preview", `${daily}?${aPaidSet}`)],
    ] as const)
      await same(named(what), path);

    for (const game of names) await ask(named(`the set of ${game}`), chosen(`${game}_set`));
    // Production lets nothing be imported or counted unless its settings say so.
    if (environment === "production") {
      asks(environment, never);
      continue;
    }
    const magic = await looked(named("sets that cost nothing"), chosen("magic_set", "Upper"));
    await confirm(named("sets that cost nothing"), magic);
    const paid = await looked(named("a set that is paid for"), chosen("paid"), ({ status }) =>
      status === "blocked" ? null : `is ${status}`,
    );
    await confirm(named("a set that is paid for"), paid, { status: 409 });

    // A plan that would cost something looks at the account first. Without a key nobody is asked. The TypeScript API
    // stores that it could not ask, and the native host stores nothing.
    const [theirs, ours] = [await checks("typescript"), await checks("native")];
    compare.note(named("checks that were not made"), theirs > 0 && ours === 0 ? null : `are ${theirs} and ${ours}`);
    await both(`DELETE FROM ${history}`);
    await both(`DELETE FROM ${authority}`);

    const made = (await quote(named("a quote"), chosen("paid"))) as Quotes;
    const of = (path: string) => (side: Side) => at(`${counting}/quote/${made[side].quoteId}${path}`, admin);
    await compare.same(named("the quote again"), 200, of(""), { told: it.toldOfQuote });
    const prepares = environment === "staging" ? 200 : 409;
    await compare.same(named("the quote prepared"), prepares, of("?view=preparation"), { told: it.toldOfQuote });
    const now = Date.now();
    const reserve = {
      runId: "run",
      startsAt: new Date(now - 86_400_000).toISOString(),
      endsAt: new Date(now + 86_400_000).toISOString(),
      observedAt: new Date(now - 1_000).toISOString(),
      credits: 0,
    };
    for (const [what, more] of [
      ["as it is", {}],
      ["with a reserve", { periodReserve: reserve }],
      ["with a reserve of nothing", { periodReserve: null }],
      ["as a whole", { admission: "whole-quote" }],
      ["as a whole, with a reserve", { admission: "whole-quote", periodReserve: reserve }],
      ["by another's name", { quoteId: randomUUID() }],
    ] as const) {
      const paying = (side: Side) => {
        const { quoteId, fingerprint } = made[side];
        const body = { quoteId, fingerprint, ...more };
        return at(`${counting}/acquire`, admin, { method: "POST", body, headers: site });
      };
      await compare.same(named(`paying for the quote ${what}`), 409, paying, { told: it.toldOfQuote });
    }
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "catalog")
        .query<{ kind: string }>(`SELECT event_kind AS kind FROM ${history}`);
      const kinds = rows.map(({ kind }) => kind).join();
      compare.note(named(`what ${side} stored`), kinds === "quoted" ? null : `is ${kinds}`);
    }
    asks(environment, never);
  }
  await gone();
  await both(`DELETE FROM ${history}`);
});
