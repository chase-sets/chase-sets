import { everyCaller, type Bench } from "./bench";
import { accounts } from "./callers";
import type { Ask } from "./compare";
import {
  appending,
  behind,
  done,
  elsewhere,
  listed,
  listingsStored,
  locking,
  onSale,
  refreshed,
  seller,
  withdrawn,
} from "./marketplace-listing-changes";
import type { Told } from "./marketplace-histories";
import { all } from "./marketplace-reads";
import { broken } from "./marketplace-review-states";
import { align, doors, refused, says, storing, whyNot } from "./marketplace-review-told";
import { listing, oldPhoto, photo, photoId, words, type Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";

const no = "listing_command_rejected";
const [first, second, gone] = [photoId(1), photoId(2), photoId(3)];
/** Two photos that are shown, one of them stored as they were once, and one that was removed. */
const evidence = [photo(1, 1), oldPhoto(1, 2), photo(1, 3, { status: "removed" })];
const shown = (bench: Bench, told: readonly Told[] = [], change: Row = {}) =>
  listed(bench, told, { evidence, ...change });

const reorder = ({ at }: Bench, one: string, body?: unknown): Ask =>
  at(`${all}/${one}/photos/reorder`, seller, { method: "POST", ...(body === undefined ? {} : { body }) });
const classify = ({ at }: Bench, one: string, which: string, body?: unknown): Ask =>
  at(`${all}/${one}/photos/${which}/classify`, seller, { method: "POST", ...(body === undefined ? {} : { body }) });
const remove = ({ at }: Bench, one: string, which: string): Ask =>
  at(`${all}/${one}/photos/${which}`, seller, { method: "DELETE" });
const view = ({ at }: Bench, one: string, body?: unknown): Ask =>
  at(`${all}/${one}/photos/views`, seller, { method: "POST", ...(body === undefined ? {} : { body }) });
const shows = (photo: unknown, slotId: unknown, viewKind: unknown = slotId) => ({ photoId: photo, slotId, viewKind });
const both = { views: [shows(first, "back"), shows(second, "front")] };
const order = (...orderedPhotoIds: unknown[]) => ({ orderedPhotoIds });
const said = { slotId: "back", viewKind: "back", altText: "The back", capturedAt: "2026-12-01T10:00:00.000Z" };

export async function photoCallers(bench: Bench) {
  // Whoever may ask is told that there is no such listing.
  const one = listing(999);
  await everyCaller(bench, "listings.manage", [
    ["POST", `${all}/${one}/photos/reorder`, 404],
    ["POST", `${all}/${one}/photos/${gone}/classify`, 404],
    ["POST", `${all}/${one}/photos/views`, 400],
    ["DELETE", `${all}/${one}/photos/${gone}`, 404],
  ]);
}

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function photoRefusals(bench: Bench) {
  const { compare } = bench;
  const one = await shown(bench, [onSale]);
  const ended = await shown(bench, [withdrawn]);
  const foreign = await shown(bench, [], { accountId: accounts.owner });
  const bare = await listed(bench);
  const every = (id: string, which: string = first, more: Row = {}) =>
    [
      ["an order", reorder(bench, id, { ...order(first, second), ...more })],
      ["a word", classify(bench, id, which, { ...said, ...more })],
      ["an end", remove(bench, id, which)],
    ] as const;
  await storing(bench, "what cannot be said", 0, async () => {
    for (const body of [undefined, "", "{", "[]", "7", '"text"', "null", '{"slotId":"back"'] as const) {
      await refused(bench, `an order of ${body}`, whyNot(body, no), reorder(bench, one, body));
      await refused(bench, `a word of ${body}`, whyNot(body, no), classify(bench, one, gone, body));
    }
    for (const id of ["lst%20x", "%F0%9F%90%89", "x".repeat(1_025), "%20", "lst%2Fx"])
      for (const [name, ask] of every(id, gone, { slotId: "B" }))
        await refused(bench, `${name} for ${id.slice(0, 20)}`, "listing_request_id_invalid", ask);
    for (const id of [foreign, listing(999), `${one}x`, one.toUpperCase()])
      for (const [name, ask] of every(id, gone))
        await refused(bench, `${name} for ${id}`, "listing_not_found", ask, { status: 404 });
    for (const [name, ask] of [...every(ended), ...every(bare)]) await refused(bench, `${name} for nothing`, no, ask);
    for (const which of [gone, photoId(9), `${first}x`, first.toUpperCase(), "%20", `%20${first}`])
      for (const [name, ask] of every(one, which).slice(1)) await refused(bench, `${name} for ${which}`, no, ask);
    for (const token of ["b", "Back", "2back", "-back", "ba ck", "back\nfront", "b\u00e4ck", "b".repeat(65)])
      for (const name of ["slotId", "viewKind"] as const) {
        const ask = classify(bench, one, first, { ...said, [name]: token, altText: "\u202e" });
        await refused(bench, `${name} ${JSON.stringify(token).slice(0, 12)}`, no, ask);
      }
    for (const [altText, code] of [
      ["a\u0007", "text_control_character"],
      ["a\0", "text_control_character"],
      ["\u202eback", "text_direction_override"],
      ["see http://example.com", "text_unsafe_link"],
      ["https://example.com and https://example.com/", "text_duplicate_link"],
    ] as const)
      await refused(bench, `a text with ${code}`, code, classify(bench, one, first, { ...said, altText }));
    for (const [n, body] of [
      order(),
      order(first),
      order(first, first),
      order(first, second, second),
      order(first, gone),
      order(first, second, gone),
      order(first, second, null),
      order(first, { second }),
      { orderedPhotoIds: `${first},${second}` },
      { orderedPhotoIds: [], ordered_photo_ids: [first, second] },
    ].entries())
      await refused(bench, `an order that is none, ${n}`, no, reorder(bench, one, body));
    await compare.same("an order that says nothing", 500, reorder(bench, one, order({ toString: 1, valueOf: 1 })));
    for (const capturedAt of [
      "a\0",
      "some day",
      "2026-12-01",
      "2026-12-01T10:00:00",
      "2026-12-01T10:00Z",
      "2026-02-30T10:00:00Z",
      said.capturedAt.replace("Z", "+00:00"),
    ])
      await refused(
        bench,
        `a time that is none, ${JSON.stringify(capturedAt)}`,
        no,
        classify(bench, one, first, { ...said, capturedAt }),
      );
    const neither = { ...said, altText: "a\u0007", capturedAt: "some day" };
    await refused(
      bench,
      "a text and a time that are none",
      "text_control_character",
      classify(bench, one, first, neither),
    );
  });
  await viewRefusals(bench, one, ended, foreign);
  await align(bench);
  await bench.sync();
}

/** What several photos show holds together, or nothing of it is stored. */
async function viewRefusals(bench: Bench, one: string, ended: string, foreign: string) {
  const { compare } = bench;
  const picture = photo(1, 1).assetSet;
  const twice = await shown(bench, [], {
    evidence: [
      photo(1, 1),
      photo(1, 2, { assetSet: picture }),
      photo(1, 3),
      photo(1, 4, { assetSet: picture, slotId: null }),
    ],
  });
  await storing(bench, "what several cannot show", 0, async () => {
    for (const body of [undefined, "", "{", "[]", "7", "null", '{"views":[{"photoId"'] as const)
      await refused(bench, `views of ${body}`, whyNot(body, no), view(bench, one, body));
    const some = { views: [shows(gone, "B")] };
    await refused(bench, "views for no address", "listing_request_id_invalid", view(bench, "lst%20x", {}));
    for (const id of [foreign, listing(999)])
      await refused(bench, `views for ${id}`, "listing_not_found", view(bench, id, some), { status: 404 });
    await refused(bench, "views for nothing", no, view(bench, ended, some));
    for (const [n, views] of [
      null,
      {},
      "views",
      [],
      [null],
      [7, shows(first, "back")],
      [[first, "back"]],
      [shows(first, " ")],
      [shows(7, "back")],
      [shows(first, ["back"])],
      [shows(first, "back"), shows(` ${first} `, "front")],
      [shows(first, "Back")],
      [shows(first, "back", "b")],
      [shows(first, "back"), shows(second, "fr ont")],
      Array.from({ length: 201 }, () => shows(gone, "back")),
    ].entries())
      await refused(bench, `views that are none, ${n}`, no, view(bench, one, { views }));
    for (const [name, id, views, which, code, status] of [
      ["a removed photo", one, [shows(gone, "B"), shows(first, "B")], gone, "gone", 409],
      ["a photo of no listing", one, [shows(first, "back"), shows(photoId(9), "front")], photoId(9), "gone", 409],
      [
        "one of very many",
        one,
        Array.from({ length: 200 }, (_, n) => shows(photoId(n + 1), `v-${n}`)),
        gone,
        "gone",
        409,
      ],
      ["a place for two", one, [shows(first, "back"), shows(second, "back")], second, "taken", 400],
      ["a picture for two", twice, [shows(first, "front"), shows(photoId(2), "back")], first, "same_picture", 400],
      ["a picture of another's", twice, [shows(first, "back")], first, "same_picture", 400],
    ] as const) {
      const { native } = await compare.same(name, status, view(bench, id, { views }));
      const { error } = native.json<{ error: Readonly<{ code: string; photoId: string }> }>();
      const isTold = error.code === `listing_photo_view_${code}` && error.photoId === which;
      compare.note(name, isTold ? null : `is told ${native.text}`);
    }
  });
}

/** What is said at one host, and read and said again at the other. */
export async function photosSaid(bench: Bench) {
  const { compare, at } = bench;
  for (const [here, there] of doors)
    for (const [name, told, change] of [
      ["on sale", [onSale], {}],
      ["a draft", [], {}],
      // What is made for a channel is read by a closed record, so its photos come in an event of their own.
      ["for a channel", [["photos-added", { evidence }]], { ...elsewhere, evidence: [] }],
    ] as const satisfies readonly (readonly [string, readonly Told[], Row])[]) {
      const one = await shown(bench, told, change);
      let version = told.length + 1;
      const made = async (what: string, status: string, ask: Ask, door = here) => {
        const title = `${what} of one ${name}, ${door}`;
        version += 1;
        says(
          bench,
          title,
          await storing(bench, title, 1, () => compare.same(title, 200, ask, { door })),
          done(one, version, status),
        );
      };
      const classified = "photo-classified";
      await made("what it shows", classified, classify(bench, one, first, said));
      // It has no name, so it is stored again.
      await made("what it shows, again", classified, classify(bench, one, first, said), there);
      const long = { slotId: ` ${"b".repeat(64)} `, viewKind: "b-", altText: ` ${words}\ufeff`, more: words };
      await made("what the other shows", classified, classify(bench, one, second, long), there);
      await made("a time alone", classified, classify(bench, one, second, { capturedAt: " 2026-12-01T10:00:00Z " }));
      await made("nothing", classified, classify(bench, one, first, { slotId: 7, viewKind: ["back"], altText: "" }));
      await made("an order", "photos-reordered", reorder(bench, one, order(` ${second} `, "", first)));
      const older = { orderedPhotoIds: null, ordered_photo_ids: [[first], second] };
      await made("another order", "photos-reordered", reorder(bench, one, older), there);
      const several = async (what: string, count: number, body: unknown, door = here) => {
        const title = `${what} of one ${name}, ${door}`;
        version += count;
        says(
          bench,
          title,
          await storing(bench, title, count, () => compare.same(title, 200, view(bench, one, body), { door })),
          done(one, version, "photos-classified"),
        );
      };
      await several("what both show", 2, both);
      await several("what both show, again", 0, both, there);
      const turned = { views: [shows(second, " back ", " "), { ...shows(first, "front"), altText: 7 }], more: words };
      await several("the other way round", 2, turned, there);
      await several("one and the same", 1, { views: [shows(second, "back", 7), shows(first, "front", "side-2")] });
      // The other keeps the place, and both show it then.
      await several("a place somebody has", 1, { views: [shows(second, "front")] }, there);
      await made("an end", "photo-removed", remove(bench, one, first));
      await refused(bench, `another end of one ${name}`, no, remove(bench, one, first), { door: there });
      await refused(bench, `an old order of one ${name}`, no, reorder(bench, one, order(first, second)));
      await made("an order of one", "photos-reordered", reorder(bench, one, order(second)));
      await bench.sync();
      for (const path of ["", "/evidence-coverage"])
        await compare.same(`the photos of one ${name}, ${here}${path}`, 200, at(`${all}/${one}${path}`, seller));
    }

  // A text that a photo says already is not judged again.
  const hidden = "\u202eback";
  const old = await shown(bench, [], { evidence: [photo(1, 1, { altText: hidden }), photo(1, 2)] });
  const same = classify(bench, old, first, { altText: ` ${hidden} ` });
  await storing(bench, "a text it says already", 1, () => compare.same("a text it says already", 200, same));
  const other = classify(bench, old, second, { altText: hidden });
  await refused(bench, "the same text of another", "text_direction_override", other);
  await bench.sync();
}

/** Events changed so that no command wrote them. */
export async function photosDamaged(bench: Bench) {
  const { compare } = bench;
  const one = await shown(bench, [onSale]);
  await compare.same("a word before the damage", 200, classify(bench, one, first, said));
  const kind = "marketplace.listing.photo-classified";
  await broken(bench, kind, "event_type = 'marketplace.listing.parked'", async () => {
    for (const [name, ask] of [
      ["an order", reorder(bench, one, order(first, second))],
      ["a word", classify(bench, one, first, said)],
      ["an end", remove(bench, one, first)],
      ["views", view(bench, one, both)],
    ] as const)
      await compare.same(`${name} after an event nobody writes`, 500, ask);
  });
  await compare.same("an order with nothing wrong", 200, reorder(bench, one, order(second, first)));
  await align(bench);
  await bench.sync();
}

/** Somebody else changes a listing, between the read of a change and its write. */
export async function photosHeldUp(bench: Bench) {
  const { compare } = bench;
  for (const [name, make] of [
    ["an order", (one: string) => reorder(bench, one, order(second, first))],
    ["a word", (one: string) => classify(bench, one, first, said)],
    ["an end", (one: string) => remove(bench, one, first)],
  ] as const) {
    const [one, other] = [await shown(bench, [onSale]), await shown(bench, [onSale])];
    await behind(bench, `${name} behind somebody else`, appending(bench, one, 2, refreshed), 409, 1, make(one));
    await storing(bench, `${name} sent once more`, 1, () =>
      compare.same(`${name} sent once more`, 200, make(one), { door: "back" }),
    );
    await behind(bench, `${name} that waits for a moment`, locking(other), 200, 1, make(other));
  }
  // What several show is decided again after somebody else was first.
  const late = await shown(bench, [onSale]);
  await behind(
    bench,
    "views behind somebody else",
    appending(bench, late, 2, refreshed),
    200,
    3,
    view(bench, late, both),
  );
  const last = { views: [shows(first, "back"), shows(second, "side")] };
  const removed: Told = ["photo-removed", { photoId: second }];
  await behind(bench, "views of one just removed", appending(bench, late, 5, removed), 409, 1, view(bench, late, last));
  await bench.sync();
}

/** The host dies while a change is stored, or when all of it is, and a caller leaves before the answer. */
export async function photosBroken(bench: Bench) {
  const { compare } = bench;
  const of = 200;
  for (const [step, make, isMadeAgain] of [
    ["photo-classified", (one: string) => classify(bench, one, first, said), true],
    ["photos-reordered", (one: string) => reorder(bench, one, order(second, first)), true],
    ["photo-removed", (one: string) => remove(bench, one, first), false],
  ] as const)
    for (const [n, death] of strikes.deaths(`marketplace.listing.${step}`).entries()) {
      const ask = make(await shown(bench, [onSale]));
      await strikes.dies(bench, death, ask, 500, of);
      const name = `${step} after a death at ${death[0]}`;
      const isMade = n === 0 || isMadeAgain;
      await storing(bench, name, isMade ? 1 : 0, () => compare.same(name, isMade ? 200 : 400, ask));
      await align(bench);
    }
  for (const [n, death] of strikes.deaths("marketplace.listing.photo-classified").entries()) {
    const ask = view(bench, await shown(bench, [onSale]), both);
    await strikes.dies(bench, death, ask, 500, of);
    const name = `views after a death at ${death[0]}`;
    await storing(bench, name, n === 0 ? 2 : 0, () => compare.same(name, 200, ask));
    await align(bench);
  }
  const [[, inserted]] = strikes.deaths("marketplace.listing.photo-removed");
  const left = remove(bench, await shown(bench, [onSale]), second);
  await strikes.leaves(bench, inserted, left, 1, of);
  await refused(bench, "the end of a caller who left", no, left, { door: "back" });
  await bench.sync();
}

/** Everything stored on both sides, and nothing private in what the native host tells others. */
export const photosStored = (bench: Bench) =>
  listingsStored(bench, null, `${all}/{id}/photos/{photoId}/classify`, false);

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function photoRaces(bench: Bench) {
  const crowd = (name: string, allowed: readonly number[], ask: Ask, count: (done: number) => number) =>
    strikes.crowd(
      bench,
      name,
      allowed,
      strikes.times(() => ask),
      count,
    );
  for (let round = 0; round < 3; round += 1) {
    const one = await shown(bench, [onSale]);
    await crowd("many words", [200, 409], classify(bench, one, first, said), (count) => count);
    await crowd("many orders", [200, 409], reorder(bench, one, order(second, first)), (count) => count);
    const other = await shown(bench, [onSale]);
    await crowd("many views", [200, 409], view(bench, other, both), () => 2);
    await crowd("many ends", [200, 400, 409], remove(bench, one, first), () => 1);
  }
  await strikes.gaps(bench, 1);
  await bench.sync();
}
