/** The central error handler answers it 400 `validation_failed` with these words, whatever route read the body. */
export class RequestBodyDomainError extends Error {
  public constructor() {
    super("We couldn't read this request, so nothing was changed. Check it and try again.");
    this.name = "RequestBodyDomainError";
  }
}

/**
 * The fields a request carries. A request without a body names none. One that is there but cannot be read, or is not
 * an object, is refused: it may be a cut-off request whose fields say something else than their absence would.
 */
export async function readJsonFields(
  c: Readonly<{ req: Readonly<{ text: () => Promise<string> }> }>,
): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RequestBodyDomainError();
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RequestBodyDomainError();
  return body as Record<string, unknown>;
}
