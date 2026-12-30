# Public gallery

The photos of a listing as its buyer may see them, for native code that answers what the snapshot of
an order holds. It follows `evidence-gallery.ts` and `listing-photo-urls.ts`, and a test fails when
either changes.

1. A snapshot also holds storage keys, hashes and file names. Only the fields of `Image` and `Shown`
   are answered.
2. A picture's URL is made of its storage key and of where photos are served from now. A key of
   another listing or photo, or one laid out as they were before, has none. Where the caller does not
   know the listing, it is the one the key names.
3. `Base::of` refuses an address buyers cannot be sent to, and then every gallery is empty.
   `Base::configured` reads the address from a host's settings, by the names and the rule of the
   TypeScript API. Only its default on a developer's machine, its own port, is not here.
