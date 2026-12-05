# Social Login Operations

This runbook covers Google and Facebook Social Login setup for the marketplace sign-in and registration journeys, plus Google Workspace SSO for admin sign-in.

## Environment

Configure provider credentials on the Platform API deployable:

- `GOOGLE_SOCIAL_LOGIN_CLIENT_ID`
- `GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET`
- `ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS`
- `FACEBOOK_SOCIAL_LOGIN_CLIENT_ID`
- `FACEBOOK_SOCIAL_LOGIN_CLIENT_SECRET`

Configure each provider as a pair. If one side of a pair is missing, the provider is disabled outside production and rejected in production.

Set `ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS` to a comma-separated list of approved Google Workspace hosted domains, such as `chasesets.com`. This enables admin Google Workspace SSO on the admin sign-in routes. The admin flow uses the same Google OAuth app, adds a hosted-domain hint to the Google authorization request, and enforces the returned Google hosted-domain value in Auth before linking or starting a Chase Sets session. Admin SSO does not auto-create users; the Workspace email must already resolve to an active Chase Sets user with the permission required by the target admin area.

Staging deploys read the same values from GitHub environment secrets:

- `GOOGLE_SOCIAL_LOGIN_CLIENT_ID`
- `GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET`
- `ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS`
- `FACEBOOK_SOCIAL_LOGIN_CLIENT_ID`
- `FACEBOOK_SOCIAL_LOGIN_CLIENT_SECRET`

Use non-production provider apps or documented safe provider test credentials for staging. When all four staging secrets are present, the deployment workflow sets `SMOKE_REQUIRE_SOCIAL_LOGIN=true` during the staging smoke check and verifies both providers are returned by `/api/auth/social/providers` and visible on marketplace sign-in and registration. If those secrets are absent, staging deploys still run with Social Login disabled and explicitly skip the Social Login smoke assertions.

## Callback URLs

Use the exact same public origin that starts the provider journey for callbacks. The platform routes `/api/auth/social/*`
same-origin from marketplace and admin hosts; do not use an imagined separate Platform API host for browser Social
Login callbacks.

Production Google OAuth authorized redirect URIs:

- Marketplace Google Social Login: `https://marketplace.chasesets.com/api/auth/social/google/callback`
- Admin Google Workspace SSO: `https://admin.chasesets.com/api/auth/social/google/callback`
- Production root, only if a Google journey is started from `chasesets.com`: `https://chasesets.com/api/auth/social/google/callback`

Production Facebook authorized redirect URI:

- Marketplace Facebook Social Login: `https://marketplace.chasesets.com/api/auth/social/facebook/callback`

Staging callback examples:

- Marketplace Google: `https://marketplace.staging.chasesets.com/api/auth/social/google/callback`
- Marketplace Facebook: `https://marketplace.staging.chasesets.com/api/auth/social/facebook/callback`
- Admin Google Workspace SSO: `https://admin.staging.chasesets.com/api/auth/social/google/callback`
- Pilot admin Google Workspace SSO: `https://admin-corten.staging.chasesets.com/api/auth/social/google/callback`

Local sandbox callback examples:

- `http://localhost:7712/api/auth/social/google/callback`
- `http://localhost:7712/api/auth/social/facebook/callback`

## Smoke Test

1. Open marketplace registration.
2. Select Continue with Google or Continue with Facebook.
3. Confirm the provider redirect starts from `/api/auth/social/<provider>/start`.
4. Complete provider authentication with a verified email.
5. Confirm Chase Sets redirects to the intended marketplace return path.
6. For a user with multiple active memberships, confirm account selection appears before the final return path.
7. Repeat with the same provider account and confirm no duplicate user is created.
8. Remove provider credentials in a non-production environment and confirm the provider start route reports the provider is not configured.

## Admin Google Workspace SSO Smoke Test

1. Configure `GOOGLE_SOCIAL_LOGIN_CLIENT_ID`, `GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET`, and `ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS`.
2. Open an admin sign-in route, such as `/access/sign-in`.
3. Select Continue with Google Workspace.
4. Confirm the provider redirect includes a Google hosted-domain hint. React admin uses `GET /api/auth/admin/social/google/start?returnTo=...`; the Corten admin relay calls `GET /api/auth/admin/pilot/social/google/start?returnTo=...`. The callback stays at `/api/auth/social/google/callback` on the origin that started it.
5. Complete Google authentication with an approved Workspace account that matches an existing active Chase Sets user.
6. Confirm Chase Sets redirects to the intended admin return path, or to the admin account-selection path when the user has more than one eligible admin account.
7. Repeat with a personal Google account or non-allowed Workspace domain and confirm the flow returns to the admin sign-in route with a domain error.
8. Repeat with an approved Workspace account that has no required admin permission and confirm the flow returns to the admin sign-in route with an access error.

Admin reads the current session at `GET /api/auth/admin/session`. A Google session must carry Workspace verification from the admin flow; an older admin social session must sign in again. Ordinary Google and Facebook sessions still work on Marketplace at `GET /api/auth/session`. Password, phone code, passkey, and magic-link admin sign-in are unchanged.

## Failure Handling

If callback completion fails:

- Check provider credentials and callback URL registration.
- Check that the provider returned an email.
- Check that the provider considers the email verified.
- For admin SSO, check `ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS` and confirm Google returned the expected Workspace hosted-domain claim.
- For admin SSO, check that the Workspace email maps to an active Chase Sets user with the target admin permission.
- Check Auth state expiration; state tokens expire after 10 minutes and are single-use.
- Ask the user to continue with passkey, magic link, or password when provider email verification is unavailable.

## Secret Rotation

1. Create the replacement provider secret in Google or Facebook.
2. Update the Platform API secret store.
3. Restart or redeploy Platform API.
4. Smoke test provider start and callback.
5. Revoke the old provider secret after the new secret is verified.

Never log provider client secrets, callback codes, access tokens, refresh tokens, raw provider payloads, session tokens, or state tokens.
