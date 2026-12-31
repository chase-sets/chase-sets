import { request as httpRequest } from "node:http";
import sharp from "sharp";
import { everyCaller, type Bench } from "./bench";
import { accounts } from "./callers";
import type { Answers, Ask, AskOf, Door } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";
import type { Told } from "./marketplace-histories";
import {
  appending,
  behind,
  done,
  listed,
  listingsStored,
  locking,
  onSale,
  refreshed,
  seller,
  withdrawn,
} from "./marketplace-listing-changes";
import { inForce } from "./marketplace-offer-changes";
import { gateKey } from "./marketplace-policies";
import { all } from "./marketplace-reads";
import { align, context, doors, refused, says, storing, tell } from "./marketplace-review-told";
import * as strikes from "./marketplace-strikes";
import { listing, ownWords, photo, photoId, words, type Row } from "./marketplace-words";

const [no, evidence, noForm, noPhoto] = [
  "listing_command_rejected",
  "listing_evidence_invalid",
  "listing_photo_multipart_required",
  "listing_photo_replacement_required",
] as const;
const [added, replaced] = ["photos-added", "photo-replaced"] as const;
const [first, second, gone] = [photoId(1), photoId(2), photoId(3)];
/** Two photos that are shown, and one that was removed. */
const before = [
  photo(1, 1),
  photo(1, 2, { slotId: null, viewKind: null, altText: null }),
  photo(1, 3, { status: "removed" }),
];
const shown = (bench: Bench, told: readonly Told[] = [], change: Row = {}) =>
  listed(bench, told, { evidence: before, ...change });
/** One photo is kept in this many files. */
const files = 7;
const mebibyte = 1024 * 1024;

type File = Readonly<{ name: string; type?: string | undefined; body: Buffer }>;
/** A part of a form: what a field says, or a file. */
type Part = readonly [name: string, said: string | File];
const boundary = "parity-form";
const multipart = { "content-type": `multipart/form-data; boundary=${boundary}` } as const;
const form = (...parts: readonly Part[]) =>
  Buffer.concat([
    ...parts.flatMap(([name, said]) => {
      const file = typeof said === "string" ? undefined : said;
      const type = file?.type === undefined ? "" : `\r\nContent-Type: ${file.type}`;
      const about = file ? `; filename="${file.name}"${type}` : "";
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${about}\r\n\r\n`;
      return [Buffer.from(head), typeof said === "string" ? Buffer.from(said) : said.body, Buffer.from("\r\n")];
    }),
    Buffer.from(`--${boundary}--\r\n`),
  ]);

type Tone = (x: number, y: number, channel: number) => number;
/** A picture before it is written as a file. */
const pixels = (width: number, height: number, channels: 1 | 3 | 4, tone: Tone) => {
  const raw = Buffer.alloc(width * height * channels);
  for (let at = 0; at < raw.length; at += 1) {
    const pixel = Math.floor(at / channels);
    raw[at] = tone(pixel % width, Math.floor(pixel / width), at % channels) & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels } });
};
const shades: Tone = (x, y, channel) => (x * (channel + 2) + y * 3 + (x >> 4) * (y >> 4) * 37) % 251;
const isEdge = (x: number, y: number) => x < 20 || y < 30 || x > 280 || y > 380;
const drawings = {
  // Lying on its side, as a phone writes it.
  turned: () => pixels(640, 400, 3, shades).withMetadata({ orientation: 6 }).jpeg({ quality: 90 }).toBuffer(),
  // One can see through parts of it, and nobody sees its edge.
  edged: () =>
    pixels(300, 420, 4, (x, y, c) => (c < 3 ? shades(x, y, c) : isEdge(x, y) ? 0 : 90 + (x % 160)))
      .png()
      .toBuffer(),
  grey: () => pixels(200, 260, 1, shades).jpeg().toBuffer(),
  // Larger than every size that is made of it.
  large: () => pixels(1_300, 1_800, 3, shades).webp({ quality: 80 }).toBuffer(),
  small: () => pixels(40, 56, 3, shades).png().toBuffer(),
} as const;
type Drawing = keyof typeof drawings;
const types = {
  turned: "image/jpeg",
  edged: "image/png",
  grey: "image/jpeg",
  large: "image/webp",
  small: "image/png",
} as const;
const drawn = new Map<Drawing, Promise<Buffer>>();
async function draw(which: Drawing, more: Partial<File> = {}): Promise<File> {
  const body = drawn.get(which) ?? drawings[which]();
  drawn.set(which, body);
  return { name: `${which}.img`, type: types[which], body: await body, ...more };
}

type Named = Readonly<Record<string, string>>;
const send = ({ at }: Bench, path: string, body: unknown, headers: Named = multipart): Ask =>
  at(path, seller, { method: "POST", headers, body });
const add = (bench: Bench, one: string, ...parts: readonly Part[]) =>
  send(bench, `${all}/${one}/photos`, form(...parts));
const replace = (bench: Bench, one: string, which: string, ...parts: readonly Part[]) =>
  send(bench, `${all}/${one}/photos/${which}/replace`, form(...parts));
const text = (said: string): Part => ["listingPhotoAltText", said];
const jpeg = ({ at }: Bench, one: string, which: string, caller: "stranger" | "owner" = seller): Ask =>
  at(`${all}/${one}/photos/${which}/jpeg`, caller);

const isDrawn = (key: unknown) => String(key).includes("-trim-alpha-v3-");
const madeBy = ({ pictures }: Bench, side: Side) => pictures.made().filter(({ by }) => by === side).length;
/** Runs what the native host keeps this many files for. What it kept for nothing is gone again. */
async function keeping<Result>(bench: Bench, name: string, count: number, run: () => Promise<Result>) {
  const already = madeBy(bench, "native");
  const result = await run();
  const more = madeBy(bench, "native") - already;
  bench.compare.note(name, more === count ? null : `the native host kept ${more} files, not ${count}`);
  return result;
}
/** One change that is made at a door with this many photos, and what is told of it. */
async function made(bench: Bench, name: string, ask: AskOf, right: Row, door: Door = "front", photos = 1) {
  const run = () => storing(bench, name, 1, () => bench.compare.same(name, 200, ask, { door }));
  says(bench, name, await keeping(bench, name, door === "front" ? photos * files : 0, run), right);
}

type Stored = Readonly<{ photoId: string; assetSet: Readonly<{ source: Row; variants: readonly Row[] }> }>;
type Event = Readonly<{ payload: Row }>;
/** What the events that brought photos tell of them, in the order they were stored. */
async function photosOf({ databases }: Bench, side: Side, one?: string): Promise<readonly Stored[]> {
  const { rows } = await databases.on(side, context).query<Event>(
    `SELECT payload FROM event_store_events
      WHERE event_type IN ('marketplace.listing.photos-added', 'marketplace.listing.photo-replaced')
        AND ($1::text IS NULL OR stream_id = $1)
      ORDER BY global_position`,
    [one === undefined ? null : `marketplace.listing-${one}`],
  );
  return rows.flatMap(({ payload }) => (payload.evidence ?? [payload.photo]) as readonly Stored[]);
}
/** The id each side gave the photo that was made this many photos before the last one. */
async function newest(bench: Bench, one: string, before = 0): Promise<Readonly<Record<Side, string>>> {
  const [typescript, native] = await Promise.all(
    sides.map(async (side) =>
      (await photosOf(bench, side, one)).filter(({ assetSet }) => isDrawn(assetSet.source.storageKey)),
    ),
  );
  return { typescript: typescript!.at(-1 - before)!.photoId, native: native!.at(-1 - before)!.photoId };
}

/** Every caller, what the download of a photo is counted by, and how often an account may have one. */
export async function fileCallers(bench: Bench) {
  const { compare, at } = bench;
  const one = listing(999);
  await everyCaller(bench, "listings.manage", [
    ["POST", `${all}/${one}/photos`, 400],
    ["POST", `${all}/${one}/photos/${gone}/replace`, 400],
    ["GET", `${all}/${one}/photos/${gone}/jpeg`, 404, { needs: "listings.view" }],
  ]);
  // An address that names nothing is not counted.
  for (const [id, which] of [
    ["lst%20x", gone],
    ["lst_", gone],
    ["lst_%20x", gone],
    [`lst_${"x".repeat(1_021)}`, gone],
    [one.toUpperCase(), gone],
    [one, "x"],
    [one, `${gone}0`],
    [one, gone.toLowerCase()],
    [gone, gone],
    [one, one],
  ] as const)
    await refused(bench, `a picture of ${id} ${which}`, "listing_request_id_invalid", jpeg(bench, id, which, "owner"));
  let asked = 0;
  for (; asked <= 30; asked += 1) {
    const { typescript, native } = await compare.ask(jpeg(bench, one, gone, "owner"));
    const [left, right] = [typescript.status, native.status];
    const isRight = left === right && [404, 429].includes(left);
    compare.note(`picture ${asked}`, isRight ? null : `answered ${left} and ${right}`);
    if (left === 429) break;
  }
  compare.note("how many pictures there are", asked > 0 && asked <= 30 ? null : `${asked}`);
  await compare.same("one picture too many", 429, jpeg(bench, one, gone, "owner"));
  await refused(bench, "no address after that", "listing_request_id_invalid", jpeg(bench, one, "x", "owner"));
  await compare.same("the listings after that", 200, at(all, "owner"));
}

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function fileRefusals(bench: Bench) {
  const { compare } = bench;
  const one = await shown(bench, [onSale]);
  const ended = await shown(bench, [withdrawn]);
  const foreign = await shown(bench, [], { accountId: accounts.owner });
  const small = await draw("small");
  const fields = [
    ["evidence", "an addition"],
    ["listingPhoto", "a replacement"],
  ] as const;
  type Field = (typeof fields)[number][0];
  type Parts = (field: Field) => readonly Part[];
  /** The same parts at either of the two routes, whose file has a name of its own. */
  const ask = (field: Field, id: string, of: Parts) =>
    field === "evidence" ? add(bench, id, ...of(field)) : replace(bench, id, first, ...of(field));
  const both = async (name: string, reason: string, id: string, of: Parts, status = 400) => {
    for (const [field, what] of fields)
      await refused(bench, `${what}, ${name}`, reason, ask(field, id, of), { status });
  };
  const whole =
    (more: Partial<File> = {}): Parts =>
    (field) => [[field, { ...small, ...more }]];
  const json = { "content-type": "application/json" };
  const run = async () => {
    const good = form(["evidence", small], ["listingPhoto", small]);
    for (const path of [`${all}/lst%20x/photos`, `${all}/${one}/photos/x/replace`]) {
      await refused(bench, `no form at ${path}`, noForm, send(bench, path, {}, json));
      for (const type of ["application/octet-stream", multipart["content-type"].toUpperCase()])
        await refused(bench, `${type} at ${path}`, noForm, send(bench, path, good, { "content-type": type }));
    }
    for (const path of [`${all}/${one}/photos`, `${all}/${one}/photos/${first}/replace`])
      for (const [name, body, type] of [
        ["no form", Buffer.from("no form"), multipart["content-type"]],
        ["a form without its end", good.subarray(0, -20), multipart["content-type"]],
        ["a form that says no boundary", good, "multipart/form-data"],
        ["a form with another boundary", good, "multipart/form-data; boundary=another"],
      ] as const)
        await compare.same(`${name} at ${path}`, 500, send(bench, path, body, { "content-type": type }));
    for (const [name, parts] of [
      ["nothing", []],
      ["another field", [["evidence", small]]],
      ["words", [["listingPhoto", "words"]]],
      ["an empty file", [["listingPhoto", { ...small, body: Buffer.alloc(0) }]]],
      [
        "words before a file",
        [
          ["listingPhoto", "words"],
          ["listingPhoto", small],
        ],
      ],
    ] as const satisfies readonly (readonly [string, readonly Part[]])[])
      await refused(bench, `a replacement of ${name}`, noPhoto, replace(bench, "lst%20x", "x", ...parts));
    for (const id of ["lst%20x", "%F0%9F%90%89", "x".repeat(1_025), "%20", "lst%2Fx"])
      await both(`for ${id.slice(0, 20)}`, "listing_request_id_invalid", id, whole());
    for (const id of [foreign, listing(999), `${one}x`, one.toUpperCase()])
      await both(`for ${id}`, "listing_not_found", id, whole(), 404);
    for (const which of [gone, photoId(9), `${first}x`, first.toUpperCase(), "%20"]) {
      const late = replace(bench, one, which, ["listingPhoto", small], text("\u202e"));
      await refused(bench, `a replacement for ${which}`, no, late);
    }
    await both("of a listing that is gone", no, ended, whole());
    await refused(bench, "no photo for a listing that is gone", no, add(bench, ended));
    for (const type of ["image/gif", "image/svg+xml", "image/jpg", "text/plain", "", undefined])
      await both(`a file of ${type}`, no, one, whole({ type }));
    for (const [name, body] of [
      ["words", Buffer.from("no picture at all")],
      ["half a picture", small.body.subarray(0, small.body.length / 2)],
      ["one byte", Buffer.from([0xff])],
    ] as const)
      await both(name, evidence, one, whole({ body }));
    for (const [said, code] of [
      ["a\u0007", "text_control_character"],
      ["\u202eback", "text_direction_override"],
      ["see http://example.com", "text_unsafe_link"],
      ["https://example.com and https://example.com/", "text_duplicate_link"],
    ] as const)
      // It is told before what is wrong with the file.
      await both(`said ${code}`, code, one, (field) => [[field, { ...small, type: "text/plain" }], text(said)]);
    const pair: readonly Part[] = [
      ["evidence", small],
      ["evidence", small],
    ];
    const hidden = add(bench, one, ...pair, text("Front"), text("\u202e"));
    await refused(bench, "the second text of two", "text_direction_override", hidden);
    for (const [name, said] of [
      ["slotId", "Not a token"],
      ["viewKind", "back\u00e4"],
      ["slotId", "b".repeat(65)],
      ["capturedAt", "some day"],
      ["capturedAt", "2026-02-30T10:00:00Z"],
    ] as const) {
      const odd = replace(bench, one, first, ["listingPhoto", small], [name, said]);
      await refused(bench, `${name} of ${said.slice(0, 20)}`, no, odd);
    }
    // One of several is wrong, after others were kept.
    const none = add(bench, one, ...pair, ["evidence", { ...small, body: Buffer.from("no picture") }]);
    await refused(bench, "the third of three", evidence, none);
    const gif = add(bench, one, pair[0]!, ["evidence", { ...small, type: "image/gif" }]);
    await refused(bench, "the second of two", no, gif);
  };
  await storing(bench, "photos that are refused", 0, () => keeping(bench, "photos that are refused", 0, run));

  const policy = {
    maxActiveAnonymousListingDrafts: 5,
    anonymousListingDraftTtlDays: 30,
    maxListingEvidenceUploadBytes: small.body.length,
    maxListingEvidenceCount: 3,
  };
  const limited = async () => {
    await inForce(bench, gateKey, policy);
    const body = Buffer.concat([small.body, Buffer.from([0])]);
    await both("larger than the policy says", no, one, whole({ body }));
    await refused(bench, "more than the policy says", no, add(bench, one, ["evidence", small], ["evidence", small]));
    await inForce(bench, gateKey, { ...policy, maxListingEvidenceTotalBytes: 1 });
    await both("more bytes than the policy says", evidence, one, whole());
    await inForce(bench, gateKey, { ...policy, maxListingEvidenceCount: "three" });
    for (const [field, what] of fields)
      await compare.same(`${what} under a policy nobody can read`, 500, ask(field, one, whole()));
    await inForce(bench, gateKey, policy);
  };
  await storing(bench, "photos over a limit", 0, () => keeping(bench, "photos over a limit", 0, limited));
  await made(bench, "as many as the policy says", add(bench, one, ["evidence", small]), done(one, 3, added));
  await inForce(bench, gateKey, null);
  await align(bench);
  await bench.sync();
}

/** Photos that come at one host, and are read, replaced and sent again at the other. */
export async function filesAdded(bench: Bench) {
  const { compare, at } = bench;
  const [large, small] = [await draw("large"), await draw("small")];
  for (const [here, there] of doors) {
    const of = (name: string) => `${name}, ${here}`;
    const one = await shown(bench, [onSale]);
    const parts: readonly Part[] = [
      ["evidence", await draw("turned", { name: ` ${ownWords}.jpg ` })],
      text(` ${words}\ufeff`),
      ["evidence", "no file"],
      ["evidence", { ...large, body: Buffer.alloc(0) }],
      text("of the empty one"),
      ["evidence", await draw("edged", { name: " ", type: "IMAGE/PNG" })],
      ["listingPhotoAltText", { name: "text.txt", type: "text/plain", body: Buffer.from("a file") }],
      ["evidence", await draw("grey", { name: "C:\\photos\\a.jpg" })],
    ];
    await made(bench, of("three photos"), add(bench, one, ...parts), done(one, 3, added), here, 3);
    // They have no name, so they come again.
    await made(bench, of("three photos again"), add(bench, one, ...parts), done(one, 4, added), there, 3);
    await made(bench, of("no photo"), add(bench, one), done(one, 5, added), here, 0);
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="90"><path d="M9 9h30v60z" fill="red"/></svg>';
    const other = add(bench, await shown(bench), ["evidence", { ...small, body: Buffer.from(svg) }]);
    await made(bench, of("a drawing"), other, { version: 2 }, here);
    const mine = await newest(bench, one);
    // The picture one can see through in parts, which a JPEG shows on white.
    const edged = await newest(bench, one, 1);
    const taken = replace(
      bench,
      one,
      first,
      ["listingPhoto", large],
      text(""),
      ["slotId", " back "],
      ["viewKind", "b-2"],
      ["capturedAt", " 2026-12-01T10:00:00Z "],
      ["more", words],
    );
    await made(bench, of("one that is replaced"), taken, done(one, 6, replaced), here);
    await refused(bench, of("one that is replaced already"), no, taken, { door: there });
    // One nothing is said of keeps what is known of it.
    const bare = replace(bench, one, second, ["listingPhoto", small], text(` ${words} `));
    await made(bench, of("one nothing was said of"), bare, done(one, 7, replaced), there);
    const own = (side: Side) => replace(bench, one, mine[side], ["listingPhoto", large]);
    await made(bench, of("one of those that came"), own, done(one, 8, replaced), here);

    const last = await newest(bench, one);
    for (const [name, ids, door] of [
      ["its picture", last, here],
      ["its picture elsewhere", last, there],
      ["the picture with an edge", edged, here],
    ] as const) {
      const picture = await compare.same(of(name), 200, (side) => jpeg(bench, one, ids[side]), { door });
      const type = picture.native.headers["content-type"];
      compare.note(of(name), type === "image/jpeg" ? null : `is ${type}`);
    }
    await bench.sync();
    for (const path of ["", "/evidence-coverage"])
      await compare.same(of(`the photos${path}`), 200, at(`${all}/${one}${path}`, seller));
  }
  await align(bench);
}

/** A photo that is there is told as a JPEG, and one that is not is not. */
export async function filesShown(bench: Bench) {
  const { compare, pictures } = bench;
  const webp = await sharp((await draw("edged")).body)
    .webp({ quality: 95 })
    .toBuffer();
  const key = (n: number) => `marketplace/listings/kept/${n}.webp`;
  const kept = (n: number, byteSize = webp.length, more: Row = {}) => {
    const own = photo(1, n, more);
    const assetSet = own.assetSet as Row;
    const source = { ...(assetSet.source as Row), storageKey: key(n), byteSize };
    return { ...own, assetSet: { ...assetSet, source } };
  };
  const one = await listed(bench, [], {
    evidence: [kept(1), kept(2), kept(3, 100), kept(4, webp.length, { status: "removed" }), kept(5)],
  });
  for (const n of [1, 4]) pictures.keep(key(n), { body: webp, type: "image/webp" });
  pictures.keep(key(3), { body: "no picture", type: "image/webp" });
  pictures.keep(key(5), { body: "", status: 403 });
  await compare.same("a picture that is kept", 200, jpeg(bench, one, first));
  await compare.same("a picture that is gone", 404, jpeg(bench, one, second));
  // What the program cannot read is asked of the TypeScript API, which cannot read it either.
  await compare.same("a picture that is none", 500, jpeg(bench, one, gone), { relayed: true });
  await compare.same("a picture nobody may read", 500, jpeg(bench, one, photoId(5)));
  await compare.same("a picture that was removed", 404, jpeg(bench, one, photoId(4)));
  await compare.same("a picture of no photo", 404, jpeg(bench, one, photoId(9)));
  const foreign = await listed(bench, [], { accountId: accounts.owner, evidence: [kept(1)] });
  await compare.same("somebody else's picture", 404, jpeg(bench, foreign, first));
}

/** Somebody else changes a listing while its photos are made, or between the last read and the write. */
export async function filesHeldUp(bench: Bench) {
  const { compare, pictures } = bench;
  const small = await draw("small");
  for (const [name, make] of [
    ["an addition", (one: string) => add(bench, one, ["evidence", small])],
    ["a replacement", (one: string) => replace(bench, one, first, ["listingPhoto", small])],
  ] as const) {
    const [one, other] = [await shown(bench, [onSale]), await shown(bench, [onSale])];
    const late = `${name} behind somebody else`;
    await keeping(bench, late, 0, () => behind(bench, late, appending(bench, one, 2, refreshed), 409, 1, make(one)));
    await made(bench, `${name} sent once more`, make(one), { version: 4 });
    const slow = `${name} that waits for a moment`;
    await keeping(bench, slow, files, () => behind(bench, slow, locking(other), 200, 1, make(other)));
    for (const [what, step, payload, isMade] of [
      ["the listing's evidence", "evidence-requirements-refreshed", { evidenceRequirements: null }, true],
      ["the photo", "photo-removed", { photoId: first }, name === "an addition"],
      ["the listing's end", "withdrawn", {}, false],
    ] as const) {
      const changed = await shown(bench, [onSale]);
      const told = new Set<Side>();
      pictures.before(async (side) => {
        if (told.has(side)) return;
        told.add(side);
        await tell(bench, `marketplace.listing-${changed}`, [[`marketplace.listing.${step}`, payload]], 2, [side]);
      });
      const title = `${name} beside ${what}`;
      await storing(bench, title, isMade ? 2 : 1, () =>
        keeping(bench, title, isMade ? files : 0, () => compare.same(title, isMade ? 200 : 400, make(changed))),
      );
      pictures.before();
      await align(bench);
    }
    // The bucket takes some of a photo's files and not all.
    const kept = await shown(bench, [onSale]);
    pictures.before(async (_, key) => !key.includes("/search-card-320w"));
    const title = `${name} the bucket refuses`;
    await storing(bench, title, 0, () => keeping(bench, title, 0, () => compare.same(title, 500, make(kept))));
    pictures.before();
  }
  await bench.sync();
}

/** Two requests of an account may make photos at once, and a third is told to come back. */
export async function filesInLine(bench: Bench) {
  const { compare, pictures } = bench;
  const small = await draw("small");
  const plus = async () => add(bench, await shown(bench), ["evidence", small]);
  const held = { typescript: new Set<string>(), native: new Set<string>() };
  const gates = [0, 1].map(() => {
    let open = () => {};
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, wait };
  });
  // The files of each photo wait for their own turn, so that both sides store the two in one order.
  pictures.before(async (side, key) => {
    const one = key.split("/").at(-2)!;
    held[side].add(one);
    await gates[[...held[side]].indexOf(one)]!.wait;
  });
  const asked = [await plus(), await plus()];
  const waiting: Promise<Answers>[] = [];
  for (const [n, ask] of asked.entries()) {
    waiting.push(compare.same(`number ${n} in line`, 200, ask));
    const deadline = Date.now() + 20_000;
    while (sides.some((side) => held[side].size <= n) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const third = await plus();
  await refused(bench, "the third in line", "listing_photos_busy", third, { status: 503 });
  for (const [n, { open }] of gates.entries()) {
    open();
    await waiting[n];
  }
  pictures.before();
  await made(bench, "the third at last", third, { version: 2 });
  await align(bench);
  await bench.sync();
}

/** The host dies while a change is stored, or when all of it is, and a caller leaves before the answer. */
export async function filesBroken(bench: Bench) {
  const { compare } = bench;
  const small = await draw("small");
  const plus = (one: string) => add(bench, one, ["evidence", small]);
  const instead = (one: string) => replace(bench, one, first, ["listingPhoto", small]);
  for (const [step, make, isMadeAgain] of [
    [added, plus, true],
    [replaced, instead, false],
  ] as const)
    for (const [n, death] of strikes.deaths(`marketplace.listing.${step}`).entries()) {
      const ask = make(await shown(bench, [onSale]));
      await strikes.dies(bench, death, ask, 500);
      const name = `${step} after a death at ${death[0]}`;
      const isMade = n === 0 || isMadeAgain;
      await storing(bench, name, isMade ? 1 : 0, () => compare.same(name, isMade ? 200 : 400, ask));
      await align(bench);
    }
  const [[, inserted]] = strikes.deaths(`marketplace.listing.${replaced}`);
  const left = instead(await shown(bench, [onSale]));
  await keeping(bench, "a caller who left", files, () => strikes.leaves(bench, inserted, left, 1));
  await refused(bench, "the replacement of a caller who left", no, left, { door: "back" });
  await bench.sync();
}

/** Begins a request that says it brings this many bytes, and brings one part of them. */
async function begun(bench: Bench, { method, path, headers }: Ask, bytes: number) {
  const about = { host: "127.0.0.1", port: bench.native().port, agent: false, method, path };
  const request = httpRequest({ ...about, headers: { ...headers, host: publicHost, "content-length": bytes } });
  request.on("error", () => {});
  request.write(Buffer.alloc(mebibyte));
  await new Promise((resolve) => setTimeout(resolve, 500));
  return async () => {
    request.destroy();
    await new Promise((resolve) => setTimeout(resolve, 500));
  };
}

/** What the native host leaves to the TypeScript API behind it, before anything is stored. */
export async function filesLeft(bench: Bench) {
  const { compare } = bench;
  const small = await draw("small");
  const filler = (size: number): Part => ["more", { name: "more.bin", body: Buffer.alloc(size, 32) }];
  const plus = async (...more: readonly Part[]) => {
    const one = await shown(bench);
    return [one, add(bench, one, ["evidence", small], ...more)] as const;
  };
  /** The TypeScript API made this one, on both sides. */
  const relayed = async (name: string, [one, ask]: readonly [string, Ask]) => {
    const already = madeBy(bench, "typescript");
    const run = () => storing(bench, name, 1, () => compare.same(name, 200, ask, { relayed: true }));
    says(bench, name, await keeping(bench, name, 0, run), done(one, 2, added));
    const more = madeBy(bench, "typescript") - already;
    compare.note(name, more === 2 * files ? null : `the TypeScript API kept ${more} files`);
  };
  await relayed("a form of more than 64 MiB", await plus(filler(64 * mebibyte)));
  await relayed("a form with more than 1 MiB of words", await plus(["more", words.padEnd(mebibyte, "x")]));
  await relayed("a form of many small parts", await plus(...Array.from({ length: 20_000 }, (_, n) => filler(n % 2))));
  const [one, ask] = await plus();
  await relayed("a form that does not say how long it is", [one, { ...ask, isUnsaid: true }]);
  const leave = await begun(bench, (await plus())[1], 40 * mebibyte);
  await relayed("a form there is no room for", await plus(filler(30 * mebibyte)));
  await made(bench, "a form there is room for", (await plus(filler(10 * mebibyte)))[1], { version: 2 });
  await leave();
  await made(bench, "a form there is room for again", (await plus(filler(30 * mebibyte)))[1], { version: 2 });

  for (const [name, settings] of [
    ["without a program", { NATIVE_LISTING_PICTURE_MAKER: "/nowhere/picture-maker" }],
    ["where no program is named", { NATIVE_LISTING_PICTURE_MAKER: "" }],
    ["where no bucket is named", { MARKETPLACE_LISTING_PHOTO_S3_BUCKET: "" }],
  ] as const) {
    await bench.restart(settings);
    const asked = await plus();
    await relayed(`a photo ${name}`, asked);
    const mine = await newest(bench, asked[0]);
    const picture = (side: Side) => jpeg(bench, asked[0], mine[side]);
    await compare.same(`a picture ${name}`, 200, picture, { relayed: true });
    const none = add(bench, asked[0], ["evidence", { ...small, body: Buffer.from("none") }]);
    await refused(bench, `no photo ${name}`, evidence, none, { relayed: true });
  }
  await bench.restart();
  await bench.sync();
}

/** Everything stored on both sides, and every file a listing names. */
export async function filesStored(bench: Bench) {
  const { compare, pictures } = bench;
  await listingsStored(bench, null, `${all}/{id}/photos/{photoId}/replace`, false);
  const kept = new Map(pictures.made().map(({ key, about }) => [key, about]));
  const [left, right] = await Promise.all(
    sides.map(async (side) =>
      (await photosOf(bench, side))
        .flatMap(({ assetSet: { source, variants } }) => [source, ...variants])
        .filter(({ storageKey }) => isDrawn(storageKey))
        .map(({ storageKey, byteSize }) => `${String(byteSize)}: ${kept.get(String(storageKey))}`),
    ),
  );
  const isAll = left!.length > 200 && left!.length === right!.length;
  compare.note("the files", isAll ? null : `${left!.length} are ${right!.length}`);
  for (const [n, about] of left!.entries()) {
    const isKept = about === right![n] && !about.includes("undefined");
    compare.note(`file ${n}`, isKept ? null : `${about} is ${right![n]}`);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function fileRaces(bench: Bench) {
  const small = await draw("small");
  const crowd = (name: string, allowed: readonly number[], ask: Ask, count: (made: number) => number) =>
    strikes.crowd(
      bench,
      name,
      allowed,
      strikes.times(() => ask),
      count,
    );
  for (let round = 0; round < 3; round += 1) {
    const one = await shown(bench, [onSale]);
    await crowd("many photos", [200, 409, 503], add(bench, one, ["evidence", small]), (count) => count);
    const instead = replace(bench, one, first, ["listingPhoto", small]);
    await crowd("many replacements", [200, 400, 409, 503], instead, () => 1);
  }
  await strikes.gaps(bench, 1);
  await bench.sync();
}
