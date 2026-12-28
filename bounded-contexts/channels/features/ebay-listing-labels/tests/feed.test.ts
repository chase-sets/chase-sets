import { describe, expect, it, vi } from "vitest";
import { grant } from "../../ebay-connection/tests/setup-fixtures";
import { createLabelTask, EbayFeedError, readLabelResult, readLabelTask, uploadLabelFile } from "../api/feed";

const task = "https://api.sandbox.ebay.com/sell/feed/v1/task";
const answering = (answer: () => Response | Promise<Response>) => vi.fn<typeof fetch>(async () => answer());
const created = (location: string | null) =>
  new Response(null, { status: 202, headers: location === null ? {} : { location } });
const refusal = (status: number) =>
  Response.json({ errors: [{ errorId: 160018, message: "synthetic words", parameters: [] }] }, { status });

async function failureOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(error instanceof EbayFeedError)) throw new Error("expected an EbayFeedError");
  expect(JSON.stringify([error, error.message, error.stack])).not.toMatch(/synthetic-token|synthetic words/u);
  return [error.kind, error.step, error.status, error.errorIds];
}

describe("eBay's feed tasks", () => {
  it("asks for a task for fixed-price revisions at eBay's own address", async () => {
    const transport = answering(() => created(task + "/task-10-20000000"));
    expect(await createLabelTask(transport, grant())).toBe("task-10-20000000");
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(task);
    expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
    expect(JSON.parse(String(init!.body))).toEqual({
      feedType: "LMS_REVISE_FIXED_PRICE_ITEM",
      schemaVersion: "1235",
    });
    expect(new Headers(init!.headers).get("authorization")).toBe("Bearer synthetic-token");
    const live = answering(() => created("https://elsewhere.example/task/7"));
    expect(await createLabelTask(live, grant("synthetic-token", "production"))).toBe("7");
    expect(live.mock.calls[0]![0]).toBe("https://api.ebay.com/sell/feed/v1/task");
    for (const location of [null, task, task + "/a b", task + "/" + "a".repeat(65)])
      expect(
        await failureOf(
          createLabelTask(
            answering(() => created(location)),
            grant(),
          ),
        ),
      ).toEqual(["unavailable", "create", 202, []]);
  });

  it("uploads the file once, as a form with the one part eBay reads", async () => {
    const transport = answering(() => new Response(null, { status: 200 }));
    await uploadLabelFile(transport, grant(), "task-1", "<file/>");
    expect(transport).toHaveBeenCalledOnce();
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(task + "/task-1/upload_file");
    expect(init!.method).toBe("POST");
    const body = init!.body as FormData;
    expect([...body.keys()]).toEqual(["file"]);
    const file = body.get("file") as File;
    expect([file.name, file.type, await file.text()]).toEqual(["chase-sets-labels.xml", "application/xml", "<file/>"]);
    // The boundary is the form's to name.
    expect(new Headers(init!.headers).has("content-type")).toBe(false);
  });

  it("tells a refusal from an answer that says nothing about what eBay did", async () => {
    const upload = (answer: () => Response | Promise<Response>) =>
      failureOf(uploadLabelFile(answering(answer), grant(), "task-1", "<file/>"));
    for (const status of [400, 403, 404])
      expect(await upload(() => refusal(status))).toEqual(["refused", "upload", status, [160018]]);
    for (const status of [401, 408, 409, 425, 429, 500, 503])
      expect(await upload(() => refusal(status))).toEqual(["unavailable", "upload", status, [160018]]);
    expect(await upload(() => Promise.reject(new TypeError("synthetic words")))).toEqual([
      "unavailable",
      "upload",
      null,
      [],
    ]);
    expect(await upload(() => new Response("<html>synthetic words</html>", { status: 502 }))).toEqual([
      "unavailable",
      "upload",
      502,
      [],
    ]);
  });

  it("reads where a task stands and its result file", async () => {
    const read = (body: unknown) =>
      readLabelTask(
        answering(() => Response.json(body)),
        grant(),
        "task-1",
      );
    expect(await read({ taskId: "task-1", status: "IN_PROCESS", feedType: "LMS_REVISE_FIXED_PRICE_ITEM" })).toBe(
      "IN_PROCESS",
    );
    for (const body of [{}, { status: 1 }, { status: "synthetic words" }, { status: "QUEUED", taskId: "task-2" }, []])
      expect(await failureOf(read(body))).toEqual(["unavailable", "status", 200, []]);
    const transport = answering(() => new Response("<results/>"));
    expect((await readLabelResult(transport, grant(), "task-1")).toString()).toBe("<results/>");
    expect(transport.mock.calls[0]![0]).toBe(task + "/task-1/download_result_file");
    const huge = answering(() => new Response(new Uint8Array(8 * 1024 * 1024 + 1)));
    expect(await failureOf(readLabelResult(huge, grant(), "task-1"))).toEqual(["refused", "result", 200, []]);
  });
});
