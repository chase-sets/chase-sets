import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { atOnce, everyCaller, type Bench } from "./bench";
import type { CallerName } from "./callers";
import { readable, type Answer, type Ask, type AskOf, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { after, pictureOf, record, type Said } from "./fulfillment-evidence";
import { stored } from "./fulfillment-intake";
import { base, facilities } from "./fulfillment-returns";
import { draw, form, multipart, type File, type Part } from "./picture-forms";

const path = `${base}/evidence`;
const mebibyte = 1024 * 1024;
const fileName = "Maren Holloway's parcel.jpg";
const staff: CallerName = "platform admin";

type Of = Readonly<{ headers?: Readonly<Record<string, string>>; body?: unknown; isUnsaid?: boolean }>;
const send = ({ at }: Bench, parts: readonly Part[], { headers, body = form(...parts), isUnsaid }: Of = {}): Ask =>
  at(path, staff, { method: "POST", headers: { ...multipart, ...headers }, body, ...(isUnsaid && { isUnsaid }) });
const facility = (name: string = facilities.fresh): Part => ["facilityId", name];
const picture = (file: File): Part => ["evidence", file];

type Attachment = Said & Readonly<{ attachmentId: string; storageKey: string; uploadedAt: string }>;
const attachmentOf = (answer: Answer) => answer.json<{ attachment: Attachment }>().attachment;
/** What an answer tells, with the day a picture is kept until as what it is. */
const told = (answer: Answer) => {
  if (answer.status !== 201) return readable(answer.text);
  const attachment = attachmentOf(answer);
  const isAYear = attachment.retentionUntil === after(365, attachment.uploadedAt);
  return readable(
    JSON.stringify({ attachment: { ...attachment, retentionUntil: isAYear || attachment.retentionUntil } }),
  );
};
/** Both keep one picture, and the same of it. */
async function taken(bench: Bench, name: string, ask: AskOf, door: Door = "front", relayed = door === "back") {
  const { compare, pictures } = bench;
  const answers = await compare.same(name, 201, ask, { door, relayed, told });
  const kept = (side: Side) => {
    if (answers[side].status !== 201) return "nothing";
    const { storageKey } = attachmentOf(answers[side]);
    const made = pictures.made().find(({ key }) => key === storageKey);
    return `${made?.about}, by ${made?.by}`;
  };
  const [left, right] = sides.map(kept);
  // What the TypeScript API behind the native host keeps is its own.
  const own = relayed ? left : left!.replace("by typescript", "by native");
  compare.note(name, own === right ? null : `${left} is ${right}`);
  return answers;
}
/** Nothing is stored of a picture, and no file more is kept of one that is refused. */
async function keepsNothing(bench: Bench, name: string, run: () => Promise<void>) {
  const before = [bench.pictures.made().length, await stored(bench)].join();
  await run();
  const now = [bench.pictures.made().length, await stored(bench)].join();
  bench.compare.note(name, now === before ? null : `there were ${before} files and events, and are ${now}`);
}

export async function pictureCallers(bench: Bench) {
  await keepsNothing(bench, "every caller", () => everyCaller(bench, "return-intake.manage", [["POST", path, 400]]));
}

/** A picture that came to one host is named and shown at the other. */
export async function picturesTaken(bench: Bench) {
  const { compare, at } = bench;
  const before = await stored(bench);
  for (const door of ["front", "back"] as const)
    for (const [which, more] of [
      ["turned", { name: fileName }],
      ["edged", { type: " Image/PNG " }],
      ["grey", { name: "" }],
      ["large", {}],
      ["small", {}],
    ] as const) {
      const name = `a picture, ${which}, ${door}`;
      const parts = [facility(` ${facilities.fresh}\n`), picture(await draw(which, more)), ["more", "words"] as const];
      const { typescript, native } = await taken(bench, name, send(bench, parts), door);
      if (typescript.status !== 201 || native.status !== 201) continue;
      const own = { typescript: attachmentOf(typescript), native: attachmentOf(native) };
      const show = (side: Side) => at(pictureOf(own[side].attachmentId), staff);
      await compare.same(`${name}, before anything names it`, 404, show);
      const other = door === "front" ? "back" : "front";
      // No two parcels may be kept under one name.
      const named = (side: Side) => record(bench, null, { evidence: [own[side]], custodyIdentifier: name });
      await compare.same(`${name}, in a parcel`, 201, named, { door: other });
      await bench.sync();
      const shown = await compare.same(`${name}, shown`, 200, show);
      compare.note(name, shown.typescript.bytes.equals(shown.native.bytes) ? null : "has other bytes");
    }
  compare.note("what is stored of pictures", (await stored(bench)) === before + 10 ? null : "is more than the parcels");
  // The same file again is another picture.
  const twice = send(bench, [facility(), picture(await draw("small"))]);
  const [one, two] = [await taken(bench, "a file", twice), await taken(bench, "a file again", twice)];
  const isSame = attachmentOf(one.native).attachmentId === attachmentOf(two.native).attachmentId;
  compare.note("a file again", isSame ? "is the same picture" : null);
}

const fixtures = new URL(
  "../../../../bounded-contexts/platform-operations/features/support-requests/api/__fixtures__/evidence/",
  import.meta.url,
);
/** What is wrong first is told first, and nothing is kept. */
export async function pictureRefusals(bench: Bench) {
  const { compare, pictures } = bench;
  const small = await draw("small");
  const good = picture(small);
  const change = (more: Partial<File>) => [facility(), picture({ ...small, ...more })];
  const eicar = Buffer.from("eicar-standard-antivirus-test-file");
  const wide = await sharp({ create: { width: 5_001, height: 5_000, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const typed = (type: string) => ({ headers: { "content-type": type } });
  await keepsNothing(bench, "pictures that are refused", async () => {
    const [invalid, other, content] = ["validation_failed", "invalid-content-type", "invalid-content"];
    for (const [name, code, parts, of] of [
      ["without a facility", invalid, [good]],
      ["of a blank facility", invalid, [facility(" \u00a0"), good]],
      ["of a facility without a picture", invalid, [facility()]],
      ["that is words", invalid, [facility(), ["evidence", "words"]]],
      ["behind words", invalid, [facility(), ["evidence", "words"], good]],
      ["in another field", invalid, [facility(), ["attachments", small]]],
      ["that is no form", invalid, [], { body: Buffer.from("no form at all") }],
      ["in a form of another boundary", invalid, [facility(), good], typed("multipart/form-data; boundary=another")],
      ["in a form that says no boundary", invalid, [facility(), good], typed("multipart/form-data")],
      ["in JSON", invalid, [], { ...typed("application/json"), body: { facilityId: facilities.fresh } }],
      [
        "in a form without files",
        invalid,
        [],
        { ...typed("application/x-www-form-urlencoded"), body: "facilityId=a&evidence=b" },
      ],
      ...["image/gif", "image/jpg", "image/png; a=b", "", undefined].map(
        (type) => [`of type ${type}`, other, change({ type })] as const,
      ),
      ["of nothing", "too-large", change({ body: Buffer.alloc(0) })],
      ["of more than 10 MiB", "too-large", change({ body: Buffer.concat([small.body, Buffer.alloc(10 * mebibyte)]) })],
      ["of too many pixels", "too-large", change({ body: wide })],
      ["of another type than it says", content, change({ type: "image/jpeg" })],
      ["of words", content, change({ body: Buffer.from("no picture") })],
      ["of half a picture", content, change({ body: small.body.subarray(0, small.body.length / 2) })],
      ["that moves", content, change({ body: await readFile(new URL("animated.webp", fixtures)), type: "image/webp" })],
      ["a scan stops", "security-rejected", change({ body: Buffer.concat([small.body.subarray(0, 8), eicar]) })],
    ] as readonly (readonly [string, string, readonly Part[], Of?])[]) {
      const { native } = await compare.same(`a picture ${name}`, 400, send(bench, parts, of));
      const { error } = native.json<{ error?: Said }>();
      compare.note(`a picture ${name}`, error?.code === code ? null : `is refused as ${String(error?.code)}`);
    }
    pictures.before(async () => false);
    await compare.same("a picture the bucket refuses", 500, send(bench, [facility(), good]));
    pictures.before();
  });
}

/** What the native host leaves to the TypeScript API behind it. */
export async function picturesLeft(bench: Bench) {
  const good = [facility(), picture(await draw("small"))];
  const filler = (size: number): Part => ["more", { name: "more.bin", body: Buffer.alloc(size, 32) }];
  for (const [name, ask] of [
    ["in a form of more than 11 MiB", send(bench, [...good, filler(11 * mebibyte)])],
    ["with more than 1 MiB of words", send(bench, [...good, ["more", "x".repeat(mebibyte + 1)]])],
    ["in a form that does not say how long it is", send(bench, good, { isUnsaid: true })],
  ] as const)
    await taken(bench, `a picture ${name}`, ask, "front", true);
  for (const [name, settings] of [
    ["without a program", { NATIVE_LISTING_PICTURE_MAKER: "/nowhere/picture-maker" }],
    ["where no program is named", { NATIVE_LISTING_PICTURE_MAKER: "" }],
    ["where no bucket is named", { MARKETPLACE_LISTING_PHOTO_S3_BUCKET: "" }],
  ] as const) {
    await bench.restart(settings);
    await taken(bench, `a picture ${name}`, send(bench, good), "front", true);
  }
  await bench.restart();
  const logs = bench.hosts.logs();
  for (const secret of [...bench.fixture.secrets, fileName])
    bench.compare.note("the logs", logs.includes(secret) ? `hold ${secret.slice(0, 7)}` : null);
}

/** Every one that is answered with a picture is kept, and no other. */
export async function picturesAtOnce(bench: Bench) {
  const ask = send(bench, [facility(), picture(await draw("small"))]);
  const before = bench.pictures.made().length;
  const asks = Array.from({ length: 12 }, () => ask);
  const answers = await atOnce(bench, "many pictures", [201, 503], asks);
  const done = answers.filter(({ status }) => status === 201).length;
  const more = bench.pictures.made().length - before;
  bench.compare.note("many pictures", done > 0 && more === done ? null : `${done} answers and ${more} files`);
}
