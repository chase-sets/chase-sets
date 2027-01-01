# Agent documents

The native API host's answers under `/.well-known`, which tell an agent where it can shop here and how it signs
in. Anyone may read them, and nothing stored is in them. The mount is called `agent-documents`. No environment
names it in `PLATFORM_API_NATIVE_CONTEXTS`, so the TypeScript API goes on answering all three.

| Path                                      | What it tells                                                    |
| ----------------------------------------- | ---------------------------------------------------------------- |
| `/.well-known/ucp`                        | The business profile: services, capabilities and the public keys |
| `/.well-known/oauth-authorization-server` | Where an agent gets a grant, and with which scopes               |
| `/.well-known/oauth-protected-resource`   | What `/mcp` asks of an agent                                     |

## What it is made of

1. **The documents** in `src/documents.json` are the TypeScript API's own answers, written by
   `deployables/platform-api/__tests__/native-agent-documents.test.ts`. Run that file with `--update=all` after a change of
   a capability, scope or endpoint. In CI a difference fails.
2. **The origin** in them is the one the caller used, as `resolvePublicRequestOrigin` finds it: the `Host`, or with
   `CHASE_SETS_TRUST_FORWARDED_HEADERS=true` the first `X-Forwarded-Host` and `X-Forwarded-Proto`. Only a local host
   is told of in plaintext. A host with characters that no name or address has is left to the TypeScript API.
3. **The keys** come from `UCP_BUSINESS_SIGNING_PUBLIC_JWKS`: a JSON array of the public JWKs to publish, the
   current one first. The TypeScript API works the current one out of `UCP_BUSINESS_SIGNING_PRIVATE_JWK`; this host
   is never given that key. Without the setting `/.well-known/ucp` stays with the TypeScript API.

A key may say `kty`, `crv`, `x`, `y`, `kid`, `alg` and `use`, and has to be an EC key on P-256, P-384 or P-521 with
an id. The host does not start with any other member, such as the private `d`, and says which setting is wrong
without a word of what it holds.

## What others use of it

The crate also holds the envelope that every answer of the protocol has (`envelope.rs`), and the versions in which a
capability is offered, for the host's mount `agent-commerce`. That one answers `GET /ucp/v1` with the same profile.

## Checks

`cargo test` in this directory needs no database. `native-agent-documents-parity.test.ts` in
`deployables/platform-api/__tests__` compares both hosts. The native host's README says what it needs.
