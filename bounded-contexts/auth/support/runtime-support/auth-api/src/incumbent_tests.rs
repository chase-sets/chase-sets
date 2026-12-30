//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, FORBIDDEN, SIGNED_OUT, attempts, changes, choosing, guests, passkey_sign_in, passkeys,
    passwords, providers, routes, sessions, starting,
};
use chase_sets_api_mounts::{Access, Waits};
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../api.ts");
const SESSION_ROUTES: &str = include_str!("../../../../features/sessions/api/route.ts");
const SESSION_DOMAIN: &str = include_str!("../../../../features/sessions/domain/domain.ts");
const SESSION_EPOCHS: &str = include_str!("../../../../features/sessions/api/owner-epochs.ts");
const SESSION_RUNTIME: &str = include_str!("../../../../features/sessions/api/runtime.ts");
const SERVICES: &str = include_str!("../../services.ts");
const MARKETPLACE: &str =
    include_str!("../../../../../marketplace/features/listings/api/listing-consumer.ts");
const SESSION_QUERIES: &str = include_str!("../../../../features/sessions/read-model/queries.ts");
const PASSKEY_LIST: &str = include_str!("../../../../features/sign-in/api/passkey-removal.ts");
const FIRST_PROOF: &str = include_str!("../../../../features/sign-in/api/first-proof.ts");
const STORE: &str = include_str!("../../../auth-support/store.ts");
const USERS: &str = include_str!("../../../auth-support/identity-projection.ts");
const PROVIDERS: &str = include_str!("../../../social-login-support/providers.ts");
const PAGES: &str = include_str!("../../../social-login-support/admin-destination.ts");
const OLD_PAGES: &str = include_str!("../../../social-login-support/legacy-admin-destination.ts");
const PATHS: &str = include_str!("../../../auth-support/same-site-path.ts");
const SECRETS: &str = include_str!("../../../auth-support/adapters.ts");
const WEBAUTHN: &str = include_str!("../../../auth-support/webauthn.ts");
const REQUESTS: &str = include_str!("../../../../../../infrastructure/platform-runtime/http.ts");
const PACKAGE: &str = include_str!("../../../../package.json");
const SIGN_UP: &str = include_str!("../../../ui-support/passkey-browser.ts");
const PILOT_SIGN_UP: &str =
    include_str!("../../../../../../deployables/corten-pilot/platform/src/passkey.js");
const AVAILABILITY: &str = include_str!("../../user-availability.ts");
const OTHER_SIGN_INS: &str = include_str!("../../../../features/sign-in/api/other-sign-ins.ts");
const PAIRS: &str = include_str!("../../../../features/sign-in/api/rate-limits.ts");
const CHOICES: &str = include_str!("../../../../features/account-selection/read-model/queries.ts");
const FLOW: &str = include_str!("../../../../features/sessions/domain/auth-flow.ts");
const LIMITS: &str = include_str!("../../../../../../contracts/http/rate-limit.ts");
const ACTOR: &str = include_str!("../../../../../../contracts/auth-context/index.ts");
const HOST: &str = include_str!("../../../../../../deployables/platform-api/src/main.ts");
const CONFIG: &str = include_str!("../../../../../../deployables/platform-api/src/config.ts");
const PERSONA_ROUTES: &str =
    include_str!("../../../../features/sign-in/api/staging-persona-sign-in.ts");
const SELECTION: &str = include_str!("../../../api-support/account-selection-routes.ts");
const GUESTS: &str = include_str!("../../../api-support/guest-checkout-routes.ts");
const INVITATIONS: &str = include_str!("../../../api-support/invitation-routes.ts");
const LINKS: &str = include_str!("../../../api-support/magic-link-routes.ts");
const PASSKEYS: &str = include_str!("../../../api-support/passkey-routes.ts");
const PASSWORDS: &str = include_str!("../../../api-support/password-routes.ts");
const PHONES: &str = include_str!("../../../api-support/phone-code-routes.ts");
const REGISTRATION: &str = include_str!("../../../api-support/register-routes.ts");
const CONSENT: &str = include_str!("../../../api-support/registration-consent-routes.ts");
const SESSION_API: &str = include_str!("../../../api-support/session-routes.ts");
const SOCIAL: &str = include_str!("../../../api-support/social-login-routes.ts");
const SUPPORT: &str = include_str!("../../../api-support/support.ts");
const SCHEMA: &str = include_str!("../../schema.ts");
const ALLOWED: &str = include_str!("../../../../../../infrastructure/platform-runtime/auth.ts");
const LISTS: &str =
    include_str!("../../../../../../infrastructure/event-core-postgres/list-query.ts");
const WORDS: &str = include_str!("../../../../../../contracts/localization/locales/en/auth.ts");
const NAMES: &str = include_str!("../../../../../../contracts/localization/locales/en/identity.ts");
const CONTEXT_JSON: &str = include_str!("../../../../context.json");
const WORKERS: &str = include_str!("../../../../tests/worker-graph.contract.json");

/// From the one place where a source says `from` to where it next says `to`, or to its end.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = match to {
        "" => rest.len(),
        to => rest.find(to).unwrap_or_else(|| panic!("no end of {from}")),
    };
    format!("{from}{}", &rest[..length])
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            SESSION_API,
            "  const securityManageGuard = ",
            "\n}\n",
            0xc3f8_f049_728b_500b,
        ),
        (
            SUPPORT,
            "export function createPermissionGuard(",
            "\n}\n",
            0xedb8_3367_033d_6287,
        ),
        (
            ALLOWED,
            "export function hasPermission(",
            "\n}\n",
            0xa91e_2874_7251_e7f2,
        ),
        (
            SESSION_ROUTES,
            "function canManageSession(",
            "\n}\n",
            0xa65d_7508_5f62_20f9,
        ),
        (
            SESSION_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xc908_2295_4e6b_65ea,
        ),
        (
            SESSION_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x005a_74b9_707a_c870,
        ),
        (
            SESSION_ROUTES,
            "function sessionRefusal(",
            "\n}\n",
            0x3f8b_e7b5_61fc_eb9a,
        ),
        (
            SESSION_ROUTES,
            "  app.post(\"/:id/switch-account\", async (c) => {",
            "\n  });\n",
            0x02b6_9118_890a_64ff,
        ),
        (
            SESSION_ROUTES,
            "  app.post(\"/:id/revoke\", async (c) => {",
            "\n  });\n",
            0x394a_6ea0_735f_ac89,
        ),
        (
            SESSION_API,
            "  app.get(\"/session\", async (c) => {",
            "\n  });\n",
            0x17f4_1570_1194_41c2,
        ),
        (
            SESSION_API,
            "  app.get(\"/admin/session\", async (c) => {",
            "\n  });\n",
            0x5621_484f_380c_860c,
        ),
        (
            SESSION_API,
            "  app.post(\"/sign-out\", async (c) => {",
            "\n  });\n",
            0xa5d7_316a_04bc_8615,
        ),
        (
            SERVICES,
            "export async function revokeSession(",
            "\n}\n",
            0x6104_790f_7b52_631b,
        ),
        (
            SESSION_DOMAIN,
            "    case \"SwitchSessionAccount\":",
            "    case \"ExpireSession\":",
            0x47cb_99e2_9e4e_bcb7,
        ),
        (
            SESSION_DOMAIN,
            "export const evolveSession:",
            "",
            0x0fa1_4f75_580f_3b39,
        ),
        (
            SESSION_RUNTIME,
            "  const { commandHandler: lifecycleCommandHandler, repository } = ",
            "    listSessions: (params)",
            0x6620_4691_382f_e3bd,
        ),
        (
            SESSION_EPOCHS,
            "export const sessionAuthorityEventClassification",
            "\n  /**\n   * Enrollment for a writer",
            0x1223_e96d_3b8a_7463,
        ),
        (
            SESSION_EPOCHS,
            "/** All production and seed Session appends,",
            "",
            0xdef6_fd1c_0ef1_ab96,
        ),
        (
            MARKETPLACE,
            "export function createMarketplaceListingConsumer(",
            "\n}\n",
            0x7376_aefc_b0a8_e8b5,
        ),
        (
            SESSION_QUERIES,
            "const EFFECTIVE_STATUS_SQL =",
            "",
            0xa7f0_39f0_42a8_6fde,
        ),
        (LISTS, "const defaultListLimit =", "", 0x2fc0_8bfd_251e_2a6d),
        (
            PASSKEYS,
            "  app.get(\"/passkeys\", async (c) => {",
            "\n  });\n",
            0xb487_85bf_c507_ed5e,
        ),
        (
            PASSWORDS,
            "  app.get(\"/password\", async (c) => {",
            "\n  });\n",
            0x66fa_6263_8c02_e390,
        ),
        (
            PASSWORDS,
            "function passwordChangeRefusal(",
            "    case \"new_password_required\":",
            0x2cd3_821a_de5f_b566,
        ),
        (
            STORE,
            "export async function getPasswordCredentialByUserId(",
            "\n}\n",
            0xfdc7_7427_18b0_c245,
        ),
        (
            PASSKEYS,
            "function passkeyRemovalRefusal(",
            "\n}\n",
            0xe467_289c_9b24_af4e,
        ),
        (
            PASSKEY_LIST,
            "export async function listOwnPasskeys(",
            "\n}\n",
            0x4405_a2c5_e8ae_bb5d,
        ),
        (
            PASSKEY_LIST,
            "async function listLinkedLogins(",
            "\n}\n",
            0x2f69_63f7_a255_abad,
        ),
        (
            FIRST_PROOF,
            "async function readFirstProof(",
            "\n}\n",
            0xe617_45f2_54f8_2682,
        ),
        (
            FIRST_PROOF,
            "export async function isEndedSocialLogin(",
            "\n}\n",
            0xd28d_e2e6_2370_3a33,
        ),
        (
            STORE,
            "const EMAIL_SIGN_IN_WAYS = ",
            ";\n",
            0x74c7_0441_6af3_dd7a,
        ),
        (
            STORE,
            "export async function listPasskeyCredentials(",
            "\n}\n",
            0x2980_9bbe_2243_8607,
        ),
        (
            STORE,
            "export async function otherWaysToSignIn(",
            "\n}\n",
            0x6196_07ff_c4aa_9231,
        ),
        (
            USERS,
            "export async function getAuthIdentityUser(",
            "\n}\n",
            0x705d_6a32_280b_fa54,
        ),
        (
            ACTOR,
            "export function isSyntheticAuthSessionId(",
            "\n}\n",
            0x7592_81c1_2ddf_8695,
        ),
        (
            ACTOR,
            "export function currentAuthSessionIdOf(",
            "\n}\n",
            0xb290_6b68_ee04_a128,
        ),
        (
            SOCIAL,
            "  app.get(\"/social/providers\", (c) =>",
            ");\n",
            0x3c65_c569_7814_89d4,
        ),
        (
            HOST,
            "  const socialLoginProviders = [",
            "\n  ];\n",
            0x4f16_9b0e_8ced_b11a,
        ),
        (
            CONFIG,
            "  const socialLogin: PlatformApiSocialLoginConfig = {",
            "\n  };\n",
            0x8831_6abb_5b39_0df8,
        ),
        (
            PASSWORDS,
            "const passwordSignInFailureRateLimits = ",
            "\n});\n",
            0x733d_40a2_f7fc_9d9e,
        ),
        (
            PASSWORDS,
            "function passwordNeedsConfirmation(",
            "\n}\n",
            0xfd72_f2f4_70d8_40a0,
        ),
        (
            PASSWORDS,
            "function signInIdentifierKey(",
            "\n}\n",
            0x9e9d_af2a_e6c4_3ce9,
        ),
        (
            PASSWORDS,
            "  app.post(\"/password-sign-in\", async (c) => {",
            "\n  });\n",
            0x4170_24ad_85ef_b515,
        ),
        (
            SELECTION,
            "export function registerAccountSelectionRoutes(",
            "",
            0x9f46_f72e_cedf_b5ff,
        ),
        (
            CHOICES,
            "const roleLabelTranslationKeys = ",
            "",
            0x120b_ac76_d1d7_3666,
        ),
        (
            SUPPORT,
            "export function getBootstrapContext(",
            "\n}\n",
            0x47d0_4d79_f7aa_32a8,
        ),
        (
            SUPPORT,
            "export function userUnavailable(",
            "\n}\n",
            0xdcfa_6840_5858_cd51,
        ),
        (
            SUPPORT,
            "export function signInEnded(",
            "\n}\n",
            0xcedd_f6cf_aade_ae40,
        ),
        (
            API,
            "  app.onError((error, c) => {",
            "\n  });\n",
            0xd7a8_1e3d_a731_a5ee,
        ),
        (
            ACTOR,
            "export function createAuthBootstrapContext(",
            "\n}\n",
            0x2bb9_9446_d6ed_c7dd,
        ),
        (
            AVAILABILITY,
            "export function isUserUnavailable(",
            "\n}\n",
            0x1aeb_9ced_bdfe_25c1,
        ),
        (
            OTHER_SIGN_INS,
            "export async function endStartedSignIn(",
            "\n}\n",
            0x99fd_d9ad_a5e6_b8d8,
        ),
        (
            PAIRS,
            "export function createAuthRateLimitPair(",
            "\n}\n",
            0x3c85_df17_b288_022d,
        ),
        (
            LIMITS,
            "function normalizedBucketKey(",
            "\n}\n",
            0x81f0_850d_9f2a_06d5,
        ),
        (
            LIMITS,
            "function decideBucket(",
            "\n}\n",
            0xa916_9b4e_d941_149f,
        ),
        (
            LIMITS,
            "export function resolveRateLimitRule(",
            "\n}\n",
            0xb9e5_f1fe_a22d_45f8,
        ),
        (
            LIMITS,
            "export function rateLimitExceededJsonResponse(",
            "\n}\n",
            0xc092_029a_787f_d38a,
        ),
        (
            SERVICES,
            "async function resolveSessionMemberships(",
            "\n}\n",
            0x85a1_4871_8b74_fa2b,
        ),
        (
            SERVICES,
            "export async function listEligibleAdminWorkspaceMemberships(",
            "\n}\n",
            0xd632_d2cb_975e_e85b,
        ),
        (
            SERVICES,
            "async function startSessionForUser(",
            "\n}\n",
            0xd00e_fb5d_8fb0_9975,
        ),
        (
            SERVICES,
            "async function issueSessionToken(",
            "\n}\n",
            0x96fd_d65b_44b5_8673,
        ),
        (
            SERVICES,
            "async function issueAccountSelectionToken(",
            "\n}\n",
            0xaf59_88d7_556d_66d0,
        ),
        (
            SERVICES,
            "async function startInteractiveAuthForJourney(",
            "\n}\n",
            0x5d4e_84df_86b5_2c5b,
        ),
        (
            SERVICES,
            "function isAuthMethod(",
            "\n}\n",
            0xeae5_f0f8_d639_2125,
        ),
        (
            SERVICES,
            "function toSessionRowFromState(",
            "\n}\n",
            0x2ace_3841_3da8_3bda,
        ),
        (
            SESSION_DOMAIN,
            "    case \"StartSession\":",
            "    case \"SwitchSessionAccount\":",
            0x7cdd_99fd_78c1_b38e,
        ),
        (
            SESSION_RUNTIME,
            "async function startGenerationGuardedSession(",
            "\n}\n",
            0x10cc_febb_0357_d677,
        ),
        (
            STORE,
            "export async function lockSignInCredentials(",
            "\n}\n",
            0x4331_06d6_aec8_1a1f,
        ),
        (
            STORE,
            "export async function isEndedByFirstProof(",
            "\n}\n",
            0xc5e5_d178_c6c2_5466,
        ),
        (
            STORE,
            "export async function readSignInClock(",
            "\n}\n",
            0x2ebe_06da_aad4_7113,
        ),
        (
            STORE,
            "export function evidenceOf(",
            "\n}\n",
            0x1425_7e91_2e1c_a867,
        ),
        (
            STORE,
            "export async function requireStandingEvidence(",
            "\n}\n",
            0xb962_878f_78dd_a58a,
        ),
        (
            STORE,
            "export async function upgradePasswordCredentialHash(",
            "\n}\n",
            0xefeb_bb0b_e701_f06e,
        ),
        (
            STORE,
            "const SESSION_TOKEN_UPSERT_SQL = ",
            ";\n",
            0x5749_51b6_f7fc_1704,
        ),
        (
            STORE,
            "export async function upsertSessionToken(",
            "\n}\n",
            0x0b99_8df1_8727_07ff,
        ),
        (
            STORE,
            "export async function insertAccountSelectionToken(",
            "\n}\n",
            0xd25e_2204_2446_16d6,
        ),
        (
            STORE,
            "export async function getAccountSelectionTokenByHash(",
            "\n}\n",
            0x7770_80e8_bee1_c45c,
        ),
        (
            STORE,
            "export async function consumeAccountSelectionToken(",
            "\n}\n",
            0xb28b_4b45_e72a_438a,
        ),
        (
            USERS,
            "export async function getAuthIdentityUserByEmail(",
            "\n}\n",
            0xbd7f_08e4_8f4c_2352,
        ),
        (
            USERS,
            "export async function listActiveAuthMembershipsForUser(",
            "\n}\n",
            0x0e96_c28a_546b_2987,
        ),
        (
            USERS,
            "export function normalizeAuthEmail(",
            "\n}\n",
            0x611a_f807_c0bc_98a3,
        ),
        (
            FLOW,
            "export const AUTH_SESSION_TTL_MS = ",
            "export const AUTH_MAGIC_LINK_TTL_MS",
            0x0c62_f2a6_22a4_db83,
        ),
        (
            CONFIG,
            "    sessionTtlMs: getBoundedDurationEnv(",
            "    magicLinkTtlMs",
            0x966e_c984_1193_6541,
        ),
        (
            GUESTS,
            "  app.get(\"/guest-checkout/contact\",",
            "  app.post(\"/guest-checkout/claim-context\",",
            0xf968_c60f_2d3a_f656,
        ),
        (
            GUESTS,
            "async function requireGuestCheckoutContext(",
            "\n}\n",
            0x14de_caf0_2e49_17d5,
        ),
        (
            GUESTS,
            "function readBoundGuestContact(",
            "\n}\n",
            0x00fb_68c0_43a4_8661,
        ),
        (
            GUESTS,
            "function requireGuestCheckoutActor(",
            "\n}\n",
            0xada1_cc2b_2407_d9ae,
        ),
        (
            GUESTS,
            "function readGuestCheckoutToken(",
            "\n}\n",
            0x3c7e_af9c_f360_b52b,
        ),
        (
            GUESTS,
            "function enforceGuestCheckoutContactReadIpLimit(",
            "\nasync function requireGuestCheckoutContext(",
            0x3793_71cb_dde5_5441,
        ),
        (
            STORE,
            "export async function getGuestCheckoutTokenByHash(",
            "export async function revokeGuestCheckoutTokensForAccount(",
            0x6d91_49d1_44cd_4ecb,
        ),
        (
            PASSKEYS,
            "  app.post(\"/passkeys/challenge\",",
            "\n  });\n",
            0xc3be_ed18_3155_347b,
        ),
        (
            PASSKEYS,
            "  app.post(\"/passkeys/sign-in\",",
            "\n  });\n",
            0x875b_289d_0be7_7e9e,
        ),
        (
            PASSKEYS,
            "export function passkeyMatchesChallengeUser(",
            "\n}\n",
            0x9ffa_81d5_ae46_8caa,
        ),
        (
            PASSKEYS,
            "const passkeyRefused = (",
            ");\n",
            0xa489_b403_89ff_cbc2,
        ),
        (
            STORE,
            "export async function insertChallenge(",
            "\n}\n",
            0xc663_7d65_c786_861a,
        ),
        (
            STORE,
            "export async function consumeChallenge(",
            "\n}\n",
            0x6a5a_058c_907a_7306,
        ),
        (
            STORE,
            "export async function getPasskeyCredentialByExternalId(",
            "\n}\n",
            0xa2c5_c535_22bb_c589,
        ),
        (
            STORE,
            "export async function updatePasskeySignCount(",
            "\n}\n",
            0x5d3e_6dee_892e_aec4,
        ),
        (
            WEBAUTHN,
            "import {\n  verifyAuthenticationResponse,",
            "export async function verifyPasskeyRegistration(",
            0xfb81_90a8_f7f7_a07f,
        ),
        (
            WEBAUTHN,
            "export async function verifyPasskeyAuthentication(",
            "",
            0xb7e6_ff81_a929_c6ef,
        ),
        (
            REQUESTS,
            "function firstForwardedValue(",
            "\n}\n",
            0x413f_0458_7dc3_d2a0,
        ),
        (
            REQUESTS,
            "function isLocalHost(",
            "\n}\n",
            0x2371_a646_6c4e_8166,
        ),
        (
            REQUESTS,
            "export function trustForwardedHeaders(",
            "\n}\n",
            0x741f_ba9b_a638_2da4,
        ),
        (
            REQUESTS,
            "function shouldTrustForwardedHeaders(",
            "\n}\n",
            0xe465_d2ff_bff1_f405,
        ),
        (
            REQUESTS,
            "export function resolvePublicRequestOrigin(",
            "\n}\n",
            0xcf4e_f1c5_b53f_e89b,
        ),
        (
            FLOW,
            "export const AUTH_CHALLENGE_TTL_MS = ",
            "\n",
            0xbe71_1c33_37df_3bfc,
        ),
        (
            CONFIG,
            "    challengeTtlMs: getBoundedDurationEnv(",
            "\n    }),\n",
            0x55e8_41ee_369d_d35a,
        ),
        (SECRETS, "import { createHash", "", 0xe0fa_2e0c_439a_9990),
        (
            PAGES,
            "import { resolveRolePermissions",
            "",
            0xb9a8_1232_97e6_4d30,
        ),
        (
            OLD_PAGES,
            "import { resolveRolePermissions",
            "",
            0x574f_cd90_02e7_580e,
        ),
        (
            PATHS,
            "const PATH_VALIDATION_ORIGIN = ",
            "",
            0x22d3_17dd_cb78_c98a,
        ),
    ];
    let moved: Vec<String> = pins
        .iter()
        .filter_map(|&(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{pin:#x} {from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}

const BASE: &str = "/api/auth";

/// Between services, or a step of a sign-in that writes, sets a cookie or takes a secret.
const LEFT: [&str; 5] = [
    "/api/auth/admin/pilot/social/google/start",
    "/api/auth/admin/social/google/start",
    "/api/auth/registration-consent",
    "/api/auth/social/{provider}/callback",
    "/api/auth/social/{provider}/start",
];

/// A write that has not been moved.
const LEFT_WRITES: [&str; 21] = [
    "/api/auth/guest-checkout/claim-context",
    "/api/auth/guest-checkout/claim-link/request",
    "/api/auth/guest-checkout/claim-with-continuation",
    "/api/auth/guest-checkout/claim-with-magic-link",
    "/api/auth/guest-checkout/claim-with-passkey",
    "/api/auth/guest-checkout/contact",
    "/api/auth/guest-checkout/start",
    "/api/auth/invitations/accept",
    "/api/auth/invitations/acceptance-link/request",
    "/api/auth/invitations/acceptance-status",
    "/api/auth/invitations/inspect",
    "/api/auth/magic-link/consume",
    "/api/auth/magic-link/request",
    "/api/auth/passkeys/register",
    "/api/auth/passkeys/{id}/remove",
    "/api/auth/password",
    "/api/auth/password/confirm",
    "/api/auth/phone-code/consume",
    "/api/auth/phone-code/request",
    "/api/auth/register",
    "/api/auth/staging-persona-sign-in",
];

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 12] = [
    ("registerRegistrationConsentRoutes", CONSENT),
    ("registerRegistrationRoutes", REGISTRATION),
    ("registerSocialLoginRoutes", SOCIAL),
    ("registerStagingPersonaSignInRoutes", PERSONA_ROUTES),
    ("registerPasswordRoutes", PASSWORDS),
    ("registerMagicLinkRoutes", LINKS),
    ("registerPhoneCodeRoutes", PHONES),
    ("registerGuestCheckoutRoutes", GUESTS),
    ("registerAccountSelectionRoutes", SELECTION),
    ("registerPasskeyRoutes", PASSKEYS),
    ("registerInvitationRoutes", INVITATIONS),
    ("registerSessionApiRoutes", SESSION_API),
];

/// The paths some code registers for a method, with its parameters as a rule writes them.
fn registered(verb: &str, under: &str, code: &str) -> Vec<String> {
    // Another way to register a route would go unseen.
    for unseen in [
        "app.on(",
        "app.all(",
        "app.put(",
        "app.patch(",
        "app.delete(",
        ".basePath(",
        "app\n",
    ] {
        assert!(!code.contains(unseen), "{under} {unseen}");
    }
    let call = format!("app.{verb}(");
    let registered = code.split(&call).skip(1);
    registered
        .map(|rest| {
            let rest = rest.trim_start();
            assert!(rest.starts_with('"'), "{under} has a path of no text");
            let path = format!("{under}{}", rest.split('"').nth(1).unwrap());
            let segments = path.trim_end_matches('/').split('/');
            let segments = segments.map(|segment| match segment.strip_prefix(':') {
                Some(name) => format!("{{{name}}}"),
                None => segment.to_owned(),
            });
            segments.collect::<Vec<_>>().join("/")
        })
        .collect()
}

/// What the TypeScript has a route for, by a method.
fn offered(verb: &str) -> Vec<String> {
    let api = part(API, "export function buildAuthApi(", "\n}\n");
    let mut offered = registered(verb, BASE, &api);
    // It turns one failure into an answer, which no read has.
    assert_eq!(api.matches("app.").count(), 1);
    assert!(api.contains("app.onError("));
    for source in [SESSION_ROUTES, SESSION_API, PASSKEY_LIST] {
        assert!(!source.contains("SignInEndedError"));
    }
    let called = api.lines().map(str::trim);
    let called = called.filter_map(|line| line.split_once("(app"));
    let called: Vec<&str> = called.map(|(function, _)| function).collect();
    assert_eq!(called, PARTS.map(|(name, _)| name));
    let persona = part(
        PERSONA_ROUTES,
        "export const STAGING_PERSONA_SIGN_IN_PATH = ",
        " as const;",
    );
    let persona = persona.split(" = ").nth(1).unwrap().to_owned();
    for (function, source) in PARTS {
        let code = part(source, &format!("export function {function}("), "\n}\n");
        let code = code.replace("STAGING_PERSONA_SIGN_IN_PATH", &persona);
        offered.extend(registered(verb, BASE, &code));
        let mounted: Vec<&str> = code
            .lines()
            .filter(|it| it.contains("app.route("))
            .collect();
        if function == "registerSessionApiRoutes" {
            let mount = "  app.route(\"/sessions\", sessionRoutes(services.sessions));";
            assert_eq!(mounted, [mount]);
        } else {
            assert_eq!(mounted, [""; 0], "{function}");
        }
    }
    let code = part(SESSION_ROUTES, "export function sessionRoutes(", "\n}\n");
    assert!(!code.contains("app.route("));
    offered.extend(registered(verb, &format!("{BASE}/sessions"), &code));
    offered.sort_unstable();
    offered
}

fn rules(method: Method) -> impl Iterator<Item = &'static chase_sets_api_mounts::Rule> {
    let rules = CONTEXT.mount.rules.iter();
    rules.filter(move |rule| rule.method == method)
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_or_left_on_purpose() {
    for (method, verb, left) in [
        (Method::GET, "get", &LEFT[..]),
        (Method::POST, "post", &LEFT_WRITES[..]),
    ] {
        for path in left {
            let mut rules = rules(method.clone());
            assert!(!rules.any(|rule| takes(rule.path, path)), "{path}");
        }
        let here = rules(method).map(|rule| rule.path);
        let mut here: Vec<&str> = here.chain(left.iter().copied()).collect();
        here.sort_unstable();
        assert_eq!(here, offered(verb));
    }
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

/// The crate's own code by the name of each file, without this one.
fn crate_text() -> Vec<(String, String)> {
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
    let files = std::fs::read_dir(folder).unwrap();
    let files = files.map(|file| file.unwrap().path());
    let code: Vec<(String, String)> = files
        .filter(|path| !path.ends_with("incumbent_tests.rs"))
        .map(|path| {
            let name = path.file_name().unwrap().to_str().unwrap().to_owned();
            (name, std::fs::read_to_string(path).unwrap())
        })
        .collect();
    let has = |(_, text): &(String, String)| text.contains("identity_sessions");
    assert!(code.iter().any(has));
    code
}

/// Auth keeps credentials, one-time tokens and signing secrets beside what is told here. A table
/// that joins these is one somebody has looked at.
#[test]
fn only_these_tables_are_read() {
    let crate_text = crate_text();
    let names = crate_text
        .iter()
        .flat_map(|(_, text)| text.split(|it: char| !it.is_ascii_alphanumeric() && it != '_'))
        .filter(|name| name.starts_with("identity_") || name.starts_with("auth_"));
    let names: BTreeSet<&str> = names.collect();
    let read = [
        "auth_first_contact_proofs",
        "auth_identity_accounts",
        "auth_identity_user_emails",
        "auth_identity_user_memberships",
        "auth_identity_users",
        // Two locks, and no tables.
        "auth_passkey_removal",
        "auth_password_change",
        "identity_account_selection_tokens",
        "identity_auth_challenges",
        "identity_guest_checkout_tokens",
        "identity_passkey_credentials",
        "identity_password_credentials",
        "identity_session_tokens",
        "identity_sessions",
    ];
    assert_eq!(names, BTreeSet::from(read));
    // What the two tables of credentials keep beside whose each is.
    let credentials = |table: &str| {
        let table = format!("CREATE TABLE IF NOT EXISTS {table} (\n");
        part(SCHEMA, &table, "\n);")
    };
    let added = |table: &str| {
        let changes = SCHEMA.split("ALTER TABLE ").skip(1);
        let changes = changes.filter(|it| it.split_whitespace().next() == Some(table));
        let changes = changes.map(|it| it.split(';').next().unwrap());
        let columns = changes.flat_map(|it| it.split("ADD COLUMN IF NOT EXISTS ").skip(1));
        let names = columns.map(|it| it.split_whitespace().next().unwrap());
        names.collect::<Vec<_>>()
    };
    let kept = [
        ("identity_password_credentials", vec!["secret_hash"]),
        (
            "identity_passkey_credentials",
            vec![
                "external_credential_id",
                "label",
                "public_key",
                "sign_count",
                "credential_device_type",
                "credential_backed_up",
            ],
        ),
    ];
    let told = [
        "credential_id",
        "user_id",
        "set_aside_at",
        "created_at",
        "updated_at",
    ];
    assert_eq!(added("identity_password_credentials"), ["set_aside_at"]);
    for (table, kept) in kept {
        let created = credentials(table);
        let created = created.lines().skip(1);
        let mut created: Vec<&str> = created
            .map(|line| line.split_whitespace().next().unwrap())
            .collect();
        for column in added(table) {
            if !created.contains(&column) {
                created.push(column);
            }
        }
        created.retain(|column| !told.contains(column));
        assert_eq!(created, kept, "{table}");
        for column in kept {
            let is_named = |text: &str| {
                let mut words = text.split(|it: char| !it.is_ascii_alphanumeric() && it != '_');
                words.any(|word| word == column)
            };
            let named = crate_text.iter().filter(|(_, text)| is_named(text));
            let named: BTreeSet<&str> = named.map(|(file, _)| file.as_str()).collect();
            // A password and a passkey are compared in one place each, and nothing else looks at what is
            // stored of them.
            let allowed = match column {
                "secret_hash" => &["passwords.rs"][..],
                "label" => &[],
                "public_key" | "sign_count" => &["passkey_sign_in.rs", "webauthn.rs"],
                _ => &["passkey_sign_in.rs"],
            };
            let allowed = BTreeSet::from_iter(allowed.iter().copied());
            assert_eq!(named, allowed, "{column}");
        }
    }
}

/// `webauthn.rs` follows this library, and knows the kinds of key the pages ask a browser to make. When either
/// changes, see that it still does.
#[test]
fn a_passkey_is_made_and_checked_as_this_crate_expects() {
    let library = "\"@simplewebauthn/server\": \"^13.3.2\"";
    assert_eq!(PACKAGE.matches(library).count(), 1);
    for page in [SIGN_UP, PILOT_SIGN_UP] {
        let kinds = page.split("alg: ").skip(1);
        let kinds: Vec<&str> = kinds.map(|it| it.split(' ').next().unwrap()).collect();
        assert_eq!(kinds, ["-7", "-257"]);
    }
}

/// Each by the name the TypeScript gives it, and on by the setting the host reads there.
#[test]
fn the_providers_are_those_the_host_knows() {
    let made = PROVIDERS.replace('\r', "");
    let made = made.split("createOAuthSocialLoginProvider({\n    providerName: \"");
    let made = made.skip(1);
    let made: Vec<&str> = made.map(|rest| rest.split('"').next().unwrap()).collect();
    assert_eq!(made, providers::KNOWN.map(|(name, _)| name));
    for (name, setting) in providers::KNOWN {
        let read = format!("  const {name}SocialLoginClientId = getOptionalEnv(\"{setting}\");");
        assert_eq!(CONFIG.matches(&read).count(), 1, "{name}");
    }
}

/// The columns told of a sign-in, by what a page calls each.
fn told() -> Vec<(&'static str, &'static str)> {
    let columns = sessions::COLUMNS.split(", ").map(|column| {
        let (from, name) = column
            .rsplit_once(" AS ")
            .unwrap_or_else(|| (column, column.split_once('.').unwrap().1));
        (from, name)
    });
    columns.collect()
}

/// These answers are personal. A column the table gains is told only once somebody has said so here.
#[test]
fn every_column_is_told_or_kept_back_on_purpose() {
    let table = "CREATE TABLE IF NOT EXISTS identity_sessions (\n";
    let table = part(SCHEMA, table, "\n);");
    let created = table.lines().skip(1);
    let mut created: Vec<&str> = created
        .map(|line| line.split_whitespace().next().unwrap())
        .collect();
    created.retain(|&column| column != "session_generation");
    let own = told().into_iter();
    let own = own.filter(|(from, _)| !from.starts_with("users.") && !from.starts_with("accounts."));
    let own: Vec<&str> = own.map(|(_, name)| name).collect();
    assert_eq!(own, created);

    let row = part(
        SESSION_QUERIES,
        "export type SessionRow = Readonly<{\n",
        "\n}>;",
    );
    let fields = row.lines().filter_map(|line| line.split_once(": "));
    let fields = fields.filter(|(name, _)| !name.contains('*'));
    let fields: Vec<String> = fields
        .map(|(name, _)| name.trim().trim_end_matches('?').to_owned())
        .collect();
    assert_eq!(
        told().iter().map(|(_, name)| *name).collect::<Vec<_>>(),
        fields
    );
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context. None of it is applied inside a
/// request, which this host could not do. Their order is the one `sortProjectionGroups` gives them,
/// in which an answer names those that are behind.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = list(&graph["runners"]).iter().collect();
    runners.sort_by_key(|runner| {
        let name = |key: &str| runner[key].as_str().unwrap();
        let order = runner["order"].as_i64().unwrap();
        (order, name("projectionName"))
    });
    let run: Vec<[&str; 4]> = runners
        .into_iter()
        .map(|runner| {
            assert_eq!(runner["inlineApply"], false);
            let names = [
                "targetContextName",
                "projectionName",
                "sourceContextName",
                "checkpointKey",
            ];
            names.map(|name| runner[name].as_str().unwrap())
        })
        .collect();
    let followed = CONTEXT.mount.projections.iter().flat_map(|it| {
        let subscriptions = it.subscriptions.iter();
        subscriptions.map(|of| [it.context, it.name, of.source, of.checkpoint])
    });
    assert_eq!(followed.collect::<Vec<_>>(), run);
}

/// A read waits for the projections that `context.json` names for its path by a table, and for all
/// of them where it names none.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let [mount] = list(&context["apiMounts"]) else {
        panic!("the context has another mount");
    };
    assert_eq!(mount["mountPath"], BASE);
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    for rule in rules(Method::GET) {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let mut routes = list(&mount["readFreshnessRoutes"]).iter();
        let route = routes.find(|route| takes(route["routePath"].as_str().unwrap(), path));
        let Some(route) = route else {
            assert_eq!(rule.waits, Waits::All, "{}", rule.path);
            continue;
        };
        let Waits::On(on) = rule.waits else {
            panic!("{}", rule.path);
        };
        let mut owners: Vec<&str> = vec![];
        for one in list(&route["dependencies"]) {
            assert!(one["targetContextName"].is_null(), "{}", rule.path);
            let owner = owner(&one["readModelTable"]);
            if !owners.contains(&owner) {
                owners.push(owner);
            }
        }
        assert_eq!(on, owners, "{}", rule.path);
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    for (key, told) in [
        (
            "support.apiSupport.support.authentication.required",
            SIGNED_OUT,
        ),
        (
            "support.apiSupport.sessionRoutes.authentication.required.2",
            SIGNED_OUT,
        ),
        (
            "features.sessions.api.route.refused.notActive",
            changes::NOT_ACTIVE,
        ),
        (
            "features.sessions.api.route.refused.accountRequired",
            changes::ACCOUNT_REQUIRED,
        ),
        (
            "features.sessions.api.route.refused.accountUnavailable",
            changes::ACCOUNT_UNAVAILABLE,
        ),
        (
            "features.sessions.api.route.refused.accountCurrent",
            changes::ACCOUNT_CURRENT,
        ),
        ("support.apiSupport.support.forbidden", FORBIDDEN),
        (
            "support.apiSupport.passkeyRoutes.remove.sessionRequired",
            passkeys::OWN_SESSION,
        ),
        (
            "support.apiSupport.passwordRoutes.change.sessionRequired",
            passwords::OWN_SESSION,
        ),
        ("features.sessions.api.route.forbidden", FORBIDDEN),
        (
            "support.apiSupport.passkeyRoutes.passkey.challenge.is.invalid.or.expired.2",
            passkey_sign_in::EXPIRED,
        ),
        (
            "support.apiSupport.passkeyRoutes.unknown.passkey.credential",
            passkey_sign_in::UNKNOWN,
        ),
        (
            "support.apiSupport.passkeyRoutes.passkey.does.not.match.the.requested",
            passkey_sign_in::REFUSED,
        ),
        (
            "support.apiSupport.passwordRoutes.invalid.email.or.password",
            passwords::WRONG,
        ),
        (
            "support.apiSupport.passwordRoutes.needsConfirmation",
            passwords::SET_ASIDE,
        ),
        (
            "support.apiSupport.socialLoginRoutes.user.unavailable",
            passwords::UNAVAILABLE,
        ),
        ("support.apiSupport.support.signInEnded", starting::OVER),
        (
            "support.apiSupport.accountSelectionRoutes.account.selection.is.invalid.or.has",
            choosing::OVER,
        ),
        (
            "support.apiSupport.accountSelectionRoutes.account.selection.is.invalid.or.has.2",
            choosing::OVER,
        ),
        (
            "support.apiSupport.accountSelectionRoutes.account.selection.could.not.be.completed",
            choosing::INCOMPLETE,
        ),
        (
            "support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required",
            guests::NOT_A_GUEST,
        ),
        (
            "features.accountSelection.readModel.role.member",
            choosing::ANY_ROLE,
        ),
        (
            "features.accountSelection.readModel.role.platformAdministrator",
            choosing::ROLES[0].1,
        ),
        (
            "features.sessions.api.route.session.not.found",
            sessions::NOT_FOUND,
        ),
    ] {
        let line = format!("\"auth.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    for (role, name) in &choosing::ROLES[1..] {
        let line = format!("\"identity.features.memberships.ui.role.{role}\": \"{name}\",");
        assert_eq!(NAMES.matches(&line).count(), 1, "{role}");
    }
    assert_eq!(LIMITS.matches(attempts::TOO_MANY).count(), 1);
    let guard = format!("createPermissionGuard(\"{}\")", routes::NEEDED);
    assert_eq!(SESSION_API.matches(&guard).count(), 1);
}

/// The host lets nobody without a session or a grant to a path of Auth that `anonymousRoutes` does
/// not name.
#[test]
fn nobody_reads_what_is_personal_without_being_known() {
    let context = json(CONTEXT_JSON);
    let open: Vec<(&str, bool)> = list(&context["anonymousRoutes"])
        .iter()
        .map(|it| (it["routePath"].as_str().unwrap(), it["match"] == "prefix"))
        .collect();
    for rule in CONTEXT.mount.rules {
        let is_open = open.iter().any(|(path, is_prefix)| {
            *path == rule.path || (*is_prefix && rule.path.starts_with(path))
        });
        // Whoever shows who they are may be somebody already, and is then named by what is stored.
        let access = match (is_open, rule.method == Method::POST) {
            (true, false) => Access::Open,
            (true, true) => Access::Optional,
            (false, _) => Access::SignedIn,
        };
        assert_eq!(rule.access, access, "{}", rule.path);
        // Who is signed in tells nobody of another, and nothing to somebody unknown.
        let is_public = [
            routes::PROVIDERS,
            routes::CURRENT,
            routes::CURRENT_STAFF,
            routes::PASSWORD_SIGN_IN,
            routes::CHOICES,
            routes::CHOOSE,
            routes::CHALLENGE,
            routes::PASSKEY_SIGN_IN,
        ];
        assert_eq!(is_open, is_public.contains(&rule.path), "{}", rule.path);
    }
}

/// Each limit under the name and the numbers it has there, with every setting that changes it.
#[test]
fn tries_are_counted_as_the_typescript_counts_them() {
    let pair = part(
        PASSWORDS,
        "const passwordSignInFailureRateLimits = ",
        "\n});\n",
    );
    let rule = "rule: { max: 5, windowMs: 5 * 60 * 1000 }";
    assert_eq!(pair.matches(rule).count(), 2);
    let limit = routes::WRONG_PASSWORDS;
    assert_eq!(
        (limit.max, limit.window_ms, limit.disabled),
        (5, 300_000, false)
    );
    for (surface, limit, max) in [
        (guests::OF_ONE, guests::READS_OF_ONE, 60),
        (guests::BY_PLACE, guests::READS_BY_PLACE, 300),
    ] {
        let made = part(GUESTS, &format!("  \"{}\",\n", surface.name), ");\n");
        let rule = format!("\n  {{ max: {max}, windowMs: 60 * 60 * 1000 }},\n");
        assert!(
            made.ends_with(&rule) || made.contains(rule.trim()),
            "{}",
            surface.name
        );
        assert_eq!(
            (limit.max, limit.window_ms, limit.disabled),
            (max, 3_600_000, false)
        );
    }
    let is_set = |name: &str| routes::SETTINGS.iter().any(|setting| setting.name == name);
    assert!(is_set("CHASE_SETS_RATE_LIMITS_DISABLED"));
    for (surface, source) in [
        (routes::BY_WHOM, &pair[..]),
        (routes::BY_PLACE, &pair[..]),
        (guests::OF_ONE, GUESTS),
        (guests::BY_PLACE, GUESTS),
    ] {
        let named = source.matches(&format!("\"{}\"", surface.name)).count();
        // Once where it is made, and once where it refuses.
        assert_eq!(
            named,
            if source == GUESTS { 2 } else { 1 },
            "{}",
            surface.name
        );
        let key = surface.name.to_uppercase().replace(['.', '-'], "_");
        assert_eq!(surface.key, key);
        for of in ["MAX", "WINDOW_MS", "DISABLED"] {
            let name = format!("CHASE_SETS_RATE_LIMIT_{key}_{of}");
            assert!(is_set(&name), "{name}");
        }
    }
}
