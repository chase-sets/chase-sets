import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { extensionProfileKey } from "../domain/extension-credential-custody";
import { TCGPLAYER_CONNECTOR_EXTENSION_ID } from "../domain/identity";
import { createProviderBudget, type ProviderRequest } from "../domain/provider-budget";
import { boundedResponseBody, stagedImportQualifiedReadPath } from "../domain/staged-import-dispatch";
import { measureStagedExportOnce } from "../domain/staged-export-measurement";
import { stagedImportProviderOrigin } from "../domain/tcgplayer-staged-import-qualification";
import { readStagedExport } from "../domain/tcgplayer-staged-import-readback-verdict";

const url = stagedImportProviderOrigin() + stagedImportQualifiedReadPath;
const columns = ["TCGplayer Id", "Title", "private-sentinel"];
const header = columns.join(",") + "\r\n";
const row = '123,"Pokémon, ""rare""\r\ncard",private-sentinel\r\n';
const encoder = new TextEncoder();
function csv(text: string, headers: Record<string, string> = {}, width = 1) {
  const bytes = encoder.encode(text);
  let offset = 0;
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(offset, offset + width));
        offset += width;
      },
    }),
    { headers: { "content-type": "text/csv", ...headers } },
  );
  return Object.defineProperty(response, "url", { value: url }) as Response;
}

function fixture(response: Response) {
  const profile = {
    schemaVersion: 1,
    revision: 7,
    state: "paired-idle",
    connectionId: "fixture-connection",
    servedPollWindowSeconds: 60,
    pauseReason: null,
  };
  const local: Record<string, unknown> = { [extensionProfileKey]: profile };
  let time = 1_800_000_000_000;
  const wait = vi.fn(async (ms: number) => {
    time += ms;
  });
  const request = vi.fn<ProviderRequest>(async (_request, options) => {
    if (!(await options?.beforeSend?.())) throw new Error("refused");
    return response;
  });
  const ports = {
    runtimeId: TCGPLAYER_CONNECTOR_EXTENSION_ID,
    indexedDB: new IDBFactory(),
    request,
    wait,
    now: () => time,
    storage: {
      setAccessLevel: vi.fn(async () => {}),
      get: vi.fn(async (keys: readonly string[]) =>
        Object.fromEntries(keys.filter((k) => k in local).map((k) => [k, local[k]])),
      ),
      set: vi.fn(async (values: Readonly<Record<string, unknown>>) => {
        Object.assign(local, values);
      }),
    },
  };
  return { ports, profile, request, wait, local };
}

describe("one Staged CSV, not independent provider pages", () => {
  it("releases each dispatch chunk before asking for the next without losing bytes", async () => {
    let previous: Uint8Array | undefined;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (previous) expect([...previous]).toEqual([0]);
          if (sent === 3) return controller.close();
          previous = Uint8Array.of(++sent);
          controller.enqueue(previous);
        },
      },
      { highWaterMark: 0 },
    );
    expect(await boundedResponseBody(new Response(body), 3)).toEqual(Uint8Array.of(1, 2, 3));
  });
  it("rejects truncated UTF-8 even after a complete row", async () => {
    const bytes = Uint8Array.of(...encoder.encode(header + row), 0xc3);
    await expect(readStagedExport(new Response(bytes), columns)).rejects.toThrow();
  });
  it("refuses oversized measurements and never sends during a store cooldown", async () => {
    const large = fixture(csv(header + row, { "content-length": "33554433" }));
    expect(await measureStagedExportOnce(large.ports)).toBeNull();
    const f = fixture(csv(header + row));
    await createProviderBudget(f.ports).run(
      f.profile.connectionId,
      "readback",
      "publication",
      new AbortController().signal,
      async () => new Response(null, { status: 429, headers: { "retry-after": "120" } }),
    );
    expect(await measureStagedExportOnce(f.ports)).toBeNull();
    expect(f.request).not.toHaveBeenCalled();
  });
  it.each(["\r\n", "\r", "\n"])("excludes only unquoted %j separators from the record limit", async (separator) => {
    const prefix = '123,"a\r\nb",';
    const body = columns.join(",") + separator + prefix + "x".repeat(65_536 - prefix.length);
    const exact = body + separator;
    expect(await measureStagedExportOnce(fixture(csv(exact, {}, 4093)).ports)).toMatchObject({
      rows: 1,
      bytes: encoder.encode(exact).byteLength,
    });
    expect(await measureStagedExportOnce(fixture(csv(body + "x" + separator, {}, 4093)).ports)).toBeNull();
  });
  it("keeps split UTF-8, quotes, commas and CRLF together without inventing completeness", async () => {
    const read = await readStagedExport(csv(header + row), columns);
    expect(read.completeness).toBeNull();
    expect(read.rows[0]?.sellerColumns.Title).toBe('Pokémon, "rare"\r\ncard');
  });
  it.each([
    [header + row + row, {}],
    [header + row + header, {}],
    [header + row + '124,"torn', {}],
    [header + row, { "content-range": "bytes 0-75/200" }],
    [header + row, { "content-length": "999" }],
    [header + row, { "content-length": "999", "content-encoding": "identity" }],
    [header + row, { link: '<next>; rel="next"' }],
  ] as const)("refuses a torn or inconsistent export across chunks: %#", async (text, headers) => {
    await expect(readStagedExport(csv(text, headers), columns)).rejects.toThrow();
    expect(await measureStagedExportOnce(fixture(csv(text, headers)).ports)).toBeNull();
  });
  it("measures beyond both automatic limits in one budgeted bare GET without exposing unknown columns or rows", async () => {
    const text =
      header + Array.from({ length: 600 }, (_, i) => `${i + 1},${"x".repeat(1900)},private-sentinel\n`).join("");
    const f = fixture(csv(text, {}, 4079));
    await createProviderBudget(f.ports).run(
      f.profile.connectionId,
      "history",
      "search",
      new AbortController().signal,
      async () => {},
    );
    expect(await measureStagedExportOnce(f.ports)).toEqual({
      rows: 600,
      bytes: encoder.encode(text).length,
      header: ["TCGplayer Id", "Title", "unlisted"],
    });
    expect(f.wait).toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledTimes(1);
    const request = f.request.mock.calls[0]![0];
    expect(request).toMatchObject({
      url,
      method: "GET",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
      body: null,
    });
    expect([...request.headers.keys()]).toEqual([]);
    expect(JSON.stringify(f.local)).not.toContain("private-sentinel");
    expect(f.ports.storage.get.mock.calls.flatMap(([keys]) => keys).some((k) => k.includes("credential"))).toBe(false);
    expect(await measureStagedExportOnce({ ...f.ports })).toBeNull();
    expect(f.request).toHaveBeenCalledTimes(1);
    expect((await readStagedExport(csv(text, {}, 4079), columns)).rows).toHaveLength(600);
  });

  it("enforces the 16 MiB read cap from declared length and streamed chunks", async () => {
    const cap = 16_777_216;
    const small = new Response(new Uint8Array([1]), {
      headers: { "content-type": "text/csv", "content-length": String(cap + 1) },
    });
    await expect(readStagedExport(small, columns)).resolves.toEqual({
      rows: [],
      completeness: { kind: "overflow" },
    });
    const bytes = new Uint8Array(cap + 1);
    const streamed = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { headers: { "content-type": "text/csv" } },
    );
    await expect(readStagedExport(streamed, columns)).resolves.toEqual({
      rows: [],
      completeness: { kind: "overflow" },
    });
  });
  it("spends the attempt before the request and never retries an ambiguous result", async () => {
    const f = fixture(csv(header + row));
    f.request.mockRejectedValue(new Error("private-sentinel"));
    expect(await measureStagedExportOnce(f.ports)).toBeNull();
    expect(await measureStagedExportOnce(f.ports)).toBeNull();
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it("refuses a changed pairing at the transport boundary and inactive profiles before admission", async () => {
    const f = fixture(csv(header + row));
    f.profile.state = "revoked";
    expect(await measureStagedExportOnce(f.ports)).toBeNull();
    expect(f.request).not.toHaveBeenCalled();
    f.profile.state = "paired-idle";
    const dispatched = vi.fn();
    f.request.mockImplementation(async (_req, options) => {
      f.profile.revision++;
      if (await options?.beforeSend?.()) dispatched();
      return csv(header + row);
    });
    expect(await measureStagedExportOnce(f.ports)).toBeNull();
    expect(dispatched).not.toHaveBeenCalled();
  });
});
