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
      processor_redirect_url: "https://pay.example/c/pay/cs_test_a1B2#fragment",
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
