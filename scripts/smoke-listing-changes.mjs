// What somebody does who sells a card: plan to be away, be away and come back, stock the card, have a price proposed for
// it, list it, add a photo and take it away, change the price, the quantity and the limit for one Order, pause it, put it
// back on sale and withdraw it.
// The staging money smoke does so as the seller it registered itself.
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { readEnv } from "./lib/cli-options.mjs";
import { asking, assert, assertStatus, isStagingSmoke, productForSale, steps } from "./lib/staging-smoke.mjs";
import { createReadAfterWriteReceiptFromCommitReceipt, decodeCommitReceipt } from "./platform-smoke-freshness.mjs";

const LISTINGS = "/api/marketplace/account/listings";
const AVAILABILITY = "/api/marketplace/account/listing-availability";
const UNLISTED = "/api/marketplace/account/unlisted-stock";
const STOCK = "/api/inventory/items";
const READS = 30;
const CHANGES_MS = 300_000;
const ENDING_MS = 120_000;
const TRIES = 5;
const UNITS = 2;
/**
 * From 250.00 a listing needs a photo, and a card in one of these conditions always does. The card is one that somebody
 * sells for less, so this is never the lowest price.
 */
const NEED_A_PHOTO = ["chc_seed_condition_mint", "chc_seed_condition_pristine"];
const PRICE = "249.00";
const LOWER_PRICE = "248.00";
const OTHERS_ASK_LESS_THAN = 200;
const UNITS_PER_ORDER = 1;
const DAY_MS = 86_400_000;
/** Where staging's pictures are, that bucket's own address, and a PNG of one colour. */
const PICTURES = "https://assets.staging.chasesets.com";
const BUCKET = "https://chase-sets-staging-catalog-assets.nyc3.digitaloceanspaces.com";
const PHOTO =
  "iVBORw0KGgoAAAANSUhEUgAAAD8AAABYCAIAAADNzLhqAAAAYElEQVR42u3OAQkAAAgDsDcympGsagATCIMFWKrnr9jb29vb29vb" +
  "29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29sfC0ds0o8BSPg6AAAAAElFTkSu" +
  "QmCC";
const PLACE = {
  name: "Staging Smoke",
  line1: "1 Market Street",
  city: "San Francisco",
  state: "CA",
  postalCode: "94105",
  country: "US",
};

/**
 * It runs on staging alone, only for a seller that this run registered and only after that seller's email was confirmed,
 * since nobody may list before. With "warn" a failure is told and the release goes on; with "true" it stops the release.
 * What is told names no account, listing or card.
 *
 * The seller's shop is away before anything is stocked and stays so, which keeps the listing from search, alerts and
 * checkouts also while it is on sale. Only its own address shows it, as not for sale now. Nor may the shop open once the
 * listing is withdrawn: alerts go by what the shop is when they read a listing, also when they read it all again. Whatever
 * fails, the listing is withdrawn and the stock emptied at the end.
 */
export async function runListingChangeProbe(baseUrl, { env, fetchImpl, headers, adminHeaders, registered, mayList }) {
  const mode = readEnv("SMOKE_LISTING_CHANGES", env);
  if ((mode !== "true" && mode !== "warn") || !isStagingSmoke(baseUrl, env) || !registered) {
    return "skipped";
  }
  if (!mayList) {
    return { status: "skipped", reason: "The seller's own changes did not pass, so it may not list yet." };
  }

  const pause = () =>
    new Promise((resolve) => setTimeout(resolve, Number(readEnv("SMOKE_LISTING_CHANGES_RETRY_MS", env) ?? 2_000)));
  const withLimit = (ms, as = headers) => asking(baseUrl, { fetchImpl, headers: as, signal: AbortSignal.timeout(ms) });
  const listing = { id: `lst_${ulid()}`, itemId: null, isAskedFor: false, isMade: false };
  const { step, outcome } = steps();

  const changing = withLimit(CHANGES_MS);
  await step(() => beAway(changing, pause));
  const reads = await step(() => sell(changing, registered.accountId, listing, pause, step));
  const ending = withLimit(ENDING_MS);
  await step(() => withdraw(ending, listing, pause));
  await step(() => emptyStock(ending, listing, pause));
  await step(() => keepEvidence(withLimit(ENDING_MS, adminHeaders)));
  return outcome(mode, "Staging listing changes", reads);
}

/** Marketplace finds an attempt by any name, Inventory by a UUID. */
const attempt = () => ({ "Idempotency-Key": `smoke-${randomUUID()}` });
const stockAttempt = () => ({ "Inventory-Mutation-Attempt": randomUUID() });

/**
 * What makes a read wait for a change. An API ignores one that is older than 30 seconds or from the future, so each read
 * gets its own, a little older than now.
 */
const readAfter = (receipt) => createReadAfterWriteReceiptFromCommitReceipt(receipt, Date.now() - 5_000);

/** Reads a page until it shows the change, and tells how many reads that took. */
const reading =
  ({ send }, pause) =>
  async (label, path, isShown, named = () => ({})) => {
    for (let read = 1; ; read += 1) {
      const answer = await send(label, path, { named: named() });
      if (answer.status !== 404 && answer.code !== "projection_freshness_timeout") assertStatus(label, answer, 200);
      if (answer.status === 200 && isShown(answer.told)) return read;
      assert(read < READS, `Expected ${label} to show the change after ${READS} reads.`);
      await pause();
    }
  };

/**
 * Plans an absence that is far ahead and drops the plan, then sets the shop to away and opens it again. All of it before
 * there is any stock. Setting the shop to away drops a plan too, so none is left where a step fails.
 */
async function beAway(asked, pause) {
  const until = reading(asked, pause);
  const day = (days) => new Date(Date.now() + days * DAY_MS).toISOString();
  const window = { startsAt: day(30), endsAt: day(37), reasonCategory: "travel" };
  await asked.ask("planning to be away", `${AVAILABILITY}/away-window`, { body: window, named: attempt() });
  await until("the planned absence", AVAILABILITY, (told) => Boolean(told?.away_window_starts_at));
  await asked.ask("dropping that plan", `${AVAILABILITY}/away-window`, { method: "DELETE", named: attempt() });
  await until("the dropped plan", AVAILABILITY, (told) => told?.away_window_starts_at === null);
  await asked.ask("being away", `${AVAILABILITY}/disable`, { body: { reasonCategory: "travel" }, named: attempt() });
  await until("the absence", AVAILABILITY, (told) => told?.status === "unavailable");
  await asked.ask("opening the shop again", `${AVAILABILITY}/enable`, { body: {}, named: attempt() });
  await until("the shop that is open again", AVAILABILITY, (told) => told?.status === "available");
}

/** Has prices proposed for the stock and sets its own. Confirming would put the stock on sale under ids nobody knows here. */
async function reviewStock(asked, itemId, pause) {
  await asked.ask("asking for prices of the stock", UNLISTED, { body: {} });
  let review;
  await reading(asked, pause)("the prices of the stock", UNLISTED, (told) => {
    review = told?.review;
    return review?.status === "ready";
  });
  const prices = [{ inventoryItemId: itemId, priceAmount: PRICE }];
  const body = { revision: review.revision, prices };
  await asked.ask("setting a price for the stock", `${UNLISTED}/prices`, { body });
  const { items } = (await asked.ask("the stock that is ready to list", `${UNLISTED}/items`)) ?? {};
  const isPriced =
    items?.length === 1 && items[0].inventoryItemId === itemId && Number(items[0].priceAmount) === Number(PRICE);
  assert(isPriced, "Expected the stock to be ready to list at the price that was set.");
}

/** Leaves the listing with the shop away. */
async function sell(asked, accountId, listing, pause, step) {
  const { send, ask } = asked;
  const until = reading(asked, pause);

  // Alerts go by what Discovery knows of the seller, which another group writes. Discovery takes a new account for one
  // whose shop is open, whatever it read of the shop before, so the account has to be there first.
  const publicPage = `/api/marketplace/accounts/${encodeURIComponent(accountId)}`;
  await until("the seller's public page", publicPage, (told) => Boolean(told?.account_display_name));
  const away = { body: { reasonCategory: "operations" }, named: attempt() };
  const answer = await send("setting the shop to away", `${AVAILABILITY}/disable`, away);
  assertStatus("setting the shop to away", answer, 200);
  const isAway = answer.headers.get("Chase-Sets-Commit-Receipt");
  // A read waits for nothing, and says nothing of it, where the receipt names no source that Discovery reads.
  const isStored = decodeCommitReceipt(isAway).some(({ sourceContextName }) => sourceContextName === "marketplace");
  assert(isStored, "Expected setting the shop to away to say what it stored.");
  await until("the shop that is away", AVAILABILITY, (told) => told?.status === "unavailable");
  await until(
    "the public page of the shop that is away",
    publicPage,
    () => true,
    () => ({ "Chase-Sets-Read-After-Write": readAfter(isAway), "Chase-Sets-Read-Target-Context": "discovery" }),
  );

  const product = await productForSale(
    ask,
    (one) =>
      !one.graded_card &&
      one.price_currency_code === "USD" &&
      Number(one.price_amount) < OTHERS_ASK_LESS_THAN &&
      !one.selected_options.some(({ optionId }) => NEED_A_PHOTO.includes(optionId)),
  );
  const { told: stocked } = await surely({ send }, pause, {
    label: "adding stock",
    path: `${STOCK}/listing-stock/ensure`,
    body: {
      catalogItemId: product.catalogItemId,
      selectedOptions: product.selectedOptions,
      quantity: UNITS,
      shipFromCode: "US-CA",
      shipFromAddress: PLACE,
    },
    named: stockAttempt(),
    status: 201,
  });
  assert(typeof stocked?.inventoryItemId === "string" && stocked.inventoryItemId, "Expected the stock to have an id.");
  listing.itemId = stocked.inventoryItemId;
  const inStock = `/api/marketplace/account/listing-inventory?inventoryItemId=${encodeURIComponent(listing.itemId)}`;
  const readsUntilStocked = await until("the stock to list", inStock, (told) => told?.items?.length === 1);
  await step(() => reviewStock(asked, listing.itemId, pause));

  const made = {
    body: {
      inventoryItemId: listing.itemId,
      priceAmount: PRICE,
      priceCurrencyCode: "USD",
      quantityCap: 1,
      listingIdOverride: listing.id,
    },
    named: attempt(),
    status: 201,
  };
  const page = `${LISTINGS}/${listing.id}`;
  listing.isAskedFor = true;
  for (const label of ["listing the card", "repeating that request"]) {
    const told = await ask(label, LISTINGS, made);
    assert(told?.id === listing.id, `Expected ${label} to answer with the same listing.`);
    listing.isMade = true;
  }
  const isNow = (expected) => (told) =>
    told?.status === expected.status &&
    Number(told.price_amount) === Number(expected.price) &&
    told.quantity_cap === expected.quantity &&
    (told.max_units_per_order ?? null) === (expected.perOrder ?? null);
  const reads = {};
  const shows = async (name, label, expected) => {
    reads[name] = await until(label, page, isNow(expected));
  };
  await step(() => pictured(asked, listing.id, until));
  const change = (label, path, body = {}) => ask(label, `${page}/${path}`, { body, named: attempt() });

  await putOnSale("putting the listing on sale", { send, page, pause });
  await shows("readsUntilOnSale", "the listing on sale", { status: "active", price: PRICE, quantity: 1 });
  await change("changing the price", "price", { priceAmount: LOWER_PRICE, priceCurrencyCode: "USD" });
  // A unit that is added pays the fee of now, which the seller has to have been shown.
  const preview = { body: { listingId: listing.id, priceAmount: LOWER_PRICE } };
  const quote = await ask("the fee at the new price", `${LISTINGS}/preview`, preview);
  const feeQuoteFingerprint = quote?.fee_quote_fingerprint;
  assert(feeQuoteFingerprint, "Expected the fee at the new price to be quoted.");
  await change("changing the quantity", "quantity-cap", { quantityCap: UNITS, feeQuoteFingerprint });
  await change("limiting the units of an order", "purchase-limits", { maxUnitsPerOrder: UNITS_PER_ORDER });
  const changed = { price: LOWER_PRICE, quantity: UNITS, perOrder: UNITS_PER_ORDER };
  await shows("readsUntilChanged", "the changed listing", { ...changed, status: "active" });
  await change("pausing the listing", "pause");
  await shows("readsUntilPaused", "the paused listing", { ...changed, status: "paused" });
  await putOnSale("putting the listing back on sale", { send, page, pause });
  await shows("readsUntilBackOnSale", "the listing back on sale", { ...changed, status: "active" });

  // The same two changes as somebody makes them who has many listings.
  const together = async (label, path, body, expected) => {
    const told = await ask(label, `${LISTINGS}/${path}`, { body: { batchId: `smoke-${randomUUID()}`, ...body } });
    const isDone = told?.items?.length === 1 && told.items[0].outcome === expected;
    assert(isDone, `Expected ${label} to say that the one listing was changed.`);
  };
  const updates = [{ listingId: listing.id, priceAmount: PRICE, priceCurrencyCode: "USD" }];
  await together("changing several prices", "prices/bulk", { updates }, "applied");
  const several = { family: "listing.pause", listingIds: [listing.id] };
  await together("pausing several listings", "batch", several, "succeeded");
  await shows("readsUntilChangedTogether", "the listing changed with others", {
    ...changed,
    price: PRICE,
    status: "paused",
  });
  return { readsUntilStocked, ...reads };
}

/**
 * Adds a photo to the draft, loads what was stored of it as a buyer's browser does, and takes the photo away again. The
 * bucket itself has the pictures too, so what `keepEvidence` asks it for is asked at the right address.
 */
async function pictured({ send, ask }, listingId, until) {
  const page = `${LISTINGS}/${listingId}`;
  const form = formWithPhoto("listingPhotoAltText", "Staging smoke");
  // A photo has no attempts: one that is sent again would be a second photo.
  await ask("adding a photo", `${page}/photos`, { body: form });
  const photos = (told) => (told?.evidence ?? []).filter(({ status }) => status === "active");
  let photo;
  await until("the photo of the listing", page, (told) => {
    [photo] = photos(told);
    return Boolean(photo);
  });
  try {
    const stored = photo.assetSet?.variants ?? [];
    assert(stored.length > 0, "Expected the photo to have pictures.");
    for (const { publicUrl } of stored) {
      const address = URL.parse(publicUrl);
      assert(address?.origin === PICTURES, "Expected the photo's pictures to be where staging's pictures are.");
      for (const from of [PICTURES, BUCKET]) {
        const loading = from === BUCKET ? "a picture of the photo in the bucket" : "a picture of the photo";
        const picture = await send(loading, `${address.pathname}${address.search}`, { from, isSignedIn: false });
        assertStatus(loading, picture, 200);
        const isPicture = picture.headers.get("Content-Type")?.startsWith("image/");
        assert(isPicture, `Expected ${loading} to be a picture.`);
      }
    }
  } finally {
    await ask("taking the photo away", `${page}/photos/${encodeURIComponent(photo.photoId)}`, { method: "DELETE" });
  }
  await until("the listing without the photo", page, (told) => photos(told).length === 0);
}

/** Stores a picture as a facility does of a returned parcel, and asks for it where a photo of a listing would be shown. */
async function keepEvidence({ send, ask }) {
  const label = "storing a picture of a returned parcel";
  const body = formWithPhoto("facilityId", "staging-smoke");
  const told = await ask(label, "/api/marketplace/operations/return-intake/evidence", { body, status: 201 });
  const key = told?.attachment?.storageKey;
  assert(/^return-intake\/[\w./-]+$/.test(key), `Expected ${label} to say where it is kept.`);
  const loading = "that picture without signing in";
  for (const from of [PICTURES, BUCKET])
    assertStatus(loading, await send(loading, `/${key}`, { from, isSignedIn: false }), 403);
}

function formWithPhoto(name, value) {
  const form = new FormData();
  form.set("evidence", new Blob([Buffer.from(PHOTO, "base64")], { type: "image/png" }), "smoke.png");
  form.set(name, value);
  return form;
}

/** Nothing is stored while the card's details are still on their way to Marketplace, so it is asked again. */
async function putOnSale(label, { send, page, pause }) {
  for (let tries = 1; ; tries += 1) {
    const answer = await send(label, `${page}/publish`, { body: {}, named: attempt() });
    if (answer.code !== "listing_item_details_loading" || tries === READS) {
      return assertStatus(label, answer, 200);
    }
    await pause();
  }
}

/** Each try has the same name, so a change whose answer was lost is found and not made twice. */
async function surely({ send }, pause, { label, path, status = 200, isDone = () => false, ...how }) {
  for (let tries = 1; ; tries += 1) {
    const answer = await send(label, path, how).catch((error) => error);
    const isLost = answer instanceof Error;
    if (!isLost && (answer.status === status || isDone(answer))) return answer;
    const mayPass = isLost || answer.status >= 500 || [408, 409, 429].includes(answer.status);
    if (!mayPass || tries === TRIES) {
      if (isLost) throw answer;
      assertStatus(label, answer, status);
    }
    await pause();
  }
}

/** Where nobody knows whether the card was listed there may be no listing. */
async function withdraw(asked, { id, isAskedFor, isMade }, pause) {
  if (!isAskedFor) return;
  await surely(asked, pause, {
    label: "withdrawing the listing",
    path: `${LISTINGS}/${id}/withdraw`,
    body: {},
    named: attempt(),
    isDone: ({ status, code }) => !isMade && status === 404 && code === "listing_not_found",
  });
}

async function emptyStock(asked, { itemId }, pause) {
  if (!itemId) return;
  await surely(asked, pause, {
    label: "emptying the stock",
    path: `${STOCK}/${itemId}/adjustments`,
    body: { quantityDelta: -UNITS, reasonCode: "correction", reason: "Staging smoke" },
    named: stockAttempt(),
  });
}
