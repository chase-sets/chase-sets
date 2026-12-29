import { afterEach, describe, expect, it, vi } from "vitest";
import { chromeAction, optionalHosts, workRefusedTitle } from "../src/adapters/chrome-action";
import { buildConnectorManifest } from "@chase-sets/channels";
import { connectorHostRegistry } from "../src/host-registry";
import { lastFailureText } from "../src/last-failure";
import { chromeStorage } from "../src/adapters/chrome-storage";
import { chromeSession } from "../src/adapters/chrome-session";
import { chromeFixture } from "./chrome-test-support";

afterEach(() => vi.unstubAllGlobals());
describe("extension-popup-less-contract", () => {
  it("keeps an existing two-origin order grant valid after buyer messaging is added", async () => {
    vi.stubGlobal("chrome", {
      permissions: { contains: vi.fn(async ({ origins }: { origins: string[] }) => origins.length === 2) },
    });
    await expect(optionalHosts(connectorHostRegistry, "order-history", 2).access()).resolves.toBe("granted");
    await expect(optionalHosts(connectorHostRegistry, "buyer-messages", 1).access()).resolves.toBe("required");
  });

  it("does not mark order history declined when only buyer messaging is refused", async () => {
    const fixture = chromeFixture();
    const storageSet = fixture.chrome.storage.session.set;
    vi.stubGlobal("chrome", {
      ...fixture.chrome,
      permissions: { contains: vi.fn(async () => true), request: vi.fn(async () => false) },
    });
    const access = { access: async () => "granted" as const, request: async () => true };
    const messaging = { access: async () => "required" as const, request: async () => false };
    const grant = { access: async () => "required" as const, request: async () => false };
    const action = chromeAction(access, messaging, grant);
    action.onClicked(async () => {});
    await fixture.chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    await action.setTitle({
      state: "paired-idle",
      connectionId: null,
      pauseReason: null,
      pollWindowSeconds: 60,
      pollWindowClamped: false,
    });
    await fixture.click();
    await vi.waitFor(() => expect(storageSet).not.toHaveBeenCalledWith({ orderHistoryDeclined: true }));
  });

  it("requests the five-origin grant synchronously before awaiting access", async () => {
    const fixture = chromeFixture();
    const order: string[] = [];
    const permissions = {
      contains: vi.fn(async () => false),
      request: vi.fn(() => {
        order.push("request");
        return Promise.resolve(true);
      }),
    };
    vi.stubGlobal("chrome", { ...fixture.chrome, permissions });
    const orders = optionalHosts(connectorHostRegistry, ["order-history", "sku-resolution", "market-evidence"], 4);
    const messaging = optionalHosts(connectorHostRegistry, "buyer-messages", 1);
    const grant = optionalHosts(
      connectorHostRegistry,
      ["order-history", "sku-resolution", "market-evidence", "buyer-messages"],
      5,
    );
    const action = chromeAction(orders, messaging, grant);
    action.onClicked(async () => {});
    await fixture.chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    await action.setTitle({
      state: "paired-idle",
      connectionId: "synthetic",
      pauseReason: null,
      pollWindowSeconds: 60,
      pollWindowClamped: false,
      needsHistoryAccess: true,
    });
    const pending = fixture.click();
    expect(permissions.request).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["request"]);
    await pending;
  });

  it("does not disable an installed connector: TCGplayer read access is optional and requested once, on the paired seller's click", async () => {
    const manifest = buildConnectorManifest({
      platformOrigin: "https://platform.example",
      hostRegistry: connectorHostRegistry,
      permissionRegistry: ["identity", "storage", "alarms"],
    });
    expect(manifest.host_permissions).toEqual(["https://platform.example/*", "https://store.tcgplayer.com/*"]);
    expect(manifest.optional_host_permissions).toEqual([
      "https://messages-api.tcgplayer.com/*",
      "https://mp-search-api.tcgplayer.com/*",
      "https://mpapi.tcgplayer.com/*",
      "https://order-management-api.tcgplayer.com/*",
      "https://sp-api.tcgplayer.com/*",
    ]);
    const fixture = chromeFixture();
    const onSessionChange = vi.fn();
    let title = "unpaired";
    const permissions = { contains: vi.fn(async () => false), request: vi.fn(async () => true) };
    fixture.chrome.action.setTitle.mockImplementation(async (input) => {
      title = (input as { title: string }).title;
    });
    vi.stubGlobal("chrome", {
      ...fixture.chrome,
      storage: {
        ...fixture.chrome.storage,
        session: { ...fixture.session, onChanged: { addListener: onSessionChange } },
      },
      runtime: { ...fixture.chrome.runtime, getURL: (path: string) => "chrome-extension://test/" + path },
      permissions,
      action: { ...fixture.chrome.action, getTitle: async () => title },
    });
    const original = vi.fn(async () => {});
    await fixture.chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    // Orders, card details and market prices share one grant, so the seller answers a single browser prompt.
    const orders = optionalHosts(connectorHostRegistry, ["order-history", "sku-resolution", "market-evidence"], 4);
    const messaging = optionalHosts(connectorHostRegistry, "buyer-messages", 1);
    const grant = optionalHosts(
      connectorHostRegistry,
      ["order-history", "sku-resolution", "market-evidence", "buyer-messages"],
      5,
    );
    const action = chromeAction(orders, messaging, grant);
    action.onClicked(original);
    const status = {
      state: "paired-idle" as const,
      connectionId: "synthetic",
      pauseReason: null,
      pollWindowSeconds: 60,
      pollWindowClamped: false,
    };
    await action.setTitle(status);
    expect(title).toBe("paired-idle");
    await fixture.click();
    await vi.waitFor(() => expect(original).toHaveBeenCalledOnce());
    original.mockClear();
    await action.setTitle({ ...status, needsHistoryAccess: true });
    expect(title).toBe(
      "Allow Chase Sets to read your TCGplayer orders, card details and market prices, and send buyers their tracking",
    );
    const restarted = chromeAction(orders);
    restarted.onClicked(original);
    await fixture.chrome.action.onClicked.listeners[1]!();
    await vi.waitFor(() =>
      expect(fixture.chrome.tabs.create).toHaveBeenCalledWith({ url: "chrome-extension://test/order-access.html" }),
    );
    fixture.chrome.tabs.create.mockClear();
    await chromeAction(orders).setTitle(status);
    expect(title).toBe(
      "Allow Chase Sets to read your TCGplayer orders, card details and market prices, and send buyers their tracking",
    );
    expect(await orders.access()).toBe("required");
    expect(await optionalHosts([], "order-history", 2).access()).toBeUndefined();
    expect(await optionalHosts(connectorHostRegistry, "sku-resolution", 1).access()).toBe("required");
    expect(await optionalHosts(connectorHostRegistry, "sku-resolution", 2).access()).toBeUndefined();
    expect(permissions.request).not.toHaveBeenCalled();
    await fixture.click();
    await vi.waitFor(() => expect(permissions.request).toHaveBeenCalledTimes(1));
    expect(permissions.request).toHaveBeenCalledExactlyOnceWith({
      origins: expect.arrayContaining([
        "https://mp-search-api.tcgplayer.com/*",
        "https://mpapi.tcgplayer.com/*",
        "https://order-management-api.tcgplayer.com/*",
        "https://sp-api.tcgplayer.com/*",
      ]),
    });
    expect(permissions.request.mock.calls[0]).toEqual([{ origins: expect.any(Array) }]);
    expect((permissions.request.mock.calls[0] as unknown as [{ origins: string[] }])[0].origins).toHaveLength(5);
    expect((permissions.request.mock.calls[0] as unknown as [{ origins: string[] }])[0].origins).toContain(
      "https://messages-api.tcgplayer.com/*",
    );
    expect(original).not.toHaveBeenCalled();
    permissions.request.mockResolvedValue(false);
    await action.setTitle({ ...status, needsHistoryAccess: true });
    await fixture.click();
    await vi.waitFor(() => expect(fixture.chrome.tabs.create).toHaveBeenCalledOnce());
    await action.setTitle({ ...status, needsHistoryAccess: true });
    expect(title).toBe(
      "Allow Chase Sets to read your TCGplayer orders, card details and market prices, and send buyers their tracking",
    );
    await fixture.click();
    await vi.waitFor(() => expect(fixture.chrome.tabs.create).toHaveBeenCalledTimes(2));
    expect(permissions.request).toHaveBeenCalledTimes(2);
    // A retry on the extension page grants access while the worker is still warm.
    await fixture.session.remove(["orderHistoryPrompt", "orderHistoryDeclined"]);
    for (const [changed] of onSessionChange.mock.calls) changed({ orderHistoryPrompt: { oldValue: true } });
    await fixture.click();
    await vi.waitFor(() => expect(original).toHaveBeenCalledOnce());
    expect(fixture.chrome.tabs.create).toHaveBeenCalledTimes(2);
    expect(permissions.request).toHaveBeenCalledTimes(2);
  });
  it("shows the Staged hold without exposing the connection or raw export", async () => {
    const fixture = chromeFixture();
    vi.stubGlobal("chrome", fixture.chrome);
    const status = {
      state: "paired-idle",
      connectionId: "secret-id-marker",
      pauseReason: null,
      pollWindowSeconds: 60,
      pollWindowClamped: false,
      stagedHold: { heldListings: 2, summary: "2 listings on hold.", nextAction: "Check your listings on TCGplayer." },
    } as const;
    await chromeAction().setBadge(status);
    await chromeAction().setTitle(status);
    expect(fixture.chrome.action.setBadgeText).toHaveBeenCalledExactlyOnceWith({ text: "!" });
    expect(fixture.chrome.action.setTitle).toHaveBeenCalledExactlyOnceWith({
      title: "2 listings on hold. Check your listings on TCGplayer.",
    });
  });
  it("shows the last failure in words, behind a refused pairing, a hold and the access prompt", async () => {
    const fixture = chromeFixture();
    const permissions = { contains: vi.fn(async () => false), request: vi.fn(async () => true) };
    vi.stubGlobal("chrome", { ...fixture.chrome, permissions });
    await fixture.chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    const lastFailure = { kind: "sign-in", at: "2026-10-07T12:00:00.000Z" } as const;
    const status = {
      state: "paired-idle",
      connectionId: "secret-id-marker",
      pauseReason: null,
      pollWindowSeconds: 60,
      pollWindowClamped: false,
      needsHistoryAccess: false,
      lastFailure,
    } as const;
    const orders = optionalHosts(connectorHostRegistry, ["order-history", "sku-resolution", "market-evidence"], 4);
    const action = chromeAction(orders, optionalHosts(connectorHostRegistry, "buyer-messages", 1));
    const shown = async (value: Parameters<typeof action.setTitle>[0]) => {
      await action.setBadge(value);
      await action.setTitle(value);
      return [
        fixture.chrome.action.setBadgeText.mock.lastCall![0],
        fixture.chrome.action.setTitle.mock.lastCall![0],
      ] as const;
    };
    const title = lastFailureText(lastFailure)!;
    expect(title).toContain("Sign in to TCGplayer in this browser");
    expect(await shown(status)).toEqual([{ text: "!" }, { title }]);
    expect(await shown({ ...status, workRefused: true })).toEqual([{ text: "!" }, { title: workRefusedTitle }]);
    const stagedHold = { heldListings: 1, summary: "1 listing on hold.", nextAction: "" };
    expect(await shown({ ...status, stagedHold })).toEqual([{ text: "!" }, { title: "1 listing on hold." }]);
    expect((await shown({ ...status, needsHistoryAccess: true }))[1]).toEqual({
      title: expect.stringMatching(/^Allow Chase Sets to read/),
    });
    const { lastFailure: _ended, ...clear } = status;
    expect(await shown(clear)).toEqual([{ text: "ON" }, { title: "paired-idle" }]);
  });
  it("shows a pairing refused work as needing attention, ahead of an earlier hold and without asking for access", async () => {
    const fixture = chromeFixture();
    const permissions = { contains: vi.fn(async () => false), request: vi.fn(async () => true) };
    vi.stubGlobal("chrome", { ...fixture.chrome, permissions });
    await fixture.chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    const status = {
      state: "paired-idle",
      connectionId: "secret-id-marker",
      pauseReason: null,
      pollWindowSeconds: 60,
      pollWindowClamped: false,
      needsHistoryAccess: true,
      workRefused: true,
    } as const;
    const orders = optionalHosts(connectorHostRegistry, ["order-history", "sku-resolution", "market-evidence"], 4);
    const action = chromeAction(orders, optionalHosts(connectorHostRegistry, "buyer-messages", 1));
    await action.setBadge(status);
    await action.setTitle(status);
    expect(fixture.chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: "!" });
    expect(fixture.chrome.action.setTitle).toHaveBeenLastCalledWith({ title: workRefusedTitle });
    expect(workRefusedTitle).toContain("pair this browser's extension again");
    expect(workRefusedTitle).not.toMatch(/paired-idle|secret-id-marker|[_{}]|error|403|authoriz/i);
    expect(fixture.chrome.storage.session.set).not.toHaveBeenCalledWith({ orderHistoryPrompt: true });
    const held = {
      ...status,
      stagedHold: { heldListings: 2, summary: "2 listings on hold.", nextAction: "Check your listings on TCGplayer." },
    };
    await action.setBadge(held);
    await action.setTitle(held);
    expect(fixture.chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: "!" });
    expect(fixture.chrome.action.setTitle).toHaveBeenLastCalledWith({ title: workRefusedTitle });
    // Without the refusal the same status is the ordinary paired one.
    const { workRefused: _refused, needsHistoryAccess: _needs, ...paired } = status;
    await action.setBadge(paired);
    await action.setTitle(paired);
    expect(fixture.chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: "ON" });
    expect(fixture.chrome.action.setTitle).toHaveBeenLastCalledWith({ title: "paired-idle" });
  });
  it.each([
    ["unpaired", ""],
    ["pairing-pending", "..."],
    ["paired-idle", "ON"],
    ["paused", "II"],
    ["unpairing", "..."],
    ["revoked", "!"],
    ["cleanup-pending", "!"],
    ["re-pair-required", "!"],
    ["upgrade-required", "!"],
  ] as const)("maps %s without leaking ids or secrets", async (state, text) => {
    const fixture = chromeFixture();
    vi.stubGlobal("chrome", fixture.chrome);
    const status = {
      state,
      connectionId: "secret-id-marker",
      pauseReason: null,
      pollWindowSeconds: null,
      pollWindowClamped: false,
    };
    await chromeAction().setBadge(status);
    await chromeAction().setTitle(status);
    expect(fixture.chrome.action.setBadgeText).toHaveBeenCalledExactlyOnceWith({ text });
    expect(fixture.chrome.action.setTitle).toHaveBeenCalledExactlyOnceWith({ title: state });
  });

  it.each(["local", "session"] as const)(
    "forwards real %s access level and rejects its relaxed mutant",
    async (name) => {
      const fixture = chromeFixture();
      vi.stubGlobal("chrome", fixture.chrome);
      const adapter = name === "local" ? chromeStorage() : chromeSession();
      await adapter.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      await adapter.set({ canary: true });
      expect(await adapter.get(["canary"])).toEqual({ canary: true });
      await adapter.remove(["canary"]);
      expect(await adapter.get(["canary"])).toEqual({});
      await fixture.chrome.storage[name].setAccessLevel({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" });
      await expect(adapter.get(["canary"])).rejects.toThrow(`${name}-untrusted`);
    },
  );
});
