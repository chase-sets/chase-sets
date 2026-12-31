// Every object key and every string or number value at any depth, decoded.
// Iterative, so a deeply nested receipt cannot hide a value past a depth cap.
export function decodedReceiptText(value: unknown): Readonly<{ keys: readonly string[]; texts: readonly string[] }> {
  const keys: string[] = [];
  const texts: string[] = [];
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") texts.push(current);
    else if (typeof current === "number" || typeof current === "bigint") texts.push(String(current));
    else if (Array.isArray(current)) for (const child of current) pending.push(child);
    else if (current && typeof current === "object") {
      for (const [key, child] of Object.entries(current)) {
        keys.push(key);
        texts.push(key);
        pending.push(child);
      }
    }
  }
  return { keys, texts };
}
