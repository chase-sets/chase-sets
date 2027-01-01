import { describe, expect, it } from "vitest";
import { ProviderAdapterError } from "@chase-sets/http/provider-errors";
import { loggableProviderFailure } from "./provider-failure";

const logged = (code?: string) =>
  loggableProviderFailure(new ProviderAdapterError("unknown", "the provider's words", 400, false, code));

describe("what the log keeps of a provider's failure", () => {
  it.each([undefined, "card_declined", "idempotency_conflict", "21211"])("keeps a code: %s", (code) => {
    expect(logged(code)).toEqual({ category: "unknown", providerStatus: 400, providerCode: code });
  });

  it.each(["Jane Doe's card was refused", "pi_1_secret_abc", "x".repeat(65), ""])("drops other text: %s", (code) => {
    expect(logged(code)).toEqual({ category: "unknown", providerStatus: 400, providerCode: "[unreadable]" });
  });
});
