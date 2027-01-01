import { createHash } from "node:crypto";
import type { Bench } from "./bench";
import { id, type CallerName } from "./callers";
import { base, facilities, fresh, pictureKey } from "./fulfillment-returns";
import type { Kept } from "./pictures";
import { ago, day, hour } from "./times";

export type Said = Readonly<Record<string, unknown>>;

const endings = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as const;
const uploadedAt = ago(day);
/** So many days after a picture was kept. */
export const after = (days: number, since = uploadedAt) => new Date(Date.parse(since) + days * day).toISOString();

/** What a body says of a picture that was kept for a facility. */
function picture(name: string, contentType: keyof typeof endings = "image/jpeg", facility: string = facilities.fresh) {
  const body = `The picture ${name}`;
  const sha256 = createHash("sha256").update(body).digest("hex");
  const of = facility.trim().replaceAll(/[^a-zA-Z0-9_-]/gu, "_");
  const said = {
    attachmentId: `rie_${name}`,
    storageKey: `return-intake/${of}/rie_${name}/${sha256}.${endings[contentType]}`,
    contentType,
    byteSize: Buffer.byteLength(body),
    sha256,
    uploadedAt,
    retentionUntil: after(365),
    securityScanStatus: "clean",
  };
  return { said, kept: { body, type: contentType } };
}
const pictures = {
  front: picture("front"),
  back: picture("back", "image/png"),
  // Its bucket does not say what it is, so its name does.
  plain: picture("plain", "image/webp"),
  missing: picture("missing"),
  denied: picture("denied"),
  altered: picture("altered"),
  typed: picture("typed"),
  longer: picture("longer"),
  open: picture("open", "image/jpeg", facilities.open),
};
/** What a body says of each of them. */
export const evidence = Object.fromEntries<Said>(
  Object.entries(pictures).map(([name, { said }]) => [name, said]),
) as Record<keyof typeof pictures, Said>;
/** What is kept of those for which that is not what a body says. */
const kept: Readonly<Partial<Record<keyof typeof pictures, Kept | null>>> = {
  plain: { body: pictures.plain.kept.body },
  missing: null,
  denied: { body: "", status: 403 },
  altered: { body: "x".repeat(pictures.altered.kept.body.length), type: "image/jpeg" },
  typed: { ...pictures.typed.kept, type: "image/png" },
  longer: { body: `${pictures.longer.kept.body}.`, type: "image/jpeg" },
};
/** Pictures that are asked for, by the names their pages give them. */
export const large = "A large picture. ".repeat(150_000);
const shown: Readonly<Record<string, Kept>> = {
  ready: { body: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x0a, 0x41]), type: "image/jpeg" },
  large: { body: large, type: "image/png" },
  "other-type": { body: "<p>A page</p>", type: "text/html" },
  passed: { body: "passed", type: "image/jpeg" },
  undated: { body: "undated", type: "image/jpeg" },
  "some-day": { body: "some day" },
  denied: { body: "", status: 403 },
  "odd-type": { body: "odd", type: "text/html" },
  stray: { body: "stray", type: "image/webp" },
};

/** Puts them all in the bucket. */
export function keepPictures({ pictures: bucket }: Bench) {
  for (const [name, { said, kept: usual }] of Object.entries(pictures)) {
    const own = kept[name as keyof typeof pictures];
    if (own !== null) bucket.keep(said.storageKey, own ?? usual);
  }
  for (const [name, own] of Object.entries(shown)) bucket.keep(pictureKey(name), own);
}

/** What was found in a parcel, when all is as it should be. */
export const fine: Said = {
  type: "expected",
  quantity: 1,
  evidenceAttachmentIds: [],
  owner: " facility ",
  nextAction: "restock",
};
/** What is said of a parcel, whether somebody waited for it or not. */
const parcel: Said = {
  facilityId: facilities.fresh,
  stationId: " station-1\n",
  receivedAt: ago(hour),
  packageCondition: " Intact",
  sealCondition: "BROKEN",
  measuredWeightOunces: 4.5,
  evidence: [evidence.front],
  custodyIdentifier: "\u00a0custody-1 ",
};
const arrival: Said = { ...parcel, discrepancies: [fine], disposition: "completed", idempotencyKey: " take-1 " };
const found: Said = { ...parcel, notes: " Torn ", owner: "facility", nextAction: " ask " };

const post = ({ at }: Bench, path: string, whole: Said, change: Said | string, caller: CallerName = "platform admin") =>
  at(path, caller, { method: "POST", body: typeof change === "string" ? change : { ...whole, ...change } });
/** A return arrived. */
export const take = (bench: Bench, of: number | string, change: Said | string = {}) =>
  post(bench, `${base}/${typeof of === "number" ? id("rsh", of) : encodeURIComponent(of)}/complete`, arrival, change);
export const custodyOf = (n: number | string) => `custody of ${n}`;
let nameless = 0;
/** A parcel arrived that nobody could name. Each has a custody identifier of its own. */
export const record = (bench: Bench, n: number | null, change: Said | string = {}) =>
  post(
    bench,
    `${base}/unidentified`,
    {
      ...found,
      custodyIdentifier: `\u00a0${custodyOf(n ?? `nobody ${++nameless}`)} `,
      ...(n === null ? {} : { unidentifiedPackageId: id("urp", n) }),
    },
    change,
  );
/** One picture of a facility. */
export const pictureOf = (name: string, facilityId: string = facilities.fresh) =>
  `${base}/evidence/${encodeURIComponent(name)}?${new URLSearchParams({ facilityId })}`;
/** One of each, for a check of every caller. */
export const facilityWork = [
  ["GET", pictureOf("ready"), 200, { needs: "return-intake.view" }],
  ["GET", `${base}/evidence/ready`, 400, { needs: "return-intake.view" }],
  ["POST", `${base}/${id("rsh", fresh.asked)}/complete`, 404],
  ["POST", `${base}/${id("rsh", fresh.asked)}/complete`, 500, { body: "{" }],
  ["POST", `${base}/unidentified`, 400],
] as const;
