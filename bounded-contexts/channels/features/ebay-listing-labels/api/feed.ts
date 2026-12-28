import { ebayHosts, type EbayGrant } from "../../ebay-connection/domain/configuration";
import { readEbayProviderJson } from "../../ebay-connection/api/provider";
import { feedSchemaVersion } from "../domain/feed-file";

// eBay's Sell Feed API: a task takes one file, and eBay works through the file afterwards.
// https://developer.ebay.com/api-docs/sell/static/feed/trading-upload-flow.html
const feedType = "LMS_REVISE_FIXED_PRICE_ITEM";
const callMs = 20_000;
const maximumFileBytes = 8 * 1024 * 1024;

export type FeedStep = "create" | "upload" | "status" | "result";
export class EbayFeedError extends Error {
  constructor(
    /** Refused: eBay did nothing. Unavailable: a later try may work, and an upload may have arrived. */
    readonly kind: "refused" | "unavailable",
    readonly step: FeedStep,
    readonly status: number | null = null,
    readonly errorIds: readonly number[] = [],
  ) {
    super(`ebay-feed-${step}-${kind}`);
  }
}

// These say nothing about whether eBay acted: a timeout, a lapsed token, a limit or eBay's own failure. The feed
// answers 409 while too many tasks are waiting or the day's tasks are used up.
const temporary = (status: number) => [401, 408, 409, 425, 429].includes(status) || status >= 500;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

async function errorIds(response: Response) {
  // Only eBay's numbers are kept: its words may repeat what was sent.
  const { errors } = record(await readEbayProviderJson(response, 65536, true).catch(() => null));
  return Array.isArray(errors)
    ? errors.slice(0, 5).flatMap((error) => {
        const id = record(error).errorId;
        return Number.isSafeInteger(id) ? [Number(id)] : [];
      })
    : [];
}

async function call(transport: typeof fetch, grant: EbayGrant, step: FeedStep, path: string, init: RequestInit = {}) {
  let response: Response;
  try {
    response = await transport(`${ebayHosts(grant.environment).api}/sell/feed/v1/task${path}`, {
      ...init,
      signal: AbortSignal.timeout(callMs),
      redirect: "error",
      cache: "no-store",
      headers: { ...init.headers, authorization: `Bearer ${grant.accessToken}` },
    });
  } catch {
    throw new EbayFeedError("unavailable", step);
  }
  if (!response.ok)
    throw new EbayFeedError(
      temporary(response.status) ? "unavailable" : "refused",
      step,
      response.status,
      await errorIds(response),
    );
  return response;
}

const discard = (response: Response) => response.body?.cancel().catch(() => undefined);

/** Asks for a task and returns its number. A task without a file does nothing and expires after an hour. */
export async function createLabelTask(transport: typeof fetch, grant: EbayGrant): Promise<string> {
  const response = await call(transport, grant, "create", "", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-ebay-c-marketplace-id": "EBAY_US",
    },
    body: JSON.stringify({ feedType, schemaVersion: feedSchemaVersion }),
  });
  await discard(response);
  // The number stands at the end of the address eBay names. The address itself is never followed.
  const taskId = /\/task\/([A-Za-z0-9-]{1,64})\/?$/u.exec(response.headers.get("location") ?? "")?.[1];
  if (!taskId) throw new EbayFeedError("unavailable", "create", response.status);
  return taskId;
}

/** Hands the file to its task, which starts eBay's work. Must never be repeated for the same task. */
export async function uploadLabelFile(transport: typeof fetch, grant: EbayGrant, taskId: string, file: string) {
  const body = new FormData();
  body.append("file", new Blob([file], { type: "application/xml" }), "chase-sets-labels.xml");
  await discard(
    await call(transport, grant, "upload", `/${encodeURIComponent(taskId)}/upload_file`, {
      method: "POST",
      headers: { accept: "application/json" },
      body,
    }),
  );
}

/** Where the task stands, in eBay's word for it. */
export async function readLabelTask(transport: typeof fetch, grant: EbayGrant, taskId: string): Promise<string> {
  const response = await call(transport, grant, "status", `/${encodeURIComponent(taskId)}`, {
    headers: { accept: "application/json" },
  });
  const task = record(await readEbayProviderJson(response).catch(() => null));
  if (
    typeof task.status !== "string" ||
    !/^[A-Z_]{1,40}$/u.test(task.status) ||
    (task.taskId !== undefined && task.taskId !== taskId)
  )
    throw new EbayFeedError("unavailable", "status", response.status);
  return task.status;
}

/** eBay's answers for the listings in the file. */
export async function readLabelResult(transport: typeof fetch, grant: EbayGrant, taskId: string): Promise<Buffer> {
  const response = await call(transport, grant, "result", `/${encodeURIComponent(taskId)}/download_result_file`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > maximumFileBytes) throw new EbayFeedError("refused", "result", response.status);
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof EbayFeedError ? error : new EbayFeedError("unavailable", "result", response.status);
  }
  return Buffer.concat(chunks);
}
