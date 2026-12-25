import { describe, expect, it } from "vitest";
import { ConfigurationEpochError } from "@chase-sets/event-core/configuration-epoch";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { InventoryOfflineSaleUnconfirmedError, runOfflineSale } from "./offline-sale-outcome";

const rollBack = <T>(sale: () => Promise<T>) => sale();
const conflict = Object.assign(new Error("Synthetic version conflict"), { code: "concurrency_conflict" });

describe("offline sale outcome", () => {
  it.each([
    ["a refusal", new InventoryDomainError("Synthetic refusal")],
    ["a version conflict", conflict],
  ])("keeps %s raised by the sale, which was not recorded", async (_name, error) => {
    await expect(runOfflineSale(rollBack, () => Promise.reject(error))).rejects.toBe(error);
  });

  it.each([
    ["a step without an answer", new ConfigurationEpochError("synthetic timeout")],
    ["a database failure", new Error("Connection terminated unexpectedly")],
  ])("does not call %s during the sale a refusal", async (_name, error) => {
    await expect(runOfflineSale(rollBack, () => Promise.reject(error))).rejects.toMatchObject({
      name: "InventoryOfflineSaleUnconfirmedError",
      cause: error,
    });
  });

  it.each([
    ["a refusal", new InventoryDomainError("Synthetic settlement pending")],
    ["a version conflict", conflict],
    ["a database failure", new Error("Connection terminated unexpectedly")],
  ])("does not trust %s that arrives after the sale succeeded", async (_name, error) => {
    const commit = async <T>(sale: () => Promise<T>): Promise<T> => {
      await sale();
      throw error;
    };
    await expect(runOfflineSale(commit, async () => "sold")).rejects.toBeInstanceOf(
      InventoryOfflineSaleUnconfirmedError,
    );
  });
});
