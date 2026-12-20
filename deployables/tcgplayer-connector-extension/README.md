# TCGplayer connector extension

The platform build (`platform-local`, `platform-staging`, and
`platform-production`) hosts the seller connector and Catalog operator relay in
one MV3 service worker. It reuses the operator extension's pinned key and ID,
so it replaces that package in place rather than installing beside it. The
existing schema-version 1 operator grant is read from the shared storage
boundary; an unknown record remains `Update required` and is never discarded.

All TCGplayer requests use the extension-wide host scheduler. It stores only
logical lane timing in IndexedDB, never URLs, headers, cookies or request data.
The standalone operator extension remains available until the platform build's
pairing, polling, SetNames and sealed-product parity is independently verified
and retirement is explicitly approved.
