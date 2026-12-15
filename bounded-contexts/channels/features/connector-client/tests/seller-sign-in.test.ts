import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { createSellerSignIn } from "../domain/seller-sign-in";

describe("seller-local sign-in recovery", () => {
  it("is pending only after this connection was seen signed out, until its delivery", async () => {
    const signIn = createSellerSignIn(new IDBFactory());
    await signIn.observe("a", true);
    expect(await signIn.pending("a")).toBeNull();
    await signIn.observe("a", false);
    expect(await signIn.pending("a")).toBeNull();
    await signIn.observe("a", true);
    await signIn.observe("a", true);
    const recovery = await signIn.pending("a");
    expect(recovery).toEqual(expect.any(String));
    // Reading it does not consume it: only a delivery the server answered does.
    expect(await signIn.pending("a")).toBe(recovery);
    await signIn.delivered("a", recovery!);
    expect(await signIn.pending("a")).toBeNull();
  });
  it("survives a worker restart and keeps a newer recovery when an older one is delivered", async () => {
    const indexedDB = new IDBFactory();
    const before = createSellerSignIn(indexedDB);
    await before.observe("a", false);
    await before.observe("a", true);
    const first = await before.pending("a");
    const after = createSellerSignIn(indexedDB);
    expect(await after.pending("a")).toBe(first);
    await after.observe("a", false);
    await after.observe("a", true);
    const second = await after.pending("a");
    expect(second).not.toBe(first);
    await after.delivered("a", first!);
    expect(await after.pending("a")).toBe(second);
  });
  it("treats a later signed-out read as overriding an undelivered recovery", async () => {
    const signIn = createSellerSignIn(new IDBFactory());
    await signIn.observe("a", false);
    await signIn.observe("a", true);
    await signIn.observe("a", false);
    expect(await signIn.pending("a")).toBeNull();
  });
  it("arms on a server sign-in hold without dropping a recovery that is still undelivered", async () => {
    const signIn = createSellerSignIn(new IDBFactory());
    await signIn.held("a");
    await signIn.observe("a", true);
    await signIn.held("a");
    const recovery = await signIn.pending("a");
    expect(recovery).toEqual(expect.any(String));
    await signIn.delivered("a", recovery!);
    await signIn.held("a");
    expect(await signIn.pending("a")).toBeNull();
  });
  it("keeps state for the paired connection only, and forgets it on unpair", async () => {
    const signIn = createSellerSignIn(new IDBFactory());
    await signIn.observe("a", false);
    await signIn.observe("b", true);
    await signIn.observe("a", true);
    expect(await signIn.pending("a")).toBeNull();
    await signIn.observe("a", false);
    await signIn.forget("a");
    await signIn.observe("a", true);
    expect(await signIn.pending("a")).toBeNull();
  });
  it("sends no recovery when its storage is unavailable, and never throws", async () => {
    const broken = {
      open: () => {
        throw new Error("storage-unavailable");
      },
    } as unknown as IDBFactory;
    const signIn = createSellerSignIn(broken);
    await expect(signIn.observe("a", false)).resolves.toBeUndefined();
    await expect(signIn.pending("a")).resolves.toBeNull();
  });
});
