# Identity Domain Glossary

This glossary defines the canonical terminology for the Identity domain.
These terms must be used consistently across:

- Database schema
- APIs
- Events
- Backend services
- Frontend/UI
- Documentation

Avoid introducing synonyms. Each concept has exactly one canonical term.

## Identity Concepts

### Account Management Mutation Attempt

An **Account Management Mutation Attempt** binds one explicit account-management
submission to its tenant, User, Account, action, and normalized caller intent.
Its private immutable receipt commits atomically with the owning aggregate's
events. Replaying the same attempt returns that original result and separately
identified current owner state, never another write or a recovered API key secret.

### Consent Activation

**Consent Activation** is the authenticated operator act that makes a published policy version required through its Consent Activation Authority. Registration only declares a consent-capable key; a policy document revision alone does not activate it. Deactivation removes the active requirement without deleting authority history or Consent facts.

### User

A **User** represents a person or system that can perform actions in the marketplace.

This includes:

- Registered account users
- Staff
- Administrators
- Automation users
- Users created when a guest Account is claimed

Notes:

- Guest checkout creates an Account only. Claiming that guest Account creates the User and owner Membership.
- Users may belong to one or more accounts.
- Users may have multiple credentials and authentication methods.
- Users are assigned roles through memberships; not permissions directly.

Examples of usage:

- users table
- UserCreated event
- User Settings (UI)

### Account

An **Account** is the root entity that owns commercial activity within the marketplace.

Accounts:

- Own orders
- Own listings
- Own offers
- Own inventory
- Own wallets and balances
- Own tax settings and tax identity
- Receive payouts
- Manage users and automation through memberships
- Own recipient shipping addresses used for checkout reuse

Examples:

- A card shop
- A distributor
- A business trading account
- An individual trading account

Notes:

- Accounts do not sign in; users sign in.
- All commerce activity is attributed to an account.
- Guest checkout creates an Account for orders and payments before any User exists; claiming it creates the User and owner Membership.
- Buying and selling are not account capability classes; accounts may play buyer or seller roles only inside transaction-specific contexts.
- Seller operational locations remain separate: Inventory owns storage locations for account-held stock, and Fulfillment owns ship-from locations and shipment execution.

### Account Badge

An **Account Badge** is an Identity-owned trust or participation marker assigned to an Account and displayed beside account identity surfaces.

Notes:

- Account Badges belong to Accounts, not Users, Memberships, Buyer roles, or Seller roles.
- Account Badges must be assigned through Identity-owned account behavior so replay preserves the same visible account markers.
- A **Founding Account Badge** is a permanent, numbered Account Badge claimed by an admitted Account's first Qualifying Act, while one of the 500 Founder Numbers remains.
- A **Trusted Seller Account Badge** marks an Account that operations has approved for standard high-dollar listing and payout-release policies.
- A **Manual Payout Review Account Badge** is frozen history: Identity refuses new assignment and removal, and existing badge events stay replayable only so Settlement can migrate them once. The live mechanism is Settlement's [Payout Review Hold](../settlement/GLOSSARY.md#payout-review-hold).

### Account Enforcement Action

An **Account Enforcement Action** is one immutable Identity fact that suspends, reactivates, or closes an Account and has a never-reused `enf_` identity.

An open Account Enforcement Action is only the restriction currently determining an Account's `suspended` or `closed` status. Reactivation is a terminal action fact and closes the current suspension without remaining open. The latest action fact is therefore distinct from the current open restriction. Marketplace owns its separate Listing Enforcement Action behavior, and graduated account-standing policy is outside this Identity fact.

### Account Enforcement Reason

An **Account Enforcement Reason** is the closed provenance code recorded on an Account Enforcement Action, optionally linked to one Support Request. It explains why the immutable fact was recorded; it never grants authority or acts as free text. It changes one precondition: while an Account's Wallet holds or owes money, a platform operator closes the Account only for `policy-violation`, `fulfillment-failure`, `payment-risk` or `identity-verification`.

### Founders Cohort

The **Founders Cohort** is the capped set of admitted Accounts that can claim one of 500 Founder Numbers in activation order.

Notes:

- Admission opens the Account's Founders Window but does not consume a Founder Number.
- A single event stream serializes Founder Number claims and enforces the cap.

### Founder Number

A **Founder Number** is the permanent activation-order number, from 1 through 500, claimed once per admitted Account by its first Qualifying Act.

### Founders Window

A **Founders Window** is the 60-day period beginning when an Account receives beta access. Every Listing created during that half-open interval locks the Account's 0% Marketplace Sales Fee through the existing listing fee-lock mechanism.

Notes:

- The Founders Window is anchored to beta access, not badge claim.
- The window includes its start and excludes the instant exactly 60 days later.
- Identity owns admission and the window timestamps; Commercial Terms implements the window as an account-specific Commercial Agreement.

### Qualifying Act

A **Qualifying Act** is an admitted Account's creation of a Listing or submission of an Offer.

Notes:

- Only the Account that makes the Offer qualifies; an Account receiving an Offer does not.
- Purchases, invitations, registration, and passive receipt of an Offer are not Qualifying Acts.

### Membership

A **Membership** links a User to an Account and defines what the user can do on behalf of that account.

A membership records:

- Role
- Status
- Join date
- Audit history

Notes:

- A user may have multiple memberships.
- An account may have multiple memberships.
- A membership belongs to exactly one account.

Examples:

- memberships table
- MembershipCreated event

### User Preferences

**User Preferences** are durable User-owned presentation choices that should follow a signed-in user across accounts and devices.

Examples:

- color mode
- density
- reduced motion
- locale
- time zone

Notes:

- User Preferences belong to the User, not an Account.
- Viewer presentation preferences live in Identity because they describe the signed-in user's cross-device presentation choices.
- Behavior-coupled settings stay with the context that owns the behavior, such as Notifications-owned delivery settings.
- Device ephemera and anonymous visitor fallbacks stay client-local and are not Identity facts.

### User Preference Write Attempt

A **User Preference Write Attempt** is one User-scoped try to change canonical User Preferences, represented durably by a hashed opaque key and a one-event private receipt committed atomically with the User Preferences version guard. It is distinct from client lifecycle state and Notifications preferences. An exact replay returns the immutable first receipt separately from current authoritative User Preferences and never reapplies the earlier choice.

## Permission Model

### Role

A **Role** defines a set of permissions assigned to a membership.

Examples:

- Owner
- Manager
- Fulfillment
- Viewer

Notes:

- Roles are scoped to an account.
- Roles should be human-readable and stable.

### Permission

A **Permission** is an authorization to perform a specific action.

Examples:

- listings.create
- offers.accept
- orders.refund
- payouts.view

Notes:

- Permissions are assigned to roles.
- Permissions should be stable identifiers.

## Credential Model

### Credential

A **Credential** is a secret or authentication factor used to verify a user.

Examples:

- Password hash
- Passkey
- OAuth token reference
- API key secret

Notes:

- Credentials must never be exposed in logs or events.
- Interactive credential verification and challenge handling are owned by Auth.
- Identity keeps only the user-level references needed for account and membership management.

### Authentication Method

An **Authentication Method** is a configured way a user can sign in.

Examples:

- Password
- Passkey
- Google login
- Magic link
- SMS code (`sms-code`)

Notes:

- A user may have multiple authentication methods.
- Auth owns the sign-in and registration journey that uses these methods.
- Identity owns the durable fact that the method is enabled for a User.
- A method that somebody switched off for a User signs nobody in, and using it does not turn it on again. A platform admin can, or its User by adding it anew while signed in another way. Whoever switched their own method off can also turn it on again.
- A method can be switched off though it was never recorded as enabled, as an email link seldom is. Switching one off ends no Session.
- Nobody can switch off the last way they sign in themselves, and nobody can switch off the last one of a platform admin, who can be suspended instead.
- Removing the last passkey takes `passkey` off the User without switching it off.

### Social Login Link

A **Social Login Link** records that one external provider identity can authenticate one User.

Examples:

- A Google subject linked to a User
- A Facebook subject linked to a User

Notes:

- Identity owns the durable link fact because it belongs to the User's authentication methods.
- Auth owns the provider redirect, callback verification, and session journey.
- A provider identity must not be linked to more than one User.
- Provider tokens and raw profile payloads are not Identity facts.
- A **Social Login Ownership Claim** is the event-sourced fact that decides which User owns one provider identity. Its stream is keyed by a hash of the provider name and trimmed subject, so the raw subject never appears in stream or scope names. A link is appended only in the same transaction that claims the subject for that User; the link projections are views of those facts and never move a provider identity to another User.
- Links recorded before the claim existed are folded into claims by a bounded catch-up over link history, so an existing link and a later competing link are decided the same way.
- **`repair-required`** is the claim state when link history shows one provider identity linked to more than one User. The provider identity then signs in, registers, and links no one until it is repaired; Auth refuses it with `provider_link_repair_required`.

### API Key

An **API Key** is a credential used by software or integrations to access the system without interactive login.

Notes:

- API keys belong to users.
- API keys should support rotation and revocation.

## Representation and Communication

### Profile

A **Profile** is the collection of display and contact information associated with a user or account.

Examples:

- Display name
- Avatar
- Store name
- Public bio

Notes:

- Profiles are representational only.
- Profiles must not contain permissions or credentials.

### Account Profile

An **Account Profile** is an Account's Profile as other users meet it. It is the `account-profile` noun in Identity's public facts.

**Profile display-name redaction** replaces the current public display name with “Name removed” after an authorized Reported Content action. Identity records the action and operator alongside an ordinary Account Profile update. It does not change the legal name, Account status, or historical records, and an older action cannot replace a newer display name.

### Account Profile Report

An **Account Profile Report** records that one Account reported another Account's profile. Identity publishes it as `identity.account-profile.report-submitted` v1 and Platform Operations queues it as Reported Content. The reporting user, route and attempt stay Identity-private.

An authenticated Account can submit one Account Profile Report per target Account. The response acknowledges receipt without identifying an eligible target or confirming that a report was recorded. A target that cannot be an Account id is refused instead.

### Contact Method

A **Contact Method** is a way to reach or verify a user.

Examples:

- Email address
- Phone number

Notes:

- A user may have multiple contact methods.
- Contact methods may require verification.
- Email addresses and phone numbers used for sign-in are normalized before lookup.

### Verification

A **Verification** records whether a contact method or identity attribute has been confirmed.

Examples:

- Email verified
- Phone verified
- Identity verification completed

Notes:

- Verification records should include timestamp and method.

## Account Lifecycle

### Invitation

An **Invitation** is a request for a user or email address to join an account with a specific role.

Examples:

- Inviting a staff member
- Inviting a fulfillment worker

Notes:

- Invitations may expire.
- Invitations may be accepted or declined.

### Consent

A **Consent** records that a user or account agreed to a policy, contract, or terms.

Examples:

- Terms of Service acceptance
- Seller agreement acceptance
- Privacy policy acknowledgment

Notes:

- Consents should be versioned.
- Consents must be auditable.
- A recorded Consent can be withdrawn. Withdrawal ends the current agreement without deleting its audit history; later agreement creates a new Consent record.

### Consent Recording Authorization

A **Consent Recording Authorization** is the trusted, explicit admission value that binds a Consent recording or withdrawal to the authoritative request identity.

Notes:

- The authorization is never derived from the Consent command.
- The authorized-actor form is derived from the request audit User and Account.
- Self-registration can authorize only the User and Account identifiers minted by that registration while running as the Identity bootstrap principal.
- Provisioning can authorize only its explicitly selected User and Account while running as the Identity bootstrap principal.
- Shared guest-checkout and Identity bootstrap principals are never Consent subjects.

### Consent Activation Authority

A **Consent Activation Authority** is the single event-sourced answer to "is this consent-capable policy key activated, at which version, and what token guards that answer". There is exactly one per policy key, and its identity is derived from the policy key alone — so it exists, and can be guarded against, before the key has ever been activated.

Identity owns the Consent facts and the meaning of agreement; the shared platform-policy machinery (`infrastructure/platform-policy`) owns the authority mechanism, the same way it owns [[Policy Document]] storage and revision mechanics for the contexts that adopt it.

Notes:

- **Consent-capable is not activated.** Registering a policy key declares that it *may* carry Consents. Only an explicit activation activates it, and registration never implies one.
- **Never-activated and inactive are different states.** A key that was activated and later deactivated is inactive; only a never-activated key can be first-activated. Deactivation does not return a key to never-activated.
- **Activation is aggregate state, never presence.** An active policy document, a projection row, or a stream row for the key is not an activation. A document is the policy *value*; the authority is the *activation*.
- Activation state, the active version, and the guard token are always read together from the authority's own event stream. A cached policy value must never be paired with a separately read authority revision.
- The authority is the identity Consent recording needs. [[Consent Bundle]] composes several authorities for one surface and is the read-side consumer that exists today. Agreement acceptance (`recordConsentAgreement`) and atomic registration (`appendPersonalIdentityRegistration`) are the write call sites that commit against a guard: each records its Consent in the same all-or-nothing append as the guard of every authority it read, so an authority that moved after that read fails the write and records nothing. The elimination sweep for consent-activation races is owned elsewhere and does not exist yet.

### Consent Bundle

A **Consent Bundle** is the ordered set of consent policies one surface asks a subject to agree to, together with the scope the agreement is recorded against. There are exactly two: `registration`, which is user-scoped and declares Terms of Service then Privacy Policy; and `seller-onboarding`, which is account-scoped and declares Seller Agreement then Payments Terms.

A bundle has a **declared member** list and a **derived requirement** list, and they are different things. A declared member is a consent policy the surface is *allowed* to require. A derived requirement is a member bound to the exact version a [[Consent Activation Authority]] says is active right now, plus where that version is readable.

Today the Consent Bundle is a domain and read-side capability: it resolves bundles, answers per-policy and per-bundle acceptance, and backs the Terms of Service acceptance gate. Consent recording is bound to a resolved bundle: Terms of Service acceptance records the exact version its resolved member requires, and atomic registration records the ordered requirements a [[Registration Consent Resolution]] carries, each guarded by the authorities it read. The registration surface does not yet render an affirmation of a non-empty requirement set, so registration fails closed rather than record an agreement nobody was shown.

Notes:

- **Declaring a member never activates it.** Adding a policy to a bundle declaration widens what that surface may require and changes nothing about what it does require.
- **Order is contract.** Declared member order is the order a subject is asked and the order a derived requirement list carries. It is not incidental iteration order.
- **A member becomes a requirement only when both owners agree.** Public Presence must have compiled the document as consent-activatable, and that policy's Consent Activation Authority must be active at the same version. Either one alone derives nothing.
- **A publication-ineligible member is not asked about.** No authority is read for it, so an inert member is distinguishable from a live one in the read trace.
- **A guard is retained for every authority actually read**, including a member observed inactive, because "inactive when read" is a fact a later append has to be able to guard against.
- **One unresolvable member makes the whole bundle unresolved.** A version that contradicts its publication, or an authority that cannot be validated, yields no requirement list at all rather than a shorter one.
- **An empty requirement set is a value, not a disabled mode.** The shipped corpus derives two empty ordered sets, and resolution still ran.
- **Bundle acceptance is subject-exact and aggregate.** It is decided for exactly one subject at exactly one scope, and satisfaction requires the current state of each required member to be recorded at the exact required version. Another user of the same account, an account-scoped fact standing in for a user-scoped one, a withdrawn or superseded record, and a legacy `terms` fact never satisfy a bundle.

### Registration

**Registration** is the atomic creation of an Account, User, Membership, and declared consent bundle.

### Onboarding

**Onboarding** is the completion of a guest-account or invitation membership journey.

### Registration Consent Resolution

A **Registration Consent Resolution** is Identity's signed answer to "what must a person agree to in
order to create an identity right now, and at exactly which versions".

It carries a bundle key, an **ordered** list of Registration Consent Requirements, the instant it was
resolved, and an HMAC signature over all of them. Identity mints it and Identity verifies it; no other
context can produce one that verifies, and requirement order is part of the signed payload, so
reordering the list is tampering rather than an equivalent encoding.

Notes:

- The resolution is the only source of the policy versions recorded as Consent when a personal
  identity is created. Never raw client input, and never a fresh resolve taken at append time.
- An empty requirement list is a value, not a disabled mode. A resolution over an empty list is still
  signed, still version-bearing, and still mandatory on every first-use path.
- A resolution has a freshness window. Past it, a genuinely minted resolution stops being submittable.

### Registration Consent Requirement

One ordered element of a Registration Consent Resolution: the policy key, the exact version resolved,
and where that version is readable.

### Registration Consent Submission

A **Registration Consent Submission** is what a caller hands to identity creation: a Registration
Consent Resolution together with whether the person affirmed it.

The affirmation is a field **of** the resolution it answers, never a sibling of one the server fetched
separately. There is deliberately no shape in which a caller supplies a bare affirmation flag and lets
the server resolve afterwards — that shape is how an affirmation ends up recorded against a version
the caller was never shown.

Notes:

- The submission is a required, non-nullable parameter of personal-identity creation. A caller that
  omits it fails the typecheck gate; a request that omits it is rejected before any aggregate write.
- An unaffirmed submission is accepted only while the resolution carries no requirements. Once the
  requirement list is non-empty, a path with no way to show someone what they are agreeing to fails
  closed rather than recording an agreement nobody made.

### Registration Operation

A **Registration Operation** is one attempt to create a personal identity for one verified contact,
identified server-side so that the attempt can be recognized again.

Identity derives it from the normalized verified contact the caller already supplies — the email when
one is present, otherwise the phone — namespaced and versioned. It is never derived from the
Registration Consent Submission: that value's signature covers only the bundle key, the requirements
and the resolution time, so two unrelated registrations minted in the same second over an empty
requirement list produce identical bytes, and an identity derived from them would fuse two different
people onto one account.

The operation is claimed exactly once, on its own command-side stream, as a participant of the same
all-or-nothing append that writes the Account, the User, the Membership and every Consent in the
ordered bundle.

Notes:

- Deriving the operation changes no caller signature. Every personal-identity path already supplies a
  verified email or phone and pre-checks that contact against a projection before registering. Email
  is the stable operation contact when both are present, so an email-only retry still converges — the
  operation is what makes that intent race-free rather than merely likely.
- The claim is command-side only and belongs to no projection group. Enrolling it would place the
  convergence anchor under a truncating reset strategy.
- A retry of the same operation converges on the claimed ids and completes whatever is missing; it
  never mints a second account and never receives a display-name conflict. A registration for a
  different contact is a different operation and remains fully independent.
- Recovery first validates the claim's exact one-event history and then rehydrates every existing
  participant. An Account, User, Membership, or Consent is complete only when its identity, claim
  linkage, metadata, and required final state agree; a contradictory participant fails closed and is
  never skipped merely because its stream exists.
- Recovery is claim-anchored. A claim-less reservation may be reclaimed only while its Account has no
  committed events. Once a claim-less Account exists, registration does not adopt it or grant another
  owner Membership.
- The Account Display Name Reservation a registration writes is bound to the operation that wrote it,
  because that row cannot join the event append. A retry of the same operation reclaims its own row;
  no other operation can.
- An operation already claimed against a different ordered consent bundle fails closed and appends
  nothing, rather than recording agreement to versions nobody in that operation affirmed.

## Account Address Book

### Shipping Address

A **Shipping Address** is an account-owned recipient destination that can be reused during checkout.

Shipping addresses:

- Belong to exactly one account
- Capture recipient name, optional company, street, city, state/region, postal code, country, and optional contact details
- May be marked as the account default shipping address
- May be selected, created, or explicitly updated from checkout before the checkout session records its immutable shipping destination snapshot

Notes:

- Shipping Address is an Identity term because it is reusable account state.
- Checkout owns the active session selection and records a snapshot of the selected destination.
- Ordering and Fulfillment consume immutable shipping destination snapshots, not live Identity address records.
- Inventory Storage Location and Fulfillment Ship-from Location are separate operational concepts and must not be collapsed into Shipping Address.

### Linked Platform Authorization

A **Linked Platform Authorization** is user/account consent that permits an external platform to act through delegated UCP scopes.

Notes:

- Linked Platform Authorizations are not API keys.
- Auth owns the interactive OAuth/account-selection journey.
- Identity owns the durable consent, platform/client reference, revocation facts, and audit trail.

## Auditing and Events

All stored/transmitted events (not domain) and audit records must include:

- performedByUserId
- forAccountId

These fields identify:

- The user that performed the action
- The account the action was performed for

Notes:

- These are audit fields, not domain entities.
- Automation and system processes use automation users.

## Domain Invariants

The following rules must always hold:

1. All actions are performed by a User for an Account.
2. Accounts are the root of all commerce activity.
3. Users never directly own listings, offers, wallets, or orders.
4. Every non-closed Account retains at least one active owner Membership.

Closing an Account preserves its Memberships for audit. Membership teardown is explicit and is permitted only after the
Account is closed; closing the Account itself does not revoke or demote Memberships.

An Account whose Wallet holds or owes money is not closed at its own request, because nobody can sign in to a closed
Account to withdraw or pay it. Identity asks Settlement, which owns the Wallet, before it records the closing.

## Account Capabilities

### Account Capability

An **Account Capability** is a named durable product-policy dimension describing functionality that may be made available to an Account.

### Account Capability Declaration

An **Account Capability Declaration** is context-owned catalog metadata that gives an Account Capability its key, description, kind, and kind-shaped default. A tier declaration separately lists its allowed values; an allowed value is not itself a default or a grant.

### Account Capability Registry

An **Account Capability Registry** is the complete immutable, key-sorted catalog assembled from every registered context manifest independently of the mounted runtime profile. Its `owningContext` comes from module registration, not from the capability key's product namespace.

The shipped catalog contains `authenticity.seller-included`, `inventory.locations`, `mcp.rate-tier`, and `support.evidence.any-case`. These are inert declarations without grants, resolution, enforcement, pricing, or UI behavior; declaring a key, including its default, never creates a Capability Grant. In particular, the `mcp` namespace does not change the `platform-operations` owner of `mcp.rate-tier`, and `platform-operations` likewise owns the boolean, default-false `support.evidence.any-case` declaration.

### Capability Grant

A **Capability Grant** is Identity's fact that an Account currently holds an Account Capability. It ships for `support.evidence.any-case` only; Identity rejects every other key before recording anything. Each tenant, Account and key has one assignment stream that moves absent, granted, revoked and granted again (`identity.account-capability.granted` and `identity.account-capability.revoked`), each transition at a new assignment version under the assignment's stable id. An exact retry records no assignment fact; a stale or contradictory request fails. Grant and revoke routes require the Capability Administration Authority and audit every attempt. A signed-in platform admin may read an Account's state, its version and whether the authority lists them; that read records nothing. Seeds, fixtures, roles and declaration defaults never assign grants. Auth projects current grants onto Actors; see the [Auth glossary](../auth/GLOSSARY.md#projected-capability-grants).

### Capability Administration Authority

The **Capability Administration Authority** is Identity's dedicated admission for `support.evidence.any-case` grant and revoke, not evidence access or a Role. A closed, versioned deployment allow-list names at most sixteen exact User ids and binds its environment and instance to the canonical `["support-deployment-instance/v1", namespace, release]` tuple. Only a listed Session-backed human with active Membership, matching request context and authentication age at most fifteen minutes can assign an explicit Account in its tenant. Account switching and token refresh do not change the original authentication instant. Absent or invalid configuration admits nobody.

Each API process compare-and-records its authority id, revision, effective-configuration digest and implementation SHA before serving. Equal revisions record nothing; a conflicting digest refuses boot. Every assignment atomically guards the observed receipt and commits its attempt audit with the grant or revoke. A higher revision with an empty list retires admission, not existing grants. Deployment-time retirement is complete only after old processes and their in-flight work are drained; there is no instantaneous in-process revocation. Worker and seed hosts explicitly supply deny-all.

## Planned Account Capabilities And Channel Connections

These planned terms pre-register upcoming Account Capability lifecycle and store team language. They are not shipped behavior until Identity adds the corresponding facts and workflows.

Channels owns Sales Channel and Channel Connection language, including BYO Channel, Channel Account, Channel Authorization, Channel Credential, Channel Webhook, Channel Health, and Channel Mapping; see the [Channels glossary](../channels/GLOSSARY.md).

### Capability Restriction

A **Capability Restriction** is the planned fact that limits or suspends an Account Capability.

### Capability Requirement

A **Capability Requirement** is the planned prerequisite an Account must satisfy before a Capability Grant.

### Capability Level

A **Capability Level** is the planned graduated operating range for an Account Capability.

### Account Standing

**Account Standing** is the planned account-level eligibility posture used by capability, trust, and policy decisions.

### Capability Status

**Capability Status** is the planned lifecycle state of an Account Capability.

### Capability Review

**Capability Review** is the planned workflow that evaluates whether an Account should receive, keep, or lose a Capability Grant.

### Store Team

A **Store Team** is the planned group of Memberships that can operate a Store.

### Store Role

A **Store Role** is the planned role assignment that scopes a Membership's authority within a Store.

### Store Invitation

A **Store Invitation** is the planned request for a User or email address to join a Store Team.

### Agent Grant Revocation Operation

An **Agent Grant Revocation Operation** is Identity's retained owner of one Account's withdrawal of an Agent Grant. It records the first revocation time, reason and provenance, then tracks Identity terminal authority, Payments cleanup, webhook exclusion and completion. Repeated token and Account requests resume that owner rather than creating another revocation. Adoption records system recovery of an already-revoked Grant; it does not invent historical user intent or cleanup completion.

### Listing Activation Authority

**Listing Activation Authority** is Identity's canonical capture of an active
Account, an active User and their exact active owner or manager Membership.
Each owner carries its stream-version seal and an installed class-C epoch grant
for the registered consumer incarnation. Account Capability Assignments never
grant `listings.manage`. A CLOSING key refuses capture until acknowledged closure
and atomic installation complete; no per-Listing Identity promise is created.
Linked-platform principals also require their canonical active Delegation,
bound to the same User and Account with `listings:write`. Its epoch grant is
bounded by token expiry. Grant creation, token rotation and both dormant and
activated revocation writers participate in the same acknowledged closure.

### Registration Completed

**Registration Completed** is Identity's `identity.registration.completed` fact,
published after the atomic registration commits its User, Account, Membership,
and required consents. It carries the registered Account and User identifiers.

### Onboarding Completed

**Onboarding Completed** is Identity's `identity.onboarding.completed` fact for
a granted guest-account Membership or an accepted Invitation. It carries the
Account, User, and `guest-account` or `invitation` path; the invitation path also
carries the Invitation identifier. Both invitation acceptance entrypoints publish
the same fact identity for the same Invitation and User.

## Language Rules

To maintain consistency:

1. Use **User** for the acting identity, not Account or Identity.
2. Use **Membership**, not Member or Account Member.
3. Use **Account** as the commercial owner of listings, offers, wallets, and orders.
4. Use glossary terms consistently in:
   - Table names
   - Event names
   - API routes
   - UI labels
   - Documentation
