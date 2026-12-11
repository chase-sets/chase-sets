# Detached Discovery item-page route

This fixture mounts `/api/marketplace/items/{id}` at the pilot's pinned Corten
revision and uses Discovery's actual read and response code. It opens no
database connection, registers no production deployment, and grants no
authority. The embedding host must supply the read capability, compatible
collation, and localization.

The reference extraction follows the incumbent's two decoding passes as
observed with the locked Hono router, including mixed encoded percent signs
and invalid UTF-8 runs. The shared wire fixture also verifies that an encoded
slash inside the reference does not select the seller-overlay route. Hono accepts
an encoded static prefix such as `/api/%6darketplace/items/a`. The detached
Corten route does not establish that behavior; check it in the eventual host.

The router tests use synthetic projection rows and do not prove PostgreSQL
parity, eligibility of existing timestamps, or a restricted deployed login.
Compare cache and method responses in the eventual composed host before
enabling selection. Do not remove Corten's default cache protection to match
an absent incumbent header. The detached 500 is deliberately sanitized; it
does not claim parity with the composed platform error handler.
