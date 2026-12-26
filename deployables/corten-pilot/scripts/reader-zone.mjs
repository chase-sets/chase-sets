// Where a smoke's browser is, so no page's times depend on the machine the smoke runs on.
import assert from "node:assert/strict";

export const readerZone = "America/Chicago";

/** The browser has said its zone, as Corten's runtime keeps it, so the next page is asked for with it. */
export async function zoneIsKnown(page) {
  return (await page.context().cookies()).some((cookie) => cookie.name === "corten-zone");
}

/** A page asked for with the reader's zone writes no moment in UTC. */
export async function timesAreTheReaders(page) {
  const utc = (await page.locator("body").textContent()).match(/[^.]{0,40}\d [AP]M UTC/g) ?? [];
  assert.deepEqual(utc, [], page.url() + " writes its times in the reader's zone");
}
