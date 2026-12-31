# Listing photos

What Marketplace does to put one photo into a seller's draft listing, for native code of another
context (`api/draft-photos.ts`). Its one user is the eBay listing photos job. It selects nothing
and has no route or job of its own.

- `photos` folds the photos a listing was ever given from its events, `hydrated` reads one that was
  stored without the newer members, and `recorded` is a new one as an upload records it.
- `draft` says whether a draft is open, how many more photos it takes, and whether it has a photo
  already, by the hash of its bytes.
- `limits` reads the `marketplace.listing-gate` policy document in force, or the launch values
  where there is none. A document with a member that is refused ends the work.
- `studio` makes a photo's kept copy and its six sizes with the `chase-sets-catalog-picture-maker`
  program, in a process that is given nothing but the photo and at most 20 seconds, and keeps them
  in the bucket. After a failure it removes what was kept.
- `postgres::read` reads a seller's drafts. `postgres::add` puts a photo into one, in the last place
  and without saying which side it shows, and is safe to repeat.

Account, listing, bytes, content type and the context to record under are the caller's. A photo is
recorded under the version of the draft that was judged, and judged again up to five times when the
draft changed meanwhile. When it is not known whether a photo was recorded, its files stay.

The sizes, keys, addresses and events are those of the TypeScript for the same photo, which the
parity spec of the eBay listing photos job shows with every stored file compared by its hash. It
also has the grants that the Marketplace role needs.
