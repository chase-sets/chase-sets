# Social Login Journey Policy

Auth owns Social Login as an authentication journey. Identity owns the durable User fact that a provider identity is linked to that User.

## Supported Providers

- Google
- Facebook

Providers are composed into Auth through provider-neutral ports. Deployables supply configured provider adapters from environment-derived secrets. Auth stores only redirect state and session facts; Identity stores only the user-level provider link fact.

## Journey Rules

1. Auth creates a short-lived Social Login state token before redirecting to the provider.
2. Auth consumes the state token exactly once on callback.
3. Auth exchanges the callback code through the configured provider adapter.
4. Auth first resolves by provider subject. An existing provider-subject link can authenticate without relying on the provider's current email claim.
5. Auth requires a provider-verified email before resolving by email or creating a user.
6. If the verified email matches an existing user, Identity links the provider identity to that user and Auth starts the normal session journey.
7. If no matching user exists, Auth asks Identity to create a personal user/account/membership and then links the provider identity.
8. If email verification cannot be proven, Auth requires the user to authenticate the existing account before a dedicated continuation links the provider subject directly to that authenticated user.
9. If the user has more than one active membership, Auth uses the existing account-selection continuation.

## Admin Google Workspace SSO

React admin uses the fixed `/api/auth/admin/social/google/start` route. The Corten admin relay uses `/api/auth/admin/pilot/social/google/start` so Auth can recognize destinations specific to that frontend. The generic provider start never selects this journey. All Google starts still use `/api/auth/social/google/callback`. The public origin supplies the provider callback URL, not admin authority.

Auth binds the recognized landing and its permission policy to the one-time state. An unsafe or unrecognized destination becomes the platform-admin-only root. The callback requires an approved Google Workspace domain and a verified email that resolves to an existing active user with an eligible membership. An already-linked provider subject must belong to that same user. If there are multiple eligible accounts, selection carries that same decision. Auth checks current membership and destination permission again when starting the session and returns the bound landing.

`/api/auth/admin/session` reads a fresh Auth Session. Only a Google Session started by this Workspace journey carries admin Workspace proof; an earlier or ordinary social Session does not acquire it. The ordinary `/api/auth/session` route and non-social admin authentication are unchanged.

## Stored Facts

Auth stores:

- short-lived state hashes
- provider name for the pending redirect
- journey name
- safe return path
- session method after callback

Identity stores:

- provider name
- provider subject
- normalized email used for linking
- linked timestamp

Provider access tokens, refresh tokens, raw profile payloads, and provider secrets are not stored as domain facts.

## Failure Policy

Missing provider configuration, invalid state, provider callback failure, an unverified email for an unlinked provider subject, and suspended users return to the Auth fallback journey. Users must authenticate the existing account with passkey, magic link, or password before linking that provider identity.

## Security Notes

Automatic existing-user linking is allowed only when the provider returns a verified email address. This preserves the fast returning-user path while keeping account takeover risk tied to provider email ownership.
