import { describe, expect, it, vi } from "vitest";
import { stringifyAgentAnswer } from "./agent-answers";
import { createPostgresUcpIdempotencyStore } from "./ucp";

const cleaned = (answer: unknown) => JSON.parse(stringifyAgentAnswer(answer)) as unknown;

describe("stringifyAgentAnswer", () => {
  it("empties every client secret field, however deep and however it is spelled", () => {
    expect(
      cleaned({
        processor_client_secret: "anything",
        list: [{ processorClientSecret: "anything", clientSecret: "anything", client_secret: "" }],
        status: "pending-confirmation",
      }),
    ).toEqual({
      processor_client_secret: null,
      list: [{ processorClientSecret: null, clientSecret: null, client_secret: null }],
      status: "pending-confirmation",
    });
  });

  it.each(["pi_1Ab_secret_2Cd", "seti_1Ab_secret_2Cd", "cs_test_a1B2_secret_c3D4%2F", "accs_secret__1Ab2Cd"])(
    "removes %s from any field and from a sentence",
    (secret) => {
      expect(cleaned({ reference: secret, message: `Use ${secret} now` })).toEqual({
        reference: "[removed]",
        message: "Use [removed] now",
      });
    },
  );

  it("empties the provider's own address for a payment, and not the hosted page that saves a payment method", () => {
    const url = "https://provider.example/next";
    expect(
      cleaned({
        payment: { payment_id: "pay_1", processor_redirect_url: url, buyer_action: { kind: "confirm", url } },
        funding: { processorRedirectUrl: url },
        payment_authentication_url: url,
        setup: { setup_reference_id: "spr_1", processor_redirect_url: url },
        url,
      }),
    ).toEqual({
      payment: { payment_id: "pay_1", processor_redirect_url: null, buyer_action: { kind: "confirm", url: null } },
      funding: { processorRedirectUrl: null },
      payment_authentication_url: null,
      setup: { setup_reference_id: "spr_1", processor_redirect_url: url },
      url,
    });
  });

  it.each([
    "https://hooks.stripe.com/redirect/authenticate/src_1Ab?client_secret=src_client_secret_2Cd&source_redirect_slug=x",
    "https://hooks.stripe.com/3d_secure_2/hosted?payment_intent=pi_1Ab&payment_intent_client_secret=pi_1Ab_secret_2Cd",
    "https://provider.example/go?to=%2Fpay%3Fclient_secret%3Danything",
  ])("takes out the whole address %s and never a part of it", (secretAddress) => {
    expect(
      cleaned({
        url: secretAddress,
        list: [secretAddress],
        setup: { setup_reference_id: "spr_1", processor_redirect_url: secretAddress },
        message: `Open ${secretAddress} now`,
      }),
    ).toEqual({
      url: null,
      list: [null],
      setup: { setup_reference_id: "spr_1", processor_redirect_url: null },
      message: "Open [removed] now",
    });
  });

  it("cleans JSON that is held as a text", () => {
    const text = JSON.stringify({ payment: { payment_id: "pay_1", processor_client_secret: "anything" } });
    expect(cleaned({ content: [{ type: "text", text }] })).toEqual({
      content: [
        { type: "text", text: JSON.stringify({ payment: { payment_id: "pay_1", processor_client_secret: null } }) },
      ],
    });
  });

  it("leaves everything else as it is", () => {
    const answer = {
      processor_client_secret: null,
      url: "https://pay.example/c/pay/cs_test_a1B2#fragment",
      picture: "https://pictures.example/sld_secret_lair.png",
      processor_payment_reference: "pi_1Ab",
      schema: { properties: { client_secret: { type: "string" } } },
      note: "[client_secret is never accepted",
      amount: "10.00",
    };
    expect(cleaned(answer)).toEqual(answer);
    expect(cleaned(undefined)).toBeNull();
  });
});

it("stores a repeatable answer without its client secret", async () => {
  const query = vi.fn(async (_sql: string, _values: readonly unknown[]) => ({ rows: [], rowCount: 1 }));
  const store = createPostgresUcpIdempotencyStore<unknown>({ query } as never);
  const record = {
    key: "key",
    requestHash: "hash",
    status: "completed" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    response: { payment: { payment_id: "pay_1", processor_client_secret: "anything" } },
  };
  await store.complete(record);
  await store.put(record);

  const stored = JSON.stringify({ payment: { payment_id: "pay_1", processor_client_secret: null } });
  expect(query.mock.calls.map(([, values]) => values[2])).toEqual([stored, stored]);
});
