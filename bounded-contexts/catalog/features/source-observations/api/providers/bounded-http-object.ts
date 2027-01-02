import { fetchKnownPicture, PictureHostRefusedError, PictureRedirectLimitError } from "./picture-hosts";

export type BoundedHttpObjectErrorCode =
  | "not-found"
  | "response-invalid"
  | "response-too-large"
  | "deadline-exceeded"
  | "redirect-refused"
  | "transport-failed";

// Provider image hosts, Scryfall's among them, refuse a runtime's default User-Agent.
const USER_AGENT = "ChaseSets/1.0 (+https://chasesets.com)";

export class BoundedHttpObjectError extends Error {
  readonly code: BoundedHttpObjectErrorCode;
  readonly httpStatus: number | null;

  constructor(code: BoundedHttpObjectErrorCode, httpStatus: number | null = null) {
    super(code);
    this.name = "BoundedHttpObjectError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export async function readBoundedHttpObject(input: {
  fetch: typeof globalThis.fetch;
  url: string;
  maxBytes: number;
  deadlineMs: number;
  accept: string;
  /** Follows redirects to this provider's picture hosts, within the one deadline. Without it every redirect fails. */
  pictureProviderKey?: string;
}): Promise<Readonly<{ body: Uint8Array; contentType: string }>> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), input.deadlineMs);
  try {
    const init: RequestInit = {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: input.accept, "User-Agent": USER_AGENT },
    };
    const response = await raceWithAbort(
      input.pictureProviderKey === undefined
        ? input.fetch(input.url, { ...init, redirect: "error" })
        : fetchKnownPicture({
            providerKey: input.pictureProviderKey,
            url: input.url,
            fetcher: input.fetch,
            init,
          }),
      controller.signal,
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      throw new BoundedHttpObjectError("not-found", response.status);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new BoundedHttpObjectError("response-invalid", response.status);
    }
    return {
      body: await readBoundedBody(response, input.maxBytes, controller.signal),
      contentType: response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "application/octet-stream",
    };
  } catch (error) {
    if (error instanceof BoundedHttpObjectError) throw error;
    if (error instanceof PictureHostRefusedError || error instanceof PictureRedirectLimitError)
      throw new BoundedHttpObjectError("redirect-refused");
    throw new BoundedHttpObjectError(controller.signal.aborted ? "deadline-exceeded" : "transport-failed");
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}

/** The body of an answer, given up as soon as it says or turns out to be larger than `maxBytes`. */
export async function readBoundedBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declaredLength = Number(contentLength);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
      await response.body.cancel().catch(() => undefined);
      throw new BoundedHttpObjectError("response-invalid");
    }
    if (declaredLength > maxBytes) {
      await response.body.cancel().catch(() => undefined);
      throw new BoundedHttpObjectError("response-too-large");
    }
  }

  const reader = response.body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const result = await raceWithAbort(reader.read(), signal);
      if (result.done) {
        break;
      }
      total += result.value.byteLength;
      if (total > maxBytes) {
        throw new BoundedHttpObjectError("response-too-large");
      }
      chunks.push(result.value);
    }

    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new BoundedHttpObjectError("deadline-exceeded"));
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(new BoundedHttpObjectError("deadline-exceeded"));
    };
    signal.addEventListener("abort", aborted, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}
