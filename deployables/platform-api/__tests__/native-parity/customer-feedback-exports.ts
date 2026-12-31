import type { JsonValue } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { id, refusal, type CallerName } from "./callers";
import { trap } from "./collections-failures";
import { readable, type Answer, type Answers, type Ask } from "./compare";
import { invitation, many, theirWords } from "./customer-feedback-fixtures";
import { operator, toWatch } from "./customer-feedback-reads";
import { sides, type Side } from "./databases";
import { ago, hour } from "./times";

type Line = Readonly<Record<string, unknown>>;
type Rows = Readonly<Record<Side, readonly Line[]>>;

const context = "customer-feedback";
const permission = "customer-feedback.privacy.export-sensitive-feedback";
const code = "reason=parity-check";
/** The two files, by where each is asked for. */
const kinds = { invitations: "/export", cases: `${toWatch}/export` } as const;

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []): Promise<Rows> => {
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => (await databases.on(side, context).query<Line>(sql, [...values])).rows),
  );
  return { typescript: typescript!, native: native! };
};

/** What was noted last, without what each side says on its own. */
async function noted(bench: Bench, name: string, right: Line) {
  const last = await everywhere(
    bench,
    `SELECT audit.*, artifact.export_id IS NOT NULL AS has_file FROM customer_feedback_csat_export_audits audit
      LEFT JOIN customer_feedback_csat_export_artifacts artifact USING (export_id) ORDER BY started_at DESC LIMIT 1`,
  );
  for (const side of sides) {
    const row = last[side][0];
    const told = JSON.stringify(row && Object.fromEntries(Object.keys(right).map((key) => [key, row[key]])));
    bench.compare.note(`${name}, as ${side} noted it`, told === JSON.stringify(right) ? null : `is ${told}`);
  }
}

const count = async (bench: Bench) => {
  const rows = await everywhere(bench, "SELECT count(*)::int AS count FROM customer_feedback_csat_export_audits");
  return sides.map((side) => Number(rows[side][0]!.count));
};

/** Until when a file is kept is counted from now, on each side. */
const kept = ({ text }: Answer) => readable(text.replace(/(?<="artifactExpiresAt":")[^"]+/u, "later"));
const link = (made: Answers, side: Side) => `/export/${String(made[side].json<Line>().exportId)}`;

/** Has both sides make a file and looks at both. */
async function make(bench: Bench, name: string, path: string, hours = 24): Promise<readonly string[]> {
  const { compare, at } = bench;
  const made = await compare.same(name, 201, at(path, operator), { told: kept });
  if (sides.some((side) => made[side].status !== 201)) return [];
  for (const side of sides) {
    const { artifactExpiresAt } = made[side].json<Readonly<{ artifactExpiresAt: string }>>();
    const left = Date.parse(artifactExpiresAt) - Date.now() - hours * hour;
    compare.note(name, Math.abs(left) < 20_000 ? null : `is kept until ${artifactExpiresAt} by ${side}`);
  }
  const file = await compare.same(`${name}, the file`, 200, (side) => at(link(made, side), operator));
  return file.native.text.split("\n");
}

/** Both files, by every kind of filter. */
export async function exported(bench: Bench) {
  const { compare } = bench;
  const all = many + 6;
  for (const [query, rows, filters] of [
    ["", all, {}],
    ["&limit=1&cursor=x&direction=previous&granularity=week&asOf=x", all, {}],
    ["&outcomeCodes=offer.accepted", 15, { outcomeCodes: ["offer.accepted"] }],
    [
      "&outcomeCodes=b,offer.accepted,%20B,a,b&customerRoles=seller,buyer,account,visitor&states=",
      15,
      { outcomeCodes: ["a", "b", "B", "offer.accepted"], customerRoles: ["account", "buyer", "seller", "visitor"] },
    ],
    ["&ratings=9", all, { ratings: [] }],
    ["&ratings=5,1,2,3,4,0x5", null, { ratings: [1, 2, 3, 4, 5] }],
    ["&followUpConsent=granted&states=submitted,expired", null, null],
    ["&followUpConsent=", all, { followUpConsent: "" }],
    ["&from=2026-12-01&to=2026-12-10T12:00Z&surveyVersion=csat.v1", null, null],
    // The figures refuse this order and this survey. A file has neither.
    ["&from=2026-12-10&to=2026-12-01", 0, { to: "2026-12-01", from: "2026-12-10" }],
    ["&surveyVersion=csat.v2", 4, null],
    ["&outcomeCodes=nobody", 0, null],
    ["&reason=a", all, {}],
  ] as const) {
    const name = `a file of the invitations by ${query}`;
    const lines = await make(bench, name, `${kinds.invitations}?${code}${query}`);
    if (rows !== null) compare.note(name, lines.length === rows + 2 ? null : `has ${lines.length} lines`);
    if (filters !== null) await noted(bench, name, { filters, row_count: lines.length - 2, result: "completed" });
  }
  const cases = await make(bench, "a file of the cases", `${kinds.cases}?${code}&limit=1&caseId=x&ownerId=x`);
  compare.note("a file of the cases", cases.length === 14 ? null : `has ${cases.length} lines`);
  await noted(bench, "a file of the cases", { filters: {}, reason: "parity-check", capability: permission });

  // More than one page of them, many of one time, and words that a spreadsheet would run.
  await everywhere(
    bench,
    `INSERT INTO customer_feedback_csat_invitations SELECT (jsonb_populate_record(row, jsonb_build_object(
        'invitation_id', name, 'stream_id', name, 'outcome_idempotency_key', name, 'outcome_code', word,
        'eligible_at', row.eligible_at + make_interval(secs => n / 40)))).*
      FROM customer_feedback_csat_invitations row, generate_series(1, 250) n,
        LATERAL (SELECT 'more_' || n AS name, (ARRAY['=1+1', '+1', '-1', '@a', 'a"b', E'a\\nb,', ' =1', 'é🐉'])[1 + n % 8] AS word) more
      WHERE invitation_id = $1`,
    [invitation(3)],
  );
  const lines = await make(bench, "a file of many invitations", `${kinds.invitations}?${code}`);
  // Those with the end of a line in them have two.
  compare.note("a file of many invitations", lines.length === all + 250 + 31 + 2 ? null : `has ${lines.length} lines`);
  const guarded = lines.filter((line) => line.includes("more_") && /,"'[=+@-]/u.test(line)).length;
  compare.note("what a spreadsheet would run", guarded === 126 ? null : `is held back ${guarded} times`);
  await everywhere(bench, "DELETE FROM customer_feedback_csat_invitations WHERE invitation_id LIKE 'more_%'");
}

/** What is asked for wrongly makes no file, and says so where a caller had a reason. */
export async function unmade(bench: Bench) {
  const { compare, at, databases } = bench;
  const before = await count(bench);
  for (const path of Object.values(kinds))
    for (const query of ["", "?reason=", "?reason=ab", "?reason=2nd", "?reason=a%20b%20c", `?reason=a&${code}`])
      await compare.same(`${path}${query}`, 400, at(`${path}${query}`, operator));
  compare.note("files without a reason", String(await count(bench)) === String(before) ? null : "are noted");
  await make(bench, "a reason with spaces and capitals", `${kinds.cases}?reason=%20Parity-CHECK%09`);
  await noted(bench, "a reason with spaces and capitals", { reason: "parity-check" });

  const failed = { result: "failed", failure_code: "export-generation-failed", row_count: 0, has_file: false };
  for (const query of ["from=x", "to=x", "from=2026-12-32&to=x"]) {
    const name = `a file by ${query}`;
    await compare.same(name, 400, at(`${kinds.invitations}?${code}&${query}`, operator));
    await noted(bench, name, failed);
  }
  const half = at(`${kinds.invitations}?${code}&ratings=4.5,2`, operator);
  await compare.alone("a file by half a star", "typescript", half, "front", 500);
  await compare.alone("a file by half a star", "native", half, "front", 400);
  await noted(bench, "a file by half a star", { ...failed, filters: { ratings: [2, 4.5] } });
  // No column holds a zero, and neither does the note of it.
  const zero = await count(bench);
  await compare.same("a file by a zero", 500, at(`${kinds.invitations}?${code}&states=%00`, operator));
  compare.note("a file by a zero", String(await count(bench)) === String(zero) ? null : "is noted");

  const artifacts = "customer_feedback_csat_export_artifacts";
  const write = { table: artifacts, on: `BEFORE INSERT ON ${artifacts}`, when: "true" };
  for (const [name, path] of Object.entries(kinds)) {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, context), true, write)));
    await compare.same(`a file of the ${name} that cannot be kept`, 500, at(`${path}?${code}`, operator));
    for (const drop of undo) await drop();
    await noted(bench, `a file of the ${name} that cannot be kept`, {
      ...failed,
      row_count: name === "cases" ? 12 : many + 6,
    });
  }
}

/** Who may have a file, and until when. */
export async function fetched(bench: Bench) {
  const { compare, at, fixture } = bench;
  const name = "a file that is kept";
  const made = await compare.same(name, 201, at(`${kinds.cases}?${code}`, operator), { told: kept });
  const ask = (side: Side) => at(link(made, side), operator);
  const when = async () => {
    const sql =
      "SELECT downloaded_at::text AS at FROM customer_feedback_csat_export_audits ORDER BY started_at DESC LIMIT 1";
    const rows = await everywhere(bench, sql);
    return sides.map((side) => rows[side][0]!.at);
  };
  compare.note(name, (await when()).every((at) => at === null) ? null : "was fetched before");
  await compare.same(`${name}, by HEAD`, 200, (side) => ({ ...ask(side), method: "HEAD" }));
  const first = await when();
  compare.note(name, first.every((at) => at !== null) ? null : "was fetched and nobody noted it");
  await compare.same(`${name}, again`, 200, ask);
  compare.note(name, String(await when()) === String(first) ? null : "is noted twice");

  const audits = "customer_feedback_csat_export_audits";
  const newest = `export_id = (SELECT export_id FROM ${audits} ORDER BY started_at DESC LIMIT 1)`;
  const [actor, other] = [id("usr", 9), id("usr", 1)];
  for (const [title, table, column, value, back] of [
    ["somebody else asked for", audits, "actor_id", other, actor],
    ["is somebody else's", "customer_feedback_csat_export_artifacts", "actor_id", other, actor],
    ["was not completed", audits, "result", "expired", "completed"],
    ["is no longer kept", "customer_feedback_csat_export_artifacts", "expires_at", ago(1), ago(-24 * hour)],
  ] as const) {
    await everywhere(bench, `UPDATE ${table} SET ${column} = $1 WHERE ${newest}`, [value]);
    await compare.same(`a file that ${title}`, 404, ask);
    await everywhere(bench, `UPDATE ${table} SET ${column} = $1 WHERE ${newest}`, [back]);
  }
  await compare.same(`${name}, as it was`, 200, ask);
  for (const one of ["cse_1", "%20", "%F0%9F%90%89"])
    await compare.same(`the file ${one}`, 404, at(`/export/${one}`, operator));

  // Of the two that are JSON without a word on it, the TypeScript routes do not say so.
  for (const [caller, held] of Object.entries(fixture.callers))
    for (const [path, status] of [
      [kinds.cases, 400],
      [kinds.invitations, 400],
      ["/export/cse_1", 404],
    ] as const)
      for (const method of ["GET", "HEAD"]) {
        const title = `${method} ${path} by ${caller}`;
        const [right, asked] = [refusal(held, permission) ?? status, at(path, caller as CallerName, { method })];
        if (right === 401 && path !== kinds.cases) await untold(bench, title, asked);
        else await compare.same(title, right, asked);
      }
}

/** A refusal whose text the TypeScript route sends without saying of what kind it is. */
export async function untold({ compare }: Bench, title: string, ask: Ask, status: 401 | 403 = 401) {
  const [typescript, native] = await Promise.all(sides.map((side) => compare.alone(title, side, ask, "front", status)));
  compare.note(title, typescript!.text === native!.text ? null : `${typescript!.text} is ${native!.text}`);
  const told = [typescript!, native!].map(({ headers }) => headers["content-type"]).join(" and ");
  compare.note(title, told === "text/plain; charset=UTF-8 and application/json" ? null : `is ${told}`);
}

export const terms = {
  responseContentDays: 365,
  directIdentifiersDays: 365,
  invitationDiagnosticsDays: 90,
  operatorNotesDays: 365,
  deliveryArtifactDays: 30,
  exportArtifactHours: 24,
  structuralAuditDays: 2_555,
} as const;
/** Longer than the TypeScript API remembers a policy. */
export const forgotten = () => new Promise((resolve) => setTimeout(resolve, 1_100));

/** A policy says for how long a file is kept. */
export async function policies(bench: Bench) {
  const { compare, at } = bench;
  const table = "platform_policy_documents";
  const put = async (hours: JsonValue, from: string, until: string | null = null, status = "active", updated = from) =>
    everywhere(
      bench,
      `INSERT INTO ${table} (document_id, policy_key, context_name, schema_summary, status, value, effective_from, effective_until, created_at, updated_at)
        VALUES ('poldoc_' || (SELECT count(*) FROM ${table}), 'customer-feedback.retention-schedule', $1, 'x', $2, $3, $4, $5, $6, $6)`,
      [context, status, JSON.stringify({ ...terms, exportArtifactHours: hours }), from, until, updated],
    );
  await put(2, ago(9 * hour), ago(hour));
  await put(3, ago(-hour));
  await put(4, ago(2 * hour), null, "archived");
  await forgotten();
  await make(bench, "a file beside policies that are not in force", `${kinds.cases}?${code}`, 24);
  await put(5, ago(8 * hour), ago(-hour));
  await put("6", ago(7 * hour), null);
  await put(7, ago(7 * hour), null, "active", ago(10 * hour));
  await forgotten();
  for (const path of Object.values(kinds)) await make(bench, `${path} by the latest policy`, `${path}?${code}`, 6);
  const before = await count(bench);
  for (const hours of [0, 1.5, 10_001, null, "a day", {}]) {
    await put(hours, ago(hour));
    await forgotten();
    for (const path of Object.values(kinds))
      await compare.same(`${path} by ${JSON.stringify(hours)} hours`, 500, at(`${path}?${code}`, operator));
    await everywhere(
      bench,
      `DELETE FROM ${table} WHERE effective_from = (SELECT max(effective_from) FROM ${table}
      WHERE effective_from < now())`,
    );
  }
  compare.note("files by no policy", String(await count(bench)) === String(before) ? null : "are noted");
  await everywhere(bench, `DELETE FROM ${table}`);
  await forgotten();
}

/** No file holds what a customer wrote. */
export async function unwritten(bench: Bench) {
  const files = await everywhere(bench, "SELECT artifact_content AS text FROM customer_feedback_csat_export_artifacts");
  for (const side of sides) {
    const texts = files[side].map(({ text }) => String(text));
    bench.compare.note(`the files of ${side}`, texts.some((text) => text.includes(theirWords)) ? "hold it" : null);
  }
}
