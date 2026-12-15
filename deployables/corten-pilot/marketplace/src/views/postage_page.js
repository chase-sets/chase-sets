// @ts-check

/**
 * Sends an unfinished batch's confirmation again after a short pause, so a seller who stays on the
 * page sees every label bought without pressing Continue. The API never buys a package twice.
 * @param {HTMLFormElement} form @param {AbortSignal} signal
 */
export function resume(form, signal) {
  const timer = setTimeout(() => {
    if (form.isConnected && !signal.aborted) form.requestSubmit();
  }, 1500);
  const cancel = () => clearTimeout(timer);
  form.addEventListener("submit", cancel, { once: true, signal });
  signal.addEventListener("abort", cancel, { once: true });
}

/**
 * The weight fields named `name` in the form, in package order.
 * @param {HTMLFormElement} form @param {string} name
 * @returns {HTMLInputElement[]}
 */
function weights(form, name) {
  /** @type {HTMLInputElement[]} */
  const found = [];
  for (const field of Array.from(form.elements))
    if (field instanceof HTMLInputElement && field.name === name && field.type !== "hidden") found.push(field);
  return found;
}

/**
 * Enter in one package's weight moves to the next package's, so a scale that types each reading
 * and Enter weighs the packages in turn. Enter in the last one updates the total.
 * @param {KeyboardEvent} event @param {string} name
 */
export function advance(event, name) {
  const field = event.target;
  if (event.key !== "Enter" || !(field instanceof HTMLInputElement) || !field.form) return;
  const fields = weights(field.form, name);
  const next = fields[fields.indexOf(field) + 1];
  if (!next) return;
  event.preventDefault();
  next.focus();
  next.select();
}

/** USB point-of-sale scales report on the HID Scale usage page. */
const SCALE_PAGE = 0x8d;
/** A scale unit's size in ounces, by its HID unit code: milligram, gram, kilogram, ounce, pound. */
const UNIT_OUNCES = new Map([
  [1, 1 / 28349.523125],
  [2, 1 / 28.349523125],
  [3, 1 / 0.028349523125],
  [11, 1],
  [12, 16],
]);

/**
 * A scale's Scale Data report as ounces rounded up to the tenth, so a weight is never understated:
 * 0 for an empty scale, null while it settles or for anything else.
 * @param {{ reportId: number, data: DataView }} report
 * @returns {number | null}
 */
function reading(report) {
  const { data } = report;
  if (report.reportId !== 3 || data.byteLength < 5) return null;
  const status = data.getUint8(0);
  if (status === 2) return 0;
  const size = UNIT_OUNCES.get(data.getUint8(1));
  if (status !== 4 || !size) return null;
  const ounces = data.getUint16(3, true) * 10 ** data.getInt8(2) * size;
  return ounces > 0 ? Math.ceil(Math.round(ounces * 1000) / 100) / 10 : 0;
}

/** The open scale, kept across page updates, and the weights its readings fill. */
/** @type {{ form: HTMLFormElement | null, name: string } | null} */
let scale = null;

/**
 * Shows the scale button where the browser can read a USB scale. After the page updates, an open
 * scale goes on filling the new weights.
 * @param {HTMLButtonElement} button @param {string} name
 */
export function offerScale(button, name) {
  if (!("hid" in navigator)) return;
  button.hidden = false;
  if (scale) {
    scale.form = button.form;
    scale.name = name;
    button.setAttribute("aria-pressed", "true");
  }
}

/**
 * Reads a USB scale into the weights: each steady reading fills the focused weight, or the first
 * blank one, then moves to the next. Taking the package off (an empty scale) readies the next.
 * @param {MouseEvent} event @param {string} name
 */
export async function readScale(event, name) {
  const button = event.currentTarget;
  if (!(button instanceof HTMLButtonElement) || !button.form) return;
  if (scale) {
    scale.form = button.form;
    return;
  }
  /** @type {any} */
  const hid = /** @type {any} */ (navigator).hid;
  const [device] = await hid
    .requestDevice({ filters: [{ usagePage: SCALE_PAGE }] })
    .catch(() => /** @type {any[]} */ ([]));
  if (!device) return;
  if (!device.opened) await device.open().catch(() => {});
  if (!device.opened) return;
  const opened = { form: /** @type {HTMLFormElement | null} */ (button.form), name };
  scale = opened;
  button.setAttribute("aria-pressed", "true");
  let ready = true;
  device.addEventListener("inputreport", (/** @type {{ reportId: number, data: DataView }} */ report) => {
    const ounces = reading(report);
    if (ounces === 0) ready = true;
    if (!ounces || !ready || !opened.form?.isConnected) return;
    const fields = weights(opened.form, opened.name);
    const focused = fields.find((field) => field === document.activeElement);
    const field = focused ?? fields.find((candidate) => !candidate.value);
    if (!field) return;
    ready = false;
    field.value = String(ounces);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    const next = fields[fields.indexOf(field) + 1];
    if (next) {
      next.focus();
      next.select();
    }
  });
}
