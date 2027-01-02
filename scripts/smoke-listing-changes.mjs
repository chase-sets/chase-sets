// What somebody does who sells a card: stock it, list it, change the price and the quantity, pause it, put it back on
// sale and withdraw it. The staging money smoke does so as the seller it registered itself.
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { readEnv } from "./lib/cli-options.mjs";
import { asking, assert, assertStatus, isStagingSmoke, productForSale } from "./lib/staging-smoke.mjs";

const LISTINGS = "/api/marketplace/account/listings";
const AVAILABILITY = "/api/marketplace/account/listing-availability";
const STOCK = "/api/inventory/items";
const READS = 30;
const CHANGES_MS = 300_000;
const ENDING_MS = 120_000;
const ENDING_TRIES = 5;
const UNITS = 2;
/** From 250.00 a listing needs a photo. The card is one that somebody sells for less, so this is never the lowest. */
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
 * checkouts also while it is on sale. Whatever fails, the listing is withdrawn and the stock emptied at the end.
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
  const failures = [];
  const step = async (run) => {
    try {
      return await run();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "unknown");
      return undefined;
    }
  };

  const reads = await step(() => sell(withLimit(CHANGES_MS), listing, pause));
  const ending = withLimit(ENDING_MS);
  await step(() => withdraw(ending, listing, pause));
  await step(() => emptyStock(ending, listing, pause));
  if (failures.length === 0) {
    return { status: "ok", ...reads };
  }
  const reason = failures.join(" ");
  if (mode === "true") {
    throw new Error(reason);
  }
  console.warn(`::warning title=Staging listing changes::${reason}`);
  return { status: "failed", reason };
}

/** Marketplace finds an attempt by any name, Inventory by a UUID. */
const attempt = () => ({ "Idempotency-Key": `smoke-${randomUUID()}` });
const stockAttempt = () => ({ "Inventory-Mutation-Attempt": randomUUID() });

/** Leaves the listing on sale, of a shop that is away. */
async function sell({ send, ask }, listing, pause) {
  const until = async (label, path, isShown) => {
    for (let read = 1; ; read += 1) {
      const answer = await send(label, path);
      if (answer.status !== 404) assertStatus(label, answer, 200);
      if (answer.status === 200 && isShown(answer.told)) return read;
      assert(read < READS, `Expected ${label} to show the change after ${READS} reads.`);
      await pause();
    }
  };

  const away = { reasonCategory: "operations" };
  await ask("setting the shop to away", `${AVAILABILITY}/disable`, { body: away, named: attempt() });
  await until("the shop that is away", AVAILABILITY, (told) => told?.status === "unavailable");

  const product = await productForSale(
    ask,
    (one) => !one.graded_card && one.price_currency_code === "USD" && Number(one.price_amount) < OTHERS_ASK_LESS_THAN,
  );
  const stocked = await ask("adding stock", `${STOCK}/listing-stock/ensure`, {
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
  await change("changing the quantity", "quantity-cap", { quantityCap: UNITS });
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
async function surely({ send }, pause, { label, path, isDone, ...how }) {
  for (let tries = 1; ; tries += 1) {
    const answer = await send(label, path, how).catch((error) => error);
    if (!(answer instanceof Error) && isDone(answer)) return;
    if (tries === ENDING_TRIES) {
      if (answer instanceof Error) throw answer;
      return assertStatus(label, answer, 200);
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
    isDone: ({ status, code }) => status === 200 || (!isMade && status === 404 && code === "listing_not_found"),
  });
}

async function emptyStock(asked, { itemId }, pause) {
  if (!itemId) return;
  await surely(asked, pause, {
    label: "emptying the stock",
    path: `${STOCK}/${itemId}/adjustments`,
    body: { quantityDelta: -UNITS, reasonCode: "correction", reason: "Staging smoke" },
    named: stockAttempt(),
    isDone: ({ status }) => status === 200,
  });
}
