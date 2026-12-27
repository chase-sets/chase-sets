// @ts-check
// A cart line's quantity: the kit's NumberField, stepped or typed, is sent as soon as it changes,
// as marketplace's QuantityStepper writes on each change. The form is data-patch, so a change made
// while a write is out waits, and goes as one write of where the buyer ended once it is answered.
// Without this script the field's form has its own Update quantity button, which the form's
// stylesheet puts away once this script has marked the form as sending itself.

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
  const form = field.form;
  if (!form) return;
  if (!field.checkValidity()) {
    field.reportValidity();
    return;
  }
  form.requestSubmit();
}
