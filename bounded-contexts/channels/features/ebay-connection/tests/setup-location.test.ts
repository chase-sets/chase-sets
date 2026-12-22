import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createdLocationKey,
  createEbayLocation,
  enableEbayLocation,
  usableShipFrom,
  writeEbayLocation,
} from "../api/setup-location";
import { parseSetupCommand, parseSetupSelection } from "../domain/setup-selection";
import { choice, grant } from "./setup-fixtures";

const shipFrom = { name: "Main shelf", postalCode: "78701", country: "US" };
const soon = () => AbortSignal.timeout(1000);
afterEach(() => vi.unstubAllGlobals());

describe("eBay location creation", () => {
  it("sends eBay only the name, postal code and country, on the environment that issued the token", async () => {
    for (const [environment, host] of [
      ["sandbox", "https://api.sandbox.ebay.com"],
      ["production", "https://api.ebay.com"],
    ] as const) {
      const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetch);
      expect(await createEbayLocation(grant("token", environment), "cs-key", shipFrom, soon())).toBe(
        "location-unconfirmed",
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0]!;
      expect(url).toBe(`${host}/sell/inventory/v1/location/cs-key`);
      expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer token" } });
      expect(JSON.parse(String(init.body))).toEqual({
        name: "Main shelf",
        location: { address: { postalCode: "78701", country: "US" } },
        locationTypes: ["WAREHOUSE"],
        merchantLocationStatus: "ENABLED",
      });
    }
  });

  it("says why a location is missing, and never reports one as created", async () => {
    const answers = {
      400: "location-address",
      403: "location-permission",
      409: "location-unconfirmed",
      500: "location-unconfirmed",
    };
    for (const [status, code] of Object.entries(answers)) {
      vi.stubGlobal("fetch", async () => new Response("{}", { status: Number(status) }));
      expect(await createEbayLocation(grant(), "cs-key", shipFrom, soon())).toBe(code);
    }
    const lost = async () => {
      throw new Error("connection reset");
    };
    expect(await createEbayLocation(grant(), "cs-key", shipFrom, soon(), lost)).toBe("location-unconfirmed");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 201 }));
    expect(await writeEbayLocation("https://api.ebay.com/x", "t", "{}", soon())).toBe("answered");
    vi.unstubAllGlobals();
    expect(await createEbayLocation(grant(), "cs-key", shipFrom, AbortSignal.abort())).toBe("location-unconfirmed");
  });

  it("turns a disabled location back on by its key, sending nothing about it", async () => {
    const answers = { 204: "location-unconfirmed", 400: "location-unconfirmed", 403: "location-permission" };
    for (const [status, code] of Object.entries(answers)) {
      const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: Number(status) }));
      vi.stubGlobal("fetch", fetch);
      expect(await enableEbayLocation(grant(), "cs-key", soon())).toBe(code);
      const [url, init] = fetch.mock.calls[0]!;
      expect(url).toBe("https://api.sandbox.ebay.com/sell/inventory/v1/location/cs-key/enable");
      expect(init).toMatchObject({ method: "POST", body: null });
    }
    vi.unstubAllGlobals();
    expect(await enableEbayLocation(grant(), "cs-key", AbortSignal.abort())).toBe("location-unconfirmed");
  });

  it("gives one storage location and address one key, and a corrected address another", () => {
    const key = createdLocationKey("storage", shipFrom);
    expect(key).toMatch(/^cs-[a-f0-9]{32}$/);
    expect(key.length).toBeLessThanOrEqual(36);
    expect(createdLocationKey("storage", { ...shipFrom, name: "Renamed" })).toBe(key);
    for (const other of [
      createdLocationKey("other", shipFrom),
      createdLocationKey("storage", { ...shipFrom, postalCode: "78702" }),
      createdLocationKey("storage", { ...shipFrom, country: "CA" }),
    ])
      expect(other).not.toBe(key);
  });

  it("refuses an address eBay cannot use before anything is sent", () => {
    expect(usableShipFrom({ ...shipFrom, postalCode: " 78701-1234 " }).postalCode).toBe("78701-1234");
    expect(usableShipFrom({ ...shipFrom, name: "n".repeat(1001) }).name).toHaveLength(1000);
    for (const value of [
      null,
      { ...shipFrom, country: "USA" },
      { ...shipFrom, country: "" },
      { ...shipFrom, postalCode: "" },
      { ...shipFrom, postalCode: "78701\u0000" },
    ])
      expect(() => usableShipFrom(value)).toThrow("location-address");
  });

  it("accepts a missing eBay location in a request, never in a saved selection", () => {
    const command = { ...choice(), locationPairs: [{ storageLocationId: "storage-1", merchantLocationKey: null }] };
    expect(parseSetupCommand(command)).toEqual(command);
    expect(() =>
      parseSetupCommand({ ...command, locationPairs: [...command.locationPairs, ...command.locationPairs] }),
    ).toThrow("invalid-selection");
    const materialFingerprint = `v1:${"a".repeat(64)}`;
    const selection = {
      connectionId: "connection",
      setupGeneration: 1,
      policies: choice().policies.map((item) => ({ ...item, materialFingerprint })),
      locationPairs: choice().locationPairs.map((item) => ({ ...item, materialFingerprint })),
    };
    expect(parseSetupSelection(selection)).toEqual(selection);
    expect(() =>
      parseSetupSelection({
        ...selection,
        locationPairs: selection.locationPairs.map((item) => ({ ...item, merchantLocationKey: null })),
      }),
    ).toThrow("invalid-selection");
  });
});
