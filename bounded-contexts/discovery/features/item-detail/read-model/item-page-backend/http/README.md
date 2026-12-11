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
Corten host returns 404 for that prefix. Its opt-in item mount and the
literal suggestions path are tested together in the Discovery API.

The router tests use synthetic projection rows and do not prove PostgreSQL
parity, eligibility of existing timestamps, or a restricted deployed login.
The composed host tests pin the cache and method differences; no selection
is enabled. Do not remove Corten's default cache protection to match an
absent incumbent header. The detached 500 is deliberately sanitized; it
does not claim parity with the composed platform error handler.
