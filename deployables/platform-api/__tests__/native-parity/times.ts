export const minute = 60_000;
export const hour = 60 * minute;
export const day = 24 * hour;
const start = Date.now();
/** A time so long before the run, to the microsecond. */
export const ago = (milliseconds: number) => new Date(start - milliseconds).toISOString().replace("Z", "456Z");
