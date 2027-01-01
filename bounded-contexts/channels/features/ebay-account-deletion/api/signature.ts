import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { EbayApplicationKeyAuthorityConfiguration } from "../domain/configuration";
import type { EbayNotificationKeyNames } from "../read-model/key-names";
import type { ProviderKeyAuthorityOutcome, ProviderSignatureRefusal } from "@chase-sets/http/provider-errors";
import { createInMemoryRateLimiter } from "@chase-sets/http/rate-limit";

const EBAY_OAUTH_GRANT_TYPE = "client_credentials";
const EBAY_OAUTH_SCOPE = "https://api.ebay.com/oauth/api_scope";

const keyLifetimeMs = 3_600_000;
const refusedLifetimeMs = 600_000;
const maximumNames = 128;
/** eBay signs with a few keys, and every question counts toward the application's call limit at eBay. */
const questionsPerMinute = 5;

export class EbayDeletionBoundaryError extends Error {
  constructor(public readonly status: 408 | 413) {
    super("ebay_account_deletion_body_invalid");
  }
}

async function deadline<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new EbayDeletionBoundaryError(408));
        }, 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

async function readBody(body: ReadableStream<Uint8Array> | null, signal: AbortSignal) {
  if (signal.aborted) throw new EbayDeletionBoundaryError(408);
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (signal.aborted) throw new EbayDeletionBoundaryError(408);
      if (part.done) return Buffer.concat(chunks);
      size += part.value.byteLength;
      if (size > 64 * 1024) {
        cancel();
        throw new EbayDeletionBoundaryError(413);
      }
      chunks.push(part.value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function readEbayDeletionBody(request: Request) {
  return deadline((signal) => readBody(request.body, signal));
}

function base64(value: unknown): Buffer {
  if (
    typeof value !== "string" ||
    !value ||
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  )
    throw new Error();
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error();
  return bytes;
}

function normalizeAlgorithm(value: unknown) {
  if (typeof value !== "string") return null;
  const normalized = value.toUpperCase();
  return normalized === "ECDSA" || normalized === "EC" ? "ECDSA" : null;
}

type EbaySignatureDigest = "sha1" | "sha256";

// eBay signs these notices with ECDSA over SHA1. The fetched key names the digest, so the header can't choose it.
function normalizeDigest(value: unknown): EbaySignatureDigest | null {
  if (typeof value !== "string") return null;
  const normalized = value.toUpperCase();
  if (normalized === "SHA1" || normalized === "SHA-1") return "sha1";
  return normalized === "SHA256" || normalized === "SHA-256" ? "sha256" : null;
}

export type EbayDeletionSignature = Readonly<{ kid: string; digest: EbaySignatureDigest; signature: Buffer }>;

export function parseEbayDeletionSignature(
  header: string | undefined,
): EbayDeletionSignature | Readonly<{ refusal: ProviderSignatureRefusal }> {
  if (!header) return { refusal: "header-missing" };
  try {
    if (Buffer.byteLength(header) > 8 * 1024) return { refusal: "header-invalid" };
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64(header)));
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== "alg,digest,kid,signature" ||
      normalizeAlgorithm(value.alg) === null ||
      typeof value.kid !== "string" ||
      value.kid === "." ||
      value.kid === ".." ||
      !/^[\x21-\x7e]{1,256}$/.test(value.kid)
    )
      return { refusal: "header-invalid" };
    const digest = normalizeDigest(value.digest);
    if (!digest) return { refusal: "digest-unsupported" };
    return { kid: value.kid, digest, signature: base64(value.signature) };
  } catch {
    return { refusal: "header-invalid" };
  }
}

class EbayAuthorityRefusal extends Error {
  constructor(public readonly status: number) {
    super("authority_refused");
  }
}

/** A map that holds the newest names only. */
function keep<T>(names: Map<string, T>, name: string, value: T) {
  names.delete(name);
  if (names.size >= maximumNames) names.delete(names.keys().next().value!);
  names.set(name, value);
}

type EbayNotificationKey = Readonly<{ key: KeyObject; digest: EbaySignatureDigest }>;

export function createEbayDeletionKeyAuthority(
  config: EbayApplicationKeyAuthorityConfiguration | null,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
  storedNames: EbayNotificationKeyNames | null = null,
) {
  let token: { value: string; refreshAt: number } | undefined;
  let tokenFlight: Promise<string> | undefined;
  /** An expired key stays, because its name is one that eBay knows. */
  const keys = new Map<string, EbayNotificationKey & { expiresAt: number }>();
  /** Names that an earlier process stored. */
  const earlier = new Set<string>();
  let earlierFlight: Promise<void> | undefined;
  /** Fetched keys whose name this process stored. A key fetched again is stored again. */
  const stored = new WeakSet<KeyObject>();
  /** Until when eBay is not asked again about a name it did not know. */
  const refused = new Map<string, number>();
  /** New names share one limit. Each known name has its own, so new names never use it up. */
  const questions = createInMemoryRateLimiter({ max: questionsPerMinute, windowMs: 60_000, now });
  const flights = new Map<string, Promise<EbayNotificationKey>>();
  const host = config?.environment === "production" ? "https://api.ebay.com" : "https://api.sandbox.ebay.com";

  async function request(path: string, init: RequestInit) {
    return deadline(async (signal) => {
      const response = await fetcher(host + path, { ...init, signal, redirect: "error" });
      const bytes = await readBody(response.body, signal);
      if (!response.ok) throw new EbayAuthorityRefusal(response.status);
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
    });
  }

  /** Without the stored names the process starts with none, as on its first day. */
  function readEarlierNames() {
    if (earlierFlight || !storedNames || questions.check("stored names").limited) return earlierFlight;
    earlierFlight = deadline(() => storedNames.read()).then(
      (names) => names.forEach((name) => earlier.add(name)),
      () => {
        earlierFlight = undefined;
        console.warn("[channels] the names of eBay's notification keys could not be read");
      },
    );
    return earlierFlight;
  }

  return {
    /** Call it once a notice signed with this key is stored. It never throws. */
    async keepName(name: string) {
      const key = keys.get(name)?.key;
      if (!storedNames || !key || stored.has(key)) return;
      stored.add(key);
      try {
        await deadline(() => storedNames.keep(name));
      } catch {
        stored.delete(key);
        console.warn("[channels] the name of an eBay notification key could not be stored");
      }
    },
    async verify(value: unknown, signature: EbayDeletionSignature) {
      const outcomes: { tokenMint: ProviderKeyAuthorityOutcome; keyFetch: ProviderKeyAuthorityOutcome } = {
        tokenMint: "not-attempted",
        keyFetch: "not-attempted",
      };
      if (!config) return { status: "unavailable" as const, ...outcomes };
      if (!keys.has(signature.kid)) await readEarlierNames();
      const fetchedBefore = keys.get(signature.kid);
      const cached = fetchedBefore && fetchedBefore.expiresAt > now() ? fetchedBefore : undefined;
      const known = fetchedBefore !== undefined || earlier.has(signature.kid);
      let authority: EbayNotificationKey;
      try {
        if (cached) authority = cached;
        else {
          let flight = flights.get(signature.kid);
          if (!flight) {
            // Neither says that the notice is false, so eBay is asked to send it again.
            if ((refused.get(signature.kid) ?? 0) > now())
              return { status: "unavailable" as const, ...outcomes, keyFetch: "refused" as const };
            if (questions.check(known ? `known ${signature.kid}` : "unknown").limited)
              return { status: "unavailable" as const, ...outcomes, keyFetch: "limited" as const };
            flight = (async () => {
              let accessToken = token && token.refreshAt > now() ? token.value : undefined;
              if (!accessToken) {
                if (!tokenFlight) {
                  tokenFlight = (async () => {
                    outcomes.tokenMint = "unavailable";
                    const result = await request("/identity/v1/oauth2/token", {
                      method: "POST",
                      headers: {
                        Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
                        "Content-Type": "application/x-www-form-urlencoded",
                      },
                      body: new URLSearchParams({
                        grant_type: EBAY_OAUTH_GRANT_TYPE,
                        scope: EBAY_OAUTH_SCOPE,
                      }).toString(),
                    });
                    if (
                      typeof result.access_token !== "string" ||
                      !/^[\x21-\x7e]+$/.test(result.access_token) ||
                      typeof result.expires_in !== "number" ||
                      !Number.isSafeInteger(result.expires_in) ||
                      result.expires_in <= 0
                    )
                      throw new Error();
                    token = { value: result.access_token, refreshAt: now() + (result.expires_in - 300) * 1000 };
                    outcomes.tokenMint = "succeeded";
                    return token.value;
                  })().finally(() => {
                    tokenFlight = undefined;
                  });
                }
                accessToken = await tokenFlight;
              }
              outcomes.keyFetch = "unavailable";
              const result = await request(
                `/commerce/notification/v1/public_key/${encodeURIComponent(signature.kid)}`,
                {
                  headers: { Authorization: `Bearer ${accessToken}` },
                },
              ).catch((error) => {
                // eBay answers 404 for a name it does not have and 400 for one it cannot read, which a known name isn't.
                const status = error instanceof EbayAuthorityRefusal ? error.status : null;
                if (status === 404 || (status === 400 && !known)) {
                  keys.delete(signature.kid);
                  earlier.delete(signature.kid);
                  keep(refused, signature.kid, now() + refusedLifetimeMs);
                }
                throw error;
              });
              const digest = normalizeDigest(result.digest);
              if (normalizeAlgorithm(result.algorithm) === null || !digest || typeof result.key !== "string")
                throw new Error();
              const der = base64(result.key.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, ""));
              const fetched = createPublicKey({ key: der, format: "der", type: "spki" });
              if (fetched.asymmetricKeyType !== "ec") throw new Error();
              outcomes.keyFetch = "succeeded";
              keep(keys, signature.kid, { key: fetched, digest, expiresAt: now() + keyLifetimeMs });
              return { key: fetched, digest };
            })().finally(() => {
              flights.delete(signature.kid);
            });
            flights.set(signature.kid, flight);
          }
          authority = await flight;
        }
      } catch (error) {
        if (error instanceof EbayAuthorityRefusal) {
          if (outcomes.keyFetch === "unavailable") outcomes.keyFetch = "refused";
          else if (outcomes.tokenMint === "unavailable") outcomes.tokenMint = "refused";
        }
        return { status: "unavailable" as const, ...outcomes };
      }
      if (authority.digest !== signature.digest)
        return { status: "invalid" as const, refusal: "digest-mismatch" as const, ...outcomes };
      try {
        const valid = verify(
          authority.digest,
          Buffer.from(JSON.stringify(value), "utf8"),
          { key: authority.key, dsaEncoding: "der" },
          signature.signature,
        );
        if (valid) return { status: "verified" as const, ...outcomes };
      } catch {
        /* A signature that cannot be read is refused like one that does not match. */
      }
      return { status: "invalid" as const, refusal: "signature-mismatch" as const, ...outcomes };
    },
  };
}
