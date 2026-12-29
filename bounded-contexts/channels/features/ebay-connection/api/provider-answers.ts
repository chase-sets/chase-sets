import { EbayConnectionError } from "../domain/oauth";
import { EbaySetupError } from "../domain/setup-material";

// What stopped one of eBay's answers, in words that never hold a seller's values: field names from
// eBay's schema, types, HTTP statuses and eBay's error numbers. Its messages may quote the seller.

/** A part of an answer Chase Sets cannot rely on. */
export class EbayAnswerStopped extends EbaySetupError {
  constructor(
    code: "incomplete" | "legacy-unreadable",
    public readonly part: string,
    public readonly found: string,
  ) {
    super(code);
  }
}

/** An answer with an error status, or one whose body could not be read. */
export class EbayAnswerRefused extends EbayConnectionError {
  constructor(
    code: "provider-unavailable" | "invalid-provider-response",
    public readonly status: number,
    public readonly errorIds: readonly number[],
  ) {
    super(code);
  }
}

export function kind(value: unknown) {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

// A name from eBay's schema. Anything that does not look like one is not repeated.
export function named(value: unknown) {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,79}$/u.test(value) ? value : "unnamed";
}

/** The fields of one object with their types, such as `listingId string, statusCode number`. */
export function shape(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return kind(value);
  const fields = Object.entries(value).slice(0, 20);
  return fields.map(([name, field]) => `${named(name)} ${kind(field)}`).join(", ") || "no fields";
}

/** eBay's own numbers for what it refused. */
export function errorNumbers(answer: unknown): number[] {
  const errors: unknown = answer && typeof answer === "object" ? Reflect.get(answer, "errors") : null;
  return (Array.isArray(errors) ? errors.slice(0, 5) : []).flatMap((error: unknown) => {
    const id: unknown = error && typeof error === "object" ? Reflect.get(error, "errorId") : null;
    return typeof id === "number" && Number.isSafeInteger(id) && id >= 0 ? [id] : [];
  });
}

/** Why a request to eBay brought no answer, for a log. */
export function failed(error: unknown) {
  if (error instanceof EbayAnswerRefused)
    return { reason: error.code, status: error.status, errorIds: error.errorIds.join(" ") };
  if (error instanceof EbayConnectionError || error instanceof EbaySetupError) return { reason: error.code };
  if (error instanceof DOMException) return { reason: error.name };
  return { reason: error instanceof Error ? error.constructor.name : kind(error) };
}

/** eBay's identifier as text. Its contract says string; a whole number names the same thing. */
export function identifier(value: unknown, limit = 128): string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  return typeof value === "string" && value.trim() && value.length <= limit && !/[\u0000-\u001f]/u.test(value)
    ? value
    : null;
}
