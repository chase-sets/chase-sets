// Changes that whoever has an account may make: what they are told about, their language and time zone, and the cards
// they keep on a list. The staging money smoke makes each of them as the account it registered itself.
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { readEnv } from "./lib/cli-options.mjs";
import { asking, assert, isStagingSmoke, productForSale, steps } from "./lib/staging-smoke.mjs";

const SETTING = "product-alerts";
const READS = 30;
const GUEST = "x-collections-anonymous-saved-list-id";

/**
 * Makes the changes, repeats some as somebody does who lost the answer, and reads what they left. It runs on staging
 * alone and only for an account that this run registered. One that fails keeps none of the others from being tried. With
 * "warn" the failures are told and the release goes on; with "true" they stop the release. What is told names no account,
 * list or card.
 *
 * A list can't be deleted yet, so the one it makes stays with the account, which nobody uses after the run.
 */
export async function runAccountChangeProbe(baseUrl, { env, fetchImpl, headers, registered }) {
  const mode = readEnv("SMOKE_ACCOUNT_CHANGES", env);
  if ((mode !== "true" && mode !== "warn") || !isStagingSmoke(baseUrl, env) || !registered) {
    return "skipped";
  }

  const { ask } = asking(baseUrl, { fetchImpl, headers });
  const retryMs = Number(readEnv("SMOKE_ACCOUNT_CHANGES_RETRY_MS", env) ?? 2_000);
  const { step, outcome } = steps();
  const notifications = await step(() => changeNotifications(ask));
  const preferences = await step(() => changePreferences(ask));
  const savedList = await step(() => changeSavedList(ask, retryMs));
  return outcome(mode, "Staging account changes", { notifications, preferences, savedList });
}

async function changeNotifications(ask) {
  const reads = async (label) => {
    const { items } = (await ask(label, "/api/notifications/preferences")) ?? {};
    const found = Array.isArray(items) ? items.find((item) => item?.key === SETTING) : undefined;
    assert(typeof found?.enabled === "boolean", `Expected ${label} to tell whether product alerts are on.`);
    return found.enabled;
  };
  const turn = async (label, enabled) => {
    await ask(label, `/api/notifications/preferences/${SETTING}`, { body: { enabled } });
    assert((await reads(`the setting after ${label}`)) === enabled, `Expected ${label} to be kept.`);
  };

  const before = await reads("the notification settings");
  await turn("changing a notification setting", !before);
  await turn("repeating that change", !before);
  await turn("putting the setting back", before);
  await ask("marking a notification there is not as read", "/api/notifications/center/smoke-missing/read", {
    body: {},
  });
  await ask("marking every notification as read", "/api/notifications/center/read-all", { body: {} });
  return { status: "ok" };
}

/** A language and a time zone that few people have, so the API's answer shows that it knows more than the usual ones. */
async function changePreferences(ask) {
  const path = "/api/identity/preferences";
  const { locale, timeZone } = (await ask("the language and time zone", path)) ?? {};
  assert(typeof locale === "string" && typeof timeZone === "string", "Expected the account to have both.");
  const change = async (label, key, body, kept, wasDone = false) => {
    const told = await ask(label, path, { method: "PUT", body, named: { "Idempotency-Key": key } });
    const is = told?.preferences;
    assert(is?.locale === kept.locale && is.timeZone === kept.timeZone, `Expected ${label} to be kept.`);
    assert(told.replayed === wasDone, `Expected ${label} to be ${wasDone ? "known" : "new"}.`);
  };
  const [first, back] = [randomUUID(), randomUUID()];
  const asked = { locale: "cy-gb", timeZone: "Pacific/Chatham" };
  const kept = { locale: "cy-GB", timeZone: "Pacific/Chatham" };
  await change("changing the language and time zone", first, asked, kept);
  await change("repeating that request", first, asked, kept, true);
  await change("putting the language and time zone back", back, { locale, timeZone }, { locale, timeZone });
  return { status: "ok" };
}

async function changeSavedList(ask, retryMs) {
  const product = await productForSale(ask);
  const listId = `svl_${ulid()}`;
  const onto = { kind: "existing", listId };
  const addition = (destination, trackedQuantity) => ({
    destination,
    addCommandId: `slc_${ulid()}`,
    lineId: `sll_${ulid()}`,
    product,
    trackedQuantity,
    sourceSurface: "search",
  });
  /** The list has one line of this many copies, whichever request is answered. */
  const holds = (label, told, copies) => {
    const { lineCount, trackedUnitCount } = told?.command?.savedList?.membership ?? {};
    assert(
      told?.listId === listId && lineCount === 1 && trackedUnitCount === copies,
      `Expected ${label} to leave one line with a quantity of ${copies}.`,
    );
  };
  const add = async (label, body, copies) =>
    holds(label, await ask(label, "/api/collections/account/list-additions", { body }), copies);

  const made = addition({ kind: "new", listId, createCommandId: `slc_${ulid()}`, title: "Staging smoke" }, 1);
  await add("making a list with a card", made, 1);
  await add("repeating that request", made, 1);
  await add("adding more of the card", addition(onto, 2), 3);

  const guest = `anon_${randomUUID()}`;
  const kept = await ask("keeping a card as a guest", "/api/collections/guest/saved-list-intents", {
    body: { sourcePath: "/search", sourceSurface: "search", product, productSummary: null },
    named: { [GUEST]: guest },
    isSignedIn: false,
    status: 201,
  });
  const intentId = kept?.intent?.intentId;
  assert(typeof intentId === "string" && intentId, "Expected the guest's card to have an id.");
  const claim = async (label, wasClaimed) => {
    const told = await ask(label, `/api/collections/account/saved-list-intents/${encodeURIComponent(intentId)}/claim`, {
      body: { destination: onto, trackedQuantity: 1, sourceSurface: "search" },
      named: { [GUEST]: guest },
    });
    assert(told?.alreadyClaimed === wasClaimed, `Expected ${label} to ${wasClaimed ? "find it taken" : "take it"}.`);
    holds(label, told, 4);
  };
  await claim("putting the guest's card on the list", false);
  await claim("repeating that claim", true);

  for (let attempt = 1; ; attempt += 1) {
    const { items } = (await ask("the recent lists", "/api/collections/account/lists/recent")) ?? {};
    const shown = Array.isArray(items) ? items.find((list) => list?.listId === listId) : undefined;
    if (shown?.lineCount === 1 && shown.trackedUnitCount === 4) {
      return { status: "ok", readsUntilShown: attempt };
    }
    assert(attempt < READS, `Expected the recent lists to show the list as it was left after ${READS} reads.`);
    await new Promise((resolve) => setTimeout(resolve, retryMs));
  }
}
