import { describe, expect, it } from "vitest";
import { createSellerSignIn } from "../domain/seller-sign-in";

describe("seller-local sign-in recovery", () => {
  it("reports a recovery once, only after this connection was seen signed out", () => {
    const signIn = createSellerSignIn();
    signIn.observe("a", true);
    expect(signIn.take("a")).toBe(false);
    signIn.observe("a", false);
    signIn.observe("b", true);
    expect(signIn.take("a")).toBe(false);
    expect(signIn.take("b")).toBe(false);
    signIn.observe("a", true);
    signIn.observe("a", true);
    expect(signIn.take("a")).toBe(true);
    expect(signIn.take("a")).toBe(false);
  });
  it("treats a later signed-out read as overriding an unsent recovery", () => {
    const signIn = createSellerSignIn();
    signIn.observe("a", false);
    signIn.observe("a", true);
    signIn.observe("a", false);
    expect(signIn.take("a")).toBe(false);
  });
  it("arms on a server sign-in hold without dropping a recovery that is still unsent", () => {
    const signIn = createSellerSignIn();
    signIn.held("a");
    signIn.observe("a", true);
    signIn.held("a");
    expect(signIn.take("a")).toBe(true);
    signIn.held("a");
    expect(signIn.take("a")).toBe(false);
  });
});
