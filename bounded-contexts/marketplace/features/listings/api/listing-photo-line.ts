/** Runs the decoding and encoding of one photo when it is that photo's turn. */
export type ListingPhotoImageWork = <T>(work: () => Promise<T>) => Promise<T>;

/** The line is full: nothing was decoded, stored or recorded, and the same request can be sent again. */
export class ListingPhotosBusyError extends Error {
  public constructor() {
    super("Too many listing photos are being processed.");
    this.name = "ListingPhotosBusyError";
  }
}

/** Requests in one line, the one being worked on included, and how many of them one account may have. */
type LineSize = Readonly<{ places: number; placesPerAccount: number }>;

// An upload holds its files in memory while it waits, up to about 60 MB, so few wait. One account cannot take
// the last place.
const UPLOADS: LineSize = { places: 3, placesPerAccount: 2 };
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

  const line = ({ places, placesPerAccount }: LineSize) => {
    const taken: string[] = [];
    return async <T>(accountId: string, request: (imageWork: ListingPhotoImageWork) => Promise<T>): Promise<T> => {
      const own = taken.filter((account) => account === accountId).length;
      if (taken.length >= places || own >= placesPerAccount) throw new ListingPhotosBusyError();
      taken.push(accountId);
      try {
        return await request(oneAtATime);
      } finally {
        taken.splice(taken.indexOf(accountId), 1);
      }
    };
  };

  return { upload: line(UPLOADS), download: line(DOWNLOADS) };
}
