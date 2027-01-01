import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import type { Answer, Ask, AskOf } from "./compare";
import { sides } from "./databases";
import { expected } from "./payments-reads";
import { draw, form, multipart, type File, type Part } from "./picture-forms";
import { caseId, caseWords } from "./platform-operations-case-fixtures";
import { align, stored } from "./platform-operations-feedback";
import { operator, paths } from "./platform-operations-reads";
import { known, order } from "./platform-operations-support-opening";
import {
  attempt,
  begun,
  closed,
  doors,
  signed,
  streamOf,
  tell,
  tries,
  type Door,
  type Line,
} from "./platform-operations-support-steps";

const context = "platform-operations";
const mebibyte = 1024 * 1024;
/** What a file of somebody is called, which no log may hold. */
export const fileName = "Maren Holloway's card.jpg";

const header = "x-support-attachment-operation-id";
let named = 0;
/** The name of an upload nobody made yet. */
export const upload = () => id("sao", (named += 1));
type Of = Readonly<{
  name?: string;
  caller?: CallerName;
  headers?: Readonly<Record<string, string>>;
  body?: unknown;
  isUnsaid?: boolean;
}>;
const sends = (
  { at }: Bench,
  path: string,
  parts: readonly Part[],
  { name = upload(), caller = "owner", headers, body = form(...parts), isUnsaid }: Of = {},
): Ask =>
  at(path, caller, {
    method: "POST",
    headers: { ...multipart, ...(name && { [header]: name }), ...headers },
    body,
    ...(isUnsaid && { isUnsaid }),
  });
const photosOf = (one: string) => `${paths.cases}/${one}/attachments`;
/** Adds photos to a case. */
export const add = (bench: Bench, one: string, parts: readonly Part[], of?: Of) =>
  sends(bench, photosOf(one), parts, of);
export const photo = (file: File): Part => ["attachments", file];
export const show = ({ at }: Bench, one: string, which: string, caller: CallerName = "owner") =>
  at(`${photosOf(one)}/${which}`, caller);

/** What somebody is about to open a case with. */
export type Wish = Readonly<{ key: string; orderId: string; flowType: string; lines?: readonly string[] }>;
const wishParts = ({ key, orderId, flowType, lines = [] }: Wish): readonly Part[] => [
  ["attemptId", key],
  ["orderId", orderId],
  ["flowType", flowType],
  ...lines.map((line) => ["affectedLineIds", line] as const),
];
const intake = (key: string) => `${paths.cases}/participant-attempts/${key}/attachments`;
/** Sends photos before their case is opened. */
export const take = (bench: Bench, wish: Wish, photos: readonly Part[], of?: Of) =>
  sends(bench, intake(wish.key), [...wishParts(wish), ...photos], of);

/** Runs what stores this many events on the native side. */
export async function storing<Result>(bench: Bench, name: string, events: number, run: () => Promise<Result>) {
  const before = await stored(bench);
  const result = await run();
  const more = (await stored(bench)) - before;
  bench.compare.note(name, more === events ? null : `stored ${more} events, not ${events}`);
  return result;
}
/** What an upload of this many photos stores, with who asked or what it is for. */
export const steps = (photos: number) => 2 + 3 * photos;
/** Both refuse it with this status and this code. */
export async function refused(
  { compare }: Bench,
  name: string,
  status: number,
  code: string,
  ask: AskOf,
  door: Door = "front",
  relayed = door === "back",
) {
  const { native } = await compare.same(name, status, ask, { door, relayed });
  const { error } = native.json<{ error?: Line }>();
  compare.note(name, error?.code === code ? null : `is refused as ${String(error?.code)}`);
}

export type Kept = Readonly<{ attachmentId: string; reference: string; contentType: string; byteSize: number }>;
export const keptBy = (answer: Answer) =>
  answer.status === 201 ? answer.json<{ attachments: readonly Kept[] }>().attachments : [];
export const keyOf = (one: string, { reference }: Kept) => {
  const [, , which, hash, ending] = reference.split(":");
  return `support-evidence/${one}/${which}/${hash}.${ending}`;
};
/** Evidence of a party that names photos of an upload, which the TypeScript API takes. */
export const proves = (bench: Bench, one: string, photos: readonly Kept[], name: string) => {
  const body = {
    evidenceType: "photo",
    summary: caseWords,
    attachments: photos.map(({ reference }) => reference),
    attachmentOperationId: name,
  };
  const hash = signed("submit-evidence", {
    submittedByRole: null,
    evidenceType: body.evidenceType,
    summary: body.summary,
    occurredAt: null,
    attachments: body.attachments,
    attachmentOperationId: name,
  });
  return tries(bench, one, { path: "evidence", caller: "owner", body, hash });
};
/** Each of them is shown to this caller as it was kept. */
export async function sees(bench: Bench, name: string, one: string, photos: readonly Kept[], caller: CallerName) {
  for (const [n, kept] of photos.entries()) {
    const title = `${name}, ${n}, for ${caller}`;
    const { typescript, native } = await bench.compare.same(title, 200, show(bench, one, kept.attachmentId, caller));
    bench.compare.note(title, typescript.bytes.equals(native.bytes) ? null : "has other bytes");
    expected(
      bench,
      title,
      native,
      () => [
        native.bytes.length,
        native.headers["content-type"],
        native.headers["cache-control"],
        native.headers["content-disposition"],
      ],
      [kept.byteSize, kept.contentType, "private, no-store", "inline"],
    );
  }
}
/** A case with one photo that its evidence names. */
export async function withPhoto(bench: Bench) {
  const [one, name] = [await begun(bench, {}), upload()];
  const { native } = await bench.compare.same("a photo", 201, add(bench, one, [photo(await draw("small"))], { name }));
  const photos = keptBy(native);
  await bench.compare.same("its evidence", 200, proves(bench, one, photos, name), { relayed: true });
  return [one, photos[0]!] as const;
}

/** Every caller, and what is recorded of who asked about a case that is there. */
export async function callers(bench: Bench) {
  const { compare, fixture } = bench;
  const [none, which] = [caseId(999_999), id("sea", 1)];
  await storing(bench, "every caller where there is no case", 0, () =>
    everyCaller(bench, "support.manage", [
      ["GET", `${photosOf(none)}/${which}`, 404, { needs: "support.view" }],
      ["POST", photosOf(none), 404],
      ["POST", intake(attempt()), 400],
    ]),
  );
  const one = await begun(bench, {});
  const small = photo(await draw("small"));
  for (const [caller, isTheirs, isRecorded] of [
    ["owner", true, true],
    ["stranger", true, true],
    ["viewer", true, true],
    ["recovery", false, true],
    [operator, false, true],
    ["checkout guest", false, false],
    ["nobody", false, false],
  ] as const) {
    const asks = [
      ["look at", "support.view", 404, show(bench, one, which, caller)],
      ["add", "support.manage", 201, add(bench, one, [small], { caller })],
    ] as const;
    for (const [what, needs, done, ask] of asks) {
      const no = refusal(fixture.callers[caller], needs) ?? (isTheirs ? null : 404);
      const events = no === null && done === 201 ? steps(1) : isRecorded ? 1 : 0;
      const name = `${caller} who would ${what} a photo`;
      await storing(bench, name, events, () => compare.same(name, no ?? done, ask));
    }
  }
  await storing(bench, "what is no case", 0, async () => {
    for (const odd of ["ord_1", "sup_", "sup_a%20", "sup_a.b", `sup_${"a".repeat(200)}`, "%F0%9F%90%89"])
      for (const caller of ["owner", "nobody"] as const) {
        await refused(bench, `a photo of ${odd} for ${caller}`, 404, "not_found", show(bench, odd, which, caller));
        await refused(bench, `photos for ${odd} of ${caller}`, 404, "not_found", add(bench, odd, [small], { caller }));
      }
  });
}

/** What makes staff see every case is given to their account, and only together with their own role. */
export async function grants(bench: Bench) {
  const { compare, databases } = bench;
  const [one, photos] = await withPhoto(bench);
  const small = photo(await draw("small"));
  const anyCase = "support.evidence.any-case";
  const right = {
    tenant_id: "tnt_identity",
    account_id: accounts.platform,
    capability_key: anyCase,
    assignment_id: id("acap", 1),
    version: 3,
    status: "granted",
  };
  const given = async (change?: Line) => {
    for (const side of sides) {
      const auth = databases.on(side, "auth");
      await auth.query("DELETE FROM auth_identity_account_capabilities");
      if (change) await insert(auth, "auth_identity_account_capabilities", { ...right, ...change });
    }
  };
  for (const [name, isLetIn, change] of [
    ["nothing", false, undefined],
    ["every case", true, {}],
    ["another thing", false, { capability_key: "support.evidence" }],
    ["every case once", false, { status: "revoked" }],
    ["every case by another kind of id", false, { assignment_id: "cap_1" }],
    ["every case in no version", false, { version: 0 }],
    ["every case as another tenant", false, { tenant_id: "tnt_other" }],
    ["every case, but another account", false, { account_id: accounts.stranger }],
  ] as const) {
    await given(change);
    const title = `staff who were given ${name}`;
    await storing(bench, title, 1, () =>
      compare.same(title, isLetIn ? 200 : 404, show(bench, one, photos.attachmentId, operator)),
    );
    await storing(bench, title, isLetIn ? steps(1) : 1, () =>
      compare.same(`${title} who add one`, isLetIn ? 201 : 404, add(bench, one, [small], { caller: operator })),
    );
  }
  // Somebody who is no staff sees no more by it, and it is recorded that they have it.
  for (const [account_id, caller, status] of [
    [accounts.owner, "owner", 200],
    [accounts.recovery, "recovery", 404],
  ] as const) {
    await given({ account_id });
    await compare.same(`${caller} who was given every case`, status, show(bench, one, photos.attachmentId, caller));
  }
  await given();
}

/** Photos that come at one host are known at the other, and are shown once evidence names them. */
export async function kept(bench: Bench) {
  const { compare } = bench;
  for (const [n, here] of doors.entries()) {
    const there = doors[1 - n]!;
    const of = (name: string) => `${name}, ${here}`;
    const [one, other, name] = [await begun(bench, {}), await begun(bench, {}), upload()];
    const parts: readonly Part[] = [
      photo(await draw("turned", { name: fileName })),
      ["attachments", "no file"],
      ["more", { ...(await draw("small")), name: fileName }],
      photo(await draw("edged", { name: "C:\\cards\\a.png" })),
      photo(await draw("grey")),
      photo(await draw("large", { name: " " })),
    ];
    const ask = add(bench, one, parts, { name });
    const { native } = await storing(bench, of("four photos"), steps(4), () =>
      compare.same(of("four photos"), 201, ask, { door: here }),
    );
    for (const door of [there, here])
      await storing(bench, of("four photos again"), 1, async () => {
        const again = await compare.same(of(`four photos again, ${door}`), 201, ask, { door });
        expected(bench, of("four photos again"), again.native, () => again.native.text, native.text);
      });
    const fewer = add(bench, one, parts.slice(0, 1), { name });
    const [failed, unavailable] = ["attachment_upload_failed", "operation-conflict"];
    await storing(bench, of("one of them under the same name"), 1, () =>
      refused(bench, of("one of them under the same name"), 503, failed, fewer, there),
    );
    const theirs = add(bench, one, parts, { name, caller: "stranger" });
    await storing(bench, of("the other party's under the same name"), 1, () =>
      refused(bench, of("the other party's under the same name"), 400, unavailable, theirs, there),
    );

    const photos = keptBy(native);
    await refused(
      bench,
      of("a photo nothing names"),
      404,
      "not_found",
      show(bench, one, photos[0]!.attachmentId),
      there,
    );
    const evidence = proves(bench, one, photos, name);
    await compare.same(of("evidence with them"), 200, evidence, { relayed: true });
    for (const caller of ["owner", "stranger", "viewer"] as const)
      await sees(bench, of("a photo"), one, photos, caller);
    await compare.same(of("a photo elsewhere"), 200, show(bench, one, photos[3]!.attachmentId), { door: there });
    for (const [what, target, which, caller] of [
      ["for somebody else", one, photos[0]!.attachmentId, "recovery"],
      ["for staff", one, photos[0]!.attachmentId, operator],
      ["of another case", other, photos[0]!.attachmentId, "owner"],
      ["with another name", one, photos[0]!.attachmentId.toUpperCase(), "owner"],
      ["with the name of its upload", one, name, "owner"],
      ["with all that it is named by", one, encodeURIComponent(photos[0]!.reference), "owner"],
      ["with a path", one, `..%2F${photos[0]!.attachmentId}`, "owner"],
    ] as const)
      await refused(bench, of(`a photo ${what}`), 404, "not_found", show(bench, target, which, caller));
    // What it has already is not sent anew.
    await storing(bench, of("the photos that evidence names"), 1, () =>
      compare.same(of("the photos that evidence names"), 201, ask, { door: there }),
    );
    const typed = add(bench, one, [photo(await draw("small", { type: "IMAGE/PNG" }))]);
    await storing(bench, of("a type in capitals"), steps(1), () =>
      compare.same(of("a type in capitals"), 201, typed, { door: here }),
    );

    const { rows } = await bench.databases
      .on("native", context)
      .query<{
        version: string;
      }>("SELECT max(stream_version)::text AS version FROM event_store_events WHERE stream_id = $1", [streamOf(one)]);
    await tell(bench, one, [closed()], Number(rows[0]!.version));
    await sees(bench, of("a photo of a case that is over"), one, photos.slice(0, 1), "stranger");
    const late = add(bench, one, [photo(await draw("small"))]);
    await compare.same(of("a photo for a case that is over"), 201, late, { door: here });
    await align(bench);
  }
  await bench.sync();
}

const fixtures = new URL(
  "../../../../bounded-contexts/platform-operations/features/support-requests/api/__fixtures__/evidence/",
  import.meta.url,
);
/** What is wrong with a form, whichever of the two routes it comes to. `isDrawn` is of what only a drawing tells. */
type Wrong = readonly [name: string, status: number, code: string, photos: readonly Part[], of?: Of];
async function wrongs(): Promise<Readonly<{ forms: readonly Wrong[]; photos: readonly Wrong[] }>> {
  const small = await draw("small");
  const good = photo(small);
  const wide = await sharp({ create: { width: 5_001, height: 5_000, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const typed = (type: string) => ({ headers: { "content-type": type } });
  const [noName, noForm] = ["invalid-operation-id", "invalid-multipart"];
  const forms: readonly Wrong[] = [
    ["without the name of its upload", 400, noName, [good], { name: "" }],
    ["named by another kind of id", 400, noName, [good], { name: id("sup", 1) }],
    ["named in small letters", 400, noName, [good], { name: upload().toLowerCase() }],
    ["with more in its name", 400, noName, [good], { name: `${upload()}/..` }],
    ["that does not say how long it is", 411, "content-length-required", [good], { isUnsaid: true }],
    [
      "that is too long",
      413,
      "intake-too-large",
      [good],
      { headers: { "content-length": String(50 * mebibyte + 64 * 1024 + 1) } },
    ],
    ["that is JSON", 400, noForm, [good], { ...typed("application/json"), body: {} }],
    ["that says no boundary", 400, noForm, [good], typed("multipart/form-data")],
    ["that says more after its boundary", 400, noForm, [good], typed(`${multipart["content-type"]}; charset=utf-8`)],
    ["with another boundary", 400, noForm, [good], typed("multipart/form-data; boundary=another")],
    ["of words", 400, noForm, [], { body: Buffer.from("no form at all") }],
    ["of six photos", 413, "too-many-files", Array.from({ length: 6 }, () => good)],
  ];
  const [other, bad] = ["invalid-content-type", "invalid-content"];
  const one = (name: string, code: string, change: Partial<File>, more: readonly Part[] = []): Wrong => [
    name,
    400,
    code,
    [...more, photo({ ...small, ...change })],
  ];
  const photos: readonly Wrong[] = [
    ["without a photo", 400, bad, [["attachments", "words"]]],
    ...["image/gif", "image/svg+xml", "image/jpg", "text/plain", "", undefined].map((type) =>
      one(`of type ${type}`, other, { type }),
    ),
    one("of another type than it says", bad, { type: "image/jpeg" }),
    one("of words", bad, { body: Buffer.from("no picture at all") }),
    one("of nothing", bad, { body: Buffer.alloc(0) }),
    one("of nothing without a name", bad, { body: Buffer.alloc(0), name: "" }),
    one("of one byte", bad, { body: Buffer.from([0x89]) }),
    one("of half a picture", bad, { body: small.body.subarray(0, small.body.length / 2) }),
    one("of more than 10 MiB", "too-large", { body: Buffer.concat([small.body, Buffer.alloc(10 * mebibyte)]) }),
    one("of too many pixels", bad, { body: wide }),
    one("that moves", bad, { body: await readFile(new URL("animated.webp", fixtures)), type: "image/webp" }),
    one("that moves, of another kind", bad, { body: await readFile(new URL("animated.png", fixtures)) }),
    one("whose second is none", bad, { body: Buffer.from("no picture") }, [good]),
    [
      "whose second and third are none",
      400,
      other,
      [good, photo({ ...small, type: "image/gif" }), photo({ ...small, body: Buffer.alloc(0) })],
    ],
  ];
  return { forms, photos };
}

/** Nothing is kept of photos that cannot be, and who sent them is recorded. */
export async function refusals(bench: Bench) {
  const { compare, pictures } = bench;
  const one = await begun(bench, {});
  const { forms, photos } = await wrongs();
  const before = pictures.made().length;
  for (const [name, status, code, parts, of] of [...forms, ...photos]) {
    const title = `photos ${name}`;
    const ask = add(bench, one, parts, of);
    await storing(bench, title, 1, () => refused(bench, title, status, code, ask));
  }
  // Nobody reads what somebody sends who may not.
  const none = add(bench, one, [], { caller: "recovery", name: "", body: Buffer.from("no form") });
  await storing(bench, "no photos of somebody else", 1, () =>
    refused(bench, "no photos of somebody else", 404, "not_found", none),
  );
  const slow = add(bench, one, [photo(await draw("small"))], { headers: { "content-length": "4096" }, body: "--" });
  await storing(bench, "photos that do not arrive", 1, () =>
    refused(bench, "photos that do not arrive", 408, "intake-deadline", slow),
  );
  // A form that holds no files is told apart by its type alone.
  const plain = { body: "attachments=one", headers: { "content-type": "application/x-www-form-urlencoded" } };
  for (const side of sides) await compare.alone("a form without files", side, add(bench, one, [], plain), "front", 400);
  compare.note("what the bucket keeps of them", pictures.made().length === before ? null : "is more than before");
  await align(bench);
}

/** Photos for a case to come are refused for its order and its kind too. */
export async function intakeRefusals(bench: Bench) {
  await known(bench);
  const { pictures } = bench;
  const small = photo(await draw("small"));
  const own = await order(bench);
  const wish = (): Wish => ({ key: attempt(), orderId: own, flowType: "product-damaged" });
  const { forms, photos } = await wrongs();
  const before = pictures.made().length;
  for (const [events, some] of [
    [0, forms],
    // What is bound is its name, so it can be for nothing else.
    [1, photos],
  ] as const)
    for (const [name, status, code, parts, of] of some) {
      const title = `first photos ${name}`;
      await storing(bench, title, events, () => refused(bench, title, status, code, take(bench, wish(), parts, of)));
    }
  const [noAttempt, noPhotos] = ["invalid-participant-attempt", "attachment_reference_unknown"];
  const [noText, notValid] = ["invalid-participant-text", "validation_failed"];
  await storing(bench, "photos of an order that are refused", 0, async () => {
    for (const [name, status, code, change, caller] of [
      ["without an order", 400, noText, { orderId: " " }],
      ["of what is no order", 400, "invalid-order-id", { orderId: "sup_1" }],
      ["of an odd order", 400, "invalid-order-id", { orderId: "ord_a.b" }],
      ["of an order nobody knows", 404, "not_found", { orderId: id("ord", 99_999) }],
      ["of an order of others", 404, "not_found", {}, "recovery"],
      ["without a kind", 400, noText, { flowType: "" }],
      ["of a kind nobody knows", 400, notValid, { flowType: "refund" }],
      ["of a kind of sellers", 400, noPhotos, { flowType: "seller-cannot-fulfill" }],
      ["about a line of another order", 400, notValid, { lines: ["line_a", "line_c"] }],
      ["about a line twice", 400, "invalid-participant-list", { lines: ["line_a", "line_a"] }],
      ["about a line without a name", 400, noText, { lines: [" "] }],
    ] as const satisfies readonly (readonly [string, number, string, Partial<Wish>, CallerName?])[])
      await refused(
        bench,
        `photos ${name}`,
        status,
        code,
        take(bench, { ...wish(), ...change }, [small], caller && { caller }),
      );
    const short = "a".repeat(21);
    for (const [name, key, said] of [
      ["of another attempt", attempt(), attempt()],
      ["of an attempt with a short name", short, short],
      ["of an attempt with a dot", `${short}..`, `${short}..`],
      ["of an attempt with a long name", "a".repeat(129), "a".repeat(129)],
    ] as const) {
      const body = form(...wishParts({ ...wish(), key: said }), small);
      await refused(bench, `photos ${name}`, 400, noAttempt, take(bench, { ...wish(), key }, [], { body }));
    }
    const body = form(small);
    await refused(bench, "photos that name no attempt", 400, noAttempt, take(bench, wish(), [], { body }));
  });
  const isSame = pictures.made().length === before;
  bench.compare.note("what the bucket keeps of them", isSame ? null : "is more than before");
}

/** A case is opened with photos that came before it, by either host. */
export async function beforeCase(bench: Bench) {
  const { compare } = bench;
  await known(bench);
  const noPhotos = "attachment_reference_unknown";
  for (const [n, here] of doors.entries()) {
    const there = doors[1 - n]!;
    const of = (name: string) => `${name}, ${here}`;
    const [orderId, name] = [await order(bench), upload()];
    const wish: Wish = {
      key: attempt(),
      orderId,
      flowType: "product-damaged",
      ...(n && { lines: ["line_b", "line_a"] }),
    };
    const parts = [photo(await draw("turned", { name: fileName })), photo(await draw("small"))];
    const ask = take(bench, wish, parts, { name });
    const { native } = await storing(bench, of("first photos"), steps(2), () =>
      compare.same(of("first photos"), 201, ask, { door: here }),
    );
    const photos = keptBy(native);
    await storing(bench, of("first photos again"), 0, async () => {
      for (const door of [there, here]) {
        const again = await compare.same(of(`first photos again, ${door}`), 201, ask, { door });
        expected(bench, of("first photos again"), again.native, () => again.native.text, native.text);
      }
      for (const [what, change] of [
        ["another order", { orderId: await order(bench) }],
        ["another kind of case", { flowType: "product-not-as-described" }],
        ["other lines", { lines: ["line_a"] }],
      ] as const)
        await refused(
          bench,
          of(`the same upload for ${what}`),
          400,
          noPhotos,
          take(bench, { ...wish, ...change }, parts, { name }),
          there,
        );
      const fewer = take(bench, wish, parts.slice(1), { name });
      await refused(bench, of("one of the first photos"), 503, "attachment_upload_failed", fewer, there);
    });
    const body = {
      orderId,
      flowType: wish.flowType,
      affectedLineIds: wish.lines ?? null,
      intakePhotoReferences: photos.map(({ reference }) => reference),
      attachmentOperationId: name,
    };
    const opening = bench.at(paths.cases, "owner", {
      method: "POST",
      body,
      headers: { "Idempotency-Key": wish.key, "X-Support-Request-Hash": signed("open-support-request", body) },
    });
    const opened = await compare.same(of("a case with its photos"), 201, opening, { relayed: true });
    if (opened.native.status !== 201) continue;
    const one = String(opened.native.json<Line>().id);
    await bench.sync();
    for (const caller of ["owner", "stranger"] as const)
      await sees(bench, of("a photo that came first"), one, photos, caller);
    await refused(bench, of("it for others"), 404, "not_found", show(bench, one, photos[0]!.attachmentId, "recovery"));
    await storing(bench, of("first photos once more"), 0, () =>
      compare.same(of("first photos once more"), 201, ask, { door: there }),
    );
  }
  await align(bench);
}
