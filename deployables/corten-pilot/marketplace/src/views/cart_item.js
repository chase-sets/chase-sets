// @ts-check
/** @import { ElementId } from "corten" */
// A cart line's quantity: the kit's NumberField, stepped or typed, is sent as soon as it changes,
// as marketplace's QuantityStepper writes on each change. One goes at a time: the page an answer leads
// to cuts off a write still out. A change made meanwhile goes after it, as where the buyer ended.
// Without this script the field's form has its own Update quantity button, which the form's
// stylesheet puts away once this script has marked the form as sending itself.
//
// Check out is a plain form, and pressing it is what leaves the quantity field: the browser sends the
// quantity and the checkout together, and the checkout can get there first. So it waits here until the
// cart is drawn with every write in it, and stays on the cart when one of them was not made.

/** The quantities to send or sent, by their form's id, until the cart is drawn with them. @type {Map<string, number>} */
const wanted = new Map();
/** The one last sent, by its form's id, so that a cart that keeps another is not asked for ever. @type {Map<string, number>} */
const sent = new Map();
/** Watches the writes that are out. @type {AbortController | null} */
let watching = null;
/** A write got no answer since they went. */
let lost = false;
/** Another page is being loaded in this one's place, so nothing more is sent from here. */
let leaves = false;

/**
 * The Check out waiting for them: what it sends, the line writes it waits for, and what ends the wait,
 * saying so or not.
 * @typedef {{ sends: Fields, writes: Set<string>, end: (unconfirmed: boolean) => void }} Waiting
 */
/** @typedef {[name: string, value: string][]} Fields */
/** @type {Waiting | null} */
let waiting = null;

/** How long Check out waits for a write that is not answered, in milliseconds. */
const PATIENCE = 15_000;

/**
 * The script is here, so a change sends itself and Update quantity has nothing left to do. A form
 * drawn after a write that did not apply keeps the button, as a plain way to send it again.
 * @param {HTMLFormElement} form
 */
export function sendsItself(form) {
  if (!form.hasAttribute("data-unsaved")) form.setAttribute("data-sends-itself", "");
}

/**
 * A write got no answer: Update quantity comes back, so the buyer can send it again.
 * @param {HTMLFormElement} form
 */
export function unsent(form) {
  form.removeAttribute("data-sends-itself");
}

/**
 * The quantity changed: send its form, or say why the browser will not.
 * @param {Event} event
 */
export function commit(event) {
  const field = event.target;
  if (!(field instanceof HTMLInputElement) || field.type !== "number") return;
  if (!field.checkValidity()) {
    field.reportValidity();
    return;
  }
  field.form?.requestSubmit();
}

/**
 * A quantity is sent, by a change, Enter or its button: at once, or after the write that is out.
 * @param {SubmitEvent} event
 * @param {HTMLFormElement} form
 */
export function inTurn(event, form) {
  const quantity = Number(new FormData(form).get("quantity"));
  wanted.set(form.id, quantity);
  if (out().length) event.preventDefault();
  else sent.set(form.id, quantity);
  watch();
}

/**
 * Check out, or a lower price, is pressed: it goes on by itself when the cart holds what it shows, and
 * otherwise once the cart is drawn with every write in it. A second press changes nothing.
 * @param {SubmitEvent} event
 * @param {HTMLFormElement} pressed
 * @param {ElementId} unconfirmed what says that a write was not confirmed, out of sight until then
 */
export function checkOut(event, pressed, unconfirmed) {
  if (waiting) {
    event.preventDefault();
    return;
  }
  const fields = quantities();
  const wrong = fields.find((field) => !field.checkValidity());
  if (wrong) {
    event.preventDefault();
    wrong.reportValidity();
    return;
  }
  for (const field of fields) if (!drawnWith(field, Number(field.value))) field.form?.requestSubmit();
  if (!out().length) return;
  event.preventDefault();
  hold(sentBy(pressed), unconfirmed);
  watch();
  look();
}

/**
 * Check out waits, for the cart to be drawn with every write in it.
 * @param {Fields} sends @param {ElementId} unconfirmed
 */
function hold(sends, unconfirmed) {
  const said = document.getElementById(unconfirmed);
  if (said) said.hidden = true;
  const patience = setTimeout(() => waiting?.end(true), PATIENCE);
  waiting = {
    sends,
    writes: new Set(),
    end(notConfirmed) {
      waiting = null;
      leaves = false;
      clearTimeout(patience);
      pressedFor(sends)?.removeAttribute("aria-busy");
      const now = document.getElementById(unconfirmed);
      if (now) now.hidden = !notConfirmed;
    },
  };
  showWaiting();
}

/** Marks the button that was pressed as busy: a cart drawn while Check out waits comes without the mark. */
function showWaiting() {
  const button = waiting && pressedFor(waiting.sends);
  if (button && button.getAttribute("aria-busy") !== "true") button.setAttribute("aria-busy", "true");
}

/** The cart's quantity fields that can be changed. */
const quantities = () =>
  /** @type {HTMLInputElement[]} */ (Array.from(document.querySelectorAll("main input[data-quantity]:enabled")));

/** The cart's writes that are out: the runtime marks a form, or the button that sent it, until the answer is drawn. */
const out = () =>
  /** @type {HTMLFormElement[]} */ (
    Array.from(
      document.querySelectorAll(
        'main form[data-patch][aria-busy="true"], main form[data-patch]:has([aria-busy="true"])',
      ),
    )
  );

/** Whether the server drew `field` with `quantity`. @param {HTMLInputElement} field @param {number} quantity */
const drawnWith = (field, quantity) => Number(field.defaultValue) === quantity;

/** What `form` sends. @param {HTMLFormElement} form @returns {Fields} */
const sentBy = (form) => Array.from(new FormData(form), ([name, value]) => [name, String(value)]);

/** Whether `sends` takes the lower price offered. @param {Fields} sends */
const takesOffer = (sends) => sends.some(([name, value]) => name === "offer" && value === "accepted");

/** The cart's forms that check out: Check out, and the lower price. */
const checksOut = () =>
  /** @type {HTMLFormElement[]} */ (Array.from(document.querySelectorAll("main form[data-checks-out]")));

/** The button on the cart as it is now that sends the like of `sends`. @param {Fields} sends */
const pressedFor = (sends) =>
  checksOut()
    .find((form) => takesOffer(sentBy(form)) === takesOffer(sends))
    ?.querySelector("button");

/** Looks at the cart each time a write goes, ends or draws, until all of them are drawn. */
function watch() {
  if (watching) return;
  watching = new AbortController();
  const { signal } = watching;
  lost = false;
  leaves = false;
  const seen = new MutationObserver(lookSoon);
  seen.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-busy"] });
  signal.addEventListener("abort", () => seen.disconnect());
  document.addEventListener("corten:error", () => (lost = true), { signal });
  addEventListener("pagehide", forget, { signal });
  const { navigation } = /** @type {{ navigation?: Navigation }} */ (window);
  navigation?.addEventListener(
    "navigate",
    (event) => {
      if (event.destination.sameDocument || event.downloadRequest !== null) return;
      // Once every listener has had it: one that nothing here draws loads a page.
      setTimeout(() => {
        if (!signal.aborted && !event.signal.aborted && !navigation.transition) leaves = true;
      });
    },
    { signal },
  );
}

/** The page is left, and may be shown again as it was: nothing waits on it then. */
function forget() {
  watching?.abort();
  watching = null;
  wanted.clear();
  sent.clear();
  waiting?.end(false);
}

/** Looks once what is going on now has said whether it loads another page. */
const lookSoon = () => void setTimeout(look);

/** Whether a write was refused or got no answer, as the cart says. */
const failed = () => lost || !!document.querySelector("main [data-attempt]");

function look() {
  if (!watching || leaves) return;
  showWaiting();
  const writes = out();
  for (const form of writes) if (!new FormData(form).has("quantity")) waiting?.writes.add(nameOf(form));
  if (writes.length) return;
  // The redirect a write is answered with is a navigation of its own, whose page is not in yet.
  const { navigation } = /** @type {{ navigation?: Navigation }} */ (window);
  if (navigation?.transition) {
    navigation.transition.finished.then(lookSoon, lookSoon);
    return;
  }
  // Without that API the page a write leads to is on its way to be loaded, and this one is left.
  if (navigation || failed()) settle();
}

/** Which line write `form` is: where it posts, and the line. @param {HTMLFormElement} form */
const nameOf = (form) => `${form.getAttribute("action")} ${new FormData(form).get("line_id")}`;

/** What was out is answered and drawn: the next quantity goes, or Check out when there is none. */
function settle() {
  watching?.abort();
  watching = null;
  let made = !failed();
  /** @type {HTMLInputElement[]} */
  const left = [];
  for (const field of quantities()) {
    const id = field.form?.id ?? "";
    const quantity = wanted.get(id);
    if (quantity === undefined || drawnWith(field, quantity)) wanted.delete(id);
    else if (sent.get(id) === quantity) made = false;
    else left.push(field);
  }
  const [next] = left;
  if (made && next?.form) {
    next.value = String(wanted.get(next.form.id));
    next.form.requestSubmit();
    return;
  }
  // The cart says why the last one was not made; the others stay as typed, with their button to send them.
  for (const field of left) {
    if (!field.form) continue;
    field.value = String(wanted.get(field.form.id));
    unsent(field.form);
  }
  wanted.clear();
  sent.clear();
  if (!waiting) return;
  const { sends, writes, end } = waiting;
  const refused = !lost && failed();
  const forms = /** @type {HTMLFormElement[]} */ (Array.from(document.querySelectorAll("main form")));
  // A line write that applied took its form with it: the line is gone, or locked.
  made &&= !forms.some((one) => writes.has(nameOf(one)));
  end(!made && !refused);
  // A cart that can no longer check out says what it needs in place of the button.
  const [form] = checksOut();
  if (made && form) go(form.action, sends);
}

/**
 * Sends Check out as it was pressed. The costs it was drawn beside were for the cart before the
 * write, so only a choice made on them still names them, for the server to hold it to.
 * @param {string} action @param {Fields} sends
 */
function go(action, sends) {
  const chosen = takesOffer(sends);
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  form.hidden = true;
  for (const [name, value] of sends) {
    if (name === "snapshot" && !chosen) continue;
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = name;
    field.value = value;
    form.append(field);
  }
  document.body.append(form);
  form.submit();
}
