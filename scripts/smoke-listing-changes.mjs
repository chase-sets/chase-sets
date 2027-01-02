// What somebody does who sells a card: stock it, list it, change the price and the quantity, pause it, put it back on
// sale and withdraw it. The staging money smoke does so as the seller it registered itself.
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { readEnv } from "./lib/cli-options.mjs";
import { asking, assert, assertStatus, isStagingSmoke, productForSale, steps } from "./lib/staging-smoke.mjs";
import { createReadAfterWriteReceiptFromCommitReceipt, decodeCommitReceipt } from "./platform-smoke-freshness.mjs";

const LISTINGS = "/api/marketplace/account/listings";
const AVAILABILITY = "/api/marketplace/account/listing-availability";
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
 * checkouts also while it is on sale. Only its own address shows it, as not for sale now. Whatever fails, the listing is
 * withdrawn and the stock emptied at the end.
 */
export async function runListingChangeProbe(baseUrl, { env, fetchImpl, headers, registered, mayList }) {
  const mode = readEnv("SMOKE_LISTING_CHANGES", env);
  if ((mode !== "true" && mode !== "warn") || !isStagingSmoke(baseUrl, env) || !registered) {
    return "skipped";
  }
  if (!mayList) {
    return { status: "skipped", reason: "The seller's own changes did not pass, so it may not list yet." };
  }

  const pause = () =>
    new Promise((resolve) => setTimeout(resolve, Number(readEnv("SMOKE_LISTING_CHANGES_RETRY_MS", env) ?? 2_000)));
  const withLimit = (ms) => asking(baseUrl, { fetchImpl, headers, signal: AbortSignal.timeout(ms) });
  const listing = { id: `lst_${ulid()}`, itemId: null, isAskedFor: false, isMade: false };
  const { step, outcome } = steps();

  const reads = await step(() => sell(withLimit(CHANGES_MS), registered.accountId, listing, pause));
  const ending = withLimit(ENDING_MS);
  await step(() => withdraw(ending, listing, pause));
  await step(() => emptyStock(ending, listing, pause));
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

/** Leaves the listing on sale, of a shop that is away. */
async function sell({ send, ask }, accountId, listing, pause) {
  const until = async (label, path, isShown, named = () => ({})) => {
    for (let read = 1; ; read += 1) {
      const answer = await send(label, path, { named: named() });
      if (answer.status !== 404 && answer.code !== "projection_freshness_timeout") assertStatus(label, answer, 200);
      if (answer.status === 200 && isShown(answer.told)) return read;
      assert(read < READS, `Expected ${label} to show the change after ${READS} reads.`);
      await pause();
    }
  };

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
    told.quantity_cap === expected.quantity;
  const reads = {};
  const shows = async (name, label, expected) => {
    reads[name] = await until(label, page, isNow(expected));
  };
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
  const changed = { price: LOWER_PRICE, quantity: UNITS };
  await shows("readsUntilChanged", "the changed listing", { ...changed, status: "active" });
  await change("pausing the listing", "pause");
  await shows("readsUntilPaused", "the paused listing", { ...changed, status: "paused" });
  await putOnSale("putting the listing back on sale", { send, page, pause });
  await shows("readsUntilBackOnSale", "the listing back on sale", { ...changed, status: "active" });
  return { readsUntilStocked, ...reads };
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
