// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remember, restore, restoreAny } from "../deployables/corten-pilot/marketplace/src/views/packing.js";

// The Corten marketplace's record of a shipment write whose answer may be lost, checked here because
// the Corten pilot has no unit lane for its browser scripts. The server's half (what a page says of
// an attempt it settled, refused or could not confirm) is in the pilot's own tests.
const ACCOUNT = "acc_seller";
const key = (shipment) => `shipment-mutation/v1:${ACCOUNT}:${shipment}`;
const keep = (shipment, attemptId) => sessionStorage.setItem(key(shipment), JSON.stringify({ attemptId }));

function write(attempt) {
  document.body.innerHTML = `
    <form><input type="hidden" data-submit value="${attempt}"><button>Mark shipped</button></form>
    <p id="unavailable" tabindex="-1" hidden>Nothing was sent.</p>`;
  const event = { target: document.querySelector("form"), preventDefault: vi.fn() };
  return { event, unavailable: document.querySelector("#unavailable") };
}

function check() {
  const field = () => ({ value: "" });
  return { form: { requestSubmit: vi.fn() }, attempt: field(), shipment: field() };
}

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("sending a shipment write", () => {
  it("keeps the form's attempt before the form goes", () => {
    const { event, unavailable } = write("attempt-1");
    remember(event, ACCOUNT, "shp_1", unavailable);
    expect(JSON.parse(sessionStorage.getItem(key("shp_1")))).toMatchObject({
      attemptId: "attempt-1",
      accountId: ACCOUNT,
      shipmentId: "shp_1",
    });
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(unavailable.hidden).toBe(true);
  });

  it("sends nothing and says so when the browser cannot keep the attempt", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    const { event, unavailable } = write("attempt-1");
    remember(event, ACCOUNT, "shp_1", unavailable);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(unavailable.hidden).toBe(false);
    expect(document.activeElement).toBe(unavailable);
  });
});

describe("the page after a shipment write", () => {
  it("asks nothing when no write is outstanding", () => {
    const page = check();
    restore(page, ACCOUNT, "shp_1", "", "");
    restoreAny(page, ACCOUNT, "", "", "");
    expect(page.form.requestSubmit).not.toHaveBeenCalled();
  });

  it("forgets the write its answer settles, and asks about nothing", () => {
    keep("shp_1", "attempt-1");
    const page = check();
    restore(page, ACCOUNT, "shp_1", "attempt-1", "");
    expect(sessionStorage.getItem(key("shp_1"))).toBeNull();
    expect(page.form.requestSubmit).not.toHaveBeenCalled();
  });

  it("asks once about a write whose answer was lost, and keeps it until it is settled", () => {
    keep("shp_1", "attempt-1");
    const page = check();
    restore(page, ACCOUNT, "shp_1", "", "");
    expect(page.attempt.value).toBe("attempt-1");
    expect(page.form.requestSubmit).toHaveBeenCalledOnce();
    // The page that checked it and could not confirm it does not ask again by itself.
    const checked = check();
    restore(checked, ACCOUNT, "shp_1", "", "attempt-1");
    expect(checked.form.requestSubmit).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(key("shp_1"))).not.toBeNull();
  });

  it("asks about a record it cannot read rather than ignoring it", () => {
    sessionStorage.setItem(key("shp_1"), "{");
    const page = check();
    restore(page, ACCOUNT, "shp_1", "", "");
    expect(page.attempt.value).toBe("unreadable");
    expect(page.form.requestSubmit).toHaveBeenCalledOnce();
  });
});

describe("the command center after a shipment write", () => {
  it("does not let one shipment's settled write hide another's outstanding one", () => {
    keep("shp_1", "attempt-1");
    keep("shp_2", "attempt-2");
    sessionStorage.setItem("shipment-mutation/v1:acc_other:shp_3", JSON.stringify({ attemptId: "attempt-3" }));
    const page = check();
    restoreAny(page, ACCOUNT, "shp_1", "attempt-1", "");
    expect(sessionStorage.getItem(key("shp_1"))).toBeNull();
    expect([page.shipment.value, page.attempt.value]).toEqual(["shp_2", "attempt-2"]);
    expect(page.form.requestSubmit).toHaveBeenCalledOnce();
    // Another account's record is never this seller's to ask about.
    keep("shp_2", "attempt-2");
    const checked = check();
    restoreAny(checked, ACCOUNT, "shp_2", "", "attempt-2");
    expect(checked.form.requestSubmit).not.toHaveBeenCalled();
  });

  it("does not let a write it could not confirm hide another shipment's", () => {
    keep("shp_1", "attempt-1");
    keep("shp_2", "attempt-2");
    const page = check();
    restoreAny(page, ACCOUNT, "shp_1", "", "attempt-1");
    expect([page.shipment.value, page.attempt.value]).toEqual(["shp_2", "attempt-2"]);
    expect(page.form.requestSubmit).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(key("shp_1"))).not.toBeNull();
  });
});
