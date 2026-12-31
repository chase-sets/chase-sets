import { decodedReceiptText } from "./decoded-receipt-text";

const genericLeak =
  /chase_sets_session|authorization|bearer\s|basic\s[a-z0-9+/=]{8,}|x-api-key|x-team-id|set-cookie|storagestate|data:image|https?:\/\//i;
const leakingKey = /password|cookie|authorization|secret|token|session|rawpayload|credential/i;

// Value-free leak check over the serialized bytes AND every decoded key/value, so
// JSON escapes (quotes, backslashes, control characters, \u sequences) cannot
// hide a forbidden marker. Callers learn only that something leaked, never what.
export function receiptContainsForbidden(serialized: string, forbiddenValues: readonly string[]): boolean {
  try {
    const markers = forbiddenValues
      .flatMap((value) => [value, value.trim()])
      .filter((value) => value.length > 0)
      .flatMap((value) => [
        value,
        JSON.stringify(value).slice(1, -1),
        encodeURIComponent(value),
        Buffer.from(value).toString("base64"),
      ]);
    const unsafe = (text: string) => genericLeak.test(text) || markers.some((marker) => text.includes(marker));
    if (unsafe(serialized)) return true;
    const decoded = decodedReceiptText(JSON.parse(serialized));
    return decoded.texts.some(unsafe) || decoded.keys.some((key) => leakingKey.test(key));
  } catch {
    return true;
  }
}
