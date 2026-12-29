import { describe, expect, it } from "vitest";
import { isInternalFailure, loggableFailure } from "./internal-failure";

const coded = (message: string, code: string, name = "Error") => Object.assign(new Error(message), { code, name });

describe("internal failures", () => {
  it.each<[string, unknown]>([
    ["an unhandled variant", new Error('Unhandled variant: {"type":"orders.order.renamed"}')],
    ["an unhandled variant in a domain error", coded('Unhandled variant: {"type":"x"}', "", "OrderingDomainError")],
    ["a TypeError", new TypeError("Cannot read properties of undefined (reading 'id')")],
    ["a SyntaxError", new SyntaxError("Unexpected token '<', \"<html>\" is not valid JSON")],
    ["a RangeError", new RangeError("Invalid time value")],
    ["a ReferenceError", new ReferenceError("order is not defined")],
    ["a URIError", new URIError("URI malformed")],
    ["an AggregateError", new AggregateError([new Error("connect ECONNREFUSED")], "all attempts failed")],
    ["an event-store failure", coded("Failed to append events to Postgres event store.", "infrastructure_failure")],
    ["an event-store failure that is not an Error", { code: "infrastructure_failure", message: "Failed to append." }],
    ["an event too large to store", coded("Event payload exceeds the limit.", "payload_too_large")],
    ["a database error", coded('duplicate key value violates unique constraint "orders_pkey"', "23505", "error")],
    ["a rolled back transaction", coded("PostgreSQL rolled the transaction back.", "40000")],
    ["a database connection timeout", new Error("timeout exceeded when trying to connect")],
    ["a lost database connection", new Error("Connection terminated unexpectedly")],
    ["a system error", coded("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED")],
  ])("recognizes %s", (_name, error) => {
    expect(isInternalFailure(error)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["a missing argument", new Error("accountId is required.")],
    ["a missing permission", new Error("Missing required permission: orders.view.")],
    ["a record that is not there", new Error("Order not found.")],
    ["a reused key", new Error("checkout_attempt_conflict: this idempotencyKey was already used.")],
    ["a domain error", coded("Quantity must be positive.", "", "InventoryDomainError")],
    [
      "an offer that is not open",
      coded("Offer is not open for acceptance.", "offer_not_open", "MarketplaceOfferAcceptanceReadinessError"),
    ],
    ["a session that ended", coded("Session is not active.", "not-active", "SessionRefusalError")],
    ["an offer policy refusal", coded("Preview the policy again.", "stale_preview", "BuyerOfferPolicyError")],
    ["a changed balance", coded("Wallet balance changed.", "stale_balance_revision", "StaleWalletBalanceError")],
    ["a concurrency conflict", coded("Expected version mismatch.", "concurrency_conflict")],
    ["words that are not an error", "Try again."],
    ["nothing", undefined],
  ])("leaves %s to the caller", (_name, error) => {
    expect(isInternalFailure(error)).toBe(false);
  });

  it("logs a database failure whole and leaves quoted values out of the others", () => {
    const database = coded("deadlock detected", "40P01", "error");
    expect(loggableFailure(database)).toBe(database);

    for (const error of [
      new Error('Unhandled variant: {"type":"x","city":"Chicago"}'),
      new SyntaxError("Unexpected token 'C', \"Chicago\" is not valid JSON"),
    ]) {
      const logged = loggableFailure(error);
      expect(JSON.stringify(logged)).not.toContain("Chicago");
      expect(logged).toEqual({ name: error.name, stack: expect.stringContaining("internal-failure.test") });
    }
  });
});
