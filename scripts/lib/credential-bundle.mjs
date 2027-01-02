// GitHub Actions represents an unset secret as an empty string. Never attach
// JSON.parse's error: it can quote the secret it could not parse.
export function parseCredentialBundle(raw, name) {
  if (raw === undefined || raw === "") return null;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Report only the field name.
  }
  throw new Error(`${name} must be a JSON object.`);
}
