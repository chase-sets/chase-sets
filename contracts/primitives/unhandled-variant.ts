const PREFIX = "Unhandled variant: ";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function nameOf(value: unknown): string {
  const { type, kind } = (typeof value === "object" && value !== null ? value : {}) as Readonly<
    Record<string, unknown>
  >;
  const name = [value, type, kind].find((candidate) => typeof candidate === "string");
  return typeof name === "string" && NAME.test(name) ? name : "unknown";
}

/**
 * What to say about a command, event or state that no branch handles: its `type` or `kind`, and never what
 * it holds. The words can reach logs, stored reasons and answers.
 */
export function unhandledVariantMessage(value: unknown): string {
  return `${PREFIX}${nameOf(value)}`;
}

/** Whether an error says that this release does not know a value, rather than that a request was refused. */
export function isUnhandledVariant(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(PREFIX);
}
