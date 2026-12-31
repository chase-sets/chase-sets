import { outboundWorkWaitingSql } from "@chase-sets/channels/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { WorkerRunner } from "@chase-sets/platform-runtime/worker";

const SENDS_LISTING_CHANGES = /^job:channels\.outbound-operations\.lane-\d+$/;

/**
 * Lets the job that sends sellers' listing changes start ahead of the round while a change waits. It shares one slot
 * with the other durable jobs, and an idle round starts one of them a poll, so a new price could wait for all of them.
 */
export function startsAheadWithWork(
  runner: WorkerRunner,
  pools: Readonly<Record<string, PgQueryable | undefined>>,
): WorkerRunner {
  const { channels } = pools;
  if (!channels || !SENDS_LISTING_CHANGES.test(runner.name)) return runner;
  return { ...runner, hasWork: async () => (await channels.query(outboundWorkWaitingSql)).rows.length > 0 };
}
