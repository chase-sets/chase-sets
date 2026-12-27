/**
 * The longest idempotency key a caller may send with a command, in UTF-16 code units after the
 * space around it is dropped. Clients send UUIDs or short composed keys. The limit leaves room for
 * what the platform adds to a key before it stores it or passes it to a provider that takes 255.
 */
export const COMMAND_KEY_MAX_LENGTH = 200;

export type CommandKeyReading = Readonly<{ key: string; error: null } | { key: null; error: string }>;

// Control characters, and halves of surrogate pairs, which PostgreSQL cannot hold in text or jsonb.
const UNUSABLE_CHARACTERS = /[\p{Cc}\p{Cs}]/u;

/**
 * Reads a caller's idempotency key without the space around it, or says in plain words why it cannot
 * be used. `maxLength` is for a route that takes back a longer key the platform composed itself.
 */
export function readCommandKey(
  value: unknown,
  options: Readonly<{ maxLength?: number; name?: string }> = {},
): CommandKeyReading {
  const { maxLength = COMMAND_KEY_MAX_LENGTH, name = "The idempotency key" } = options;
  const key = typeof value === "string" ? value.trim() : "";
  if (key.length === 0) return { key: null, error: `${name} is required.` };
  if (key.length > maxLength) return { key: null, error: `${name} must be ${maxLength} characters or fewer.` };
  if (UNUSABLE_CHARACTERS.test(key)) {
    return { key: null, error: `${name} contains characters that cannot be used.` };
  }
  return { key, error: null };
}
