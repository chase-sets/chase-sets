# Listing photos

What Marketplace does to make, keep and record the photos of a listing. The eBay listing photos job puts
one photo into a seller's draft with it (`api/draft-photos.ts`), and the routes with which a seller adds
and replaces photos use its `studio`, `limits` and `photos` ([`marketplace-api`](../marketplace-api/README.md)).
It selects nothing and has no route or job of its own.

- `photos` folds the photos a listing was ever given from its events, `hydrated` reads one that was
  stored without the newer members, and `recorded` is a new one as an upload records it.
- `elsewhere` reads the addresses at which a marketplace can fetch the photos of a seller's listings that are on sale.
- `sides` tells a seller the photos of a draft, and takes their word on which show the front and the back.
- `draft` says whether a draft is open, how many more photos it takes, and whether it has a photo
  already, by the hash of its bytes.
- `limits` reads the `marketplace.listing-gate` policy document in force, or the launch values
  where there is none. A document with a member that is refused ends the work.
- `studio` makes a photo's kept copy and its six sizes with the `chase-sets-catalog-picture-maker`
  program, in a process that is given nothing but the photo and at most 20 seconds, and keeps them
  in the bucket. After a failure it removes what was kept. It also makes a kept copy into a JPEG. The feature
  `studio` is for a user that needs no `postgres`.
- `studio::Files` is the bucket alone, for who makes no photo: it copies files from one key to another, and says
  whether all of some are there.
- `postgres::read` reads a seller's drafts. `postgres::add` puts a photo into one, in the last place
  and without saying which side it shows, and is safe to repeat. Its caller can name the graded card
  the photo shows (`is_card`), and a draft that is of another one then takes no photo.

Account, listing, bytes, content type and the context to record under are the caller's. A photo is
recorded under the version of the draft that was judged, and judged again up to five times when the
draft changed meanwhile. When it is not known whether a photo was recorded, its files stay. A photo that
a try before recorded counts as added, also where the listing was put on sale or the photo taken out since.

The sizes, keys, addresses and events are those of the TypeScript for the same photo, which the
parity spec of the eBay listing photos job shows with every stored file compared by its hash. It
also has the grants that the Marketplace role needs.
