/**
 * Opens a stream of public events as a page does, and waits for its first event. A server or a proxy that holds the
 * answer back until the stream ends fails here.
 */
export async function readFirstRealtimeEvent(origin, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const url = new URL("/api/realtime/public/events", origin);
  url.searchParams.set("topic", "public:market");
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetchImpl(url, { headers: { Accept: "text/event-stream" }, signal });
  const type = response.headers.get("content-type") ?? "";
  if (response.status !== 200 || !type.startsWith("text/event-stream")) {
    await response.body?.cancel();
    throw new Error(`Realtime stream answered ${response.status} ${type || "without a content type"}.`);
  }
  const decoder = new TextDecoder();
  let told = "";
  // Leaving the loop cancels the body, which ends the stream.
  for await (const chunk of response.body) {
    told += decoder.decode(chunk, { stream: true });
    const event = /^event: ([\w.-]+)\r?\n[^]*?\n\r?\n/mu.exec(told)?.[1];
    if (event) return event;
    if (told.length > 1024 * 1024) break;
  }
  throw new Error("Realtime stream ended without an event.");
}
