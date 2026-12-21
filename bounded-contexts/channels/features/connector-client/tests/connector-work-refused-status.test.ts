import { describe, expect, it, vi } from "vitest";
import { createConnectorBackground } from "../domain/connector-background";
import { workRefusedSessionKey } from "../domain/connector-pairing";
import { backgroundFixture } from "./connector-background-test-support";

const refused = { outcome: "authorization-refused" } as const;
const accepted = { outcome: "ok", pollWindowSeconds: 30 } as const;

function pairedFixture(result: Parameters<typeof backgroundFixture>[1] = {}) {
  const f = backgroundFixture("paired-idle", result);
  const coordinate = vi.mocked(f.ports.transport.coordinate!);
  return { f, coordinate };
}

describe("connector-work-refused-status", () => {
  it("a refused claim reads as paired but refused work, keeping the credential and the schedule", async () => {
    const { f, coordinate } = pairedFixture();
    await f.alarm("connector-work");
    expect(await f.background.status()).not.toHaveProperty("workRefused");
    const before = f.fake.rows();
    const scheduled = vi.mocked(f.ports.alarms.create).mock.calls.length;
    coordinate.mockResolvedValue(refused);
    await f.alarm("connector-work");
    expect(await f.background.status()).toMatchObject({
      state: "paired-idle",
      connectionId: "connection_A",
      workRefused: true,
    });
    expect(f.ports.action.setBadge).toHaveBeenLastCalledWith(expect.objectContaining({ workRefused: true }));
    expect(f.ports.action.setTitle).toHaveBeenLastCalledWith(expect.objectContaining({ workRefused: true }));
    // Ingest still needs the credential, and nothing asks the platform sooner or again.
    expect(f.fake.rows()).toEqual(before);
    expect(f.ports.alarms.create).toHaveBeenCalledTimes(scheduled);
    expect(f.ports.alarms.clear).not.toHaveBeenCalledWith("connector-work");
    expect(coordinate).toHaveBeenCalledTimes(2);
    expect(f.ports.transport.request).not.toHaveBeenCalled();
    expect(f.session.rows()).toEqual({ [workRefusedSessionKey]: "connection_A" });
  });

  it("a restarted worker still says so before it has asked the platform anything", async () => {
    const { f, coordinate } = pairedFixture({ coordinate: vi.fn(async () => refused) });
    await f.alarm("connector-work");
    coordinate.mockClear();
    const restarted = createConnectorBackground(f.ports);
    expect(await restarted.status()).toMatchObject({ state: "paired-idle", workRefused: true });
    expect(coordinate).not.toHaveBeenCalled();
  });

  it.each([
    ["an accepted claim", accepted, false],
    ["a refused answer after an accepted claim", { ...refused, inboundOnly: true }, false],
    ["a result that never reached a claim", { outcome: "ok" }, true],
    ["an unknown result", { outcome: "unknown" }, true],
  ] as const)("%s leaves it refused: %j -> %s", async (_name, next, stays) => {
    const { f, coordinate } = pairedFixture({ coordinate: vi.fn(async () => refused) });
    await f.alarm("connector-work");
    coordinate.mockResolvedValue(next);
    await f.alarm("connector-work");
    const status = await f.background.status();
    expect(status.state).toBe("paired-idle");
    expect(status.workRefused).toBe(stays ? true : undefined);
    expect(f.session.rows()).toEqual(stays ? { [workRefusedSessionKey]: "connection_A" } : {});
  });

  it("only a refused claim or report counts, not a refused answer", async () => {
    const { f } = pairedFixture({ coordinate: vi.fn(async () => ({ ...refused, inboundOnly: true as const })) });
    await f.alarm("connector-work");
    expect(await f.background.status()).not.toHaveProperty("workRefused");
    expect(f.session.rows()).toEqual({});
    expect(f.session.ports.local.set).not.toHaveBeenCalled();
    expect(f.session.ports.local.remove).not.toHaveBeenCalled();
  });

  it("is shown only while paired and working, and a pause keeps it for the resume", async () => {
    const { f } = pairedFixture({ coordinate: vi.fn(async () => refused) });
    await f.alarm("connector-work");
    await f.command("pause");
    expect(await f.background.status()).toMatchObject({ state: "paused" });
    expect(await f.background.status()).not.toHaveProperty("workRefused");
    await f.command("resume");
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", workRefused: true });
  });

  it("ends with the pairing, so the next pairing to the same connection starts as paired", async () => {
    const { f, coordinate } = pairedFixture({ coordinate: vi.fn(async () => refused) });
    await f.alarm("connector-work");
    // Chase Sets ended the pairing, as it does when someone on the account pairs again from the page.
    coordinate.mockResolvedValue({ outcome: "revoked" });
    await f.alarm("connector-work");
    expect(await f.background.status()).toMatchObject({ state: "revoked", connectionId: null });
    expect(await f.background.status()).not.toHaveProperty("workRefused");
    expect(f.session.rows()).toEqual({});
    coordinate.mockResolvedValue({ outcome: "ok" });
    await f.command("start-pairing");
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
    expect(await f.background.status()).not.toHaveProperty("workRefused");
  });

  it("the popup's Pair asks the platform first and pairs once it has ended the refused pairing", async () => {
    const { f, coordinate } = pairedFixture({ coordinate: vi.fn(async () => refused) });
    await f.alarm("connector-work");
    coordinate.mockClear();
    // Still refused and not ended: Pair asks, is told the same, and leaves the pairing as it is.
    const before = f.fake.rows();
    await f.command("start-pairing");
    expect(coordinate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ connectionId: "connection_A", reason: "work" }),
    );
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(f.fake.rows()).toEqual(before);
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", workRefused: true });
    // Someone on the account pressed Pair on the connection page, so Chase Sets ended the pairing.
    coordinate.mockResolvedValue({ outcome: "invalid-credential" });
    await f.command("start-pairing");
    expect(f.ports.identity.launchWebAuthFlow).toHaveBeenCalledTimes(1);
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
    expect(await f.background.status()).not.toHaveProperty("workRefused");
  });

  it("Pair on a working pairing asks the platform nothing and changes nothing", async () => {
    const { f, coordinate } = pairedFixture();
    const before = f.fake.rows();
    await f.command("start-pairing");
    await f.click();
    expect(coordinate).not.toHaveBeenCalled();
    expect(f.ports.sweep.run).not.toHaveBeenCalled();
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(f.fake.rows()).toEqual(before);
  });

  it("a marker left by an earlier pairing is dropped when a new pairing commits", async () => {
    const f = backgroundFixture("unpaired");
    await f.session.ports.local.set({ [workRefusedSessionKey]: "connection_A" });
    await f.command("start-pairing");
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
    expect(await f.background.status()).not.toHaveProperty("workRefused");
    expect(f.session.rows()).toEqual({});
  });

  it("belongs to one connection and ignores a malformed marker", async () => {
    for (const marker of ["connection_B", 7, { connectionId: "connection_A" }, null]) {
      const f = backgroundFixture("paired-idle");
      await f.session.ports.local.set({ [workRefusedSessionKey]: marker });
      expect(await f.background.status()).not.toHaveProperty("workRefused");
    }
  });

  it("an unreadable or unwritable session reads as paired and never fails the status or the work", async () => {
    const unreadable = backgroundFixture("paired-idle");
    await unreadable.session.ports.local.set({ [workRefusedSessionKey]: "connection_A" });
    vi.mocked(unreadable.session.ports.local.get).mockRejectedValueOnce(new Error("session read failed"));
    expect(await unreadable.background.status()).not.toHaveProperty("workRefused");
    expect(await unreadable.background.status()).toMatchObject({ state: "paired-idle", workRefused: true });

    // A marker that could not be read is not taken for clear: an accepted claim still removes it,
    // so a later worker does not say work is refused.
    const stale = backgroundFixture("paired-idle", { coordinate: vi.fn(async () => accepted) });
    await stale.session.ports.local.set({ [workRefusedSessionKey]: "connection_A" });
    const read = vi.mocked(stale.session.ports.local.get);
    const stored = read.getMockImplementation()!;
    read.mockImplementation(async (keys) => {
      if (keys.includes(workRefusedSessionKey)) throw new Error("session read failed");
      return stored(keys);
    });
    await stale.alarm("connector-work");
    read.mockImplementation(stored);
    expect(stale.session.rows()).toEqual({});
    expect(await createConnectorBackground(stale.ports).status()).not.toHaveProperty("workRefused");

    const unwritable = backgroundFixture("paired-idle", { coordinate: vi.fn(async () => refused) });
    vi.mocked(unwritable.session.ports.local.set).mockRejectedValue(new Error("session write failed"));
    await unwritable.alarm("connector-work");
    expect(await unwritable.background.status()).toMatchObject({ state: "paired-idle", workRefused: true });
    expect(unwritable.session.rows()).toEqual({});
  });
});
