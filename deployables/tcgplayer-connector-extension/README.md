# TCGplayer connector extension

The platform build (`platform-local`, `platform-staging`, and
`platform-production`) hosts the seller connector and Catalog operator relay in
one MV3 service worker. It reuses the operator extension's pinned key and ID,
so it replaces that package in place rather than installing beside it. The
existing schema-version 1 operator grant is read from the shared storage
boundary; an unknown record remains `Update required` and is never discarded.

Both builds finish a seller's pairing from the connection page. Each manifest's
`externally_connectable` lists its environment's marketplace origin; the
platform build adds the two admin origins for the operator handoff. The
seller connector takes one message, the connection page's request to pair the
pending request for that connection (see Channels' README), and answers only
how Pair ended. Every other external message goes unanswered in the seller
build and to the admin-only operator handoff in the platform build.

All TCGplayer requests use the extension-wide host scheduler. It stores only
logical lane timing in IndexedDB, never URLs, headers, cookies or request data.
The standalone operator extension remains available until the platform build's
pairing, polling, SetNames and sealed-product parity is independently verified
and retirement is explicitly approved.

`pnpm run staging-pass --client-id <staging client>` checks the seller build on
staging with a test seller: it signs in, adds a connection, pairs from the
connection page, lets the extension do one job, takes its access away and
disconnects the connection. Needs
`CONNECTOR_STAGING_PERSONA_MAGIC_LINK_SECRET` (see
`docs/runbooks/credential-rotation.md`). TCGplayer is never asked: its export is
answered by the command.
