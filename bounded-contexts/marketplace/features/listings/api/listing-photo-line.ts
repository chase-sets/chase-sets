/** Runs the decoding and encoding of one photo when it is that photo's turn. */
export type ListingPhotoImageWork = <T>(work: () => Promise<T>) => Promise<T>;

/** The line is full: nothing was decoded, stored or recorded, and the same request can be sent again. */
export class ListingPhotosBusyError extends Error {
  public constructor() {
    super("Too many listing photos are being processed.");
    this.name = "ListingPhotosBusyError";
  }
}

/** The upload was given up before its next photo: it took too long, or nobody waits for it any more. */
export class ListingPhotosTooSlowError extends Error {
  public constructor() {
    super("Listing photos took too long to process.");
    this.name = "ListingPhotosTooSlowError";
  }
}

/**
 * Requests in one line, the one being worked on included, how many of them one account may have, and how long one
 * may keep its place before no further photo of it is started.
 */
type LineSize = Readonly<{ places: number; placesPerAccount: number; limitMs?: number }>;

// An upload holds its files in memory while it waits, up to about 60 MB, so few wait. One account cannot take
// the last place. The photo being worked on at the limit is finished first, and the answer still has to arrive
// within the 60 seconds a proxy in front of the page commonly waits.
const UPLOADS: LineSize = { places: 3, placesPerAccount: 2, limitMs: 40_000 };
// A download holds nothing while it waits.
const DOWNLOADS: LineSize = { places: 10, placesPerAccount: 5 };

/**
 * One photo of this process is decoded or encoded at a time, because one large photo needs most of the memory a
 * process has. A request takes its place before its first photo and keeps it to the last, so an upload is refused
 * whole or not at all. Turns go by photo: a small upload does not wait for all of a large one.
 */
export function createListingPhotoLines(imageWork: ListingPhotoImageWork = (work) => work()) {
  let last: Promise<void> = Promise.resolve();
  const oneAtATime: ListingPhotoImageWork = (work) => {
    const turn = last.then(() => imageWork(work));
    last = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  };

  /** A photo that has not had its turn when `stopped` fires never gets it, and its request stops waiting at once. */
  const until =
    (stopped: AbortSignal): ListingPhotoImageWork =>
    (work) =>
      new Promise((resolve, reject) => {
        const stop = () => reject(new ListingPhotosTooSlowError());
        if (stopped.aborted) return stop();
        stopped.addEventListener("abort", stop, { once: true });
        oneAtATime(async () => {
          stopped.removeEventListener("abort", stop);
          if (stopped.aborted) throw new ListingPhotosTooSlowError();
          return work();
        }).then(resolve, reject);
      });

  const line = ({ places, placesPerAccount, limitMs }: LineSize) => {
    const taken: string[] = [];
    return async <T>(
      accountId: string,
      request: (imageWork: ListingPhotoImageWork) => Promise<T>,
      abandoned?: AbortSignal,
    ): Promise<T> => {
      const own = taken.filter((account) => account === accountId).length;
      if (taken.length >= places || own >= placesPerAccount) throw new ListingPhotosBusyError();
      taken.push(accountId);
      try {
        const stops = [...(limitMs ? [AbortSignal.timeout(limitMs)] : []), ...(abandoned ? [abandoned] : [])];
        return await request(until(AbortSignal.any(stops)));
      } finally {
        taken.splice(taken.indexOf(accountId), 1);
      }
    };
  };

  return { upload: line(UPLOADS), download: line(DOWNLOADS) };
}
