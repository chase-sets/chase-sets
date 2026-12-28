import { setTimeout as pause } from "node:timers/promises";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import {
  agreements,
  authenticityValue,
  checkoutValue,
  keys,
  noted,
  ownWords,
  policies as documents,
  publishedValue,
  schedules,
} from "./commercial-terms-fixtures";
import {
  agreement,
  allAgreements,
  allSchedules,
  authenticity,
  checkout,
  main,
  operator,
  options,
  policy,
  published,
  schedule,
  unspoken,
} from "./commercial-terms-reads";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { applied, after, type Subscribed } from "./freshness";
import { expected, unread as unreadable } from "./payments-reads";
import { ago, day } from "./times";

type Line = Readonly<Record<string, unknown>>;

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "commercial-terms").query(sql, [...values]);
};
/** Changes one document. The new values are `$2` and what follows it. */
const change = (bench: Bench, documentId: string, set: string, ...values: readonly unknown[]) =>
  everywhere(bench, `UPDATE platform_policy_documents SET ${set} WHERE document_id = $1`, [documentId, ...values]);
/** The TypeScript API reads a policy again only when what it knows of it is a second old. */
const forgotten = () => pause(1_100);

const names = ["checkout", "authenticity", "published"] as const;
type Name = (typeof names)[number];

/** What is in force changes, and with it what each route tells. */
export async function policies(bench: Bench) {
  const { compare, at } = bench;
  const asks: Readonly<Record<Name, Ask>> = {
    checkout: at(checkout, operator),
    authenticity: at(authenticity, operator),
    published: published(bench, "nobody"),
  };
  const store = async (values: Readonly<Record<Name, unknown>>) => {
    for (const name of names) await change(bench, documents[name], "value = $2", JSON.stringify(values[name]));
  };
  const [adjustment, band] = [checkoutValue.methodAdjustments[0], authenticityValue.bands[0]];
  for (const [title, status, values] of [
    ["a list", 400, { checkout: [], authenticity: [], published: [] }],
    ["nothing", 400, { checkout: null, authenticity: null, published: null }],
    ["an empty object", 400, { checkout: {}, authenticity: {}, published: {} }],
    [
      "what is out of range",
      400,
      {
        checkout: { ...checkoutValue, base: { percentageBps: 10_001, fixedAmount: "0" } },
        authenticity: { ...authenticityValue, bands: [] },
        published: { ...publishedValue, marketplaceSalesFeeCapAmount: "0" },
      },
    ],
    [
      "what is said twice, or not at all",
      400,
      {
        checkout: { ...checkoutValue, methodAdjustments: [adjustment, adjustment] },
        authenticity: { ...authenticityValue, bands: [band, band] },
        published: { ...publishedValue, label: " " },
      },
    ],
    [
      "what has no text",
      500,
      {
        checkout: { ...checkoutValue, base: { percentageBps: 1, fixedAmount: { toString: 1 } } },
        authenticity: { ...authenticityValue, optInThresholdAmount: { toString: 1 } },
        published: { ...publishedValue, label: { toString: 1 } },
      },
    ],
  ] as const) {
    await store(values);
    await forgotten();
    for (const name of names) await compare.same(`a policy that holds ${title}: ${name}`, status, asks[name]);
  }
  await store({ checkout: checkoutValue, authenticity: authenticityValue, published: publishedValue });

  const held = async (title: string, name: Name, right: string | null) => {
    await forgotten();
    const { native } = await compare.same(title, 200, asks[name]);
    const told = () => {
      const { source, document_id, documentId } = native.json<Line>();
      return [source, document_id ?? documentId ?? null];
    };
    expected(bench, title, native, told, [right === null ? "fallback" : "policy", right]);
  };
  const { checkout: usual, checkoutStopped: other } = documents;
  for (const name of names) await held(`the policy as it was: ${name}`, name, documents[name]);
  // Of two that hold at one time the one that begins last does, then the one revised last, then the last by id.
  await change(bench, other, "status = 'active', value = $2", JSON.stringify(checkoutValue));
  await held("the one that begins last", "checkout", other);
  await change(bench, other, "effective_from = $2, updated_at = $3", ago(10 * day), ago(day));
  await held("the one that was revised last", "checkout", other);
  await change(bench, other, "updated_at = $2", ago(5 * day));
  await held("the last by its id", "checkout", other);
  await change(bench, other, "effective_until = $2", ago(1));
  await held("not one that has just ended", "checkout", usual);
  const all = (status: string) =>
    everywhere(bench, "UPDATE platform_policy_documents SET status = $1 WHERE policy_key = ANY($2)", [
      status,
      Object.values(keys),
    ]);
  await all("inactive");
  for (const name of names) await held(`what it was at launch: ${name}`, name, null);
  await all("active");
  await held("the policy again", "checkout", usual);
}

/** Stored data nobody writes, and pages nobody can count. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  for (const path of [allSchedules, allAgreements])
    for (const query of ["limit=ten", "limit=1.5", "offset=1.5", "offset=ten", "offset=Infinity"]) {
      const [name, ask] = [`${path} by ${query}`, at(`${path}?${query}`, operator)];
      await compare.alone(name, "typescript", ask, "front", 500);
      const { error } = (await compare.alone(name, "native", ask, "front", 400)).json<{ error: Line }>();
      compare.note(name, error.code === "invalid_query" ? null : `is refused as ${String(error.code)}`);
    }

  const mine = id("cag", agreements.running);
  const asks = [
    ["the home", at(main, operator)],
    ["every schedule", at(allSchedules, operator)],
    ["one's own agreements", at(allAgreements, operator)],
    ["the schedule", at(schedule(schedules.odd), operator)],
    ["the agreement", at(agreement(agreements.running), operator)],
  ] as const;
  const accountId = accounts.platform;
  for (const wrong of [{ marketplaceSalesFeePercentageBps: "8.5" }, { shippingAllowancePercentageBps: 2 ** 31 }]) {
    for (const one of [schedules.odd, mine])
      await change(bench, one, "value = $2", JSON.stringify({ ...wrong, accountId }));
    for (const [name, ask] of asks) await unreadable(bench, `${name} with ${JSON.stringify(wrong)}`, ask, 500);
  }
  await change(bench, schedules.odd, "value = $2", JSON.stringify({ accountType: "guild" }));
  const again = { accountId, label: 1.5, marketplaceSalesFeePercentageBps: " 7 " };
  await change(bench, mine, "value = $2", JSON.stringify(again));
  for (const [name, ask] of asks) await compare.same(`${name} that can be read again`, 200, ask);

  // The home counts with times. The other routes only tell them, and the TypeScript tells some as none.
  const since = async (time: string) => {
    for (const one of [schedules.odd, mine]) await change(bench, one, "created_at = $2", time);
  };
  for (const [time, home, told] of [
    ["infinity", 500, null],
    ["-infinity", 500, null],
    ["0099-12-31T23:59:59.999999Z", 200, "0099-12-31T23:59:59.999Z"],
  ] as const) {
    await since(time);
    for (const [name, ask] of asks) {
      const title = `${name} there since ${time}`;
      const answer = await compare.alone(title, "typescript", ask, "front", name === "the home" ? home : 200);
      if (name === "the schedule") {
        const { created_at: first } = answer.json<Line>();
        compare.note(title, first === told ? null : `is told as since ${String(first)}`);
      }
      await compare.alone(title, "native", ask, "front", 500);
    }
  }
  await since("0100-01-01T00:00:00Z");
  for (const [name, ask] of asks) await compare.same(`${name} there since long ago`, 200, ask);
}

/** A page ends at 250 rows, and the home tells nothing when there are more. */
export async function many(bench: Bench) {
  const { compare, at } = bench;
  type Answered = Readonly<{ items: readonly unknown[]; total: number }>;
  for (const [kind, path, own] of [
    ["schedule", allSchedules, 251],
    // Five of the first eight are of other accounts.
    ["agreement", allAgreements, 246],
  ] as const) {
    await everywhere(
      bench,
      `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status, value,
          effective_from, created_at, updated_at)
        SELECT 'many_' || n, 'commercial-terms.${kind}.many', 'commercial-terms', '', 'active',
          jsonb_build_object('accountType', 'many', 'accountId', $1::text, 'label', n), at, at, at
        FROM generate_series(1, 250 - (SELECT count(*)::integer FROM platform_policy_documents
            WHERE policy_key LIKE 'commercial-terms.${kind}.%')) AS n,
          LATERAL (SELECT timestamptz '2026-01-01' + n * interval '1 minute' AS at) AS begun`,
      [accounts.platform],
    );
    await compare.same(`the home of 250 ${kind}s`, 200, at(main, operator));
    await everywhere(
      bench,
      `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status, value,
          effective_from, created_at, updated_at)
        SELECT 'many_more', policy_key, context_name, schema_summary, status, value,
          effective_from + interval '1 second', created_at, updated_at + interval '1 second'
        FROM platform_policy_documents WHERE document_id = 'many_1'`,
    );
    const { native } = await compare.same(`the home of 251 ${kind}s`, 503, at(main, operator));
    const { code } = native.json<{ error: Line }>().error;
    compare.note(
      `the home of 251 ${kind}s`,
      code === "commercial_terms_home_incomplete" ? null : `says ${String(code)}`,
    );
    const { native: page } = await compare.same(`251 ${kind}s`, 200, at(`${path}?limit=1000`, operator));
    const told = () => {
      const { items, total } = page.json<Answered>();
      return [items.length, total];
    };
    expected(bench, `251 ${kind}s`, page, told, [Math.min(own, 250), own]);
    await compare.same(`the last of 251 ${kind}s`, 200, at(`${path}?limit=250&offset=240`, operator));
    await everywhere(bench, "DELETE FROM platform_policy_documents WHERE document_id LIKE 'many%'");
  }
  await compare.same("the home as it was", 200, at(main, operator));

  await everywhere(
    bench,
    `INSERT INTO commercial_terms_account_pages (account_id, name, display_name, account_type, status, updated_at)
      SELECT 'acc_many_' || n, 'Many', 'Many ' || (n % 7), 'personal', 'active', now() FROM generate_series(1, 300) AS n`,
  );
  const { native } = await compare.same("more than 250 accounts", 200, at(options, operator));
  expected(bench, "more than 250 accounts", native, () => native.json<Answered>().items.length, 250);
  await everywhere(bench, "DELETE FROM commercial_terms_account_pages");
  await compare.same("no account at all", 200, at(options, operator));
  await compare.same("an agreement of an account nobody knows", 200, at(agreement(agreements.ofOwner), operator));
}

/** What follows each source. */
const follows = {
  identity: [
    ["commercial-terms-account-projection", 1],
    ["commercial-terms-founders-window-reaction", 1],
  ],
  "commercial-terms": [["platform-policy-document-projection", 1]],
} as const satisfies Readonly<Record<keyof typeof noted, readonly Subscribed[]>>;

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  /** The reads that wait for some projections. Every other one waits for all there is. */
  const policyPages = "platform-policy-document-projection";
  const some: Readonly<Record<string, readonly string[]>> = {
    [main]: [policyPages],
    [schedule(schedules.held)]: [policyPages],
    [agreement(agreements.running)]: [policyPages],
    // Its path is also that of one agreement.
    [options]: ["commercial-terms-account-projection", policyPages],
  };
  const rest = [
    allSchedules,
    allAgreements,
    checkout,
    policy(checkout, "checkout"),
    authenticity,
    policy(authenticity, "authenticity"),
  ];
  const asks = (sources: Readonly<Record<string, number>>) => {
    const { headers } = after(bench, main, sources, "nobody");
    return [
      ...[...Object.keys(some), ...rest].map((path) => [path, after(bench, path, sources, operator)] as const),
      ["the published fees", published(bench, "nobody", { headers })] as const,
    ];
  };
  const step = async (when: string, sources: Readonly<Record<string, number>>, behind: readonly string[]) => {
    for (const [name, ask] of asks(sources)) {
      const waits = behind.some((projection) => some[name]?.includes(projection) ?? true);
      await compare.same(`${name} ${when}`, waits ? 503 : 200, ask);
    }
  };
  // The answer names every projection that is behind, in one order.
  const all = Object.values(follows).flatMap((projections) => projections.map(([name]) => name));
  await step("before anything was applied", noted, all);
  for (const [source, projections] of Object.entries(follows) as [keyof typeof noted, readonly Subscribed[]][]) {
    const named = { [source]: noted[source] };
    const behind = projections.map(([name]) => name);
    await step(`before ${source}`, named, behind);
    for (const one of projections) {
      await applied(bench, "commercial-terms", source, noted[source], [one]);
      await step(`with ${one[0]} of ${source}`, named, behind.slice(behind.indexOf(one[0]) + 1));
    }
  }
  await step("when all is there", noted, []);
  const newer = { "commercial-terms": noted["commercial-terms"] + 1 };
  await step("behind something newer", newer, [policyPages]);
  // It follows none of these.
  await step("beside others", { payments: 99, auth: 99 }, []);
}

/** What an operator writes, which the TypeScript API does, is read at either one. */
export async function written(bench: Bench) {
  const { compare, at } = bench;
  const window = {
    status: "active",
    effectiveFrom: "2030-01-01T00:00:00+02:00",
    effectiveUntil: "2031-01-01T00:00:00Z",
  };
  const terms = {
    ...window,
    label: ` ${ownWords} `,
    marketplaceSalesFeePercentageBps: 700,
    marketplaceSalesFeeFixedAmount: "0.2",
    shippingAllowancePercentageBps: 400,
  };
  const bands = authenticityValue.bands.filter(({ category }) => category === "any");
  // No two of one kind may hold at one time, and an agreement is made with an account that is known.
  await everywhere(
    bench,
    "UPDATE platform_policy_documents SET effective_until = '2028-01-01' WHERE effective_until IS NULL",
  );
  await everywhere(
    bench,
    `INSERT INTO commercial_terms_account_pages (account_id, name, display_name, account_type, status, updated_at)
      VALUES ($1, 'Platform', 'Platform', 'enterprise', 'active', '2026-12-01')`,
    [accounts.platform],
  );
  for (const [path, body] of [
    [allSchedules, { ...terms, accountType: "enterprise" }],
    [allAgreements, { ...terms, accountId: accounts.platform }],
    [checkout, { ...checkoutValue, ...window }],
    [authenticity, { ...authenticityValue, bands, ...window }],
  ] as const) {
    const relay = { relayed: true };
    const made = await compare.same(`${path}: one more`, 201, at(path, operator, { method: "POST", body }), relay);
    const one = (side: Side) => `${path}/${String(made[side].json<Line>().id)}`;
    const read = async (when: string, revisions: number) => {
      await bench.sync();
      const { native } = await compare.same(`${path}: one ${when}`, 200, (side) => at(one(side), operator));
      const told = () => native.json<Readonly<{ history: readonly unknown[] }>>().history.length;
      expected(bench, `${path}: one ${when}`, native, told, revisions);
      await compare.same(`${path}: all with one ${when}`, 200, at(path, operator));
      await compare.same(`${path}: the home with one ${when}`, 200, at(main, operator));
    };
    await read("that was made", 1);
    const revised = { method: "PUT", body: { ...body, effectiveFrom: "2029-01-01T00:00:00Z" } };
    await compare.same(`${path}: one is changed`, 200, (side) => at(one(side), operator, revised), relay);
    await read("that was changed", 2);
  }
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  const fees = published(bench, "nobody");
  for (const [name, status, ask] of [
    ["a schedule without a caller", 401, at(allSchedules, "nobody", post)],
    ["a schedule by a seller", 403, at(allSchedules, "owner", post)],
    ["an agreement without a caller", 401, at(allAgreements, "nobody", post)],
    ["a checkout fee by a seller", 403, at(checkout, "owner", post)],
    ["an authenticity fee that is none", 400, at(authenticity, operator, post)],
    ["terms that are tried", 401, at("/resolutions/preview", "nobody", post)],
    ["a path with a slash at its end", 404, at(`${main}/`, operator)],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 404, at("/schedules/no%2Done", operator)],
    ["a path nobody knows", 404, at("/nothing", operator)],
    ["a method the path does not have", 404, at(main, operator, { method: "DELETE" })],
    ["more of the published fees", 404, { ...fees, path: `${fees.path}/x` }],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/commercial-terms/home" });
  await compare.same("handed back", 200, at(main, operator), relay);
  await compare.same("not handed back", 200, at(allSchedules, operator));
  await bench.restart();
}

/** Both sides hold the same, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["platform_policy_documents", "policy_key, effective_from, updated_at, value::text, document_id"],
    ["platform_policy_document_history", "history_id"],
    ["commercial_terms_account_pages", "account_id"],
    ["event_store_events", "global_position"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "commercial-terms");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/commercial-terms/schedules/{id}"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, ...unspoken])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
