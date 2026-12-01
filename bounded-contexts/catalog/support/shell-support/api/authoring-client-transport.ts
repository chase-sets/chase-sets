import type { BulkLifecycleProgressOptions } from "../ui/bulk-lifecycle-actions";
import { ApiError } from "./api-error";

export interface CatalogAuthoringClientTransport {
  headers?: HeadersInit;
  queryFromString: (query: string) => Record<string, string>;
  parseJsonResponse: <T>(response: Response) => Promise<T>;
  waitForBulkJobResult: <T>(response: Response, options: BulkLifecycleProgressOptions) => Promise<T>;
}

export function headersToRecord(headers?: HeadersInit): Record<string, string> {
  if (!headers) {
    return {};
  }

  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }

  return headers;
}

export type CatalogBulkActionProgress = Readonly<{
  phase: string;
  completed: number;
  total: number;
  currentName: string | null;
  status: string | null;
}>;

export type CatalogBulkActionProgressOptions = Readonly<{
  onProgress?: (progress: CatalogBulkActionProgress) => void;
  signal?: AbortSignal;
}>;

export async function streamJobEvents<
  TJob extends Readonly<{
    status: "queued" | "running" | "completed" | "failed";
    progress: CatalogBulkActionProgress;
    result: TResult | null;
    errorMessage: string | null;
  }>,
  TResult,
>(input: {
  url: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
  onProgress: (progress: CatalogBulkActionProgress) => void;
  signal?: AbortSignal;
  errorMessage: string;
}): Promise<TResult> {
  let lastEventId: string | null = null;

  for (;;) {
    if (input.signal?.aborted) {
      throw new DOMException("Job status stream was aborted.", "AbortError");
    }

    const requestHeaders: Record<string, string> = {
      accept: "text/event-stream",
      ...headersToRecord(input.headers),
    };
    if (lastEventId) {
      requestHeaders["last-event-id"] = lastEventId;
    }

    const response = await input.fetch(input.url, {
      method: "GET",
      signal: input.signal,
      headers: requestHeaders,
    });

    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      if (response.status === 429 || response.status === 503) {
        await waitForJobReconnect(1_500, input.signal);
        continue;
      }
      throw new ApiError(response.status, errorBody);
    }

    if (!response.body) {
      throw new Error(`${input.errorMessage} Status stream was not available.`);
    }

    const result = await readJobEventStream<TJob, TResult>({
      body: response.body,
      onProgress: input.onProgress,
      setLastEventId: (eventId) => {
        lastEventId = eventId;
      },
      errorMessage: input.errorMessage,
    });

    if (result.done) {
      return result.result;
    }

    await waitForJobReconnect(750, input.signal);
  }
}

async function readJobEventStream<
  TJob extends Readonly<{
    status: "queued" | "running" | "completed" | "failed";
    progress: CatalogBulkActionProgress;
    result: TResult | null;
    errorMessage: string | null;
  }>,
  TResult,
>(input: {
  body: ReadableStream<Uint8Array>;
  onProgress: (progress: CatalogBulkActionProgress) => void;
  setLastEventId: (eventId: string) => void;
  errorMessage: string;
}): Promise<Readonly<{ done: true; result: TResult } | { done: false }>> {
  const reader = input.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventId: string | null = null;
  let eventName = "message";
  let dataLines: string[] = [];

  const dispatch = (): Readonly<{ done: true; result: TResult } | { done: false }> | null => {
    if (eventId) {
      input.setLastEventId(eventId);
    }
    if (dataLines.length === 0) {
      eventId = null;
      eventName = "message";
      return null;
    }

    const payload = JSON.parse(dataLines.join("\n")) as TJob | { kind: "sync.required"; snapshot: TJob };
    const job = eventName === "sync.required" ? (payload as { snapshot: TJob }).snapshot : (payload as TJob);
    eventId = null;
    eventName = "message";
    dataLines = [];
    input.onProgress(job.progress);

    if (job.status === "completed") {
      if (!job.result) {
        throw new Error(`${input.errorMessage} Finished without a result.`);
      }
      return { done: true, result: job.result };
    }

    if (job.status === "failed") {
      throw new Error(job.errorMessage ?? input.errorMessage);
    }

    return null;
  };

  for (;;) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const rawLine of lines) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line === "") {
        const result = dispatch();
        if (result?.done) {
          return result;
        }
        continue;
      }

      if (line.startsWith(":")) {
        continue;
      }

      if (line.startsWith("id:")) {
        eventId = line.slice("id:".length).trim();
        continue;
      }

      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim() || "message";
        continue;
      }

      if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }

    if (done) {
      const result = dispatch();
      return result?.done ? result : { done: false };
    }
  }
}

function waitForJobReconnect(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
