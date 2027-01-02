import { describe, expect, it } from "vitest";
import { readFirstRealtimeEvent } from "./platform-smoke-realtime.mjs";

/** A server that tells these texts, and then nothing until the caller leaves. */
function stream(texts, { ends = false, status = 200, type = "text/event-stream; charset=utf-8" } = {}) {
  const seen = { left: false };
  const fetchImpl = async (url, { signal }) => {
    seen.url = String(url);
    const left = [...texts];
    const body = new ReadableStream({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason));
      },
      pull(controller) {
        if (left.length > 0) controller.enqueue(new TextEncoder().encode(left.shift()));
        else if (ends) controller.close();
        else return new Promise(() => {});
      },
      cancel() {
        seen.left = true;
      },
    });
    return new Response(body, { status, headers: { "content-type": type } });
  };
  return { fetchImpl, seen };
}

describe("the smoke of public events", () => {
  it("takes the first event, also in pieces, and leaves", async () => {
    const { fetchImpl, seen } = stream([": open\n\n", "id: 1\nevent: heart", 'beat\ndata: {"a":1}\n', "\n"]);
    expect(await readFirstRealtimeEvent("https://shop.example.test", { fetchImpl })).toBe("heartbeat");
    expect(seen).toEqual({
      url: "https://shop.example.test/api/realtime/public/events?topic=public%3Amarket",
      left: true,
    });
  });

  it("fails where no whole event comes", async () => {
    const cut = stream(["event: heartbeat\ndata: {}\n"], { ends: true });
    await expect(readFirstRealtimeEvent("https://x.test", cut)).rejects.toThrow("ended without an event");
    const silent = stream([": open\n\n"]);
    await expect(readFirstRealtimeEvent("https://x.test", { ...silent, timeoutMs: 50 })).rejects.toThrow(/timeout/iu);
  });

  it("fails on an answer that is no stream, and repeats none of its text", async () => {
    const refused = stream(['{"message":"private"}'], { status: 429, type: "application/json" });
    await expect(readFirstRealtimeEvent("https://x.test", refused)).rejects.toThrow(
      /^Realtime stream answered 429 application\/json\.$/u,
    );
    expect(refused.seen.left).toBe(true);
  });
});
