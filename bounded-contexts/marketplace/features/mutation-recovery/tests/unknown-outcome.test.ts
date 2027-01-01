import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION, type AppendToStreamInput } from "@chase-sets/event-core/storage";
import { isPgCommitOutcomeUnknown } from "@chase-sets/event-core-postgres";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import type { MarketplaceApiEnv } from "../../../api";
import { lostCommitAnswer, storeThatLosesAnswers } from "../../listings/tests/lost-commit-test-support";
import {
  activatePolicy,
  balance,
  fixture as paymentFixture,
  identity,
  nextPublication,
  path as paymentPath,
  post,
} from "../../offer-payment-authorization/tests/fixtures";
import { fixture as policyFixture, context, terms } from "../../offer-policy/tests/fixtures";
import { createManagedOfferWork } from "../../offers/integrations/managed-work";
import { createAccountSubmittedOfferRoutes } from "../../offers/api/route";
import { managedFixture } from "../../offers/tests/managed-fixture";
import { createMarketplaceReportRuntime } from "../../reports/api/runtime";
import { createReviewRuntime } from "../../reviews/api/runtime";

const attemptId = "unknown_outcome_attempt_0001";
const as = (accountId: string) => ({ ...context, audit: { ...context.audit, forAccountId: accountId as never } });

/** Loses the answer to the next append of several streams. `arrive` stores what was sent. */
function loseNext(store: EventStore) {
  const write = store.appendToStreams!.bind(store);
  let sent: readonly AppendToStreamInput[] | null = null;
  vi.spyOn(store, "appendToStreams").mockImplementationOnce(async (inputs) => {
    sent = inputs;
    throw await lostCommitAnswer();
  });
  return {
    arrive: async () => {
      if (sent) await write(sent);
      sent = null;
    },
  };
}

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("a change nobody knows the result of", () => {
  it("is a fault for a buyer who pauses an Offer, and is done once when it is sent again", async () => {
    const { eventStore, loseNextAnswer, arrive } = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
    const { offers } = await managedFixture(eventStore);
    const app = new Hono<MarketplaceApiEnv>();
    app.onError(errorHandler);
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_test",
        tenantId: "tnt_test",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_test",
        roleKey: "owner",
        permissions: ["offers.view", "offers.manage"],
      });
      c.set("context", context);
      await next();
    });
    app.route("/account", createAccountSubmittedOfferRoutes(offers));
    const send = async (path: string, body: unknown, method = "POST") => {
      const answer = await app.request(`/account/offers/submitted${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: answer.status, body: await answer.json() };
    };
    const fault = { status: 500, body: { error: { code: "internal_error" } } };
    const price = { attemptId, priceAmount: "9.00", priceCurrencyCode: "USD" };

    loseNextAnswer("under way");
    expect(await send("/off_one/price", price, "PATCH")).toMatchObject(fault);
    await arrive();
    expect(await send("/off_one/price", price, "PATCH")).toMatchObject({ status: 200 });

    loseNextAnswer("under way");
    expect(await send("/off_one/pause", {})).toMatchObject(fault);
    await arrive();
    expect(await send("/off_one/pause", {})).toMatchObject({ status: 200, body: { outcome: "unchanged" } });

    loseNextAnswer("under way");
    expect(await send("/bulk", { action: "resume", offerIds: ["off_one"] })).toMatchObject(fault);
    await arrive();
    expect(await send("/bulk", { action: "resume", offerIds: ["off_one"] })).toMatchObject({
      status: 200,
      body: { items: [{ outcome: "unchanged" }] },
    });
    const kinds = (await eventStore.readStream({ streamId: "marketplace.offer-off_one" })).map((e) => e.eventType);
    for (const kind of ["price-updated", "paused", "resumed"])
      expect(kinds.filter((name) => name === `marketplace.offer.${kind}`)).toHaveLength(1);
  });

  it("keeps the place of an Offer that may be accepted, and answers the same attempt from its record", async () => {
    const port = { admit: vi.fn(async () => ({ status: "admitted" as const })), cancel: vi.fn(async () => undefined) };
    const { offers, acceptance, store } = await managedFixture(createInMemoryEventStore().eventStore, undefined, {
      kind: "available",
      port,
    });
    const params = await acceptance();
    const { arrive } = loseNext(store);
    await expect(offers.acceptOffer(params, as(params.sellerAccountId))).rejects.toSatisfy(isPgCommitOutcomeUnknown);
    expect(port.cancel).not.toHaveBeenCalled();
    await arrive();
    await expect(offers.acceptOffer(params, as(params.sellerAccountId))).resolves.toMatchObject({
      offerId: params.offerId,
    });
    expect(port.admit).toHaveBeenCalledTimes(1);
  });

  it("stays unknown for the jobs that follow a policy's prices", async () => {
    const { offers, store, setTarget } = await managedFixture(createInMemoryEventStore().eventStore);
    setTarget({ status: "target", unitItemAmount: "9.00", evidence: { estimateVersion: "2" } });
    loseNext(store);
    await expect(offers.applyManagedOffer("off_one" as never, "operation_one", context)).rejects.toSatisfy(
      isPgCommitOutcomeUnknown,
    );
    const lossy = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
    const work = createManagedOfferWork({ eventStore: lossy.eventStore, db: {} as never, offers });
    const product = { catalogItemId: "cat_one", productId: "cat_one::" };
    lossy.loseNextAnswer("under way");
    await expect(work.enqueue(product, "evt_one", context)).rejects.toSatisfy(isPgCommitOutcomeUnknown);
    await lossy.arrive();
    await expect(work.enqueue(product, "evt_one", context)).resolves.toEqual(expect.any(String));
  });

  it("does not ask a buyer for a fresh preview of an Offer policy", async () => {
    const { runtime, store } = await policyFixture();
    const command = {
      attemptId,
      type: "PreviewBuyerOfferPolicy",
      expectedVersion: 1,
      operationId: "preview",
      terms,
    } as const;
    const { arrive } = loseNext(store);
    await expect(runtime.execute("bop_one", command, context)).rejects.toSatisfy(isPgCommitOutcomeUnknown);
    await arrive();
    await expect(runtime.execute("bop_one", command, context)).resolves.toMatchObject({ version: 2 });
  });

  it("does not ask a buyer for a fresh preview of an Offer payment, nor calls a consent activation overtaken", async () => {
    const f = paymentFixture();
    f.app.onError(errorHandler);
    await f.activate();
    const command = post({ ...identity(0), type: "preview", source: balance });
    const { arrive } = loseNext(f.store);
    expect((await f.app.request(`${paymentPath}/commands`, command)).status).toBe(500);
    await arrive();
    expect((await f.app.request(`${paymentPath}/commands`, command)).status).toBe(200);

    await activatePolicy(f.app, f.policies, nextPublication, context, false);
    const { streamId } = (await f.store.readAll()).at(-1)!;
    loseNext(f.store);
    const answer = await f.app.request(
      "/policies/offer-payment-consent/activate",
      post({
        documentId: streamId.slice(streamId.lastIndexOf("-") + 1),
        version: nextPublication.version,
        contentFingerprint: nextPublication.contentFingerprint,
      }),
    );
    expect(answer.status).toBe(503);
    await expect(answer.json()).resolves.toEqual({ error: { code: "activation_unavailable" } });
  });

  it("does not tell a reviewer that another review came first when it was their own", async () => {
    const { eventStore } = createInMemoryEventStore();
    const reviews = createReviewRuntime({
      eventStore,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
      db: {
        query: vi.fn(async (sql: string) => ({
          rows:
            sql.includes("FROM marketplace_review_eligibility_pages") && sql.includes("author_account_id = $2")
              ? [
                  {
                    order_id: "ord_1",
                    author_account_id: "acc_buyer",
                    subject_account_id: "acc_seller",
                    author_role: "buyer",
                    eligible_at: new Date().toISOString(),
                  },
                ]
              : [],
        })),
      } as never,
    });
    const submit = () =>
      reviews.submitReview(
        {
          attemptId,
          orderId: "ord_1" as never,
          authorAccountId: "acc_buyer" as never,
          subjectAccountId: "acc_seller" as never,
          rating: 5,
          feedback: "Thank you.",
        },
        context,
      );
    const { arrive } = loseNext(eventStore);
    // The review is stored a moment after the attempt was looked up and not found.
    const readStream = eventStore.readStream.bind(eventStore);
    let lookedUp = 0;
    vi.spyOn(eventStore, "readStream").mockImplementation(async (input) => {
      const found = await readStream(input);
      if (input.streamId.startsWith("marketplace.offer-attempt-v1-") && (lookedUp += 1) === 2) await arrive();
      return found;
    });
    await expect(submit()).rejects.toSatisfy(isPgCommitOutcomeUnknown);
    await arrive();
    await expect(submit()).resolves.toMatchObject({ version: 1 });
  });

  it("is reported once when a report is sent again", async () => {
    const { eventStore, loseNextAnswer, arrive } = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
    await managedFixture(eventStore);
    const reports = createMarketplaceReportRuntime({ eventStore, db: { query: async () => ({ rows: [] }) } as never });
    const report = () =>
      reports.reportListing(
        {
          attemptId,
          listingId: "lst_one",
          reporterKind: "visitor",
          reporterKey: "anon_reporter",
          reporterAccountId: null,
          reporterUserId: null,
          reason: "counterfeit-concern",
          sourceRoutePath: "/listings/one",
        },
        context,
      );
    loseNextAnswer("under way");
    await expect(report()).rejects.toSatisfy(isPgCommitOutcomeUnknown);
    await arrive();
    await expect(report()).resolves.toMatchObject({ autoUnlisted: false });
    const submitted = (await eventStore.readAll()).filter((e) => e.eventType === "marketplace.report.submitted");
    expect(submitted).toHaveLength(1);
  });
});
it("stays unknown when the record of the attempt can't be read either", async () => {
  const { offers, acceptance, store } = await managedFixture(createInMemoryEventStore().eventStore);
  const params = await acceptance();
  loseNext(store);
  const readStream = store.readStream.bind(store);
    const sent = vi.mocked(store.appendToStreams!);
    let refusedReads = 0;
  vi.spyOn(store, "readStream").mockImplementation(async (input) => {
      if (input.streamId.startsWith("marketplace.offer-acceptance-attempt-v1-") && sent.mock.calls.length > 0) {
        refusedReads += 1;
      throw new Error("Connection terminated unexpectedly");
      }
    return readStream(input);
  });
  await expect(offers.acceptOffer(params, as(params.sellerAccountId))).rejects.toSatisfy(isPgCommitOutcomeUnknown);
    expect(refusedReads).toBe(1);
});
