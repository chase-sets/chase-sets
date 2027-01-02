// What a seller's and a buyer's pages, and the evidence policy's in the admin, read from Marketplace and no other step of
// the staging money smoke asks for. Nothing is changed.
import { readEnv } from "./lib/cli-options.mjs";
import { asking, assert, assertStatus, isStagingSmoke, steps } from "./lib/staging-smoke.mjs";

const MARKETPLACE = "/api/marketplace";
const ACCOUNT = `${MARKETPLACE}/account`;
const EVIDENCE = `${MARKETPLACE}/listing-evidence-policy`;
const ALL_READS_MS = 120_000;
/** Names in the right form of things that do not exist. */
const NO = {
  listing: "lst_staging_smoke_missing",
  offer: "off_staging_smoke_missing",
  policy: "staging_smoke_missing",
  review: "rev_staging_smoke_missing",
  order: "ord_staging_smoke_missing",
  attempt: "staging-smoke-missing-attempt",
};

const isPage = (told) => Array.isArray(told?.items);
const query = (fields) => new URLSearchParams(fields).toString();

/** Each read: what it is called, its path, and what its answer has to be. A status other than 200 comes with a code. */
function readsOf(accountId, ownListing) {
  const own = `${MARKETPLACE}/accounts/${encodeURIComponent(accountId)}`;
  const fees = `${ACCOUNT}/listings/${encodeURIComponent(ownListing ?? NO.listing)}/fee-history`;
  const match = `${ACCOUNT}/offers/matches/${NO.offer}`;
  const change = { kind: "offer-policy.command", target: NO.policy, requestHash: "0".repeat(64) };
  const page = query({ limit: 100, offset: 0 });
  const missing = { status: 404, code: "not_found" };
  return [
    [
      "whether a place has a name",
      `${ACCOUNT}/supply-locations/exists?${query({ name: "Staging Smoke" })}`,
      { is: (told) => typeof told?.exists === "boolean" },
    ],
    ownListing
      ? ["a listing's fees", fees, { is: (told) => isPage(told) && told.items.length > 0 }]
      : ["a missing listing's fees", fees, { status: 404, code: "listing_not_found" }],
    [
      "what became of a batch nobody sent",
      `${ACCOUNT}/listings/batch/${NO.attempt}_pauseListing?${query({ family: "listing.pause", bulk: false })}`,
      { is: (told) => told?.phase === "ambiguous" && isPage(told) },
    ],
    [
      "unlisted stock to review",
      `${ACCOUNT}/unlisted-stock/items?${query({ view: "ready", limit: 50, offset: 0 })}`,
      { is: isPage },
    ],
    ["a missing offer", `${ACCOUNT}/offers/submitted/${NO.offer}`, missing],
    ["a missing offer to a seller", match, missing],
    [
      "the terms of a missing offer",
      `${match}/terms-preview?${query({ listingId: NO.listing })}`,
      { status: 400, code: "validation_failed" },
    ],
    ["offer policies", `${ACCOUNT}/offer-policies?${query({ offerId: NO.offer })}`, { is: isPage }],
    ["a missing offer policy", `${ACCOUNT}/offer-policies/${NO.policy}`, missing],
    [
      "what became of a change nobody sent",
      `${MARKETPLACE}/mutation-attempts/${NO.attempt}?${query(change)}`,
      { is: (told) => told?.ownerStatus === "not-observed" },
    ],
    ["written reviews", `${MARKETPLACE}/reviews/written?${page}`, { is: isPage }],
    ["received reviews", `${MARKETPLACE}/reviews/received?${page}`, { is: isPage }],
    ["a missing review", `${MARKETPLACE}/reviews/${NO.review}`, missing],
    ["whether a missing order can be reviewed", `${MARKETPLACE}/reviews/opportunities/orders/${NO.order}`, missing],
    [
      "an account's rating",
      `${own}/review-summary`,
      { is: (told) => told?.account_id === accountId, isSignedIn: false },
    ],
    ["an account's reviews", `${own}/reviews?${query({ limit: 10, offset: 0 })}`, { is: isPage, isSignedIn: false }],
  ];
}

const OPERATORS_READS = [
  ["the evidence policy", EVIDENCE, { is: (told) => Boolean(told?.current?.value) }],
  ["what an evidence rule can name", `${EVIDENCE}/selectors`, { is: (told) => Array.isArray(told?.catalogItems) }],
];

/**
 * It runs on staging alone and only as a seller that this run registered, after the listing smoke, so there may be a
 * listing. That seller has no offers, orders or reviews. What needs one is asked for a missing one, which shows that the
 * read is answered and not that it tells a stored one rightly. Every read is tried. With "warn" the failures are told and
 * the release goes on; with "true" they stop it. What is told names no account or listing.
 */
export async function runMarketplaceReadProbe(baseUrl, { env, fetchImpl, headers, registered, adminHeaders }) {
  const mode = readEnv("SMOKE_MARKETPLACE_READS", env);
  if ((mode !== "true" && mode !== "warn") || !isStagingSmoke(baseUrl, env) || !registered) {
    return "skipped";
  }
  const signal = AbortSignal.timeout(ALL_READS_MS);
  const { step, outcome } = steps();
  const all = async ({ send }, reads) => {
    for (const [label, path, { status = 200, code, is, isSignedIn }] of reads) {
      await step(async () => {
        const answer = await send(label, path, { isSignedIn });
        assertStatus(label, answer, status);
        assert(!code || answer.code === code, `Expected ${label} to be refused as ${code}, got ${answer.code}.`);
        assert(!is || is(answer.told), `Expected ${label} to be told in the usual form.`);
      });
    }
    return reads.length;
  };

  const asSeller = asking(baseUrl, { fetchImpl, headers, signal });
  const listings = await step(() =>
    asSeller.ask("the seller's listings", `${ACCOUNT}/listings?${query({ limit: 1 })}`),
  );
  const ofTheirs = await all(asSeller, readsOf(registered.accountId, listings?.items?.[0]?.listing_id));
  const ofOperators = await all(asking(baseUrl, { fetchImpl, headers: adminHeaders, signal }), OPERATORS_READS);
  return outcome(mode, "Staging Marketplace reads", { reads: ofTheirs + ofOperators });
}
