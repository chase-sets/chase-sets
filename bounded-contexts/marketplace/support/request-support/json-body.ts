/** The object a request carries. An unreadable body, or one that is not an object, names no fields. */
export async function readJsonFields(
  c: Readonly<{ req: Readonly<{ json: () => Promise<unknown> }> }>,
): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
