import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { expect } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";

export type Ask = Readonly<{
  method?: string;
  path: string;
  headers?: Readonly<Record<string, string>>;
  /** Text and bytes go as they are, anything else as JSON. */
  body?: unknown;
  /** Sends the body without saying how long it is. */
  isUnsaid?: boolean;
}>;
export type Answer = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  text: string;
  /** The same as it came, for a file that is no text. */
  bytes: Buffer;
  json: <Body>() => Body;
}>;
export type Answers = Readonly<Record<Side, Answer>>;
/** `front` is where callers ask: the native host on its side. `back` is the TypeScript API behind it. */
export type Door = "front" | "back";

/** Longer than the 30 seconds the native host takes at most, so that its own answer is seen. */
const silence = 45_000;
/** When a request that has no answer yet is looked into. */
const doubt = 20_000;

/** One request on a connection of its own. */
export function send(port: number, ask: Ask): Promise<Answer> {
  const body =
    ask.body === undefined || typeof ask.body === "string" || Buffer.isBuffer(ask.body)
      ? ask.body
      : JSON.stringify(ask.body);
  return new Promise((resolve, reject) => {
    let answered = false;
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        agent: false,
        method: ask.method ?? (body === undefined ? "GET" : "POST"),
        path: ask.path,
        headers: {
          host: publicHost,
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/json",
                ...(ask.isUnsaid ? {} : { "content-length": String(Buffer.byteLength(body)) }),
              }),
          ...ask.headers,
        },
      },
      (response) => {
        answered = true;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString("utf8");
          resolve({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, String(value)])),
            text,
            bytes,
            json: <Body>() => JSON.parse(text) as Body,
          });
        });
      },
    );
    request.setTimeout(silence, () => request.destroy(new Error(`no answer from port ${port} to ${ask.path}`)));
    // A host that refuses a body it has not read may close the connection behind its answer.
    request.on("error", (error) => {
      if (!answered) reject(error);
    });
    if (ask.isUnsaid) request.write(body);
    request.end(ask.isUnsaid ? undefined : body);
  });
}

const tokens =
  /(?<id>\b(?:[a-z]+_)?[a-z]{2,6}_[0-9A-HJKMNP-TV-Z]{26}\b)|(?<secret>\bkey_(?:[0-9a-f]{36}|[0-9a-f]{8})\b)|(?<uuid>(?<![0-9a-f-])[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![0-9a-f-]))|(?<hash>\b[0-9a-f]{64}\b)|(?<listed>(?<=\binv_listing_stock_)[0-9a-f]{24}\b)|(?<trace>(?<=(?:_id|Id)": ?")(?:[0-9a-f]{32}|[0-9a-f]{16})(?="))|(?<time>\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00(?::00)?))/gu;
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const minute = 60 * 1_000;
const hour = 60 * minute;
const day = 24 * hour;
const month = 30 * day;
/** A consent is the only one whose id begins with a word of seven letters. */
const parts = new RegExp(String.raw`(?<id>\bconsent_[0-9A-HJKMNP-TV-Z]{26}\b)|${tokens.source}`, "gu");
/**
 * How far ahead of its writing a time may lie, on both sides alike: a feedback case is due after four hours
 * or two days, a support request after twelve hours, three days or 14, what the platform bears is reserved for a
 * day, a return is refunded after five days, a decided request closes after seven, a checkout as a guest lasts a day
 * and keeps stock for 15 minutes and then for 5 more, a sync by hand is its seller's for half an hour, and somebody
 * is signed in for two weeks and has ten minutes to choose an account or to let an agent in, whose token lasts an
 * hour, and fifteen to use a link. An extension comes again after a minute, has a minute and a half to read an order
 * and two minutes to read a SKU, and its turn lasts a minute longer than that. An agent may hand a buyer over for six
 * hours. What a seller lets us do at eBay is renewed after an hour and a half. A founder is one for sixty days, and a
 * card's prices are read in full again after ninety. Money from a bank account can be paid back for 180. A time that
 * only one side puts ahead still differs, because the two may not be `apart`.
 */
const ahead = [
  0,
  minute,
  1.5 * minute,
  2 * minute,
  2.5 * minute,
  3 * minute,
  5 * minute,
  10 * minute,
  15 * minute,
  30 * minute,
  hour,
  90 * minute,
  4 * hour,
  6 * hour,
  12 * hour,
  day,
  2 * day,
  3 * day,
  5 * day,
  7 * day,
  14 * day,
  month,
  2 * month,
  3 * month,
  6 * month,
];
/** The two sides are asked at the same time. */
const apart = 20_000;

const kinds = ["id", "secret", "uuid", "hash", "listed", "trace", "time"] as const;
type Token = Readonly<{ kind: (typeof kinds)[number]; text: string }>;

function split(text: string) {
  const plain: string[] = [];
  const found: Token[] = [];
  let end = 0;
  for (const match of text.matchAll(parts)) {
    plain.push(text.slice(end, match.index));
    found.push({ kind: kinds.find((kind) => match.groups?.[kind])!, text: match[0] });
    end = match.index + match[0].length;
  }
  plain.push(text.slice(end));
  return { plain, found };
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
/** The part of what a program signs in with that it is known by. */
const known = (secret: string) => secret.slice(0, 12);

/**
 * Knows which of one side's minted ids stands for which of the other's.
 *
 * Two texts are the same when they are equal but for ids minted since the start, the hashes made of
 * them, random UUIDs, the ids of traces and spans, what programs sign in with, and times. An id has one twin for
 * good, so an id used in the wrong place is a difference.
 */
export class Twins {
  readonly #since = Date.now() - 1_000;
  readonly #there = new Map<string, string>();
  readonly #back = new Map<string, string>();

  /** Says that one side's hash, or an id that is made like one, is of what the other side's is of. */
  pair(typescript: string, native: string) {
    if (typescript === native || this.#there.has(typescript) || this.#back.has(native)) return;
    this.#there.set(typescript, native);
    this.#back.set(native, typescript);
  }

  /** The first difference, or null. */
  difference(typescript: string, native: string): string | null {
    if (typescript === native) return null;
    const [one, other] = [split(typescript), split(native)];
    const at = one.plain.findIndex((text, index) => text !== other.plain[index]);
    if (at >= 0 || one.plain.length !== other.plain.length) {
      const [left, right] = [one, other].map(({ plain }) => plain[Math.max(at, 0)] ?? "(nothing)") as [string, string];
      let same = 0;
      while (same < left.length && left[same] === right[same]) same += 1;
      const near = (part: string) => JSON.stringify(part.slice(Math.max(same - 200, 0), same + 400));
      return `${near(left)} is ${near(right)}`;
    }
    let hashed: string | null = null;
    let minted = false;
    for (const [index, left] of one.found.entries()) {
      const right = other.found[index]!;
      if (left.text === right.text) continue;
      const told = `${left.text} is ${right.text}`;
      if (left.kind !== right.kind) return told;
      if (left.kind === "time") {
        if (!this.#sameTime(left.text, right.text)) return told;
        continue;
      }
      if (left.kind === "id") {
        if (left.text.slice(0, -26) !== right.text.slice(0, -26)) return told;
        // One that is made of other ids says nothing of when it was made, and is paired by whoever knows what it is of.
        const isPaired = this.#there.get(left.text) === right.text;
        if (!isPaired && !(this.#mintedNow(left.text) && this.#mintedNow(right.text)))
          return `${told}, and was not minted here`;
        minted ||= !left.text.startsWith("evt_");
      } else if (left.kind === "secret") {
        if (left.text.length !== right.text.length) return told;
        minted = true;
        if (left.text !== known(left.text)) {
          this.pair(known(left.text), known(right.text));
          this.pair(digest(left.text), digest(right.text));
        }
      } else if (left.kind === "hash") {
        if (this.#there.get(left.text) !== right.text) hashed ??= told;
      } else if (left.kind === "listed") {
        // The id of a listing's stock is made of ids, and is one that others are made of.
        if (this.#there.get(left.text) === right.text) minted = true;
        else hashed ??= told;
      } else if (left.text.length !== right.text.length) return told;
      const [there, back] = [this.#there.get(left.text), this.#back.get(right.text)];
      if ((there ?? right.text) !== right.text) return `${told}, and already had the twin ${there}`;
      if ((back ?? left.text) !== left.text) return `${told}, which already had the twin ${back}`;
      this.#there.set(left.text, right.text);
      this.#back.set(right.text, left.text);
    }
    return hashed && !minted ? `${hashed}, and nothing in it differs` : null;
  }

  #mintedNow(id: string) {
    const time = [...id.slice(-26, -16)].reduce((sum, digit) => sum * 32 + crockford.indexOf(digit), 0);
    return time >= this.#since && time <= Date.now() + 1_000;
  }

  #sameTime(left: string, right: string) {
    // PostgreSQL leaves out the zeros a fraction ends with; an answer always writes milliseconds.
    if (left.endsWith("Z") !== right.endsWith("Z") || (left.endsWith("Z") && left.length !== right.length))
      return false;
    const [one, other] = [Date.parse(left), Date.parse(right)];
    const written = (time: number, after: number) => time >= this.#since + after && time <= Date.now() + after + 1_000;
    return Math.abs(one - other) < apart && ahead.some((after) => written(one, after) && written(other, after));
  }
}

/** How many seconds the two sides may differ in when to come back. */
const later = 2;
export const transport = new Set(["connection", "content-length", "date", "keep-alive", "transfer-encoding"]);

/** What the native host puts on every answer of a route it owns. */
export const nativeHeaders: Readonly<Record<string, string>> = {
  "cache-control": "private, no-cache",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "cross-origin-opener-policy": "same-origin",
  "x-content-type-options": "nosniff",
};

/** What the TypeScript API lets a picture do that it shows. */
const picturePolicy = "default-src 'none'; sandbox";

/** `JSON.parse` as Node 21 and later have it, which tells how a value was written. */
const parse = JSON.parse as (
  text: string,
  revive: (key: string, value: unknown, written: Readonly<{ source?: string }>) => unknown,
) => unknown;

/**
 * JSON with the keys of each object in one order, each number as it was written, and each cursor as
 * what it holds, so that an id inside one is seen. Any other text as it is.
 */
export function readable(text: string): string {
  const revive = (key: string, value: unknown, { source }: Readonly<{ source?: string }>) => {
    // How long a claim still lasts, which goes on between two answers.
    if (key === "leaseCountdownMs" && Number(value) > 0) return "some time left";
    if (typeof value === "number") return `number ${source}`;
    if (key === "nextCursor" && typeof value === "string")
      return parse(Buffer.from(value, "base64url").toString("utf8"), revive);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)));
  };
  try {
    return JSON.stringify(parse(text, revive));
  } catch {
    return text;
  }
}
const issued = /\b(session|acct|social)_[0-9a-f]{36}\b/gu;
/**
 * What a cookie or an address lets somebody do is another on each side, and is compared by its hash. A cookie ends as
 * many seconds later as are left when it is written.
 */
const carried = (value: string) =>
  value
    .replaceAll(issued, (secret, kind) => `${kind} ${createHash("sha256").update(secret).digest("hex")}`)
    .replaceAll(/(?<=Max-Age=)\d+/gu, (seconds) => String(Math.ceil(Number(seconds) / 10) * 10));
/** What an extension is to read, which says when that is over as a number. */
const works = new Set([
  "x-channel-history",
  "x-channel-sku-reads",
  "x-channel-market-evidence",
  "x-channel-market-evidence-listings",
]);
const headerText = (header: string, value: string) => {
  if (works.has(header))
    return readable(value).replace(
      /(?<="expiresAt":)"number (\d+)"/u,
      (_, at) => `"${new Date(Number(at)).toISOString()}"`,
    );
  if (header === "chase-sets-commit-receipt") return readable(decodeURIComponent(value));
  return header === "location" || header === "set-cookie" ? carried(value) : value;
};
/** How many events of each kind a header names, for changes that either side stores in an order of its own. */
const counted = (header: string, text: string) =>
  header.startsWith("chase-sets-commit-") ? text.replace(/\b(evt|mla)_[0-9A-Za-z]+(?::\d+)?/gu, "$1") : text;

/**
 * What a side that had trouble storing something may say of it in its headers: another place, since a try that was
 * rolled back uses places up, or less, since it never heard what it stored.
 */
export type Commits = "elsewhere" | "unheard";
const isPlace = /(?<="maxGlobalPosition":")\d+|^\d+$/gu;

export type AskOf = Ask | ((side: Side) => Ask);
type Ports = () => Readonly<Record<Side, Readonly<Record<Door, number>>>>;

/** Whether a text holds this. Digits are not looked for within a longer number, such as the fraction of a time. */
export const isIn = (text: string, part: string) =>
  /^\d+$/.test(part) ? new RegExp(`(?<!\\d)${part}(?!\\d)`).test(text) : text.includes(part);

/** Asks both sides the same things and remembers every difference until `settle`. */
export class Comparison {
  readonly twins = new Twins();
  readonly #differences: string[] = [];
  #asked = 0;
  /** Reads that were to wait and did not, by handled events: on both sides, and on one only. */
  readonly early = { both: 0, typescript: 0 };

  constructor(
    private readonly ports: Ports,
    private readonly handledEvents = false,
    /** Keeps what is known of a request that waits for long, and says where. */
    private readonly lookInto: (side: Side) => Promise<string> = async () => "nowhere",
  ) {}

  get asked() {
    return this.#asked;
  }

  note(name: string, difference: string | null) {
    if (difference !== null) this.#differences.push(`${name}: ${difference}`);
  }

  async #send(side: Side, door: Door, ask: Ask): Promise<Answer> {
    let looked: Promise<string> | undefined;
    const timer = setTimeout(() => {
      looked = this.lookInto(side).catch((error: unknown) => `nowhere: ${String(error)}`);
    }, doubt);
    try {
      return await send(this.ports()[side][door], ask);
    } catch (error) {
      if (!looked) throw error;
      throw new Error(`${side}, ${door}; what was going on is in ${await looked}`, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  async ask(ask: AskOf, door: Door = "front"): Promise<Answers> {
    const [typescript, native] = await Promise.all(
      sides.map((side) => this.#send(side, door, typeof ask === "function" ? ask(side) : ask)),
    );
    return { typescript: typescript!, native: native! };
  }

  /**
   * Both sides answer `status`, the same headers and the same body. An answer the native host only
   * relayed has no header of its own, which `relayed` asks for. `hashOf` works out the hash or hashes an
   * answer must hold, where they are of something each side said on its own, such as a time, and the ids
   * that are made of such a thing. `told` is the body to compare, for a list whose order the API leaves
   * open, and `place` is where an answer sends to. `counts` looks only at how many events the headers
   * name, where the rows are compared after it. `within` so many seconds they may say to wait. `commits`
   * is for an answer that only one side had trouble with.
   */
  async same(
    name: string,
    status: number,
    ask: AskOf,
    {
      door = "front",
      relayed = door === "back",
      hashOf,
      told = ({ text }) => readable(text),
      within = later,
      place = (to) => to,
      counts = false,
      commits,
    }: Readonly<{
      door?: Door;
      relayed?: boolean;
      hashOf?: (answer: Answer, side: Side) => string | readonly string[] | null;
      told?: (answer: Answer) => string | Promise<string>;
      within?: number;
      place?: (to: string) => string;
      counts?: boolean;
      commits?: Commits | undefined;
    }> = {},
  ): Promise<Answers> {
    this.#asked += 1;
    const answers = await this.ask(ask, door);
    const { typescript, native } = answers;
    if (this.handledEvents && status === 503 && typescript.status === 200) {
      // The native host has no address of some sources, and waits for those as before.
      this.early[native.status === 503 ? "typescript" : "both"] += 1;
      if (native.status === 503) return answers;
      status = 200;
    }
    if (typescript.status !== status || native.status !== status)
      this.note(
        name,
        `answered ${typescript.status} and ${native.status}, not ${status}: ${typescript.text.slice(0, 300)} | ${native.text.slice(0, 300)}`,
      );
    const [hashes, others] = sides.map((side) => [hashOf?.(answers[side], side) ?? []].flat());
    for (const [index, hash] of hashes!.entries()) if (others![index]) this.twins.pair(hash, others![index]);
    this.note(name, this.twins.difference(await told(typescript), await told(native)));
    const own = relayed ? {} : nativeHeaders;
    for (const header of new Set([
      ...Object.keys(typescript.headers),
      ...Object.keys(native.headers),
      ...Object.keys(own),
    ])) {
      if (transport.has(header)) continue;
      const isCommit = header.startsWith("chase-sets-commit-");
      if (commits === "unheard" && header === "chase-sets-commit-receipt") continue;
      const [left, right] = [typescript.headers[header] ?? own[header], native.headers[header]];
      // The native host's server adds that an answer with a cookie is for one browser alone.
      if (header === "cache-control" && native.headers["set-cookie"] && right === `private, ${left}`) continue;
      // It writes one policy on all it answers, where the TypeScript API has another for a picture.
      if (left === picturePolicy && right !== undefined && right === own[header]) continue;
      if (left === undefined || right === undefined) this.note(name, `header ${header}: ${left} is ${right}`);
      else if (header !== "retry-after" || !(Math.abs(Number(left) - Number(right)) <= within)) {
        const [one, other] = [left, right].map((value) => {
          // Native did not hear of what was stored in between. It names the first event, which was there before that,
          // and the last ones, and never that one alone.
          if (commits === "unheard" && header === "chase-sets-commit-event-ids") {
            const [first, ...others] = value.split(",");
            const last = right.split(",").length - 1;
            if (last > 0) return [first, ...others.slice(-last)].join(",");
          }
          const text = headerText(header, header === "location" ? place(value) : value);
          if (isCommit && commits === "elsewhere") return text.replace(isPlace, "its place");
          return counts ? counted(header, text) : text;
        });
        const difference = this.twins.difference(one!, other!);
        this.note(name, difference && `header ${header}: ${difference}`);
      }
    }
    return answers;
  }

  /** Asks one side only. Without a `status` the caller looks at the answer. */
  async alone(name: string, side: Side, ask: Ask, door: Door = "front", status?: number): Promise<Answer> {
    this.#asked += 1;
    const answer = await this.#send(side, door, ask);
    const isEarly = this.handledEvents && status === 503 && answer.status === 200;
    if (status !== undefined && answer.status !== status && !isEarly)
      this.note(name, `${side} answered ${answer.status}, not ${status}: ${answer.text.slice(0, 300)}`);
    return answer;
  }

  /** The same rows, in the order the query gives them. The query's one column is the row's text. */
  async rows(
    name: string,
    database: (side: Side) => PgQueryable,
    sql: string,
    as: (row: string) => string = (row) => row,
  ): Promise<number> {
    const [typescript, native] = await Promise.all(
      sides.map(async (side) => (await database(side).query<{ row: string }>(sql)).rows.map(({ row }) => as(row))),
    );
    if (typescript!.length !== native!.length) this.note(name, `${typescript!.length} rows are ${native!.length}`);
    for (const [index, row] of typescript!.entries())
      if (native![index] !== undefined) this.note(`${name} row ${index}`, this.twins.difference(row, native![index]));
    return typescript!.length;
  }

  /** Fails with everything that differed since the last time. */
  settle() {
    expect(this.#differences.splice(0).map((text) => text.slice(0, 1_600))).toEqual([]);
  }
}
