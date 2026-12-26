import { lookup as lookupDns } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import type { RequestOptions } from "node:https";
import { BlockList, isIP } from "node:net";

/**
 * The one place that decides which network destinations the platform calls when
 * the address was supplied from outside it (UCP platform profiles, agent webhook
 * callbacks). A destination is accepted only when every address it resolves to
 * is a public unicast address, and the request then connects to the address that
 * was checked, so a later DNS answer cannot select a different one.
 */
const specialUse = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  specialUse.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
] as const) {
  specialUse.addSubnet(address, prefix, "ipv6");
}
// Only global unicast IPv6 is public. Loopback, link-local, unique-local,
// IPv4-mapped and translated prefixes all sit outside 2000::/3.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const loopbackV4 = new BlockList();
loopbackV4.addSubnet("127.0.0.0", 8, "ipv4");
const loopbackV6 = new BlockList();
loopbackV6.addAddress("::1", "ipv6");

export type OutboundDestinationLookup = (hostname: string) => Promise<readonly LookupAddress[]>;

export type OutboundDestinationPolicy = Readonly<{
  /** Accept loopback hosts. Only local development and injected test transports set this. */
  allowLoopback?: boolean;
  /** Accept plain HTTP, and only to a loopback host. Has no effect without `allowLoopback`. */
  allowLoopbackHttp?: boolean;
}>;

/** The URL's host without the brackets an IPv6 literal carries. */
export function outboundHostAddress(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/** True for a public unicast IPv4 or IPv6 address literal. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !specialUse.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !specialUse.check(address, "ipv6");
}

/** True for 127.0.0.0/8 and ::1. An IPv4-mapped IPv6 form is not a loopback literal here. */
export function isLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return loopbackV4.check(address, "ipv4");
  return family === 6 && loopbackV6.check(address, "ipv6");
}

function isLoopbackName(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return name === "localhost" || name.endsWith(".localhost");
}

/**
 * The check that needs no network: scheme, credentials, fragment and any address
 * literal in the URL. A host name still has to pass `resolveOutboundDestination`
 * before anything connects to it.
 */
export function acceptsOutboundUrl(url: URL, policy: OutboundDestinationPolicy = {}): boolean {
  if (url.username || url.password || url.hash) return false;
  const host = outboundHostAddress(url);
  if (!host) return false;
  const literal = isIP(host) !== 0;
  const loopback = literal ? isLoopbackAddress(host) : isLoopbackName(host);
  if (url.protocol === "http:") {
    if (!(policy.allowLoopback && policy.allowLoopbackHttp && loopback)) return false;
  } else if (url.protocol !== "https:") {
    return false;
  }
  if (loopback) return policy.allowLoopback === true;
  return !literal || isPublicAddress(host);
}

/**
 * Resolve the URL's host once and return every address a request may connect
 * to, in the order of the answer. The list is empty when there is no answer or
 * any answer is not an accepted address. A failed lookup rejects. An address
 * literal is checked without a lookup.
 */
export async function resolveOutboundDestinations(
  url: URL,
  options: Readonly<{ lookup?: OutboundDestinationLookup; allowLoopback?: boolean }> = {},
): Promise<readonly LookupAddress[]> {
  const host = outboundHostAddress(url);
  const literal = isIP(host);
  const addresses = literal
    ? [{ address: host, family: literal }]
    : await (options.lookup ?? ((name) => lookupDns(name, { all: true })))(host);
  for (const { address } of addresses) {
    if (!isPublicAddress(address) && !(options.allowLoopback && isLoopbackAddress(address))) return [];
  }
  return addresses.map(({ address }) => ({ address, family: isIP(address) }));
}

/** The first of `resolveOutboundDestinations`, or `null` when there is none. */
export async function resolveOutboundDestination(
  url: URL,
  options: Readonly<{ lookup?: OutboundDestinationLookup; allowLoopback?: boolean }> = {},
): Promise<LookupAddress | null> {
  return (await resolveOutboundDestinations(url, options))[0] ?? null;
}

/**
 * Request options that connect to `address` and nowhere else: no shared agent,
 * and a lookup that answers only with the checked address. TLS still verifies
 * the certificate against the URL's host name.
 */
export function pinnedRequestOptions(
  url: URL,
  address: LookupAddress,
): Pick<RequestOptions, "agent" | "family" | "lookup" | "servername"> {
  return {
    agent: false,
    family: address.family,
    servername: isIP(outboundHostAddress(url)) ? undefined : url.hostname,
    lookup: (_hostname, options, callback) => {
      if (options.all) callback(null, [address]);
      else callback(null, address.address, address.family);
    },
  };
}
