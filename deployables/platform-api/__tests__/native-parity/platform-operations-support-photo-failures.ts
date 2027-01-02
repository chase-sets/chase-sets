import { atOnce, type Bench } from "./bench";
import { id } from "./callers";

import { draw, type Part } from "./picture-forms";
import { align, crowd, dies, gaps, leaves, stored } from "./platform-operations-feedback";
import { order } from "./platform-operations-support-opening";
import {
  add,
  fileName,
  keyOf,
  photo,
  refused,
  sees,
  show,
  steps,
  storing,
  take,
  upload,
  withPhoto,
  type Wish,
} from "./platform-operations-support-photos";
import { attempt, begun, doors, paired, tell } from "./platform-operations-support-steps";
import { asideKey, type Kept as InBucket } from "./pictures";
import { crowded, deaths, times } from "./writes";

const context = "platform-operations";
const [failed, unavailable] = ["attachment_upload_failed", "storage-unavailable"] as const;
/** Cases and orders of which the two sides store different things on purpose. */
const apart: string[] = [];

/** What is told of a photo that evidence names, whatever the bucket has of it. */
export async function shown(bench: Bench) {
  const { pictures } = bench;
  const [one, kept] = await withPhoto(bench);
  const key = keyOf(one, kept);
  const { native } = await bench.compare.same("a whole photo", 200, show(bench, one, kept.attachmentId));
  const whole: InBucket = { body: native.bytes, type: kept.contentType };
  const has = (change: Partial<InBucket>) => {
    for (const name of [key, asideKey(key)]) pictures.keep(name, { ...whole, ...change });
  };
  const altered = Buffer.from(native.bytes);
  altered[altered.length - 1]! ^= 1;
  for (const [name, status, code, change] of [
    ["altered", 404, "not_found", { body: altered }],
    ["cut short", 404, "not_found", { body: native.bytes.subarray(1) }],
    ["empty", 404, "not_found", { body: "" }],
    ["of another type", 404, "not_found", { type: "image/webp" }],
    ["larger than any", 404, "not_found", { body: Buffer.alloc(10 * 1024 * 1024 + 1) }],
    ["that is gone", 404, "not_found", { status: 404 }],
    ["nobody may read", 503, "evidence_unavailable", { status: 403 }],
    ["the bucket fails at", 503, "evidence_unavailable", { status: 500 }],
  ] as const satisfies readonly (readonly [string, number, string, Partial<InBucket>])[]) {
    has(change);
    await storing(bench, `a photo ${name}`, 1, () =>
      refused(bench, `a photo ${name}`, status, code, show(bench, one, kept.attachmentId)),
    );
  }
  has({ type: undefined });
  await bench.compare.same("a photo of no type", 200, show(bench, one, kept.attachmentId));
  has({});
  await sees(bench, "a photo that is whole again", one, [kept], "owner");

  // A case nobody can read says so only to those who could look.
  const strange = await begun(bench, {});
  await tell(bench, strange, [["parked"]], 1);
  const small = photo(await draw("small"));
  await storing(bench, "a case nobody can read", 0, async () => {
    for (const caller of ["owner", "recovery"] as const) {
      const which = show(bench, strange, id("sea", 1), caller);
      await refused(bench, `its photo for ${caller}`, 503, "evidence_unavailable", which);
      await refused(
        bench,
        `photos for it of ${caller}`,
        503,
        "evidence_unavailable",
        add(bench, strange, [small], { caller }),
      );
    }
    const viewer = add(bench, strange, [small], { caller: "viewer" });
    await refused(bench, "photos for it of a viewer", 403, "authorization_forbidden", viewer);
  });
}

/** Either route, for a case or an order of its own. */
const routes = [
  [
    "photos of a case",
    async (bench: Bench, photos: readonly Part[], name = upload()) => {
      const one = await begun(bench, {});
      return [one, add(bench, one, photos, { name })] as const;
    },
  ],
  [
    "first photos",
    async (bench: Bench, photos: readonly Part[], name = upload()) => {
      const wish: Wish = { key: attempt(), orderId: await order(bench), flowType: "product-damaged" };
      return [name, take(bench, wish, photos, { name })] as const;
    },
  ],
] as const;

/** The bucket refuses a photo, or does not say what became of it. */
export async function untaken(bench: Bench) {
  const { compare, pictures } = bench;
  const two = [photo(await draw("small")), photo(await draw("grey"))];
  for (const [what, make] of routes) {
    // Who asks is recorded each time, and what an upload is for once.
    const again = what === "first photos" ? 0 : 1;
    for (const [name, answer, events, later, more] of [
      ["the bucket refuses", false, 5, 503, again],
      // First photos are not put again while nobody knows what became of them.
      ["that do not get to the bucket", "never", 3, again ? 201 : 503, again ? 7 : 0],
      ["the bucket takes and says nothing of", "lost", 3, again ? 201 : 503, again ? 5 : 0],
    ] as const) {
      const [, ask] = await make(bench, two);
      pictures.before(async () => {
        if (answer === "never") throw new Error("it breaks off");
        return answer;
      });
      const title = `${what} ${name}`;
      await storing(bench, title, events, () => refused(bench, title, 503, unavailable, ask));
      pictures.before();
      await align(bench);
      await storing(bench, `${title}, again`, more, () =>
        compare.same(`${title}, again`, later, ask, { door: "back" }),
      );
      await storing(bench, `${title}, and again`, again, () => compare.same(`${title}, and again`, later, ask));
    }
    // The first is kept, and the second is not.
    const [, ask] = await make(bench, two);
    const seen = { typescript: new Set<string>(), native: new Set<string>() };
    pictures.before(async (side, key) => {
      seen[side].add(key);
      return seen[side].size < 2;
    });
    const title = `${what}, the second of which the bucket refuses`;
    await storing(bench, title, 8, () => refused(bench, title, 503, unavailable, ask));
    pictures.before();
    await align(bench);
  }
}

/** The case that an upload was for, which the attempt alone names before it is opened. */
async function caseOf({ databases }: Bench, one: string) {
  const { rows } = await databases.on("native", context).query<{
    found: string;
  }>("SELECT substring(stream_id FROM 'sup_[0-9A-Za-z]+') AS found FROM event_store_events WHERE strpos(stream_id, $1) > 0", [one]);
  return rows[0]!.found;
}

const accessed = "support.evidence-access-attempt-recorded";
const bound = "support.participant-intake.bound";
const step = (name: string) => `support.attachment-operation.${name}`;
const admitted = step("put-admitted");
/** The host dies at each step of an upload, and a caller leaves in the middle of one. */
export async function broken(bench: Bench) {
  const { compare } = bench;
  const small = [photo(await draw("small"))];
  const kinds = [step("staged"), admitted, step("put-settled"), step("stored")];
  for (const [[what, make], first] of [
    [routes[0], accessed],
    [routes[1], bound],
  ] as const)
    for (const kind of what === "first photos" ? [first, admitted] : [first, ...kinds])
      for (const death of deaths(kind)) {
        const [at, , isStored] = death;
        const [one, ask] = await make(bench, small);
        const name = `${what} after a death at ${at} of ${kind}`;
        await dies(bench, death, ask, 503, 201);
        if (!isStored) {
          // First photos whose put is not settled are not looked at again.
          for (const door of doors) await compare.same(`${name}, ${door}`, 201, ask, { door });
          continue;
        }
        // The other side did all of it.
        apart.push(await caseOf(bench, one));
        const isStuck = first === bound && kind === admitted;
        for (const door of doors) await compare.alone(`${name}, ${door}`, "native", ask, door, isStuck ? 503 : 201);
        await align(bench);
      }
  const [[, staging]] = deaths(step("staged"));
  const [, left] = await routes[0][1](bench, small);
  await leaves(bench, staging, left, steps(1), 201);
  for (const door of doors) await compare.same(`photos of one who left, ${door}`, 201, left, { door });
  await align(bench);
}

/** What the native host leaves to the TypeScript API behind it, before anything is stored. */
export async function left(bench: Bench) {
  const { compare } = bench;
  const [one, kept] = await withPhoto(bench);
  const small = photo(await draw("small"));
  const relayed = { relayed: true };
  const words: Part = ["more", "x".repeat(1024 * 1024 + 1)];
  for (const [what, make] of routes) {
    const [, ask] = await make(bench, [words, small]);
    await storing(bench, `${what} with more than 1 MiB of words`, steps(1), () =>
      compare.same(`${what} with more than 1 MiB of words`, 201, ask, relayed),
    );
  }
  for (const [name, isShown, settings] of [
    ["without a program", true, { NATIVE_LISTING_PICTURE_MAKER: "/nowhere/picture-maker" }],
    ["where no program is named", true, { NATIVE_LISTING_PICTURE_MAKER: "" }],
    ["where no bucket is named", false, { MARKETPLACE_LISTING_PHOTO_S3_BUCKET: "" }],
  ] as const) {
    await bench.restart(settings);
    for (const [what, make] of routes) {
      const [, ask] = await make(bench, [small]);
      await storing(bench, `${what} ${name}`, steps(1), () => compare.same(`${what} ${name}`, 201, ask, relayed));
    }
    const ask = show(bench, one, kept.attachmentId);
    await storing(bench, `a photo ${name}`, 1, () => compare.same(`a photo ${name}`, 200, ask, { relayed: !isShown }));
    const none = add(bench, one, [["attachments", { name: "a.png", type: "image/png", body: Buffer.from("none") }]]);
    await refused(bench, `no photo ${name}`, 400, "invalid-content", none, "front", true);
  }
  await bench.restart();
  await bench.sync();
}

/** Everything stored on both sides, every file that is kept, and nothing of it in what the native host tells. */
export async function everything(bench: Bench) {
  const { compare, databases, fixture, hosts, pictures } = bench;
  const isApart = apart.map((one) => `stream_id NOT LIKE '%${one}%'`).join(" AND ") || "true";
  await paired(bench);
  const rows = await compare.rows(
    "the events",
    (side) => databases.on(side, context),
    // The native host stores who asked once their photos have arrived. When they asked is part of what it stores.
    `SELECT (to_jsonb(event) - 'global_position' - CASE event_type WHEN 'support.evidence-access-attempt-recorded'
        THEN ARRAY['recorded_at', 'occurred_at'] ELSE '{}' END)::text AS row FROM event_store_events event
      WHERE ${isApart} ORDER BY global_position`,
  );
  compare.note("the events", rows > 200 ? null : `are ${rows}`);
  const files = pictures.made().filter(({ key }) => !apart.some((one) => key.includes(one)));
  const before = asideKey("");
  const isAside = (key: string) => key.startsWith(before);
  const [aside, own] = [files.filter(({ key }) => isAside(key)), files.filter(({ key }) => !isAside(key))].map((some) =>
    some.map(({ key, about }) => `${key.replace(before, "")} | ${about}`).sort(),
  );
  compare.note(
    "the files",
    own!.length > 40 && own!.length === aside!.length ? null : `${aside!.length} are ${own!.length}`,
  );
  for (const [n, file] of aside!.entries())
    compare.note(`file ${n}`, file === own![n] ? null : `${file} is ${own![n]}`);
  const logs = hosts.logs();
  compare.note("the logs", logs.includes("HTTP request completed.") ? null : "tell of no request");
  for (const secret of [...fixture.secrets, fileName, "Holloway"])
    compare.note("the logs", logs.includes(secret) ? `hold ${secret.slice(0, 7)}` : null);
}

/** Many at once, half of them at either host: an upload is kept once. */
export async function races(bench: Bench) {
  const { compare, pictures } = bench;
  const small = [photo(await draw("small"))];
  const puts = () => pictures.made().length;
  for (const [what, make] of routes) {
    const [, same] = await make(bench, small);
    const [before, events] = [puts(), await stored(bench)];
    const asked = what === "first photos" ? 1 : crowded;
    const name = `${what} many times`;
    const answers = await atOnce(
      bench,
      name,
      [201, 503],
      times(() => same),
    );
    const isDone = answers.some(({ status }) => status === 201);
    // Whoever comes before the first has put the photo puts it there too, under its name, which takes two events each.
    const more = (await stored(bench)) - events - asked - 4;
    compare.note(
      name,
      isDone && more >= 0 && more <= 2 * (crowded - 1) && more % 2 === 0
        ? null
        : `store ${more} events more than one alone`,
    );
    compare.note(name, puts() === before + 1 ? null : `keep ${puts() - before} files`);

    for (const door of doors) await compare.alone(`${what} once more`, "native", same, door, 201);
  }
  const one = await begun(bench, {});
  await crowd(
    bench,
    "many uploads",
    [201, 503],
    times(() => add(bench, one, small)),
    (done) => done * steps(1) + (crowded - done),
  );
  await gaps(bench);
}
