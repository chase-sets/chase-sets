import { readFileSync } from "node:fs";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import * as storage from "../integrations/connector-indexeddb";
import { createSellerSignIn, forgetSellerSignIn } from "../domain/seller-sign-in";
import { evaluate } from "./coordinator-mutation-support";

const source = readFileSync(new URL("../domain/seller-sign-in.ts", import.meta.url), "utf8");
// The real module with its epoch fence removed: every write lands on whatever row is current.
const unfenced = evaluate(source.replace("current !== own && current !== base", "false"), {
  "../integrations/connector-indexeddb": storage,
}).createSellerSignIn as typeof createSellerSignIn;
// Recover a connection that was seen signed out; returns its pending recovery.
async function recover(session: Awaited<ReturnType<ReturnType<typeof createSellerSignIn>["begin"]>>) {
  await session.observe(false);
  await session.observe(true);
  return session.pending();
}

describe("seller-local sign-in recovery", () => {
  it("is pending only after this connection was seen signed out, until the server acknowledges it", async () => {
    const signIn = await createSellerSignIn(new IDBFactory()).begin("a");
    await signIn.observe(true);
    expect(await signIn.pending()).toBeNull();
    await signIn.observe(false);
    expect(await signIn.pending()).toBeNull();
    await signIn.observe(true);
    await signIn.observe(true);
    const recovery = await signIn.pending();
    expect(recovery).toEqual(expect.any(String));
    // Reading it does not consume it: only the server's acknowledgment does.
    expect(await signIn.pending()).toBe(recovery);
    await signIn.admitted(recovery!);
    expect(await signIn.pending()).toBeNull();
  });
  it("survives a worker restart and keeps a newer recovery when an older one is acknowledged", async () => {
    const indexedDB = new IDBFactory();
    const before = await createSellerSignIn(indexedDB).begin("a");
    const first = await recover(before);
    const after = await createSellerSignIn(indexedDB).begin("a");
    expect(await after.pending()).toBe(first);
    const second = await recover(after);
    expect(second).not.toBe(first);
    await after.admitted(first!);
    expect(await after.pending()).toBe(second);
  });
  it("treats a later signed-out read as overriding an unacknowledged recovery", async () => {
    const signIn = await createSellerSignIn(new IDBFactory()).begin("a");
    await recover(signIn);
    await signIn.observe(false);
    expect(await signIn.pending()).toBeNull();
  });
  it("arms on a server sign-in hold without dropping a recovery that is still unacknowledged", async () => {
    const signIn = await createSellerSignIn(new IDBFactory()).begin("a");
    await signIn.held();
    await signIn.observe(true);
    await signIn.held();
    const recovery = await signIn.pending();
    expect(recovery).toEqual(expect.any(String));
    await signIn.admitted(recovery!);
    await signIn.held();
    expect(await signIn.pending()).toBeNull();
  });
  it("never lets a stale pass for another connection touch the paired connection's recovery", async () => {
    const run = async (create: typeof createSellerSignIn) => {
      const indexedDB = new IDBFactory();
      const a = await create(indexedDB).begin("a");
      const old = await recover(a);
      // Rejoining the same connection keeps its state; only a different connection replaces it.
      expect(await (await create(indexedDB).begin("a")).pending()).toBe(old);
      const b = await create(indexedDB).begin("b");
      const current = await recover(b);
      // A delayed acknowledgment and a delayed signed-out read from the replaced connection.
      await a.admitted(old!);
      await a.observe(false);
      const after = await b.pending();
      // Joining the replaced connection again starts from nothing.
      return { kept: after === current, rejoined: await (await create(indexedDB).begin("a")).pending() };
    };
    expect(await run(createSellerSignIn)).toEqual({ kept: true, rejoined: null });
    expect((await run(unfenced)).kept).toBe(false);
  });
  it("forgets everything at teardown, and a late write from the torn-down pairing never comes back", async () => {
    const run = async (create: typeof createSellerSignIn) => {
      const indexedDB = new IDBFactory();
      const old = await create(indexedDB).begin("a");
      await recover(old);
      await forgetSellerSignIn(indexedDB);
      // A pass of the old pairing still running after teardown.
      await old.observe(false);
      const repaired = await create(indexedDB).begin("a");
      const fresh = await repaired.pending();
      const current = await recover(repaired);
      await old.observe(false);
      return { fresh, kept: (await repaired.pending()) === current };
    };
    expect(await run(createSellerSignIn)).toEqual({ fresh: null, kept: true });
    // Without the epoch fence the old pairing's late read clobbers the new pairing's recovery.
    expect((await run(unfenced)).kept).toBe(false);
  });
  it("sends no recovery when its storage is unavailable, and never throws", async () => {
    const broken = {
      open: () => {
        throw new Error("storage-unavailable");
      },
    } as unknown as IDBFactory;
    const signIn = await createSellerSignIn(broken).begin("a");
    await expect(signIn.observe(false)).resolves.toBeUndefined();
    await expect(signIn.pending()).resolves.toBeNull();
    // Teardown, unlike the hint, reports the failure so it is retried.
    await expect(forgetSellerSignIn(broken)).rejects.toThrow("storage-unavailable");
  });
  it("bounds a blocked open, sends no recovery, and closes the connection that opens late", async () => {
    const indexedDB = new IDBFactory();
    await recover(await createSellerSignIn(indexedDB).begin("a"));
    // Another holder that never yields, with a deletion queued behind it: every later open waits.
    const holder = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open("connector-seller-sign-in", 1);
      open.onsuccess = () => resolve(open.result);
    });
    const deleted = new Promise<void>((resolve) => {
      indexedDB.deleteDatabase("connector-seller-sign-in").onsuccess = () => resolve();
    });
    // Control: the same open without a bound is still waiting well after the bound has passed.
    const unbounded = indexedDB.open("connector-seller-sign-in", 1);
    const late = new Promise<IDBDatabase>((resolve) => (unbounded.onsuccess = () => resolve(unbounded.result)));
    const opened: IDBOpenDBRequest[] = [];
    const watched = {
      open: (name: string, version?: number) => {
        const request = indexedDB.open(name, version);
        opened.push(request);
        return request;
      },
    } as IDBFactory;
    // Unbounded, this never settles: the holder closes only after it does.
    const session = await createSellerSignIn(watched).begin("a");
    expect(await session.pending()).toBeNull();
    expect(await Promise.race([late.then(() => "opened"), new Promise((r) => setTimeout(r, 200, "waiting"))])).toBe(
      "waiting",
    );
    holder.close();
    await deleted;
    const closedName = (db: IDBDatabase) => {
      try {
        db.transaction("pairing");
      } catch (error) {
        return (error as DOMException).name;
      }
    };
    // An open connection gets past the closed check (to a missing store); a closed one does not.
    expect(closedName(await late)).toBe("NotFoundError");
    (await late).close();
    await new Promise((r) => setTimeout(r, 100));
    // The open that gave up has since succeeded, and was closed at once.
    expect(opened).toHaveLength(1);
    expect(opened[0]!.readyState).toBe("done");
    expect(closedName(opened[0]!.result)).toBe("InvalidStateError");
  }, 15_000);
  it("closes an open that succeeds after the bound has passed", async () => {
    const db = { close: vi.fn(), onversionchange: null };
    const request = { result: db } as unknown as IDBOpenDBRequest;
    const slow = { open: () => request } as unknown as IDBFactory;
    const session = await createSellerSignIn(slow).begin("a");
    expect(await session.pending()).toBeNull();
    request.onsuccess!(new Event("success"));
    expect(db.close).toHaveBeenCalledOnce();
  }, 15_000);
});
