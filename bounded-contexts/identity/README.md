# Identity Bounded Context

## Purpose

Identity owns users and the accounts they act for in Chase Sets.

## Owns

- User
- Account
- Membership
- Role
- Permission
- API Key
- Profile
- Contact Method
- Shipping Address
- User Preferences
- Verification
- Invitation
- Founders Cohort
- Consent
- Account Capability language and catalog semantics

## Does Not Own

- Sign-in
- Registration
- Sign-out
- Account selection during authentication
- Browser session-token persistence
- Session aggregates and session revocation
- Authentication challenges and credential verification flows
- Listings
- Inventory
- Orders
- Payments
- Shipments
- Inventory storage locations and Fulfillment ship-from locations
- Notification delivery settings and channel policy
- Device-local anonymous visitor presentation fallbacks

## Ubiquitous Language

Identity terminology is defined in [GLOSSARY.md](./GLOSSARY.md). Use that glossary as the canonical style guide for new context glossaries.

User preference ownership is governed by [Settings Ownership](../../docs/architecture/settings-ownership.md). The completed milestone #55 proof is retained in [issue #2704](https://github.com/chase-sets/chase-sets/issues/2704).

## Account Capabilities

An **Account Capability** is a named durable product-policy dimension describing functionality that may be made available to an Account. An **Account Capability Declaration** is context-owned catalog metadata that gives the capability its key, description, kind, and kind-shaped default. An **Account Capability Registry** is the complete immutable, key-sorted catalog assembled from every registered context manifest independently of which contexts a runtime profile mounts. A **Capability Grant** is Identity's grant/revoke fact for an Account; it ships for `support.evidence.any-case` only and requires a release-scoped Capability Administration Authority admission, recent human sign-in and an atomic attempt audit.

The catalog declarations are `authenticity.seller-included`, `inventory.locations`, `mcp.rate-tier`, and `support.evidence.any-case`. Their product namespaces do not assert context ownership: `mcp.rate-tier` and `support.evidence.any-case` are owned by Platform Operations. These declarations are inert metadata. They provide no grants, resolution, enforcement, pricing, or UI behavior; only a Capability Grant changes what an Account holds.

## Core Aggregates and Process Managers

- Account
- User
- Membership
- Invitation
- API Key

## Incoming Dependencies

- Auth projects Identity-published user, membership, and invitation facts into auth-owned tables for local reads.
- Auth uses `@chase-sets/identity/server` for the narrow synchronous identity mutations that still belong to Identity.

## Outgoing Integration Events

- `UserCreated`
- `AccountCreated`
- `AccountProfileUpdated`
- `AccountBadgeAssigned`
- `AccountBadgeRemoved`
- `FoundersWindowOpened`
- `FounderNumberClaimed`
- `MembershipGranted`
- `MembershipRevoked`
- `ContactMethodVerified`
- `ConsentRecorded`
- `ConsentWithdrawn`

## Invariants

1. All actions are performed by a User for an Account.
2. Accounts are the root of all commerce activity.
3. Users never directly own listings, offers, wallets, or orders.
4. Buying and selling are available to active accounts by default.
5. Buyer and Seller remain contextual transaction roles, not account capability classes.
6. Every non-closed Account retains at least one active owner Membership.
7. A User never changes, removes or restores a Membership whose Role is above their own, nor grants such a Role.
8. Only a signed-in platform admin adds a Contact Method to a User or marks one verified by hand, and only one that no other User has. Everybody else proves theirs through Auth's sign-in journeys.
9. Only a signed-in platform admin suspends or reactivates a User.

Closing an Account does not revoke or demote its Memberships. They remain as auditable Identity facts; after closure,
authorized operators may explicitly revoke or change them without the owner-retention invariant blocking teardown.

Before it closes an Account, Identity asks Settlement through the `accountWallet` host port what the Account's Wallet
holds. `POST /accounts/:id/close` answers 409 `account_close_wallet_not_empty` while the Wallet holds or owes money,
has money set aside for something unfinished, or a payout from it has not arrived yet, and says what is in the way. It answers 503
`account_close_wallet_unavailable` when the Wallet can't be read. A platform operator who gives an enforcement reason
(`policy-violation`, `fulfillment-failure`, `payment-risk` or `identity-verification`) closes the Account anyway, and
Settlement's Money Health then lists what is left. The check and the closing are not one transaction: money that arrives
in between, or later, shows in the same list.

## Tests

Run `pnpm --filter @chase-sets/identity run test:watch` for the sub-second watch-mode inner loop. Run `pnpm --filter @chase-sets/identity run test` before opening a PR.

## Boundary Notes

- Identity owns identity-management behavior and admin surfaces.
- Identity owns viewer presentation preferences that belong to a signed-in User across accounts and devices.
- Auth owns interactive authentication journeys and the `/api/auth` surface.
- Notifications owns behavior-coupled notification settings; Identity does not own delivery policy.
- Identity must not re-expose browser auth pages or auth-specific clients as part of its public web surface.

## Feature vs Composition

- **Feature code stays in slices.** Domain behavior, queries, and projections belong in Identity-owned feature slices under `bounded-contexts/identity/features/`, not in composition folders.
- **No React route adapters.** The Corten admin (`deployables/corten-pilot/admin`) serves Identity's admin pages, so this context keeps no `routes/` folder; its slices own the contracts, API and read models those pages call.
- **`support/` is composition-only.** Keep shell layout, request helpers, and host-facing composition modules in `bounded-contexts/identity/support/*-support/`; do not place feature domain/query/projection logic there.
- **Deployables remain thin roots.** Deployables should resolve Identity route and shell contributions through `@chase-sets/platform-runtime`, which then mounts Identity-owned route modules.

## Open Extraction Candidates

- Compliance can be extracted later if consent, policy versioning, and identity verification become materially more complex.
