import { describe, expect, it, vi } from "vitest";
import {
  createServerAuthorityFence,
  ServerAuthorityRefused,
  ServerAuthorityStale,
  serverAuthorityHeadroomMs,
  serverAuthorityMaxAttempts,
  serverAuthorityMaxStaleMs,
} from "../domain/server-authority-fence";

describe("server authority fence", () => {
  const send = (fresh: () => Promise<void>) => fresh().then(() => "sent");
  it("checks with the server before the slot once the confirmation nears the bound, never inside it", async () => {
    let now = 1_000;
    const order: string[] = [];
    const fence = createServerAuthorityFence({ now: () => now });
    const check = vi.fn(async () => {
      order.push("check");
      return true;
    });
    const slot = async (fresh: () => Promise<void>) => {
      order.push("slot");
      await fresh();
      return "sent";
    };
    fence.confirmed("a");
    now += serverAuthorityMaxStaleMs - serverAuthorityHeadroomMs;
    await fence.run("a", check, slot);
    expect(check).not.toHaveBeenCalled();
    now += 1;
    await fence.run("a", check, slot);
    await fence.run("a", check, slot);
    expect(check).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["slot", "check", "slot", "slot"]);
  });
  it("dates a confirmation from when its request started and never moves it backwards", async () => {
    let now = 50_000;
    const fence = createServerAuthorityFence({ now: () => now });
    const check = vi.fn(async () => true);
    fence.confirmed("a", { wall: now - serverAuthorityMaxStaleMs });
    await fence.run("a", check, send);
    expect(check).toHaveBeenCalledTimes(1);
    fence.confirmed("a", { wall: 0 });
    await fence.run("a", check, send);
    expect(check).toHaveBeenCalledTimes(1);
  });
  it("sends nothing from a slot that opened after the confirmation went stale, and confirms again first", async () => {
    let now = 0;
    const fence = createServerAuthorityFence({ now: () => now });
    const check = vi.fn(async () => true);
    const sent: number[] = [];
    fence.confirmed("a");
    const slot = async (fresh: () => Promise<void>) => {
      now += 15_000;
      await fresh();
      sent.push(now);
    };
    // Confirmed at 0, slots opened at 15 s and 30 s: both in bound, and 15 s is outside the headroom.
    await fence.run("a", check, slot);
    await fence.run("a", check, slot);
    expect(check).not.toHaveBeenCalled();
    const late = async (fresh: () => Promise<void>) => {
      now += serverAuthorityMaxStaleMs + 1;
      await fresh();
      sent.push(now);
    };
    await expect(fence.run("a", check, late)).rejects.toBeInstanceOf(ServerAuthorityStale);
    expect(check).toHaveBeenCalledTimes(serverAuthorityMaxAttempts);
    expect(sent).toHaveLength(2);
  });
  it("ages a confirmation by the longer of wall-clock and monotonic time", async () => {
    let wall = 0;
    let monotonic = 0;
    const fence = createServerAuthorityFence({ now: () => wall, monotonic: () => monotonic });
    const check = vi.fn(async () => false);
    // The browser was suspended: the wall clock moved 45 s, the monotonic clock 1 s.
    fence.confirmed("a");
    wall += 45_000;
    monotonic += 1_000;
    await expect(fence.run("a", check, send)).rejects.toBeInstanceOf(ServerAuthorityRefused);
    // The wall clock was set back while 45 s passed.
    fence.confirmed("b");
    wall -= 60_000;
    monotonic += 45_000;
    await expect(fence.run("b", check, send)).rejects.toBeInstanceOf(ServerAuthorityRefused);
    expect(check).toHaveBeenCalledTimes(2);
  });
  it("checks a connection it never confirmed, and confirmations do not cross connections", async () => {
    const fence = createServerAuthorityFence({ now: () => 0 });
    fence.confirmed("a");
    const check = vi.fn(async () => true);
    await fence.run("b", check, send);
    expect(check).toHaveBeenCalledTimes(1);
  });
  it("refuses on anything but an explicit active answer, before any slot, until confirmed again", async () => {
    let now = 0;
    const fence = createServerAuthorityFence({ now: () => now });
    const slot = vi.fn(send);
    await expect(fence.run("a", async () => false, slot)).rejects.toBeInstanceOf(ServerAuthorityRefused);
    await expect(
      fence.run(
        "a",
        async () => {
          throw new Error("network");
        },
        slot,
      ),
    ).rejects.toBeInstanceOf(ServerAuthorityRefused);
    fence.confirmed("a");
    now += serverAuthorityMaxStaleMs + 1;
    await expect(fence.run("a", async () => false, slot)).rejects.toBeInstanceOf(ServerAuthorityRefused);
    expect(slot).not.toHaveBeenCalled();
    const check = vi.fn(async () => true);
    await fence.run("a", check, slot);
    expect(check).toHaveBeenCalledTimes(1);
  });
  it("passes other slot errors through without checking again", async () => {
    const fence = createServerAuthorityFence({ now: () => 0 });
    const check = vi.fn(async () => true);
    await expect(
      fence.run("a", check, async () => {
        throw new Error("provider-cooling-down");
      }),
    ).rejects.toThrow("provider-cooling-down");
    expect(check).toHaveBeenCalledTimes(1);
  });
});
