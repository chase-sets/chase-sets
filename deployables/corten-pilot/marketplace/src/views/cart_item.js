// @ts-check
/** @import { ElementId } from "corten" */
// A cart line's quantity: the kit's NumberField, stepped or typed, is sent as soon as it changes,
// as marketplace's QuantityStepper writes on each change. The form is data-patch, so a change made
// while a write is out waits, and goes as one write of where the buyer ended once it is answered.
// Without this script the field's form has its own Update quantity button, which the form's
// stylesheet puts away once this script has marked the form as sending itself.
//
// Check out is a plain form, and pressing it is what leaves the quantity field: the browser sends the
// quantity and the checkout together, and the checkout can get there first. So it waits here until the
// cart is drawn with every write in it, and stays on the cart when one of them was not made.

/** The quantities sent, by their form's id, until the cart is drawn with them. @type {Map<string, number>} */
const wanted = new Map();
/** Those sent a second time, so that a cart that keeps another quantity is not asked for ever. @type {Set<string>} */
const again = new Set();
/** Watches the writes that are out. @type {AbortController | null} */
let watching = null;
/** A write got no answer since they went. */
let lost = false;

/**
 * The Check out waiting for them: the form as it was pressed, the line writes it waits for, and what
 * ends the wait, saying so or not.
 * @typedef {{ form: HTMLFormElement, writes: Set<string>, end: (unconfirmed: boolean) => void }} Waiting
 */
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
  send(field);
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
  for (const field of fields)
    if (field.form && !wanted.has(field.form.id) && !drawnWith(field, Number(field.value))) send(field);
  if (!out().length) return;
  event.preventDefault();

  const form = /** @type {HTMLFormElement} */ (pressed.cloneNode(true));
  const button = event.submitter;
  button?.setAttribute("aria-busy", "true");
  const said = document.getElementById(unconfirmed);
  if (said) said.hidden = true;
  const patience = setTimeout(() => waiting?.end(true), PATIENCE);
  waiting = {
    form,
    writes: new Set(),
    end(notConfirmed) {
      waiting = null;
      clearTimeout(patience);
      button?.removeAttribute("aria-busy");
      const now = document.getElementById(unconfirmed);
      if (now) now.hidden = !notConfirmed;
    },
  };
  watch();
  look();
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

/** @param {HTMLInputElement} field */
function send(field) {
  const form = field.form;
  if (!form) return;
  wanted.set(form.id, Number(field.value));
  watch();
  form.requestSubmit();
}

/** Looks at the cart each time a write goes, ends or draws, until all of them are drawn. */
function watch() {
  if (watching) return;
  watching = new AbortController();
  const { signal } = watching;
  lost = false;
  const seen = new MutationObserver(look);
  seen.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-busy"] });
  signal.addEventListener("abort", () => seen.disconnect());
  document.addEventListener("corten:error", () => (lost = true), { signal });
}

function look() {
  if (!watching) return;
  const writes = out();
  for (const form of writes) {
    const quantity = new FormData(form).get("quantity");
    if (!quantity) waiting?.writes.add(nameOf(form));
    else if (form.id && !wanted.has(form.id)) wanted.set(form.id, Number(quantity));
  }
  if (writes.length) return;
  // The redirect a write is answered with is a navigation of its own, whose page is not in yet.
  const { navigation } = /** @type {{ navigation?: Navigation }} */ (window);
  if (navigation?.transition) {
    navigation.transition.finished.then(look, look);
    return;
  }
  settle(navigation !== undefined);
}

/** Which line write `form` is: where it posts, and the line. @param {HTMLFormElement} form */
const nameOf = (form) => `${form.getAttribute("action")} ${new FormData(form).get("line_id")}`;

/**
 * Every write is answered and drawn. A quantity the cart was not drawn with was changed while an
 * earlier one was out, which the redirect after that one leaves behind: it goes now.
 * @param {boolean} inPlace whether the page a write leads to is drawn here; in a browser that opens
 *   it instead, this page is on its way out
 */
function settle(inPlace) {
  watching?.abort();
  watching = null;
  if (lost || !inPlace || document.querySelector("main [data-attempt]")) {
    wanted.clear();
    again.clear();
    waiting?.end(lost);
    return;
  }
  let kept = true;
  const left = [];
  for (const field of quantities()) {
    const id = field.form?.id ?? "";
    const quantity = wanted.get(id);
    if (quantity === undefined || drawnWith(field, quantity)) continue;
    if (again.has(id)) kept = false;
    else left.push({ field, id, quantity });
  }
  wanted.clear();
  if (kept && left.length) {
    for (const { field, id, quantity } of left) {
      again.add(id);
      field.value = String(quantity);
      send(field);
    }
    return;
  }
  again.clear();
  if (!waiting) return;
  const { form, writes, end } = waiting;
  const forms = /** @type {HTMLFormElement[]} */ (Array.from(document.querySelectorAll("main form")));
  // A line write that applied took its form with it: the line is gone, or locked.
  const made = kept && !forms.some((one) => writes.has(nameOf(one)));
  end(!made);
  // A cart that can no longer check out says what it needs in place of the button.
  if (made && forms.some((one) => one.getAttribute("action") === form.getAttribute("action"))) go(form);
}

/**
 * Sends Check out as it was pressed. The costs it was drawn beside were for the cart before the
 * write, so only a choice made on them still names them, for the server to hold it to.
 * @param {HTMLFormElement} form
 */
function go(form) {
  if (new FormData(form).get("offer") !== "accepted") form.querySelector('input[name="snapshot"]')?.remove();
  form.hidden = true;
  document.body.append(form);
  form.submit();
}
