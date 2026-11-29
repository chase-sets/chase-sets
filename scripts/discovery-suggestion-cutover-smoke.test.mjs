import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createRawServer } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { smokeDiscoverySuggestionCutover as smoke } from "./discovery-suggestion-cutover-smoke.mjs";

const options = {
  incumbent: "http://127.0.0.1:18080",
  candidate: "http://127.0.0.1:18081",
  query: "ember & ash",
  expectedSlug: "ember",
  setCodeQuery: "ember 4/102",
  setCodeExpectedSlug: "ember",
};
const path = "/api/marketplace/items/suggest";
const neighbor = "/api/marketplace/items/bulk-cart-preview";
const cappedLimit = "1000000000000000000000";
const rows = [
  { catalogItemId: "item-1", category: null, slug: "ember", subtitle: null, title: "Ember" },
  { catalogItemId: "item-2", category: "Cards", slug: "ash", subtitle: "First edition", title: "Ash" },
];

function smokeDiscoverySuggestionCutover(input, fetcher) {
  return smoke(input, fetcher, async (url, init) => {
    const response = await fetcher(url, init);
    if (response.status !== 200 || response.headers.get("content-type") !== "application/json")
      throw new Error("Unexpected synthetic HEAD response");
  });
}

function fixture(override = () => undefined) {
  return vi.fn(async (url, init) => {
    const side = url.origin === options.incumbent ? "incumbent" : "candidate";
    const result = override(side, url, init);
    if (result !== undefined) return result;
    if (side === "incumbent" && url.pathname === "/api/health/live") return new Response("ok");
    if (side === "candidate" && url.pathname === "/health/ready") return new Response("ready");
    if (url.pathname === neighbor) {
      expect(url.searchParams.get("search")).toBe(options.query);
      return side === "incumbent"
        ? Response.json({ lines: [], skippedItems: [] })
        : new Response("not found", { status: 404 });
    }
    expect(url.pathname).toBe(path);
    if (init.method === "HEAD") return new Response(null, { headers: { "content-type": "application/json" } });
    expect(init.method).toBe("GET");
    const query = /(?:^|&)q=([^&]*)/.exec(url.search.slice(1))?.[1];
    const q = query === undefined ? null : new URLSearchParams(`q=${query}`).get("q");
    const items =
      q === " " ? [] : q === options.setCodeQuery || url.searchParams.get("limit") === "1" ? rows.slice(0, 1) : rows;
    return Response.json({ items, count: items.length });
  });
}

describe("pre-switch Discovery suggestion smoke", () => {
  it("uses both ports, never follows redirects, and exercises the header query, blank, HEAD and boundaries", async () => {
    const fetcher = fixture();
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).resolves.toBe(2);
    expect(
      fetcher.mock.calls.map(([url, init]) => [
        url.port,
        url.pathname,
        url.searchParams.get("q"),
        url.searchParams.get("limit"),
        init.method,
      ]),
    ).toEqual([
      ["18080", "/api/health/live", null, null, "GET"],
      ["18081", "/health/ready", null, null, "GET"],
      ["18080", path, options.query, null, "GET"],
      ["18081", path, options.query, null, "GET"],
      ["18080", path, options.query, "1", "GET"],
      ["18080", path, options.query, cappedLimit, "GET"],
      ["18080", path, " ", null, "GET"],
      ["18080", path, " ", null, "GET"],
      ["18080", path, options.query, null, "HEAD"],
      ["18081", path, options.query, "1", "GET"],
      ["18081", path, options.query, cappedLimit, "GET"],
      ["18081", path, " ", null, "GET"],
      ["18081", path, " ", null, "GET"],
      ["18081", path, options.query, null, "HEAD"],
      ["18080", neighbor, null, null, "GET"],
      ["18081", neighbor, null, null, "GET"],
      ["18080", path, options.setCodeQuery, null, "GET"],
      ["18081", path, options.setCodeQuery, null, "GET"],
    ]);
    expect(
      fetcher.mock.calls.every(([, init]) => init.redirect === "error" && init.signal instanceof AbortSignal),
    ).toBe(true);
    expect(fetcher.mock.calls.every(([, init]) => init.headers === undefined)).toBe(true);
    const rawQueries = fetcher.mock.calls.map(([url]) => url.search).filter((query) => query.startsWith("?%71=%20&"));
    expect(rawQueries).toEqual(["?%71=%20&q=ember+%26+ash&q=+", "?%71=%20&q=ember+%26+ash&q=+"]);
  });

  it("discloses fresh trace identities, fixed labels and elapsed time without request values", async () => {
    const fetcher = fixture();
    const recordTrace = vi.fn();
    await expect(smokeDiscoverySuggestionCutover({ ...options, recordTrace }, fetcher)).resolves.toBe(2);
    const readCalls = fetcher.mock.calls.filter(([url]) => url.pathname === path);
    expect(readCalls).toHaveLength(14);
    expect(recordTrace).toHaveBeenCalledTimes(readCalls.length);
    const traceIds = new Set();
    for (const [index, [url, init]] of readCalls.entries()) {
      expect(Object.keys(init.headers)).toEqual(["traceparent"]);
      const traceId = /^00-([0-9a-f]{32})-[0-9a-f]{16}-01$/.exec(init.headers.traceparent)?.[1];
      expect(traceId).toBeDefined();
      traceIds.add(traceId);
      const [receipt] = recordTrace.mock.calls[index];
      expect(receipt).toEqual({
        label: expect.stringMatching(url.origin === options.candidate ? /^Candidate / : /^Incumbent /),
        method: init.method,
        traceId,
        elapsedMs: expect.any(Number),
      });
      expect(Number.isInteger(receipt.elapsedMs) && receipt.elapsedMs >= 0).toBe(true);
      expect(JSON.stringify(receipt)).not.toContain(options.query);
    }
    expect(traceIds.size).toBe(readCalls.length);
    expect(fetcher.mock.calls.filter(([url]) => url.pathname !== path).every(([, init]) => !init.headers)).toBe(true);
  });

  it.each(["https://example.com:8080", "http://127.0.0.2:18081", "http://127.0.0.1:18081/path", options.incumbent])(
    "refuses an invalid or duplicate origin before contacting either port: %s",
    async (candidate) => {
      const fetcher = fixture();
      await expect(smokeDiscoverySuggestionCutover({ ...options, candidate }, fetcher)).rejects.toThrow(/loopback/);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("refuses an empty or miswired baseline even if the suggested result would match", async () => {
    await expect(smokeDiscoverySuggestionCutover({ ...options, expectedSlug: "missing" }, fixture())).rejects.toThrow(
      /known result was absent/,
    );
    const miswired = fixture((side, url) =>
      side === "incumbent" && url.pathname === "/api/health/live" ? new Response(null, { status: 404 }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, miswired)).rejects.toThrow(/Incumbent platform API liveness/);
  });

  it("detects rank drift without printing the response or query", async () => {
    const fetcher = fixture((side, url) =>
      side === "candidate" && url.searchParams.get("q") === options.query
        ? Response.json({ items: rows.toReversed(), count: rows.length })
        : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /^Suggestion fields or rank differ\.$/,
    );
  });

  const headHeaders = (fields) => `HTTP/1.1 200 OK\r\n${fields}\r\nConnection: close\r\n\r\n`;
  const validHead = headHeaders("Content-Type: application/json\r\nContent-Length: 15");

  async function withRawHead(candidateReply, exercise) {
    const requests = [];
    const servers = ["incumbent", "candidate"].map((side) =>
      createRawServer((socket) => {
        socket.on("error", () => {});
        let request = "";
        socket.on("data", (chunk) => {
          request += chunk.toString("latin1");
          if (!request.endsWith("\r\n\r\n")) return;
          requests.push(request);
          if (side === "incumbent") socket.end(validHead);
          else candidateReply(socket);
        });
      }),
    );
    try {
      await Promise.all(
        servers.map((server) => {
          server.listen(0, "127.0.0.1");
          return once(server, "listening");
        }),
      );
      const [incumbent, candidate] = servers.map((server) => `http://127.0.0.1:${server.address().port}`);
      const fetcher = fixture();
      const recordTrace = vi.fn();
      const run = () =>
        smoke({ ...options, incumbent, candidate, recordTrace }, (url, init) =>
          fetcher(
            new URL(url.pathname + url.search, url.origin === incumbent ? options.incumbent : options.candidate),
            init,
          ),
        );
      await exercise({ run, requests, recordTrace });
    } finally {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    }
  }

  it("accepts actual bodyless HEAD responses with nonzero Content-Length and preserves trace headers", async () => {
    await withRawHead(
      (socket) => socket.end(validHead),
      async ({ run, requests, recordTrace }) => {
        await expect(run()).resolves.toBe(2);
        const headReceipts = recordTrace.mock.calls
          .map(([receipt]) => receipt)
          .filter(({ method }) => method === "HEAD");
        expect(requests).toHaveLength(2);
        expect(headReceipts).toHaveLength(2);
        for (const [index, request] of requests.entries()) {
          expect(request).toMatch(/^HEAD \/api\/marketplace\/items\/suggest\?q=ember\+%26\+ash HTTP\/1\.1\r\n/);
          expect(request).toContain("\r\nConnection: close\r\n");
          expect(request).toMatch(
            new RegExp(`\\r\\ntraceparent: 00-${headReceipts[index].traceId}-[0-9a-f]{16}-01\\r\\n`),
          );
        }
      },
    );
  });

  it.each([
    ["nonnumeric Content-Length", "Content-Type: application/json\r\nContent-Length: nope"],
    ["overflowing Content-Length", "Content-Type: application/json\r\nContent-Length: 18446744073709551616"],
    ["conflicting framing", "Content-Type: application/json\r\ncontent-length: 15\r\nTransfer-Encoding: chunked"],
    ["repeated Content-Length", "Content-Type: application/json\r\nContent-Length: 15\r\nContent-Length: 15"],
    ["wrong media type", "Content-Type: text/plain\r\nContent-Length: 15"],
    ["repeated media type", "Content-Type: application/json\r\nContent-Type: application/json"],
    ["oversized header", "Content-Type: application/json\r\nX-Large: " + "a".repeat(16_384)],
  ])("refuses a wire HEAD with %s", async (_scenario, fields) => {
    await withRawHead(
      (socket) => socket.end(headHeaders(fields)),
      async ({ run }) => {
        await expect(run()).rejects.toThrow(/^Candidate HEAD failed\.$/);
      },
    );
  });

  it("accepts a bodyless HEAD advertising Transfer-Encoding alone", async () => {
    await withRawHead(
      (socket) => socket.end(headHeaders("Content-Type: application/json\r\nTransfer-Encoding: chunked")),
      async ({ run }) => {
        await expect(run()).resolves.toBe(2);
      },
    );
  });

  it.each(["inline", "delayed"])("refuses a wire HEAD with an %s payload", async (delivery) => {
    await withRawHead(
      (socket) => {
        if (delivery === "inline") socket.end(validHead + "do-not-emit");
        else socket.write(validHead, () => setTimeout(() => socket.end("do-not-emit"), 20));
      },
      async ({ run }) => {
        await expect(run()).rejects.toThrow(/^Candidate HEAD failed\.$/);
      },
    );
  });

  it("times out a bodyless HEAD that never reaches EOF", async () => {
    await withRawHead(
      (socket) => {
        const fixtureLimit = setTimeout(() => socket.end(), 7_000);
        socket.once("close", () => clearTimeout(fixtureLimit));
        socket.write(validHead);
      },
      async ({ run }) => {
        await expect(run()).rejects.toThrow(/^Candidate HEAD failed\.$/);
      },
    );
  }, 10_000);

  it("refuses a candidate that ignores limit, even if default ranks match", async () => {
    const fetcher = fixture((side, url) =>
      side === "candidate" && url.searchParams.get("limit") === "1"
        ? Response.json({ items: rows, count: 2 })
        : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(/^Candidate limit/);
  });

  it("refuses a candidate that turns a large finite limit into one", async () => {
    const fetcher = fixture((side, url) =>
      side === "candidate" && url.searchParams.get("limit") === cappedLimit
        ? Response.json({ items: rows.slice(0, 1), count: 1 })
        : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /^Candidate large limit did not cap at the default\.$/,
    );
  });

  it.each(["incumbent", "candidate"])("refuses changed query precedence on the %s", async (badSide) => {
    const fetcher = fixture((side, url) =>
      side === badSide && url.search.startsWith("?%71=%20&") ? Response.json({ items: [], count: 0 }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /query precedence did not preserve the first literal search/,
    );
  });

  it.each([
    { setCodeQuery: undefined },
    { setCodeQuery: "ember K" },
    { setCodeQuery: "B2 4/102" },
    { setCodeExpectedSlug: " " },
  ])("requires a structured set-code input and expected result before contacting either side: %j", async (override) => {
    const fetcher = fixture();
    await expect(smokeDiscoverySuggestionCutover({ ...options, ...override }, fetcher)).rejects.toThrow(
      /alphabetic set code with collector number/,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("detects set-code result drift even when the plain text search agrees", async () => {
    const fetcher = fixture((side, url) =>
      side === "candidate" && url.searchParams.get("q") === options.setCodeQuery
        ? Response.json({ items: [], count: 0 })
        : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /^Set-code suggestion fields or rank differ\.$/,
    );
    await expect(
      smokeDiscoverySuggestionCutover({ ...options, setCodeExpectedSlug: "missing" }, fixture()),
    ).rejects.toThrow(/known set-code result was absent/);
  });

  it("requires a query that distinguishes honoring the limit from ignoring it", async () => {
    const fetcher = fixture((_side, url) =>
      url.pathname === path ? Response.json({ items: rows.slice(0, 1), count: 1 }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /at least two incumbent suggestions/,
    );
  });

  it.each(["incumbent", "candidate"])("refuses a bad neighboring-route response from the %s", async (badSide) => {
    const fetcher = fixture((side, url) =>
      side === badSide && url.pathname === neighbor ? Response.json({ unexpected: true }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(/neighboring route failed/);
  });

  it("prints matching wire trace receipts on success, but none if the CLI refuses a redirect", async () => {
    const requests = [];
    let redirectCandidate = false;
    const fetcher = fixture((side, url) =>
      redirectCandidate && side === "candidate" && url.pathname === path
        ? new Response(null, { status: 302, headers: { location: "/must-not-follow" } })
        : undefined,
    );
    const servers = ["incumbent", "candidate"].map((side) =>
      createServer(async (request, response) => {
        const url = new URL(request.url, options[side]);
        requests.push({ url, method: request.method, headers: request.headers });
        try {
          const result = await fetcher(url, { method: request.method });
          response.writeHead(result.status, Object.fromEntries(result.headers));
          response.end(await result.text());
        } catch {
          response.writeHead(500).end();
        }
      }),
    );
    try {
      await Promise.all(
        servers.map((server) => {
          server.listen(0, "127.0.0.1");
          return once(server, "listening");
        }),
      );
      const [incumbent, candidate] = servers.map((server) => `http://127.0.0.1:${server.address().port}`);
      const run = () =>
        promisify(execFile)(
          process.execPath,
          [
            fileURLToPath(new URL("./discovery-suggestion-cutover-smoke.mjs", import.meta.url)),
            "--incumbent",
            incumbent,
            "--candidate",
            candidate,
            "--query",
            options.query,
            "--expected-slug",
            options.expectedSlug,
            "--set-code-query",
            options.setCodeQuery,
            "--set-code-expected-slug",
            options.setCodeExpectedSlug,
            "--trace-receipts",
          ],
          { timeout: 5_000, windowsHide: true },
        );
      const { stdout, stderr } = await run();
      expect(stderr).toBe("");
      const prefix = "Discovery suggestion trace ";
      const receipts = stdout
        .split(/\r?\n/u)
        .filter((line) => line.startsWith(prefix))
        .map((line) => JSON.parse(line.slice(prefix.length)));
      expect(requests).toHaveLength(18);
      expect(receipts).toHaveLength(14);
      expect(receipts.filter(({ label }) => label.endsWith("set-code read")).map(({ label }) => label)).toEqual([
        "Incumbent set-code read",
        "Candidate set-code read",
      ]);
      expect(receipts.every(({ elapsedMs }) => Number.isInteger(elapsedMs) && elapsedMs >= 0)).toBe(true);
      expect(receipts.map(({ traceId, method }) => [traceId, method])).toEqual(
        requests
          .filter(({ url }) => url.pathname === path)
          .map(({ headers, method }) => [headers.traceparent.split("-")[1], method]),
      );
      expect(requests.every(({ headers }) => headers.cookie === undefined && headers.authorization === undefined)).toBe(
        true,
      );
      redirectCandidate = true;
      await expect(run()).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Candidate suggestion read failed.\n" });
      expect(requests.some(({ url }) => url.pathname === "/must-not-follow")).toBe(false);
    } finally {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    }
  }, 12_000);
});
