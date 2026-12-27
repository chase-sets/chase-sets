import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHASE_SETS_INTERNAL_API_ORIGIN_ENV,
  CHASE_SETS_TRUST_FORWARDED_HEADERS_ENV,
  PLATFORM_INTERNAL_AUTH_HEADER,
} from "@chase-sets/platform-runtime/http";
import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import { createInternalAuthRequestApiClient } from "./api-client";

const CONTACT_URL = "https://api.internal.test/api/auth/guest-checkout/contact";
const contact = { email: "buyer@example.com", displayName: "Buyer Example" };

function answering(response: () => Response) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function guestRequest() {
  return new Request("https://app.test/checkout/payments/pay_1", {
    headers: { cookie: "chase_sets_guest_checkout=gst_1", "x-forwarded-for": "203.0.113.7" },
  });
}

beforeEach(() => {
  vi.stubEnv("PLATFORM_INTERNAL_AUTH_SECRET", "server-secret");
  vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.internal.test");
  vi.stubEnv(CHASE_SETS_TRUST_FORWARDED_HEADERS_ENV, "true");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the internal guest contact client", () => {
  it.each([
    ["reads", "GET", null],
    ["saves", "POST", contact],
  ] as const)(
    "%s the guest's contact with the internal capability and the guest's cookie, address and site",
    async (_name, method, body) => {
      const answer = { contactEmail: contact.email, contactName: contact.displayName };
      const fetch = answering(() => Response.json(answer));
      const api = createInternalAuthRequestApiClient(guestRequest());

      const result = body ? await api.bindGuestCheckoutContact(body) : await api.getGuestCheckoutContact();

      expect(result).toEqual(answer);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0]!;
      const headers = new Headers(init?.headers);
      expect(url).toBe(CONTACT_URL);
      expect(init?.method ?? "GET").toBe(method);
      expect(init?.body ? JSON.parse(String(init.body)) : null).toEqual(body);
      expect(headers.get(PLATFORM_INTERNAL_AUTH_HEADER)).toBe("server-secret");
      expect(headers.get("cookie")).toBe("chase_sets_guest_checkout=gst_1");
      expect(headers.get("x-forwarded-for")).toBe("203.0.113.7");
      expect(headers.get("x-forwarded-host")).toBe("app.test");
      expect(headers.get("x-forwarded-proto")).toBe("https");
      expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("auth");
    },
  );

  it("refuses to start in production without an explicit internal secret", () => {
    vi.stubEnv("PLATFORM_INTERNAL_AUTH_SECRET", undefined);
    vi.stubEnv("NODE_ENV", "production");

    expect(() => createInternalAuthRequestApiClient(guestRequest())).toThrow(
      "PLATFORM_INTERNAL_AUTH_SECRET is required",
    );
  });

  it("hands the caller Auth's status and code when it refuses, and no body it cannot read", async () => {
    const refusal = { error: { code: "guest_contact_locked", message: "The contact is already used." } };
    answering(() => Response.json(refusal, { status: 409 }));
    await expect(
      createInternalAuthRequestApiClient(guestRequest()).bindGuestCheckoutContact(contact),
    ).rejects.toMatchObject({ status: 409, body: refusal });

    answering(() => new Response("Bad gateway", { status: 502 }));
    await expect(createInternalAuthRequestApiClient(guestRequest()).getGuestCheckoutContact()).rejects.toMatchObject({
      status: 502,
      body: null,
    });
  });
});
