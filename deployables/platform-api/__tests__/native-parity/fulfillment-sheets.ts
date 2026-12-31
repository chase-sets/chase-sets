import type { Bench } from "./bench";
import { refusal, type CallerName } from "./callers";
import { keptAt, type Kept } from "./carrier";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { noObject, refused } from "./fulfillment-choices";
import { batch, stored as told, type Bought } from "./fulfillment-documents";
import type { Data } from "./fulfillment-histories";
import { attemptOf } from "./fulfillment-parcels";
import { confirmed } from "./fulfillment-postage";
import { expects, looked } from "./fulfillment-previews";
import { jpeg, label, laid, png, written } from "./label-documents";

/** Whose orders these are. */
const seller: CallerName = "recovery";
const view = "fulfillment.view";
const path = "/account/sales/channel-postage/labels";
const mebibyte = 1024 * 1024;
const real = { status: "effect-applied" };
const test = { ...real, provider_mode: "test" };
const letter = { mailpiece: "letter", service: "First" };
type Files = Readonly<Record<string, Kept>>;

const keeps = ({ carriers }: Bench, files: Files) => {
  for (const side of sides) carriers![side].keeps(files);
};
const post = ({ at }: Bench, body: unknown, caller: CallerName = seller): Ask =>
  at(path, caller, { method: "POST", body });
const about = (name: string, change: Data = {}) => ({
  attempt: attemptOf(name),
  size: "4x6",
  mode: "production",
  ...change,
});
/** A package whose label is this file. */
const filed = (file: string, change: Bought = {}): Bought => ({
  purchase: real,
  label: { labelDocumentUrl: keptAt(file) },
  ...change,
});

/** The same labels on the same places of a sheet, at either host. */
async function printed(bench: Bench, name: string, count: number, change: Data = {}, relayed = false) {
  const what = `${name} ${JSON.stringify(change)}`;
  const ask = post(bench, about(name, change));
  const told = ({ bytes }: Readonly<{ bytes: Buffer }>) => laid(bytes).catch((error: unknown) => `no sheet: ${error}`);
  looked(bench);
  const { native, typescript } = await bench.compare.same(what, 200, ask, { told, relayed });
  expects(bench, `${what}, how many`, native.headers["x-label-count"], String(count));
  bench.compare.note(what, (await told(typescript)).startsWith("no sheet") ? "is no sheet" : null);
  const asked = looked(bench);
  for (const side of sides) {
    const files = asked[side].filter(({ act }) => act === "file").length;
    // One that is left to the TypeScript API was begun here.
    bench.compare.note(what, files === count || (relayed && files > count) ? null : `${side} read ${files} files`);
    bench.compare.note(what, files === asked[side].length ? null : `${side} asked the carrier for something`);
  }
}
const unavailable = (bench: Bench, name: string, relayed = false) =>
  bench.compare.same(name, 503, post(bench, about(name)), { relayed });

/** Every kind of document a label may be, on the sheet of its size and mode. */
export async function kinds(bench: Bench) {
  const shades = (at: number) => at * 7;
  const kept: Record<string, Kept> = {
    upright: { bytes: await label("upright", [[288, 432]]) },
    wide: { bytes: await label("wide", [[432, 288]]) },
    small: { bytes: await label("small", [[144, 144]]), isOpen: true },
    "of-two": {
      bytes: await label("of two", [
        [288, 432],
        [612, 792],
      ]),
    },
    packed: { bytes: await label("packed", [[288, 432]], true) },
    "by-hand": { bytes: written() },
    envelope: { bytes: await label("an envelope", [[504, 216]]) },
    gray: { bytes: png(0, 30, 45, shades) },
    colored: { bytes: png(2, 45, 30, shades) },
    "of-two-shades": { bytes: png(0, 21, 30, shades, { bits: 1 }) },
    "of-few-colors": { bytes: png(3, 21, 30, shades, { bits: 2, isPrepared: true }) },
    "of-a-palette": { bytes: png(3, 21, 30, shades, { isPrepared: true }) },
    "gray-prepared": { bytes: png(0, 30, 45, shades, { isPrepared: true }) },
    "gray-prepared-in-half-bytes": { bytes: png(0, 21, 30, shades, { bits: 4, isPrepared: true }) },
    "colored-prepared": { bytes: png(2, 30, 45, shades, { isPrepared: true }) },
    "clear-prepared": { bytes: png(6, 12, 18, shades, { isPrepared: true }) },
    clear: { bytes: png(6, 12, 18, shades) },
    "clear-gray": { bytes: png(4, 12, 18, shades) },
    solid: { bytes: png(6, 12, 18, (at) => (at % 4 === 3 ? 255 : at)) },
    "one-ink": { bytes: jpeg(1) },
    "three-inks": { bytes: jpeg(3) },
    "four-inks": { bytes: jpeg(4) },
  };
  keeps(bench, kept);
  const files = Object.keys(kept);
  const gone = { status: "failed-safe", closed_reason: "label-voided" };
  await batch(bench, "of every kind", {
    ...Object.fromEntries(files.map((file) => [`as ${file}`, filed(file)])),
    "a letter": filed("envelope", { as: letter }),
    "a letter upright": filed("upright", { as: letter }),
    "for a test": filed("wide", { purchase: test }),
    "a letter for a test": filed("gray", { purchase: test, as: letter }),
    // None of these is on a sheet.
    "not yet": {},
    "in vain": filed("missing", { purchase: gone }),
    "asked back": filed("missing", { voided: { status: "invoking" } }),
    replaced: filed("missing", { later: [{ status: "effect-applied", batch: "another" }] }),
  });
  await printed(bench, "of every kind", files.length);
  await printed(bench, "of every kind", 2, { size: "7x3" });
  await printed(bench, "of every kind", 1, { mode: "test", part: 1 });
  await printed(bench, "of every kind", 1, { size: "7x3", mode: "test" });
  const none = post(bench, about("of every kind", { part: 2 }));
  await refused(bench, "a sheet of no labels", 404, "no_labels", none);
}

/** One label that cannot be had, and there is no sheet. */
export async function missing(bench: Bench) {
  const good = { bytes: await label("good", [[288, 432]]) };
  const whole = written();
  const image = png(0, 60, 90, (at) => at * at);
  const [unread, damaged] = [new Set<string>(), new Set<string>()];
  const files: Record<string, Kept> = {
    good,
    "that-failed": { ...good, status: 500 },
    "of-nothing": { bytes: Buffer.alloc(0), status: 200 },
    "cut-off": { ...good, hangsUp: true },
    "cut-off-without-a-length": { ...good, hangsUp: true, isOpen: true },
    "of-text": { bytes: Buffer.from("<html>no label</html>") },
    "of-half-an-image": { bytes: image.subarray(0, image.length / 2) },
    "of-half-a-photo": { bytes: jpeg(3).subarray(0, 40) },
    "too-large": { bytes: jpeg(3, 5 * mebibyte + 1) },
    "too-large-without-a-length": { bytes: jpeg(3, 5 * mebibyte + 1), isOpen: true },
  };
  for (const file of ["not-there", ...Object.keys(files).filter((file) => file !== "good")]) unread.add(file);
  const bad: Record<string, Buffer> = {
    half: whole.subarray(0, 400),
    "with-a-password": written((text) => text.replace("/Root 1 0 R", "/Root 1 0 R /Encrypt 6 0 R")),
    "of-no-pages": written((text) => text.replace("/Kids [3 0 R]", "/Kids []     ")),
  };
  for (const [file, bytes] of Object.entries(bad)) {
    files[file] = { bytes };
    damaged.add(file);
  }
  keeps(bench, files);
  for (const file of [...unread, ...damaged]) {
    const name = `with a file ${file}`;
    await batch(bench, name, { one: filed("good"), two: filed(file), three: filed("good") });
    // The TypeScript API reads more kinds of documents, so it is the one to refuse what is none.
    await unavailable(bench, name, damaged.has(file));
  }
  for (const [what, labelDocumentUrl] of [
    ["nowhere", ""],
    ["elsewhere", "https://files.example.test/files/good"],
    ["over plain http", keptAt("good").replace("https", "http")],
    ["at another door", keptAt("good").replace(".com/", ".com:8443/")],
    ["for somebody", keptAt("good").replace("https://", "https://somebody@")],
    ["at no address", "files/good"],
  ] as const) {
    const name = `kept ${what}`;
    await batch(bench, name, { one: { purchase: real, label: { labelDocumentUrl } } });
    looked(bench);
    await unavailable(bench, name);
    for (const [side, asked] of Object.entries(looked(bench)))
      bench.compare.note(name, asked.length ? `${side} asked for ${asked.length} files` : null);
  }
  await batch(bench, "of no label", { one: { purchase: real, label: null } });
  await unavailable(bench, "of no label");
}

/** As much as the host has room for, and more than that, which the TypeScript API puts on a sheet. */
export async function large(bench: Bench) {
  const size = 5 * mebibyte - 100_000;
  keeps(bench, { large: { bytes: jpeg(3, size) }, small: { bytes: await label("small", [[288, 432]]) } });
  const of = async (count: number) => {
    const name = `${count} large ones`;
    const boxes = Array.from({ length: count }, (_, n) => [`${n}`, filed("large")] as const);
    await batch(bench, name, { ...Object.fromEntries(boxes), last: filed("small") });
    return name;
  };
  await printed(bench, await of(2), 3);
  await printed(bench, await of(6), 7, {}, true);
  // More than a sheet may have, wherever it is made.
  await unavailable(bench, await of(7), true);
  // What was taken is given back.
  for (let n = 0; n < 3; n += 1) await printed(bench, "2 large ones", 3);

  const boxes = Array.from({ length: 130 }, (_, n) => [`${n}`, filed(n % 10 ? "small" : "medium")] as const);
  keeps(bench, {
    small: { bytes: await label("small", [[288, 432]], true) },
    medium: { bytes: png(0, 1_200, 1_800, (at) => (at % 97 < 40 ? 0 : 255)) },
  });
  await batch(bench, "of many", Object.fromEntries(boxes));
  await printed(bench, "of many", 100);
  await printed(bench, "of many", 30, { part: 2 });
  await refused(bench, "a third sheet", 404, "no_labels", post(bench, about("of many", { part: 3 })));
}

/** What is no request, and who may ask. */
export async function asked(bench: Bench) {
  const { compare, fixture } = bench;
  const [name, invalid] = ["for whoever asks", "validation_failed"] as const;
  keeps(bench, { good: { bytes: written() } });
  await batch(bench, name, { one: filed("good") });
  const whole = about(name);
  for (const body of noObject) await refused(bench, `sheets of ${body}`, 400, invalid, post(bench, body));
  for (const change of [
    { attempt: undefined },
    { attempt: whole.attempt.toUpperCase() },
    { attempt: [whole.attempt] },
    { size: undefined },
    { size: "4X6" },
    { size: ["4x6"] },
    { mode: "live" },
    { mode: null },
    { part: 0 },
    { part: 6 },
    { part: 1.5 },
    { part: "1" },
    { part: null },
    { parts: 1 },
  ])
    await refused(bench, `sheets with ${JSON.stringify(change)}`, 400, invalid, post(bench, { ...whole, ...change }));
  for (const text of [
    JSON.stringify(whole).replace("}", ',"part":1.0}'),
    JSON.stringify(whole).replace("}", ',"part":1e0}'),
  ])
    await compare.same(`a sheet of ${text}`, 200, post(bench, text), { told: ({ bytes }) => laid(bytes) });
  await refused(bench, "sheets of nobody", 404, "not_found", post(bench, about("that nobody confirmed")));
  await confirmed(bench, "a stranger's", { boxes: { one: { orders: ["of a stranger"], ...filed("good") } } });
  await refused(bench, "sheets of a stranger's", 404, "not_found", post(bench, about("a stranger's")));
  for (const [who, caller] of Object.entries(fixture.callers)) {
    const no = refusal(caller, view);
    const ask = post(bench, whole, who as CallerName);
    const status = no ?? (await compare.ask(ask)).typescript.status;
    const told = ({ bytes, text }: Readonly<{ bytes: Buffer; text: string }>) => (status === 200 ? laid(bytes) : text);
    await compare.same(`a sheet by ${who}`, status, ask, { told });
  }
  for (const side of sides)
    compare.note(`the ${side} carrier`, bench.carriers![side].strangers.length ? "was sent the key for a file" : null);
}

/** Without an account of its own the host leaves the sheets to the TypeScript API. */
export async function withoutAccount(bench: Bench) {
  keeps(bench, { good: { bytes: written() } });
  await batch(bench, "of no account", { one: filed("good") });
  await bench.restart({ EASYPOST_API_KEY: "" });
  await printed(bench, "of no account", 1, {}, true);
  await bench.restart();
  await printed(bench, "of no account", 1);
}

/** Sheets store nothing, and no name, number or address of a file is in what the hosts tell others. */
export async function stored(bench: Bench) {
  looked(bench);
  await told(bench, path, { hidden: ["easypost-files", "shipment of "] });
}
