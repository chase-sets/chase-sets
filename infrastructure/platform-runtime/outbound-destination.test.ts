import { describe, expect, it, vi } from "vitest";
import {
  acceptsOutboundUrl,
  isLoopbackAddress,
  isPublicAddress,
  pinnedRequestOptions,
  resolveOutboundDestination,
  resolveOutboundDestinations,
} from "./outbound-destination";

const url = (value: string) => new URL(value);

describe("isPublicAddress", () => {
  it.each(["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "2a00:1450:4001:81b::200e"])(
    "accepts the public address %s",
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it.each([
    ["this network", "0.0.0.0"],
    ["private 10/8", "10.1.2.3"],
    ["carrier-grade NAT", "100.64.0.1"],
    ["carrier-grade NAT upper edge", "100.127.255.254"],
    ["loopback", "127.0.0.1"],
    ["loopback elsewhere in 127/8", "127.8.8.8"],
    ["link-local", "169.254.1.1"],
    ["link-local metadata", "169.254.169.254"],
    ["private 172.16/12", "172.31.255.254"],
    ["private 192.168/16", "192.168.0.1"],
    ["benchmarking", "198.18.0.1"],
    ["documentation", "203.0.113.7"],
    ["multicast", "224.0.0.251"],
    ["reserved", "240.0.0.1"],
    ["broadcast", "255.255.255.255"],
    ["IPv6 unspecified", "::"],
    ["IPv6 loopback", "::1"],
    ["IPv6 link-local", "fe80::1"],
    ["IPv6 unique-local", "fd12:3456:789a::1"],
    ["IPv6 multicast", "ff02::1"],
    ["IPv4-mapped private", "::ffff:10.0.0.1"],
    ["IPv4-mapped loopback", "::ffff:127.0.0.1"],
    ["IPv4-mapped public", "::ffff:8.8.8.8"],
    ["IPv4-mapped in hexadecimal", "::ffff:a00:1"],
    ["NAT64", "64:ff9b::a00:1"],
    ["6to4", "2002:a00:1::1"],
    ["Teredo", "2001:0:4136:e378:8000:63bf:3fff:fdd2"],
    ["IPv6 documentation", "2001:db8::1"],
    ["a host name", "agent.example"],
    ["an empty value", ""],
  ])("refuses %s", (_name, address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe("isLoopbackAddress", () => {
  it.each(["127.0.0.1", "127.255.255.254", "::1", "0:0:0:0:0:0:0:1"])("is true for %s", (address) => {
    expect(isLoopbackAddress(address)).toBe(true);
  });

  it.each(["10.0.0.1", "169.254.169.254", "0.0.0.0", "::", "::ffff:127.0.0.1", "8.8.8.8", "localhost"])(
    "is false for %s",
    (address) => {
      expect(isLoopbackAddress(address)).toBe(false);
    },
  );
});

describe("acceptsOutboundUrl", () => {
  it.each([
    "https://agent.example/hooks",
    "https://agent.example:8443/hooks?tenant=1",
    "https://8.8.8.8/hooks",
    "https://[2606:4700:4700::1111]:8443/hooks",
  ])("accepts %s", (value) => {
    expect(acceptsOutboundUrl(url(value))).toBe(true);
  });

  it.each([
    "http://agent.example/hooks",
    "ftp://agent.example/hooks",
    "https://user:secret@agent.example/hooks",
    "https://user@agent.example/hooks",
    "https://agent.example/hooks#fragment",
    "https://10.0.0.1/hooks",
    "https://10.0.0.1:8443/hooks",
    "https://169.254.169.254/hooks",
    "https://100.64.0.1/hooks",
    "https://127.0.0.1/hooks",
    "https://2130706433/hooks",
    "https://[::1]/hooks",
    "https://[fe80::1]/hooks",
    "https://[::ffff:10.0.0.1]/hooks",
    "https://localhost/hooks",
    "https://localhost./hooks",
    "https://LOCALHOST/hooks",
    "https://receiver.localhost/hooks",
    "http://localhost/hooks",
  ])("refuses %s", (value) => {
    expect(acceptsOutboundUrl(url(value))).toBe(false);
  });

  it("accepts loopback hosts only when the policy allows them, and plain HTTP only with its own switch", () => {
    for (const value of ["https://localhost/hooks", "https://127.0.0.1/hooks", "https://[::1]:4000/hooks"]) {
      expect(acceptsOutboundUrl(url(value), { allowLoopback: true })).toBe(true);
    }
    for (const value of ["http://localhost:4000/hooks", "http://127.0.0.1/hooks", "http://[::1]/hooks"]) {
      expect(acceptsOutboundUrl(url(value), { allowLoopback: true })).toBe(false);
      expect(acceptsOutboundUrl(url(value), { allowLoopbackHttp: true })).toBe(false);
      expect(acceptsOutboundUrl(url(value), { allowLoopback: true, allowLoopbackHttp: true })).toBe(true);
    }
    for (const value of ["http://agent.example/hooks", "http://10.0.0.1/hooks", "https://10.0.0.1/hooks"]) {
      expect(acceptsOutboundUrl(url(value), { allowLoopback: true, allowLoopbackHttp: true })).toBe(false);
    }
  });
});

describe("resolveOutboundDestinations", () => {
  const publicAnswers = [
    { address: "2606:4700:4700::1111", family: 6 },
    { address: "8.8.8.8", family: 4 },
  ];

  it("returns every answer in order, from one lookup, when all are public", async () => {
    const lookup = vi.fn(async () => publicAnswers);
    await expect(resolveOutboundDestinations(url("https://agent.example/hooks"), { lookup })).resolves.toEqual(
      publicAnswers,
    );
    expect(lookup).toHaveBeenCalledExactlyOnceWith("agent.example");
  });

  it("returns none of them when any one is not public", async () => {
    const lookup = async () => [...publicAnswers, { address: "10.0.0.1", family: 4 }];
    await expect(resolveOutboundDestinations(url("https://agent.example/hooks"), { lookup })).resolves.toEqual([]);
    await expect(
      resolveOutboundDestinations(url("https://agent.example/hooks"), { lookup: async () => [] }),
    ).resolves.toEqual([]);
  });
});

describe("resolveOutboundDestination", () => {
  it("returns the first answer when every answer is public", async () => {
    const lookup = vi.fn(async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);
    await expect(resolveOutboundDestination(url("https://agent.example/hooks"), { lookup })).resolves.toEqual({
      address: "8.8.8.8",
      family: 4,
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith("agent.example");
  });

  it.each([
    ["a private answer", [{ address: "10.0.0.1", family: 4 }]],
    [
      "a public answer followed by a link-local one",
      [
        { address: "8.8.8.8", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    ],
    ["a loopback answer", [{ address: "127.0.0.1", family: 4 }]],
    ["an IPv6 loopback answer", [{ address: "::1", family: 6 }]],
    ["an IPv4-mapped answer", [{ address: "::ffff:10.0.0.1", family: 6 }]],
    ["a unique-local answer", [{ address: "fd00::1", family: 6 }]],
    ["an answer that is not an address", [{ address: "internal.example", family: 4 }]],
    ["no answer", []],
  ])("returns null for %s", async (_name, addresses) => {
    await expect(
      resolveOutboundDestination(url("https://agent.example/hooks"), { lookup: async () => addresses }),
    ).resolves.toBeNull();
  });

  it("checks an address literal without a lookup", async () => {
    const lookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
    await expect(resolveOutboundDestination(url("https://10.0.0.1/hooks"), { lookup })).resolves.toBeNull();
    await expect(resolveOutboundDestination(url("https://[::ffff:10.0.0.1]/hooks"), { lookup })).resolves.toBeNull();
    await expect(resolveOutboundDestination(url("https://[2606:4700:4700::1111]/hooks"), { lookup })).resolves.toEqual({
      address: "2606:4700:4700::1111",
      family: 6,
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("accepts loopback answers only when asked to", async () => {
    const lookup = async () => [
      { address: "::1", family: 6 },
      { address: "127.0.0.1", family: 4 },
    ];
    const local = url("http://localhost:4000/hooks");
    await expect(resolveOutboundDestination(local, { lookup })).resolves.toBeNull();
    await expect(resolveOutboundDestination(local, { lookup, allowLoopback: true })).resolves.toEqual({
      address: "::1",
      family: 6,
    });
    await expect(
      resolveOutboundDestination(local, {
        lookup: async () => [{ address: "10.0.0.1", family: 4 }],
        allowLoopback: true,
      }),
    ).resolves.toBeNull();
  });

  it("lets a failed lookup reject", async () => {
    await expect(
      resolveOutboundDestination(url("https://agent.example/hooks"), {
        lookup: async () => {
          throw new Error("synthetic lookup failure");
        },
      }),
    ).rejects.toThrow("synthetic lookup failure");
  });
});

describe("pinnedRequestOptions", () => {
  it("answers every lookup with the checked address and keeps the host name for TLS", () => {
    const address = { address: "8.8.8.8", family: 4 };
    const options = pinnedRequestOptions(url("https://agent.example:8443/hooks"), address);
    expect(options).toMatchObject({ agent: false, family: 4, servername: "agent.example" });

    const single = vi.fn();
    options.lookup?.("another-name.example", {}, single);
    expect(single).toHaveBeenCalledExactlyOnceWith(null, "8.8.8.8", 4);
    const all = vi.fn();
    options.lookup?.("another-name.example", { all: true }, all);
    expect(all).toHaveBeenCalledExactlyOnceWith(null, [address]);
  });

  it("sends no server name for an address literal", () => {
    const options = pinnedRequestOptions(url("https://[2606:4700:4700::1111]/hooks"), {
      address: "2606:4700:4700::1111",
      family: 6,
    });
    expect(options.servername).toBeUndefined();
    expect(options.family).toBe(6);
  });
});
