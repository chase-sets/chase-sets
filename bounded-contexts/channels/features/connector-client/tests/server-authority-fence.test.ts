import { describe, expect, it, vi } from "vitest";
import {
  createServerAuthorityFence,
  ServerAuthorityRefused,
  serverAuthorityMaxStaleMs,
} from "../domain/server-authority-fence";

describe("server authority fence", () => {
  it("trusts a confirmation only within the bound and then checks the server once", async () => {
    let now = 1_000;
    const fence = createServerAuthorityFence({ now: () => now });
    const check = vi.fn(async () => true);
    fence.confirmed("a");
    now += serverAuthorityMaxStaleMs;
    await fence.assertFresh("a", check);
    expect(check).not.toHaveBeenCalled();
    now += 1;
    await fence.assertFresh("a", check);
    await fence.assertFresh("a", check);
    expect(check).toHaveBeenCalledTimes(1);
  });
  it("checks a connection it never confirmed, and confirmations do not cross connections", async () => {
    const fence = createServerAuthorityFence({ now: () => 0 });
    fence.confirmed("a");
    const check = vi.fn(async () => true);
    await fence.assertFresh("b", check);
    expect(check).toHaveBeenCalledTimes(1);
  });
  it("refuses on anything but an explicit active answer and keeps refusing until confirmed again", async () => {
    let now = 0;
    const fence = createServerAuthorityFence({ now: () => now });
    await expect(fence.assertFresh("a", async () => false)).rejects.toBeInstanceOf(ServerAuthorityRefused);
    await expect(
      fence.assertFresh("a", async () => {
        throw new Error("network");
      }),
    ).rejects.toBeInstanceOf(ServerAuthorityRefused);
    fence.confirmed("a");
    now += serverAuthorityMaxStaleMs + 1;
    await expect(fence.assertFresh("a", async () => false)).rejects.toBeInstanceOf(ServerAuthorityRefused);
    const check = vi.fn(async () => true);
    await fence.assertFresh("a", check);
    expect(check).toHaveBeenCalledTimes(1);
  });
});
