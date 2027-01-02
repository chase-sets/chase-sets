import type { Bench } from "./bench";
import type { Ask, Door } from "./compare";
import { policy, rules } from "./marketplace-fixtures";
import { listed, seller, withdrawn } from "./marketplace-listing-changes";
import {
  begin,
  createBroken,
  createDecidedOn,
  createHeldUp,
  createStored,
  draft,
  idOf,
  makes,
  of,
  ofSlab,
  post,
  recorded,
  seen,
  stocked,
} from "./marketplace-listing-create";
import { begun, files, filesKept, keeping, madeBy, mebibyte, text } from "./marketplace-listing-photo-files";
import { all } from "./marketplace-reads";
import { align, attempt, doors, refused, says, storing } from "./marketplace-review-told";
import * as strikes from "./marketplace-strikes";
import { ownWords, words, type Row } from "./marketplace-words";
import { draw, form, multipart, type File, type Part } from "./picture-forms";
import { slowly } from "./slow-commits";

const [no, evidence, noField, noCurrency, noItem, noId, unnamed, taken] = [
  "listing_command_rejected",
  "listing_evidence_invalid",
  "listing_request_unknown_field",
  "listing_price_currency_invalid",
  "inventory_item_not_found",
  "listing_request_id_invalid",
  "invalid_attempt",
  "attempt_conflict",
] as const;
const relayed = { relayed: true } as const;

/** What a page sends: each field of a body as a part of its own, empty for one that is null, and then these. */
const send = (bench: Bench, body: Row, parts: readonly Part[] = [], headers: Readonly<Record<string, string>> = {}) => {
  const said = Object.entries(body).filter(([, value]) => value !== undefined);
  const fields = said.map(([name, value]): Part => [name, String(value ?? "")]);
  return post(bench, form(...fields, ...parts), { ...multipart, ...headers });
};
/** A field nobody reads, as it is a file, of this many bytes. */
const filler = (size: number): Part => ["inventorySnapshot", { name: "more.bin", body: Buffer.alloc(size, 32) }];

/** What comes as a form makes the same listing as what does not. This host has no program for photos. */
export async function formsSent(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const small = await draw("small");
  const empty = { ...small, body: Buffer.alloc(0) };
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const one = await stocked(bench, 99);
    const body = of(` ${one} `);
    const first = await makes(bench, by("a listing sent as a form"), send(bench, body), here);
    const same = draft({ id: idOf(first) });
    await makes(bench, by("the same, not as a form"), post(bench, body), there, 0, same);
    const wordy = send(bench, body, [["evidence", ""], ["evidence", empty], text("of none"), ["publicationScope", ""]]);
    await makes(bench, by("the same with what says nothing"), wordy, there, 0, same);
    const limits = { maxUnitsPerOrder: 1, maxUnitsPerDay: "2", maxUnitsPerCustomerAccount: "" };
    await makes(bench, by("all there is, with limits"), send(bench, of(one, { quantityCap: "", ...limits })), here);
    const euro = { publicationScope: "channel-only", priceAmount: " 012.5 ", priceCurrencyCode: "EUR" };
    await makes(bench, by("one for elsewhere"), send(bench, of(one, euro)), here);
    await makes(
      bench,
      by("one in a slab"),
      send(bench, of(await stocked(bench, 1, ofSlab()), { quantityCap: 1 })),
      here,
    );
    const listingIdOverride = `lst_form_${here}`;
    const own = draft({ id: listingIdOverride });
    await makes(bench, by("one at its own id"), send(bench, of(one, { listingIdOverride })), here, 2, own);
    await makes(bench, by("one that is there"), send(bench, of(one, { listingIdOverride })), there, 0, own);
    const { shown } = await recorded(bench);
    await makes(bench, by("one a page showed"), send(bench, seen(JSON.stringify(shown))), here);
    // Of a field that comes twice the first counts.
    await makes(bench, by("one with two prices"), send(bench, of(one), [["priceAmount", "ten"]]), here);
    const beside = send(bench, { ...of(one), idempotencyKey: "" }, [], { "idempotency-key": attempt() });
    await makes(bench, by("one named beside it"), beside, here);
  }
  await bench.sync();

  const one = await stocked(bench, 9);
  const without = (name: string) => of(one, { [name]: undefined });
  await storing(bench, "forms that are refused", 0, async () => {
    for (const [reason, asks] of [
      [
        noField,
        [
          send(bench, of(one), [["other", "1"]]),
          send(bench, of(one), [["other", small]]),
          send(bench, of(one, { purchaseLimits: "{}", priceCurrencyCode: "" })),
          send(bench, of(one, { publicationScope: "Native" })),
        ],
      ],
      [
        noCurrency,
        [
          send(bench, {}),
          send(bench, without("priceCurrencyCode")),
          send(bench, of(one, { priceCurrencyCode: "US" })),
          send(bench, without("priceCurrencyCode"), [["priceCurrencyCode", small]]),
        ],
      ],
      [
        no,
        [
          ...["", "ten", "0", "1.005"].map((priceAmount) => send(bench, of(one, { priceAmount }))),
          ...["0", "1.5", "ten"].map((quantityCap) => send(bench, of(one, { quantityCap }))),
          ...["0", "3"].map((maxUnitsPerOrder) => send(bench, of(one, { maxUnitsPerOrder }))),
          send(bench, without("priceAmount"), [["priceAmount", small]]),
        ],
      ],
      [unnamed, [send(bench, of(one, { idempotencyKey: "short" })), send(bench, without("idempotencyKey"))]],
      [
        noId,
        [
          send(bench, without("inventoryItemId")),
          send(bench, without("inventoryItemId"), [["inventoryItemId", small]]),
          send(bench, of(one, { listingIdOverride: "lst_a b" })),
        ],
      ],
      [noItem, [send(bench, of("inv_unknown")), send(bench, seen("{"))]],
    ] as const satisfies readonly (readonly [string, readonly Ask[]])[])
      for (const [n, ask] of asks.entries()) await refused(bench, `a form: ${reason} ${n}`, reason, ask);
    const good = form(...Object.entries(of(one)).map(([name, value]): Part => [name, String(value)]));
    const type = multipart["content-type"];
    for (const [name, body, kind] of [
      ["no form", Buffer.from("no form"), type],
      ["a form without its end", good.subarray(0, -20), type],
      ["a form that says no boundary", good, "multipart/form-data"],
      ["a form with another boundary", good, "multipart/form-data; boundary=another"],
    ] as const)
      await compare.same(name, 500, post(bench, body, { "content-type": kind }));
    // In capitals it is none.
    for (const kind of [type.toUpperCase(), "application/x-www-form-urlencoded"])
      await refused(bench, `a form as ${kind}`, "validation_failed", post(bench, good, { "content-type": kind }));
    const gif = send(bench, of(one), [["evidence", { ...small, type: "image/gif" }]]);
    await refused(bench, "a photo that is none", no, gif, relayed);
  });
  await align(bench);

  // What it cannot make, and what is too large to have no photo, is left to the TypeScript API.
  for (const [name, parts, headers] of [
    ["a listing with a photo", [["evidence", small]], {}],
    ["a form that could have one", [filler(mebibyte)], {}],
  ] as const satisfies readonly (readonly [string, readonly Part[], Row])[]) {
    const body = of(one);
    const ask = send(bench, body, parts, headers);
    const answers = await storing(bench, name, 2, () => compare.same(name, 201, ask, relayed));
    await makes(bench, `${name}, as a body`, post(bench, body), "front", 0, draft({ id: idOf(answers) }));
  }
  await bench.sync();
}

/** One listing made at a door with this many photos. Who sends it again adds none. */
const pictured = (bench: Bench, name: string, ask: Ask, door: Door = "front", photos = 1, right = draft()) =>
  keeping(bench, name, door === "front" ? photos * files : 0, () => makes(bench, name, ask, door, 2, right));

/** Listings that come with their photos at one host, and are asked for again at the other. */
export async function picturesListed(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const [small, large] = [await draw("small"), await draw("large")];
  const photo: Part = ["evidence", small];
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const one = await stocked(bench, 99);
    const body = of(one);
    const three: readonly Part[] = [
      ["evidence", await draw("turned", { name: ` ${ownWords}.jpg ` })],
      text(` ${words} `),
      ["evidence", "no file"],
      ["evidence", { ...large, body: Buffer.alloc(0) }],
      text("of the empty one"),
      ["evidence", await draw("edged", { name: " ", type: "IMAGE/PNG" })],
      ["evidence", await draw("grey")],
    ];
    const first = await pictured(bench, by("three photos"), send(bench, body, three), here, 3);
    const same = draft({ id: idOf(first) });
    // The name is of what is said beside the photos.
    for (const [name, ask] of [
      ["the same without photos", send(bench, body)],
      ["the same with another", send(bench, body, [photo])],
      ["the same, not as a form", post(bench, body)],
    ] as const)
      await keeping(bench, by(name), 0, () => makes(bench, by(name), ask, there, 0, same));
    await bench.sync();
    await compare.same(by("the page of it"), 200, bench.at(`${all}/${idOf(first)}`, seller));

    await pictured(bench, by("all there is"), send(bench, of(one, { quantityCap: "" }), [["evidence", large]]), here);
    const euro = { publicationScope: "channel-only", priceCurrencyCode: "EUR" };
    await pictured(bench, by("one for elsewhere"), send(bench, of(one, euro), [photo]), here);
    const slab = of(await stocked(bench, 1, ofSlab()), { quantityCap: 1 });
    await pictured(bench, by("both sides of a slab"), send(bench, slab, [photo, photo]), here, 2);
    const { shown } = await recorded(bench);
    await pictured(bench, by("one a page showed"), send(bench, seen(JSON.stringify(shown)), [photo]), here);

    // A listing that is there already has them added, each time they are sent.
    const listingIdOverride = `lst_pictured_${here}`;
    const own = send(bench, of(one, { listingIdOverride }), [photo]);
    await pictured(bench, by("one at its own id"), own, here, 1, draft({ id: listingIdOverride }));
    const more = send(bench, of(one, { listingIdOverride }), [photo, photo]);
    for (const [n, door] of [here, there].entries()) {
      const name = by(`more for the one at its own id ${n}`);
      const run = () => storing(bench, name, 1, () => compare.same(name, 201, more, { door }));
      const answers = await keeping(bench, name, door === "front" ? 2 * files : 0, run);
      says(bench, name, answers, draft({ id: listingIdOverride, version: n + 2 }));
      await align(bench);
    }
  }
  // What the policy asks of a listing is kept with it, and its photos do not change that.
  await begin(bench, policy(rules));
  for (const [n, priceAmount] of ["19.99", "20.00"].entries()) {
    const ask = send(bench, of(await stocked(bench, 9), { priceAmount }), [photo]);
    await pictured(bench, `one the policy asks for photos at ${priceAmount}`, ask, doors[n]![0]);
  }
  await begin(bench);
  await bench.sync();
}

/** Nothing is stored or kept for what cannot be, and what is wrong first is told first. */
export async function picturesRefused(bench: Bench) {
  const { compare, pictures } = bench;
  await begin(bench);
  const small = await draw("small");
  const one = await stocked(bench, 99);
  const gone = await listed(bench, [withdrawn]);
  const body = of(one);
  await pictured(bench, "a listing before those that are refused", send(bench, body, [["evidence", small]]));
  const photo = (more: Partial<File> = {}): Part => ["evidence", { ...small, ...more }];
  const none = photo({ body: Buffer.from("no picture") });
  const gif = photo({ type: "image/gif" });
  const run = async () => {
    for (const [name, reason, change, parts] of [
      ["a file of another kind", no, {}, [gif]],
      ["no picture", evidence, {}, [none]],
      ["a text that is not safe", "text_direction_override", {}, [none, text("\u202e")]],
      ["the third of three", evidence, {}, [photo(), photo(), none]],
      ["more than a listing has", no, {}, Array.from({ length: 25 }, () => photo())],
      ["a price of nothing", no, { priceAmount: "0" }, [photo()]],
      ["a price below the fee", "listing_price_below_fee", { priceAmount: "0.01" }, [none]],
      ["a limit over what there is", no, { maxUnitsPerOrder: 3 }, [photo()]],
      ["an item nobody has", noItem, { inventoryItemId: "inv_unknown" }, [none]],
      ["a field nobody knows", noField, { other: 1 }, [none]],
      ["one that is gone", no, { listingIdOverride: gone }, [photo()]],
    ] as const satisfies readonly (readonly [string, string, Row, readonly Part[]])[])
      await refused(bench, `${name} with photos`, reason, send(bench, of(one, change), parts));
    const other = send(bench, { ...body, priceAmount: "9.00" }, [none]);
    await refused(bench, "its name for another price, with photos", taken, other, { status: 409 });
    // The bucket takes some of a photo's files and not all.
    pictures.before(async (_, key) => !key.includes("/search-card-320w"));
    await compare.same("a listing the bucket refuses", 500, send(bench, of(one), [photo()]));
    pictures.before();
  };
  await storing(bench, "listings that are refused", 0, () => keeping(bench, "listings that are refused", 0, run));
  await align(bench);
  await bench.sync();
}

const withPhoto = async () => {
  const small = await draw("small");
  return (bench: Bench, body: Row) => send(bench, body, [["evidence", small]]);
};
export const picturesDecidedOn = async (bench: Bench) => createDecidedOn(bench, await withPhoto());
export const picturesBroken = async (bench: Bench) => createBroken(bench, await withPhoto());
/** The photos are made once, however often the listing is decided. */
export const picturesHeldUp = async (bench: Bench) => {
  const ask = await withPhoto();
  await keeping(bench, "photos behind another listing", 2 * files, () => createHeldUp(bench, ask));
};

/** A COMMIT without an answer in time. The listing may be there and name its photo, so the files of it stay. */
export async function picturesUnanswered(bench: Bench) {
  await begin(bench);
  const ask = (await withPhoto())(bench, of(await stocked(bench, 9)));
  const name = "a listing with a photo and without an answer";
  await slowly(bench, "marketplace", "marketplace.listing.created", async () => {
    await keeping(bench, name, files, () => bench.compare.same(name, 500, ask));
  });
  await align(bench);
  await keeping(bench, `${name}, again`, 0, () => makes(bench, `${name}, again`, ask, "front", 0));
  await bench.sync();
}

/** What the native host leaves to the TypeScript API behind it, before anything is stored. */
export async function picturesLeft(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const small = await draw("small");
  const one = await stocked(bench, 99);
  const plus = (...more: readonly Part[]) => send(bench, of(one), [["evidence", small], ...more]);
  const left = async (name: string, ask: Ask) => {
    const already = madeBy(bench, "typescript");
    const run = () => storing(bench, name, 2, () => compare.same(name, 201, ask, relayed));
    await keeping(bench, name, 0, run);
    const more = madeBy(bench, "typescript") - already;
    compare.note(name, more === 2 * files ? null : `the TypeScript API kept ${more} files`);
  };
  await left("a form of more than 64 MiB", plus(filler(64 * mebibyte)));
  await left("a form with more than 1 MiB of words", plus(text("Front"), text("x".repeat(mebibyte))));
  await left("a form that does not say how long it is", { ...plus(), isUnsaid: true });
  const leave = await begun(bench, plus(), 40 * mebibyte);
  await left("a form there is no room for", plus(filler(30 * mebibyte)));
  await pictured(bench, "a form there is room for", plus(filler(10 * mebibyte)));
  await leave();
  await pictured(bench, "a form there is room for again", plus(filler(30 * mebibyte)));

  for (const [name, settings] of [
    ["without a program", { NATIVE_LISTING_PICTURE_MAKER: "/nowhere/picture-maker" }],
    ["where no program is named", { NATIVE_LISTING_PICTURE_MAKER: "" }],
    ["where no bucket is named", { MARKETPLACE_LISTING_PHOTO_S3_BUCKET: "" }],
  ] as const) {
    await bench.restart(settings);
    await left(`a photo ${name}`, plus());
    await makes(bench, `a form without a photo ${name}`, send(bench, of(one)));
    if (name !== "without a program") continue;
    // The item is stored before its photos are made, so nobody else is asked then.
    const { shown } = await recorded(bench);
    const ask = send(bench, seen(JSON.stringify(shown)), [["evidence", small]]);
    await storing(bench, "a photo of an item that is new", 0, async () => {
      const told = await compare.alone("a photo of an item that is new", "native", ask, "front", 503);
      const isBusy = told.text.includes("listing_photos_busy") && told.headers["retry-after"] === "60";
      compare.note("a photo of an item that is new", isBusy ? null : `is told ${told.text}`);
    });
    await keeping(bench, "the photo at last", 0, () => makes(bench, "the photo at last", ask, "back"));
  }
  await bench.restart();
  await bench.sync();
}

/** Everything stored on both sides, and every file a listing names. */
export async function picturesStored(bench: Bench) {
  await createStored(bench);
  await filesKept(bench, 100);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function pictureRaces(bench: Bench) {
  await begin(bench);
  const small = await draw("small");
  for (let round = 0; round < 3; round += 1) {
    const ask = send(bench, of(await stocked(bench, 50)), [["evidence", small]]);
    const before = madeBy(bench, "native");
    await strikes.crowd(
      bench,
      "one listing with a photo many times",
      [201, 500, 503],
      strikes.times(() => ask),
      () => 2,
    );
    const more = madeBy(bench, "native") - before;
    bench.compare.note("the files of one listing", [0, files].includes(more) ? null : `are ${more}`);
  }
  await strikes.gaps(bench, 1);
  await bench.sync();
}
