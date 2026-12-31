// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { STRIPE_API_VERSION } from "../infrastructure/stripe-config/index.ts";
import { nextPage } from "./lib/corten-page.mjs";
import { mount, pay, stale } from "../deployables/corten-pilot/marketplace/src/views/checkout_page.js";

// The Corten marketplace's new-card step at checkout, checked here because the Corten pilot has no
// unit lane for its browser scripts.
const card = { publishableKey: "pk_test_fixture", amount: 2605, currency: "usd", defaults: null };

function checkout({ refusal } = {}) {
  document.body.innerHTML = `
    <form>
      <div><div id="skeleton"></div><div id="fields"></div></div>
      <div id="error" hidden><p id="error-text"></p></div>
      <input type="checkbox" name="savePaymentMethodForFuture" value="true">
      <input type="hidden" name="confirmationTokenId" value="">
      <button name="intent" value="confirm-checkout" data-commit="pay" disabled>Pay now</button>
    </form>`;
  const find = (selector) => document.querySelector(selector);
  const calls = [];
  let ready;
  const element = {
    on: (event, handler) => event === "ready" && (ready = handler),
    mount: () => ready(),
    destroy: vi.fn(),
  };
  const elements = {
    create: vi.fn(() => element),
    update: vi.fn(async () => void calls.push("update")),
    submit: vi.fn(async () => {
      calls.push("submit");
      return refusal ? { error: { message: refusal } } : {};
    }),
  };
  const stripe = {
    elements: vi.fn(() => elements),
    createConfirmationToken: vi.fn(async () => {
      calls.push("token");
      return { confirmationToken: { id: "ctoken_fixture" } };
    }),
  };
  window.Stripe = () => stripe;
  const form = find("form");
  const button = find("button");
  const token = find("[name=confirmationTokenId]");
  form.requestSubmit = vi.fn(() => void calls.push("send"));
  const parts = {
    fields: find("#fields"),
    skeleton: find("#skeleton"),
    error: find("#error"),
    error_text: find("#error-text"),
  };
  return {
    calls,
    stripe,
    elements,
    element,
    form,
    button,
    token,
    parts,
    save: find("[name=savePaymentMethodForFuture]"),
    open: () =>
      mount(
        parts.fields,
        parts,
        form,
        card,
        "The payment form did not load.",
        "Stripe could not complete it.",
        new AbortController().signal,
      ),
    press: () => {
      const event = { target: form, submitter: button, preventDefault: vi.fn() };
      return pay(event, token).then(() => event);
    },
  };
}

afterEach(() => {
  nextPage();
  delete window.Stripe;
});

describe("paying with a new card at checkout", () => {
  it("asks Stripe for nothing until Pay now, then sends consent, checks the card and makes the token in order", async () => {
    const view = checkout();
    await view.open();
    expect(view.stripe.elements).toHaveBeenCalledExactlyOnceWith({
      mode: "payment",
      amount: 2605,
      currency: "usd",
      captureMethod: "automatic",
      allowedPaymentMethodTypes: ["card"],
    });
    expect(view.elements.create).toHaveBeenCalledExactlyOnceWith("payment", {
      layout: { type: "accordion", defaultCollapsed: false },
      wallets: { applePay: "auto", googlePay: "auto", link: "never" },
    });
    expect(view.button.disabled).toBe(false);
    expect(view.calls).toEqual([]);

    view.save.checked = true;
    const event = await view.press();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(view.calls).toEqual(["update", "submit", "token", "send"]);
    expect(view.elements.update).toHaveBeenCalledExactlyOnceWith({ setupFutureUsage: "off_session" });
    // The token names the form's list, which Payments sends to Stripe with the payment.
    expect(view.stripe.createConfirmationToken).toHaveBeenCalledExactlyOnceWith({
      elements: view.elements,
      params: { metadata: { allowed_payment_method_types: "card" } },
    });
    expect(view.token.value).toBe("ctoken_fixture");
    expect(view.button.disabled).toBe(true);
  });

  it("makes no token and sends nothing when Stripe refuses the card, and says why", async () => {
    const view = checkout({ refusal: "Check the card number" });
    await view.open();
    await view.press();
    expect(view.calls).toEqual(["submit"]);
    expect(view.token.value).toBe("");
    expect(view.parts.error.hidden).toBe(false);
    expect(view.parts.error_text.textContent).toBe("Check the card number");
    expect(view.button.disabled).toBe(false);
  });

  it("says it could not complete, not the script's own words, when Stripe's script breaks", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = checkout();
    view.elements.submit = undefined;
    await view.open();
    await view.press();
    expect(view.calls).toEqual([]);
    expect(view.parts.error_text.textContent).toBe("Stripe could not complete it.");
    expect(view.button.disabled).toBe(false);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("says the form did not load, not that a payment failed, when Stripe's fields can't be drawn", async () => {
    const view = checkout();
    view.element.mount = () => {
      throw new Error("blocked");
    };
    await view.open();
    expect(view.parts.error.hidden).toBe(false);
    expect(view.parts.error_text.textContent).toBe("The payment form did not load.");
    expect(view.button.disabled).toBe(true);
  });

  it("asks for new totals when a payment choice changes, but not when the card is to be saved", () => {
    document.body.innerHTML = `
      <main data-checkout>
        <input type="checkbox" name="savePaymentMethodForFuture">
        <select name="paymentMethodType"></select>
      </main>`;
    const page = document.querySelector("main");
    stale({ target: document.querySelector("input") });
    expect(page.hasAttribute("data-stale")).toBe(false);
    stale({ target: document.querySelector("select") });
    expect(page.hasAttribute("data-stale")).toBe(true);
  });

  it("takes the earlier card fields down when the page draws them again", async () => {
    const view = checkout();
    await view.open();
    expect(view.element.destroy).not.toHaveBeenCalled();
    await view.open();
    expect(view.element.destroy).toHaveBeenCalledOnce();
    expect(view.elements.create).toHaveBeenCalledTimes(2);
    expect(view.calls).toEqual([]);
  });
});

describe("the Stripe.js the marketplace loads", () => {
  it("is the release the server's pinned Stripe API version names", async () => {
    vi.resetModules();
    const { loadStripe } = await import("../deployables/corten-pilot/marketplace/src/views/stripe.js");
    document.head.innerHTML = "";
    void loadStripe();
    const channel = STRIPE_API_VERSION.split(".").at(-1);
    expect(document.head.querySelector("script").src).toBe(`https://js.stripe.com/${channel}/stripe.js`);
  });
});
