import { describe, expect, it, vi } from "vitest";
import { ConfigurationEpochError } from "@chase-sets/event-core/configuration-epoch";
import {
  getEventCommitMetadata,
  recordCommittedEvents,
  runWithEventCommitMetadata,
} from "@chase-sets/event-core/consistency";
import type { StoredEvent } from "@chase-sets/event-core/storage";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { InventoryStockChangePending } from "../../inventory-items/api/stock-reservations";
import { OFFLINE_SALE_RECORDING_LIMIT_MS, runOfflineSale } from "./offline-sale-outcome";

const run = <T>(sale: () => Promise<T>) => sale();
const conflict = Object.assign(new Error("Synthetic version conflict"), { code: "concurrency_conflict" });
const pending = new InventoryStockChangePending(["inventory.item-synthetic"]);
const lost = new Error("Connection terminated unexpectedly");
const refusal = new InventoryDomainError("Synthetic refusal");
const unconfirmed = (reason: string, cause: unknown) => ({
  name: "InventoryOfflineSaleUnconfirmedError",
  reason,
  cause,
});

describe("offline sale outcome", () => {
  it("keeps a refusal raised by the sale", async () => {
    await expect(runOfflineSale(run, () => Promise.reject(refusal))).rejects.toBe(refusal);
  });

  it.each([
    ["a version conflict", conflict, "stock-changing"],
    ["a step without an answer", new ConfigurationEpochError("synthetic timeout"), "unknown"],
    ["a database failure", lost, "unknown"],
  ])("does not call %s during the sale a refusal", async (_name, error, reason) => {
    await expect(runOfflineSale(run, () => Promise.reject(error))).rejects.toMatchObject(unconfirmed(reason, error));
  });

  it.each([
    ["a pending stock change", pending, "stock-changing"],
    ["a pending settlement", conflict, "stock-changing"],
    ["a refusal", refusal, "unknown"],
    ["a database failure", lost, "unknown"],
  ])("does not call %s raised around the sale a refusal", async (_name, error, reason) => {
    const around = async <T>(sale: () => Promise<T>): Promise<T> => {
      await sale();
      throw error;
    };
    await expect(runOfflineSale(around, async () => "sold")).rejects.toMatchObject(unconfirmed(reason, error));
  });

  it("tells the request about the sale's events only after the transaction has returned", async () => {
    const sold = { eventId: "evt_1", streamId: "inventory.item-inv_1", globalPosition: "7" } as unknown as StoredEvent;
    const sale = async () => {
      recordCommittedEvents([sold]);
      return "sold";
    };
    const known = () => getEventCommitMetadata().committedEvents;
    await runWithEventCommitMetadata(async () => {
      const rolledBack = async <T>(work: () => Promise<T>): Promise<T> => {
        await work();
        throw lost;
      };
      await expect(runOfflineSale(rolledBack, sale)).rejects.toMatchObject(unconfirmed("unknown", lost));
      expect(known()).toEqual([]);

      const committing = async <T>(work: () => Promise<T>): Promise<T> => {
        const result = await work();
        expect(known()).toEqual([]);
        return result;
      };
      await expect(runOfflineSale(committing, sale)).resolves.toBe("sold");
      expect(known()).toEqual([sold]);
    });
  });

  it("does not commit a sale after the limit a seller is told to wait for", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const commit = vi.fn();
    const transaction = async <T>(sale: () => Promise<T>): Promise<T> => {
      const result = await sale();
      commit();
      return result;
    };
    const saleTaking = (ms: number) =>
      runOfflineSale(transaction, async () => {
        now += ms;
        return "sold";
      });
    try {
      await expect(saleTaking(OFFLINE_SALE_RECORDING_LIMIT_MS)).resolves.toBe("sold");
      expect(commit).toHaveBeenCalledOnce();
      await expect(saleTaking(OFFLINE_SALE_RECORDING_LIMIT_MS + 1)).rejects.toMatchObject({ reason: "unknown" });
      expect(commit).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });
});
