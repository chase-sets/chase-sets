//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, FORBIDDEN, SIGNED_OUT, accepting, admission, agents, attempts, changes, choosing,
    claiming, companies, guests, invitations, links, passkey_making, passkey_removal,
    passkey_sign_in, passkeys, password_change, passwords, persona, phone_codes, providers,
    reached, registering, requests, routes, sessions, social, starting, strength,
};
use chase_sets_api_mounts::{Access, Waits};
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../api.ts");
const SESSION_ROUTES: &str = include_str!("../../../../features/sessions/api/route.ts");
const SESSION_AGENTS: &str = include_str!("../../../../features/sessions/api/mcp.ts");
const INVITING: &str = include_str!("../../../../../identity/features/invitations/api/mcp.ts");
const ASKING_FOR_LINK: &str = include_str!(
    "../../../../../identity/features/invitations/integrations/request-invitation-acceptance-link.ts"
);
const SESSION_DOMAIN: &str = include_str!("../../../../features/sessions/domain/domain.ts");
const SESSION_EPOCHS: &str = include_str!("../../../../features/sessions/api/owner-epochs.ts");
const SESSION_RUNTIME: &str = include_str!("../../../../features/sessions/api/runtime.ts");
const SERVICES: &str = include_str!("../../services.ts");
const MARKETPLACE: &str =
    include_str!("../../../../../marketplace/features/listings/api/listing-consumer.ts");
const SESSION_QUERIES: &str = include_str!("../../../../features/sessions/read-model/queries.ts");
const PASSKEY_LIST: &str = include_str!("../../../../features/sign-in/api/passkey-removal.ts");
const SWITCHED_OFF: &str = include_str!("../../../../features/sign-in/api/switched-off-methods.ts");
const FIRST_PROOF: &str = include_str!("../../../../features/sign-in/api/first-proof.ts");
const END_GRANTS: &str =
    include_str!("../../../../../identity/features/agent-grants/api/end-user-grants.ts");
const REVOCATIONS: &str =
    include_str!("../../../../../identity/features/agent-grants/api/revocation.ts");
const RELEASE: &str =
    include_str!("../../../../../identity/features/agent-grants/api/revocation-release.ts");
const AUTHORIZATIONS: &str =
    include_str!("../../../../../identity/support/ucp-support/linked-platform-authorizations.ts");
const SAFEGUARD: &str =
    include_str!("../../../../../identity/features/accounts/domain/display-name-safeguard.ts");
const STORE: &str = include_str!("../../../auth-support/store.ts");
const AUTHORITY: &str = include_str!("../../../../features/sessions/api/session-authority.ts");
const USERS: &str = include_str!("../../../auth-support/identity-projection.ts");
const PROVIDERS: &str = include_str!("../../../social-login-support/providers.ts");
const PAGES: &str = include_str!("../../../social-login-support/admin-destination.ts");
const OLD_PAGES: &str = include_str!("../../../social-login-support/legacy-admin-destination.ts");
const PATHS: &str = include_str!("../../../auth-support/same-site-path.ts");
const SECRETS: &str = include_str!("../../../auth-support/adapters.ts");
const WEBAUTHN: &str = include_str!("../../../auth-support/webauthn.ts");
const REQUESTS: &str = include_str!("../../../../../../infrastructure/platform-runtime/http.ts");
const INTERNAL: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/internal-auth.ts");
const PACKAGE: &str = include_str!("../../../../package.json");
const SIGN_UP: &str = include_str!("../../../ui-support/passkey-browser.ts");
const AVAILABILITY: &str = include_str!("../../user-availability.ts");
const OTHER_SIGN_INS: &str = include_str!("../../../../features/sign-in/api/other-sign-ins.ts");
const PAIRS: &str = include_str!("../../../../features/sign-in/api/rate-limits.ts");
const COUNTS: &str = include_str!("../../../../features/sign-in/read-model/attempt-counts.ts");
const CHOICES: &str = include_str!("../../../../features/account-selection/read-model/queries.ts");
const FLOW: &str = include_str!("../../../../features/sessions/domain/auth-flow.ts");
const LIMITS: &str = include_str!("../../../../../../contracts/http/rate-limit.ts");
const ACTOR: &str = include_str!("../../../../../../contracts/auth-context/index.ts");
const HOST: &str = include_str!("../../../../../../deployables/platform-api/src/main.ts");
const CONFIG: &str = include_str!("../../../../../../deployables/platform-api/src/config.ts");
const SETTINGS: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/config-schema.ts");
const CONSENTS: &str =
    include_str!("../../../../../identity/support/runtime-support/registration-consent-signing.ts");
const PERSONA_ROUTES: &str =
    include_str!("../../../../features/sign-in/api/staging-persona-sign-in.ts");
const SEEDED: &str = include_str!("../../../../../../contracts/catalog-seed/ids.ts");
const ORIGINS: &str = include_str!(
    "../../../../../../infrastructure/platform-runtime/link-intent-origins.generated.ts"
);
const SELECTION: &str = include_str!("../../../api-support/account-selection-routes.ts");
const GUESTS: &str = include_str!("../../../api-support/guest-checkout-routes.ts");
const INVITATIONS: &str = include_str!("../../../api-support/invitation-routes.ts");
const JOURNEY: &str = include_str!("../../../../features/invitation-acceptance/api/journey.ts");
const ATTEMPT: &str = include_str!("../../../../features/invitation-acceptance/domain/attempt.ts");
const ATTEMPT_STORE: &str =
    include_str!("../../../../features/invitation-acceptance/api/attempt-store.ts");
const ATTEMPT_REQUEST: &str =
    include_str!("../../../../features/invitation-acceptance/api/attempt-request.ts");
const ROLLOUT: &str = include_str!("../../../../features/invitation-acceptance/api/rollout.ts");
const INVITED: &str = include_str!(
    "../../../../features/invitation-acceptance/integrations/notifications/notification-intents.ts"
);
const CAUGHT_UP: &str = include_str!("../../identity-projection-freshness.ts");
const INVITED_CAUGHT_UP: &str = include_str!("../../invitation-projection-freshness.ts");
const LINKS: &str = include_str!("../../../api-support/magic-link-routes.ts");
const PASSKEYS: &str = include_str!("../../../api-support/passkey-routes.ts");
const CHANGE: &str = include_str!("../../../../features/sign-in/api/password-change.ts");
const STRENGTH: &str = include_str!("../../../../features/sign-in/domain/password-strength.ts");
const COMMON: &str = include_str!("../../../../features/sign-in/domain/common-passwords.ts");
const NOTICE: &str = include_str!("../../../../features/sign-in/api/sign-in-method-notice.ts");
const NOTICE_TEXT: &str =
    include_str!("../../../../features/sign-in/integrations/notifications/notification-intents.ts");
const IDENTITY: &str = include_str!("../../../../../identity/server.ts");
const PASSWORDS: &str = include_str!("../../../api-support/password-routes.ts");
const PHONES: &str = include_str!("../../../api-support/phone-code-routes.ts");
const REGISTRATION: &str = include_str!("../../../api-support/register-routes.ts");
const CONSENT: &str = include_str!("../../../api-support/registration-consent-routes.ts");
const SESSION_API: &str = include_str!("../../../api-support/session-routes.ts");
const SOCIAL: &str = include_str!("../../../api-support/social-login-routes.ts");
const SOCIAL_CAUGHT_UP: &str = include_str!("../../social-sign-in-projection-freshness.ts");
const REDIRECTS: &str = include_str!("../../../auth-support/http.ts");
const COOKIE_NAMES: &str = include_str!("../../../request-support/cookies.ts");
const COOKIES: &str = include_str!("../../../../../../contracts/http/cookies.ts");
const GATES: &str = include_str!("../../../api-support/registration-gates.ts");
const NO_PHONE: &str = include_str!("../../../api-support/phone-code-errors.ts");
const INTENTS: &str = include_str!(
    "../../../../features/sessions/integrations/notifications/notification-intents.ts"
);
const WAITLIST: &str =
    include_str!("../../../../../public-presence/features/waitlist/read-model/queries.ts");
const OUTBOX: &str = include_str!("../../../../../../infrastructure/notification-outbox/index.ts");
const DELIVERIES: &str = include_str!("../../../../../../contracts/outbound-messaging/index.ts");
const SUPPORT: &str = include_str!("../../../api-support/support.ts");
const MIDDLEWARE: &str =
    include_str!("../../../../../../deployables/platform-api/src/middleware/auth-context.ts");
const APP: &str = include_str!("../../../../../../deployables/platform-api/src/app.ts");
const SCHEMA: &str = include_str!("../../schema.ts");
const ADMINISTRATOR: &str = include_str!("../../production-bootstrap.ts");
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
            REGISTRATION,
            "  app.post(\"/register\",",
            "\n  });\n",
            0x8b33_7e81_7932_4cde,
        ),
        (
            CONSENT,
            "export function registerRegistrationConsentRoutes(",
            "\n}\n",
            0xf368_4199_a85d_53be,
        ),
        (
            USERS,
            "export async function upsertRegisteredAuthIdentityUserMirror(",
            "\n}\n",
            0x4ec6_509f_8b47_d3dc,
        ),
        (
            USERS,
            "async function syncUserEmailLookups(",
            "\n}\n",
            0xe98f_2ada_6a2a_5104,
        ),
        (
            USERS,
            "function buildContactMethodLookupRows(",
            "\n}\n",
            0xfd19_3d53_16cf_bdee,
        ),
        (
            USERS,
            "export async function upsertActiveAuthIdentityMembershipMirror(",
            "\n}\n",
            0x03d5_4316_230c_8ac9,
        ),
        (
            USERS,
            "async function upsertMembershipMirror(",
            "\n}\n",
            0x3e50_46c7_e7da_adbd,
        ),
        (
            ADMINISTRATOR,
            "export async function bootstrapPlatformAdminPassword(",
            "",
            0xed96_af65_d7e6_a947,
        ),
        (
            STORE,
            "export async function upsertPasswordCredential(",
            "\n}\n",
            0x638d_cebc_5ae6_b9aa,
        ),
        (
            APP,
            "  if (runtimeProfile === \"landing\" && !options.adminRegistrationEnabled) {",
            "\n  }\n",
            0xebfd_3e74_e0c5_4cb2,
        ),
        (
            CONFIG,
            "function loadStagingPersonaMagicLinkVerifierSha256(",
            "\n}\n",
            0x017f_336e_b2e4_b3f6,
        ),
        (
            PERSONA_ROUTES,
            "export const STAGING_PERSONA_SIGN_IN_PATH = ",
            "",
            0x0db5_e776_8d3b_279f,
        ),
        (
            CONFIG,
            "function loadRuntimeProfile(",
            "\n}\n",
            0x0e79_541e_48a2_b463,
        ),
        (
            CONFIG,
            "    adminRegistrationEnabled: ",
            ",\n",
            0x83f3_8d58_f20a_412e,
        ),
        (
            SETTINGS,
            "export function getBooleanEnv(",
            "\n}\n",
            0x84c3_aa4f_5627_60cf,
        ),
        (
            SETTINGS,
            "export function getOptionalEnv(",
            "\n}\n",
            0x376d_e67e_2941_e939,
        ),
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
            0xd978_e433_ffcf_7ec3,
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
            0xdebd_2800_986d_b787,
        ),
        (
            SESSION_ROUTES,
            "  app.post(\"/:id/revoke\", async (c) => {",
            "\n  });\n",
            0x4d6f_7ce7_b441_a43e,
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
            0xae55_c42b_93bb_1967,
        ),
        (
            SERVICES,
            "export async function revokeSession(",
            "\n}\n",
            0x6104_790f_7b52_631b,
        ),
        (
            SESSION_AGENTS,
            "type SessionRecord =",
            "\n    resourceHandlers: {},",
            0x68da_6a15_a2c5_d45a,
        ),
        (
            INVITING,
            "  const createAndSendInvitation:",
            "\n  const loadInvitation =",
            0xfc90_d989_850a_f369,
        ),
        (
            INVITING,
            "  const resendAndSendInvitation:",
            "\n  const getInvitation:",
            0xd72e_a39a_027f_edef,
        ),
        (
            ASKING_FOR_LINK,
            "export async function requestInvitationAcceptanceLink(",
            "",
            0x12d5_9c0d_7a27_ab73,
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
            SESSION_RUNTIME,
            "    isActiveMember: async (userId, accountId) =>",
            "\n    getSessionState:",
            0x89b4_1590_a0e6_6820,
        ),
        (
            SESSION_EPOCHS,
            "export const sessionAuthorityEventClassification",
            "\n  /**\n   * Enrollment for a writer",
            0xd973_43e8_533e_3e53,
        ),
        (
            SESSION_EPOCHS,
            "/** All production and seed Session appends,",
            "",
            0x1b3b_a2a2_ed3b_df5d,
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
            0x9e0f_4b50_8953_1c1c,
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
            0x1c3e_143c_0b01_c434,
        ),
        (
            SWITCHED_OFF,
            "export async function readSwitchedOffMethods(",
            "\n}\n",
            0x9330_70df_fa86_6e15,
        ),
        (
            SWITCHED_OFF,
            "const identityMethodOf =",
            "",
            0x4c57_4d0f_d205_f6eb,
        ),
        (
            PASSKEY_LIST,
            "async function listLinkedLogins(",
            "\n}\n",
            0x2f69_63f7_a255_abad,
        ),
        (
            PASSKEYS,
            "  app.post(\"/passkeys/:id/remove\", async (c) => {",
            "\n  });\n",
            0xcb27_3dd1_52e5_fe48,
        ),
        (
            PASSKEY_LIST,
            "export async function removePasskey(",
            "\n}\n",
            0x3ddb_ccc2_3922_6a82,
        ),
        (
            PASSKEY_LIST,
            "async function settleMethod(",
            "\n}\n",
            0xda49_a87e_df93_492f,
        ),
        (
            PASSKEY_LIST,
            "async function ownsLinkedLogin(",
            "\n}\n",
            0x5d03_36ec_52bb_46d5,
        ),
        (
            STORE,
            "export async function removePasskeyCredential(",
            "\n}\n",
            0x7c0c_71b6_8e0b_5bc3,
        ),
        (
            FIRST_PROOF,
            "async function readFirstProof(",
            "\n}\n",
            0xe617_45f2_54f8_2682,
        ),
        (
            FIRST_PROOF,
            "export async function applyFirstProof(",
            "\n}\n",
            0x7715_2baf_6c61_90b9,
        ),
        (
            FIRST_PROOF,
            "async function isUnconfirmed(",
            "\n}\n",
            0x3e34_2ac6_b3ec_55de,
        ),
        (
            FIRST_PROOF,
            "function isUnfinished(",
            "\n}\n",
            0x6863_9797_5c88_16af,
        ),
        (
            FIRST_PROOF,
            "function recordFirstProof(",
            "\n}\n",
            0xc0ab_99d8_ec8a_e23a,
        ),
        (
            FIRST_PROOF,
            "export function withFirstProof<",
            "\n}\n",
            0x6050_41ed_c8bc_0b36,
        ),
        (
            END_GRANTS,
            "export async function endAgentGrantsOfUser(",
            "",
            0x712a_471a_b4a4_a331,
        ),
        (
            REVOCATIONS,
            "export function parseRevocationHistory(",
            "export type AgentGrantRevocationStatus",
            0x99a7_6377_f5ea_0a70,
        ),
        (RELEASE, "const streamId = ", "", 0xbc9b_8540_9ee4_005f),
        (
            AUTHORIZATIONS,
            "    listActiveForUser: async (",
            "\n    },\n",
            0xf57e_e17a_9a44_3bc3,
        ),
        (
            AUTHORIZATIONS,
            "    revokeAuthorization: (params) =>",
            "\n      }),\n",
            0x6354_be69_ee5f_48fb,
        ),
        (
            PHONES,
            "  app.post(\"/phone-code/consume\",",
            "\n  });\n",
            0x178d_b54f_310f_6c4a,
        ),
        (
            PHONES,
            "function normalizePhoneCode(",
            "\n}\n",
            0x502b_7950_710f_9a96,
        ),
        (
            LINKS,
            "  app.post(\"/magic-link/consume\",",
            "\n  });\n",
            0x6039_acfe_b16c_d77e,
        ),
        (
            STORE,
            "export async function consumeMagicLinkToken(",
            "\n}\n",
            0x0ecc_610e_e3b9_9f73,
        ),
        (
            STORE,
            "export async function hasPendingMagicLinkRegistration(",
            "\n}\n",
            0xab8c_bf62_af7e_82f1,
        ),
        (
            SERVICES,
            "export function findEmailContactMethod(",
            "\n}\n",
            0x7c16_aa75_e6f7_cd66,
        ),
        (
            SERVICES,
            "export function isEmailVerified(",
            "\n}\n",
            0x2da7_a3d6_63db_94bd,
        ),
        (
            STORE,
            "export async function verifyPhoneCodeToken(",
            "\n}\n",
            0xc28c_e39e_c1c4_004b,
        ),
        (
            USERS,
            "export async function insertCreatedAuthIdentityAccountMirror(",
            "\n}\n",
            0xed36_047f_b2a0_5fbd,
        ),
        (
            SUPPORT,
            "export function readIdentityDisplayNameRejection(",
            "\n}\n",
            0x496b_9af3_7ce5_5bf5,
        ),
        (
            SUPPORT,
            "export async function resolveUnaffirmedRegistrationConsent(",
            "\n}\n",
            0x7a8c_f370_6903_5647,
        ),
        (
            SUPPORT,
            "export function readRegistrationConsentRejection(",
            "\n}\n",
            0xbc42_4b41_e764_cef3,
        ),
        (
            SUPPORT,
            "export function jsonWithMutationReceipts(",
            "\n}\n",
            0x7ff2_efbf_18b5_9cfa,
        ),
        (
            SUPPORT,
            "export function readIdentityMutationConflict(",
            "\n}\n",
            0xfdd5_4a08_211e_db14,
        ),
        (
            SUPPORT,
            "export function createOwnedUserDisplayName(",
            "\n}\n",
            0x9a2d_e1c7_b965_773e,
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
            "const SOCIAL_LOGIN_SIGN_IN_FALLBACK_PATH = ",
            "",
            0x913e_26da_b134_bef4,
        ),
        (
            PROVIDERS,
            "function requireText(",
            "",
            0x968f_8131_d915_488d,
        ),
        (
            CONFIG,
            "  const adminGoogleWorkspaceSsoDomains = ",
            ";\n",
            0xbcf0_d086_480e_1593,
        ),
        (
            CONFIG,
            "  if (adminGoogleWorkspaceSsoDomains.length > 0 && ",
            "\n  }\n",
            0xc260_dc01_abd0_78ce,
        ),
        (
            CONFIG,
            "    socialLoginStateTtlMs: getBoundedDurationEnv(",
            "\n    }),\n",
            0xbb1e_5068_5bed_310d,
        ),
        (
            SETTINGS,
            "export function getOptionalCsvEnv(",
            "\n}\n",
            0xcf34_b54e_97ae_90d6,
        ),
        (
            STORE,
            "export async function insertSocialLoginState(",
            "\n}\n",
            0xc1e0_9eea_1d9b_57e8,
        ),
        (
            STORE,
            "export async function consumeSocialLoginState(",
            "\n}\n",
            0x8a2b_168b_7f1b_dd76,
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
            SOCIAL_CAUGHT_UP,
            "export const SOCIAL_SIGN_IN_PROJECTIONS = ",
            "",
            0xc670_511b_4b5e_f798,
        ),
        (
            STORE,
            "export async function restoreMagicLinkToken(",
            "\n}\n",
            0x5082_b372_3529_fd23,
        ),
        (
            STORE,
            "export async function restorePhoneCodeToken(",
            "\n}\n",
            0xa0f2_cec1_3402_255d,
        ),
        (
            SUPPORT,
            "export async function registrationConsentFrom(",
            "\n}\n",
            0xd663_1d6e_15b1_e250,
        ),
        (
            REDIRECTS,
            "export function readRegistrationConsentCookie(",
            "\n}\n",
            0x82f8_34aa_1a28_f8a2,
        ),
        (
            REDIRECTS,
            "export function clearRegistrationConsentCookie(",
            "\n}\n",
            0xe6a1_583a_5343_9015,
        ),
        (
            REDIRECTS,
            "export function createRedirectResponse(",
            "\n}\n",
            0x6544_7f02_971c_1f3e,
        ),
        (
            REDIRECTS,
            "function maxAgeSecondsFromExpiry(",
            "\n}\n",
            0xdc7d_0bb3_b335_6d2f,
        ),
        (
            COOKIES,
            "export function serializeCookie(",
            "\n}\n",
            0x60d3_cc44_1d2b_6c56,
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
            0x2a4b_b7aa_19d8_84f0,
        ),
        (
            SELECTION,
            "export function registerAccountSelectionRoutes(",
            "",
            0xdda7_0334_d7f7_7dc3,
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
            0x7ec7_cda4_e712_cb2d,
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
            0xb3d9_9ee7_38df_a8ee,
        ),
        (
            PAIRS,
            "export function createAuthRateLimit(",
            "\n}\n",
            0x4908_83fa_9b10_21ae,
        ),
        (
            PASSKEYS,
            "const CHALLENGE_PURPOSES",
            ");\n",
            0x36b9_2bee_1506_3740,
        ),
        (
            WEBAUTHN,
            "function isFromAnotherSitesFrame(",
            "\n}\n",
            0xd3ac_f3fc_411d_d05d,
        ),
        (
            PAIRS,
            "function configured(",
            "\n}\n",
            0x14fd_3ab5_c6ad_a87d,
        ),
        (PAIRS, "function counted(", "\n}\n", 0xeff4_dba4_3348_a3a6),
        (
            PAIRS,
            "async function check(",
            "\n}\n",
            0x4dae_cfb6_f83d_a5d4,
        ),
        (
            PAIRS,
            "async function uncount(",
            "\n}\n",
            0x060a_e518_f0a8_8e43,
        ),
        (
            COUNTS,
            "export function attemptCountKey(",
            "\n}\n",
            0x2a3d_42a1_9f79_41f3,
        ),
        (
            COUNTS,
            "export async function countAttempts(",
            "\n}\n",
            0x24fd_449d_5833_05ba,
        ),
        (
            COUNTS,
            "export async function uncountAttempts(",
            "\n}\n",
            0xa933_5919_6179_8527,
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
            0x08e2_06d5_8101_1927,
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
            0x71a6_a2bf_d787_dc40,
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
            "export function registerGuestCheckoutRoutes(",
            "\n}\n",
            0x6789_3d8b_4724_7dd3,
        ),
        (
            GUESTS,
            "function normalizeDisplayName(",
            "\n}\n",
            0x7282_679b_94c3_7073,
        ),
        (
            GUESTS,
            "function guestContactError(",
            "\n}\n",
            0x33cb_14f4_47c6_445d,
        ),
        (
            GUESTS,
            "function accountSignInRequired(",
            "\n}\n",
            0xbd95_b513_b2a7_be94,
        ),
        (
            GUESTS,
            "function readBoundGuestContact(",
            "\n}\n",
            0x00fb_68c0_43a4_8661,
        ),
        (
            GUESTS,
            "function buildClaimContinuationLink(",
            "\n}\n",
            0xbf2e_4ebd_bc55_d09d,
        ),
        (
            GUESTS,
            "function requireGuestCheckoutActor(",
            "\n}\n",
            0xada1_cc2b_2407_d9ae,
        ),
        (
            GUESTS,
            "function enforceGuestCheckoutClaimIpLimit(",
            "\n}\n",
            0x8024_9019_28e6_4ac6,
        ),
        (
            GUESTS,
            "function enforceGuestCheckoutClaimAccountLimit(",
            "\n}\n",
            0xe1c8_8195_d41a_c305,
        ),
        (
            GUESTS,
            "function enforceGuestCheckoutContactReadIpLimit(",
            "\n}\n",
            0x9e4c_3e82_bdd7_ca96,
        ),
        (
            GUESTS,
            "function enforceGuestCheckoutContactReadSessionLimit(",
            "\n}\n",
            0xc963_a31e_3360_86b3,
        ),
        (
            GUESTS,
            "async function requireGuestCheckoutContext(",
            "\n}\n",
            0x14de_caf0_2e49_17d5,
        ),
        (
            GUESTS,
            "async function resolveClaimUser(",
            "\n}\n",
            0xde5a_e5f1_0811_c09a,
        ),
        (
            GUESTS,
            "async function claimGuestAccountAndStartSession(",
            "\n}\n",
            0x93f6_7473_f0ef_9c0c,
        ),
        (
            STORE,
            "export async function upsertGuestCheckoutToken(",
            "\n}\n",
            0xfb73_4256_153f_22a8,
        ),
        (
            STORE,
            "export async function bindGuestCheckoutContact(",
            "\n}\n",
            0x1304_c5e0_777e_ced3,
        ),
        (
            STORE,
            "export async function getGuestCheckoutTokenByHash(",
            "\n}\n",
            0x4f3f_64ad_83ac_4061,
        ),
        (
            STORE,
            "export async function revokeGuestCheckoutTokensForAccount(",
            "\n}\n",
            0x9d25_f294_6046_0510,
        ),
        (
            STORE,
            "export async function insertGuestCheckoutClaimToken(",
            "\n}\n",
            0xb6ee_d8f6_c2cf_3972,
        ),
        (
            STORE,
            "export async function consumeGuestCheckoutClaimToken(",
            "\n}\n",
            0xf4bf_b13b_ccd5_c4c2,
        ),
        (
            STORE,
            "export async function consumeGuestCheckoutClaimContinuationToken(",
            "\n}\n",
            0x296e_4664_1cdd_5fe7,
        ),
        (
            INTENTS,
            "export function mapGuestCheckoutClaimLinkRequestedToNotification(",
            "\n}\n",
            0x9753_6a15_803c_3399,
        ),
        (
            REQUESTS,
            "export function resolvePlatformInternalAuthSecret(",
            "\n}\n",
            0x94f2_0c9b_cac5_fe21,
        ),
        (
            INTERNAL,
            "export function verifyPlatformInternalAuthSecret(",
            "\n}\n",
            0xe0ac_ec8d_1210_069d,
        ),
        (
            INTERNAL,
            "function hashInternalAuthSecret(",
            "\n}\n",
            0x2923_8e4a_6a14_fb4b,
        ),
        (
            GUESTS,
            "  app.post(\"/guest-checkout/exit\",",
            "\n  });\n",
            0x8abc_cddf_cd33_a424,
        ),
        (
            GUESTS,
            "function readGuestCheckoutToken(",
            "\n}\n",
            0x3c7e_af9c_f360_b52b,
        ),
        (
            STORE,
            "export async function revokeGuestCheckoutTokenByHash(",
            "\n}\n",
            0x23df_b014_a709_ea81,
        ),
        (
            PASSKEYS,
            "  app.post(\"/passkeys/challenge\",",
            "\n  });\n",
            0x505d_3bc6_df85_671e,
        ),
        (
            PASSKEYS,
            "  app.post(\"/passkeys/register\",",
            "\n  });\n",
            0xda29_33bf_2af5_d52e,
        ),
        (
            PASSKEYS,
            "export function resolvePasskeyRegistrationUserId(",
            "\n}\n",
            0xf8a1_a596_d857_fa9f,
        ),
        (
            PASSKEYS,
            "function passkeyAdditionRefusal(",
            "\n}\n",
            0xe027_a169_bdeb_8fe8,
        ),
        (
            WEBAUTHN,
            "export async function verifyPasskeyRegistration(",
            "\n}\n",
            0x266f_a899_26be_e48d,
        ),
        (
            STORE,
            "export async function upsertPasskeyCredential(",
            "\n}\n",
            0x22ff_2445_0f0a_f271,
        ),
        (
            SUPPORT,
            "export function emailAlreadyTaken(",
            "\n}\n",
            0x6c0d_d5bf_986e_268e,
        ),
        (
            PASSKEYS,
            "  app.post(\"/passkeys/sign-in\",",
            "\n  });\n",
            0x72af_01dc_8a76_c1c7,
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
            0xbad1_23b6_dd15_69df,
        ),
        (
            WEBAUTHN,
            "import {\n  verifyAuthenticationResponse,",
            "export async function verifyPasskeyRegistration(",
            0xd21e_2b56_8b45_5687,
        ),
        (
            WEBAUTHN,
            "export async function verifyPasskeyAuthentication(",
            "",
            0x74c4_5aec_173e_5b38,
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
        (
            LINKS,
            "  app.post(\"/magic-link/request\",",
            "\n  });\n",
            0x1483_c87f_c02f_75e3,
        ),
        (
            LINKS,
            "function safeLandingPath(",
            "\n}\n",
            0x3eca_402f_4d26_1e4d,
        ),
        (
            LINKS,
            "function safeReturnTo(",
            "\n}\n",
            0x1044_ee08_e135_fd42,
        ),
        (
            INVITATIONS,
            "function invitationUnavailable() {",
            "type AuthInvitation = ",
            0xf8a0_a5e6_68c6_738c,
        ),
        (
            INVITATIONS,
            "function isPendingInvitationAvailable(",
            "\n}\n",
            0xe57b_2747_2342_d428,
        ),
        (
            INVITATIONS,
            "function safeLandingPath(",
            "const invitationAcceptanceLinkIpRateLimiter = ",
            0x5859_1c42_9d62_a0b0,
        ),
        (
            INVITATIONS,
            "  app.post(\"/invitations/inspect\",",
            "\n  });\n",
            0x1233_b5a5_f8b9_5e97,
        ),
        (
            INVITATIONS,
            "  app.post(\"/invitations/acceptance-link/request\",",
            "\n  });\n",
            0xfb51_b915_5a89_5220,
        ),
        (
            INVITATIONS,
            "  app.post(\"/invitations/accept\",",
            "    const identityMutations = createIdentityMutations(c);\n    const token = ",
            0xc39d_155a_76bf_2f8c,
        ),
        (
            INVITATIONS,
            "  app.post(\"/invitations/acceptance-status\",",
            "\n  });\n",
            0xb020_5be8_609e_f432,
        ),
        (JOURNEY, "type JourneyInput = ", "", 0x86e3_7d9f_e7a1_2df0),
        (
            ATTEMPT,
            "export const ATTEMPT_MAX_EVENTS = ",
            "",
            0xafb9_4d6d_11a0_f18b,
        ),
        (
            ATTEMPT_STORE,
            "export async function readAttempt(",
            "",
            0x9fdd_bfdf_9759_499e,
        ),
        (ATTEMPT_REQUEST, "const UUID = ", "", 0x6c6e_82fb_4f9d_8639),
        (
            ROLLOUT,
            "export const invitationAttemptRollout = ",
            "",
            0x3b04_a403_13d0_14de,
        ),
        (
            FIRST_PROOF,
            "export async function isFirstProofUnfinished(",
            "\n}\n",
            0x4616_35ce_ed6e_dc00,
        ),
        (
            FIRST_PROOF,
            "export async function answerSetAsidePassword(",
            "\n}\n",
            0x3a4b_327e_d677_68f3,
        ),
        (
            INVITED,
            "export type InvitationAcceptanceLinkRequestedNotificationIntentInput",
            "",
            0x2ac5_888f_a1a4_4ce9,
        ),
        (
            CAUGHT_UP,
            "function identityCheckpointKey(",
            "",
            0x8a9e_3193_04b7_e4d1,
        ),
        (
            INVITED_CAUGHT_UP,
            "export const AUTH_IDENTITY_INVITATION_PROJECTION",
            "",
            0x28cf_9efd_51e8_c625,
        ),
        (
            USERS,
            "export async function getAuthIdentityInvitation(",
            "\n}\n",
            0x6458_9370_01d9_2cff,
        ),
        (
            PHONES,
            "  app.post(\"/phone-code/request\",",
            "\n  });\n",
            0xdfcc_80ea_356e_867f,
        ),
        (
            PHONES,
            "const PHONE_CODE_NOTIFICATION_PROJECTION = ",
            "\n",
            0xfec5_29c9_e539_a8cc,
        ),
        (
            PHONES,
            "function createPhoneCode() {",
            "\n}\n",
            0x1d48_4e18_053c_d226,
        ),
        (
            PHONES,
            "function createPhoneCodeSecret(",
            "\n}\n",
            0xe66b_ff75_4bbf_caad,
        ),
        (
            NO_PHONE,
            "function missingPhoneDetail(",
            "",
            0x53e9_cb6d_6dc1_bcc6,
        ),
        (
            GATES,
            "export const DEFAULT_REGISTRATION_ADMISSION_CONFIG: ",
            ";\n",
            0xa822_233e_2cf8_1ded,
        ),
        (
            GATES,
            "export function emailDomain(",
            "export async function screenRegistrationEmailDomain(",
            0xe0fe_b19c_9f96_c1de,
        ),
        (
            GATES,
            "export async function screenRegistrationEmailDomain(",
            "\n}\n",
            0x1e3a_ebfe_8055_aa04,
        ),
        (
            GATES,
            "export async function qualifiesForFoundersWindow(",
            "",
            0xc85a_5efc_3a91_20cb,
        ),
        (
            SERVICES,
            "function resolveRegistrationAdmissionConfig(",
            "\n}\n",
            0xc12d_1b1c_4a38_6d43,
        ),
        (
            CONFIG,
            "function isLongLivedEnvironment(",
            "\n}\n",
            0xd0a8_2fb7_5191_41ee,
        ),
        (
            CONFIG,
            "function loadRegistrationAdmissionMode(",
            "\n}\n",
            0xccab_b68a_1a7d_e9a3,
        ),
        (
            CONFIG,
            "function loadDisposableEmailMode(",
            "\n}\n",
            0xfd8a_4621_f924_5350,
        ),
        (
            CONFIG,
            "    magicLinkTtlMs: getBoundedDurationEnv(",
            "\n    }),\n",
            0x2393_8b2d_ae03_70ba,
        ),
        (
            FLOW,
            "export const AUTH_MAGIC_LINK_TTL_MS = ",
            "\n",
            0xccb4_f27a_5016_6508,
        ),
        (
            STORE,
            "export async function insertMagicLinkToken(",
            "\n}\n",
            0xd269_ad87_c745_cab1,
        ),
        (
            STORE,
            "export async function insertPhoneCodeToken(",
            "\n}\n",
            0xf286_049b_adf1_c815,
        ),
        (
            USERS,
            "export async function getAuthIdentityUserByPhone(",
            "\n}\n",
            0x779c_8ef1_10ba_ebbd,
        ),
        (
            USERS,
            "export function normalizeAuthPhoneNumber(",
            "\n}\n",
            0xc89a_09b6_6f13_8893,
        ),
        (
            USERS,
            "export async function getPendingAuthIdentityInvitationByEmail(",
            "\n}\n",
            0x23bc_ddf9_991e_f8f2,
        ),
        (
            WAITLIST,
            "async function findAdmittedWaitlistSignupByEmail(",
            "\n}\n",
            0xf525_6c9f_3db6_caca,
        ),
        (
            INTENTS,
            "export function mapPhoneCodeRequestedToNotification(",
            "",
            0xa86b_a8e6_f745_8b90,
        ),
        (
            OUTBOX,
            "    async enqueueNotification(input: ",
            "\n    },\n",
            0x030e_4eed_56ac_f110,
        ),
        (
            DELIVERIES,
            "export function createNotificationDeliveryId(",
            "\n}\n",
            0xab37_b5f3_6801_9ffb,
        ),
        (
            MIDDLEWARE,
            "function isAnonymousAllowed(",
            "\n}\n",
            0xe11e_3527_2d66_bab1,
        ),
        (
            MIDDLEWARE,
            "function isInternalIdentityAuthRoute(",
            "\n}\n",
            0xab1e_d682_a5eb_afd3,
        ),
        (
            MIDDLEWARE,
            "function isInternalGuestCheckoutCapabilityRoute(",
            "\n}\n",
            0x731d_6685_7dd2_f144,
        ),
        (
            MIDDLEWARE,
            "export function createIdentityAuthMiddleware(",
            "\n}\n",
            0xc91e_5d9e_ed90_465f,
        ),
        (SECRETS, "import { createHash", "", 0x8076_d8ab_471a_edbb),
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
        (
            PASSWORDS,
            "const passwordChangeFailureRateLimits = ",
            "\n});\n",
            0xeb50_9ca0_08ae_142a,
        ),
        (
            PASSWORDS,
            "  app.post(\"/password/confirm\", async (c) => {",
            "\n  });\n",
            0x8df3_843f_c68a_d8e9,
        ),
        (
            PASSWORDS,
            "  app.post(\"/password\", async (c) => {",
            "\n  });\n",
            0xf9b6_6ff3_150b_9d29,
        ),
        (
            CHANGE,
            "export const PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES = ",
            "",
            0xb351_d545_b63c_c5a6,
        ),
        (
            STRENGTH,
            "export const PASSWORD_MIN_LENGTH = ",
            "",
            0xa0e8_511a_fe39_13db,
        ),
        (
            OTHER_SIGN_INS,
            "export async function endOtherSignIns(",
            "\n}\n",
            0xe2d8_eb59_073d_8304,
        ),
        (
            NOTICE,
            "const SIGN_IN_METHOD_CHANGED_NOTIFICATION_PROJECTION = ",
            "",
            0x4996_306a_76a3_5348,
        ),
        (
            NOTICE_TEXT,
            "export type SignInMethodChange = ",
            "",
            0xce3b_207b_58e6_6895,
        ),
        (
            STORE,
            "export async function readPasswordCredentialForChange(",
            "\n}\n",
            0xe8a9_8921_0805_3a58,
        ),
        (
            STORE,
            "export async function replacePasswordCredential(",
            "\n}\n",
            0x86b2_aff9_0a03_6c1d,
        ),
        (
            STORE,
            "export async function confirmPasswordCredential(",
            "\n}\n",
            0x1d38_a80f_bd87_95da,
        ),
        (
            STORE,
            "export async function requireLiveSession(",
            "\n}\n",
            0x59b7_cadc_70d5_1e3d,
        ),
        (
            STORE,
            "export async function stopOtherSignIns(",
            "\n}\n",
            0xd1d8_eff0_ab68_729c,
        ),
        (
            AUTHORITY,
            "export async function isSessionLive(",
            "\n}\n",
            0xa737_c1d5_9b56_81c3,
        ),
        (
            STORE,
            "export async function listOtherLiveSessionIds(",
            "\n}\n",
            0x4d38_a6fa_21f9_5f42,
        ),
        (
            STORE,
            "export async function listSecurityNoticeEmails(",
            "\n}\n",
            0x1a7e_6997_6013_eb7e,
        ),
        (
            STORE,
            "export async function consumeAccountSelectionTokensForUser(",
            "\n}\n",
            0x7778_f953_d905_74af,
        ),
        (
            SUPPORT,
            "export function isFromOwnOrigin(",
            "\n}\n",
            0xb961_be39_2820_4afb,
        ),
        (
            SUPPORT,
            "export function weakPassword(",
            "\n}\n",
            0x3e54_5974_8b9c_e5a5,
        ),
        (
            SUPPORT,
            "export function marketplacePageOrigin(",
            "\n}\n",
            0xcb7e_f35a_607b_0d9a,
        ),
        (
            SUPPORT,
            "export function mutationReceiptHeadersFromSources(",
            "\n}\n",
            0x536d_7eaf_3eea_2b2b,
        ),
        (
            IDENTITY,
            "export function createIdentityAuthRequestClient(",
            "\n}\n",
            0x5931_5fcf_8142_fbdc,
        ),
        (
            ACTOR,
            "export function resolveRecentAuthenticationStatus(",
            "\n}\n",
            0x2bd0_be97_19b4_167a,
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
    for (method, verb) in [(Method::GET, "get"), (Method::POST, "post")] {
        let mut here: Vec<&str> = rules(method).map(|rule| rule.path).collect();
        here.sort_unstable();
        assert_eq!(here, offered(verb));
    }
}

/// A route may have a guard that its own file does not show. Those of the host are asked here as well: see the tests of
/// the routes.
#[test]
fn what_another_guard_keeps_is_kept_here() {
    let internal = part(
        MIDDLEWARE,
        "function isInternalGuestCheckoutCapabilityRoute(",
        "\n}\n",
    );
    let named = internal.split("pathname === ").skip(1);
    let named: Vec<&str> = named.map(|it| it.split('"').nth(1).unwrap()).collect();
    assert_eq!(
        named,
        [
            "/api/auth/guest-checkout/contact",
            "/api/auth/guest-checkout/claim-context",
            "/api/auth/guest-checkout/claim-link/request",
            "/api/auth/guest-checkout/claim-with-magic-link",
            "/api/auth/guest-checkout/claim-with-continuation",
            "/api/auth/guest-checkout/claim-with-passkey",
        ]
    );
    // What the host itself has of Auth's, before the context's own routes.
    let of_the_host: Vec<&str> = APP.split("\"/api/auth/").skip(1).collect();
    let of_the_host = of_the_host.iter().map(|it| it.split('"').next().unwrap());
    let of_the_host: Vec<&str> = of_the_host.collect();
    // `registering.rs` closes it as the host does.
    assert_eq!(of_the_host, ["register"]);
    // A change to how somebody signs in is taken from a page of ours alone.
    let mut pages = vec![];
    for (_, source) in PARTS {
        for of in source.split("app.post(").skip(1) {
            let of = of.split("\n  });").next().unwrap();
            if of.contains("isFromOwnOrigin(") || of.contains("passkeyAdditionRefusal(") {
                pages.push(
                    format!("{BASE}{}", of.split('"').nth(1).unwrap()).replace(":id", "{id}"),
                );
            }
        }
    }
    pages.sort_unstable();
    assert_eq!(
        pages,
        [
            "/api/auth/passkeys/register",
            "/api/auth/passkeys/{id}/remove",
            "/api/auth/password",
            "/api/auth/password/confirm",
        ]
    );
    // What it sends, and where the host reads what that has to be.
    let header = format!("PLATFORM_INTERNAL_AUTH_HEADER = \"{}\";", guests::HEADER);
    let secret = format!(
        "PLATFORM_INTERNAL_AUTH_SECRET_ENV = \"{}\";",
        guests::SECRET
    );
    for set in [header, secret] {
        assert_eq!(REQUESTS.matches(&set).count(), 1, "{set}");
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
    let mut folders = vec![concat!(env!("CARGO_MANIFEST_DIR"), "/src").into()];
    let mut files: Vec<std::path::PathBuf> = Vec::new();
    while let Some(folder) = folders.pop() {
        for file in std::fs::read_dir::<std::path::PathBuf>(folder).unwrap() {
            let path = file.unwrap().path();
            let found = if path.is_dir() {
                &mut folders
            } else {
                &mut files
            };
            found.push(path);
        }
    }
    let code: Vec<(String, String)> = files
        .into_iter()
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
        "auth_attempt_counts",
        "auth_connector_grants",
        "auth_first_contact_proofs",
        "auth_identity_accounts",
        "auth_identity_invitations",
        "auth_identity_user_emails",
        "auth_identity_user_memberships",
        "auth_identity_user_phones",
        "auth_identity_users",
        "auth_invitation_acceptance_attempts",
        // A column, and no table.
        "auth_methods",
        // Two locks, and no tables.
        "auth_passkey_removal",
        "auth_password_change",
        // The names of four messages, and no tables.
        "auth_guest_checkout_claim_link",
        "auth_invitation_acceptance_link",
        "auth_phone_code",
        "auth_sign_in_method_changed",
        "identity_account_selection_tokens",
        // Two of Identity's own, for the grants of agents.
        "identity_agent_grant_revocation_work",
        // A reason, and no table.
        "identity_conflict",
        "identity_linked_platform_authorizations",
        "identity_auth_challenges",
        "identity_guest_checkout_claim_tokens",
        "identity_guest_checkout_tokens",
        "identity_magic_link_tokens",
        "identity_passkey_credentials",
        "identity_passkey_lookup",
        "identity_password_credentials",
        "identity_phone_code_tokens",
        "identity_session_tokens",
        "identity_sessions",
        "identity_social_login_states",
        "identity_ucp_oauth_authorization_codes",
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
            // A password is compared where somebody signs in with it or changes it and where a release stores the
            // administrator's, and a passkey in one place, as it is made in one. Nothing else looks at what is stored of them.
            let allowed = match column {
                "secret_hash" => &["password_change.rs", "passwords.rs", "platform_admin.rs"][..],
                "label" => &["acceptance.rs", "passkey_making.rs"],
                "public_key" | "sign_count" => &[
                    "passkey_making.rs",
                    "passkey_sign_in.rs",
                    "webauthn.rs",
                    "webauthn_new.rs",
                ],
                _ => &["passkey_making.rs", "passkey_sign_in.rs"],
            };
            let allowed = BTreeSet::from_iter(allowed.iter().copied());
            assert_eq!(named, allowed, "{column}");
        }
    }
}

/// `webauthn.rs` and `webauthn_new.rs` follow this library, and know the kinds of key the pages ask a browser to make. When either
/// changes, see that they still do.
#[test]
fn a_passkey_is_made_and_checked_as_this_crate_expects() {
    let library = "\"@simplewebauthn/server\": \"^13.3.2\"";
    assert_eq!(PACKAGE.matches(library).count(), 1);
    // The image is built without this page, so it is read here and not compiled in.
    let pilot = "../../../../../deployables/corten-pilot/platform/src/passkey.js";
    let pilot = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(pilot);
    let pilot = std::fs::read_to_string(pilot).unwrap();
    for page in [SIGN_UP, &pilot] {
        let kinds = page.split("alg: ").skip(1);
        let kinds: Vec<&str> = kinds.map(|it| it.split(' ').next().unwrap()).collect();
        assert_eq!(kinds, ["-7", "-257"]);
        // None of them asks who made the passkey, and then a browser does not say.
        for asks in ["attestation: ", "attestation: \"none\","] {
            assert_eq!(page.matches(asks).count(), 1, "{asks}");
        }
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
    for ((name, setting), secret) in providers::KNOWN.iter().zip(companies::SECRETS) {
        for (of, setting) in [("Id", setting), ("Secret", &secret.name)] {
            let read =
                format!("  const {name}SocialLoginClient{of} = getOptionalEnv(\"{setting}\");");
            assert_eq!(CONFIG.matches(&read).count(), 1, "{name}");
        }
        assert!(!secret.is_needed);
    }
    // Only a test names a stand-in for them.
    assert_eq!(companies::SECRETS[2].name, companies::STAND_IN);
    assert!(!CONFIG.contains(companies::STAND_IN) && !HOST.contains(companies::STAND_IN));
    let set = format!("getOptionalCsvEnv(\"{}\")", social::WORKSPACES);
    assert_eq!(CONFIG.matches(&set).count(), 1);
    for (is, name) in [
        ("SESSION", social::SESSION),
        ("ACCOUNT_SELECTION", social::SELECTION),
        ("REGISTRATION_CONSENT", social::CONSENT),
    ] {
        let named = format!("AUTH_{is}_COOKIE_NAME = \"{name}\"");
        assert_eq!(COOKIE_NAMES.matches(&named).count(), 1);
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
            "support.apiSupport.passkeyRoutes.remove.recentRequired",
            passkey_removal::RECENT_REQUIRED,
        ),
        (
            "support.apiSupport.passkeyRoutes.remove.onlyWay",
            passkey_removal::ONLY_WAY,
        ),
        (
            "support.apiSupport.passkeyRoutes.remove.crossSite",
            password_change::CROSS_SITE,
        ),
        (
            "support.apiSupport.passwordRoutes.change.sessionRequired",
            passwords::OWN_SESSION,
        ),
        (
            "support.apiSupport.passwordRoutes.change.newRequired",
            password_change::NEW_REQUIRED,
        ),
        (
            "support.apiSupport.passwordRoutes.change.recentRequired",
            password_change::RECENT_REQUIRED,
        ),
        (
            "support.apiSupport.passwordRoutes.change.currentRequired",
            password_change::CURRENT_REQUIRED,
        ),
        (
            "support.apiSupport.passwordRoutes.change.currentIncorrect",
            password_change::INCORRECT,
        ),
        (
            "support.apiSupport.passwordRoutes.change.unchanged",
            password_change::UNCHANGED,
        ),
        (
            "support.apiSupport.passwordRoutes.change.conflict",
            password_change::CONFLICT,
        ),
        (
            "support.apiSupport.passwordRoutes.change.crossSite",
            password_change::CROSS_SITE,
        ),
        (
            "support.apiSupport.passwordRules.tooShort",
            password_change::TOO_SHORT,
        ),
        (
            "support.apiSupport.passwordRules.tooCommon",
            password_change::TOO_COMMON,
        ),
        (
            "support.apiSupport.passkeyRoutes.challenge.invalid",
            passkey_sign_in::INVALID,
        ),
        (
            "support.apiSupport.passkeyRoutes.passkey.challenge.is.invalid.or.expired",
            passkey_sign_in::EXPIRED,
        ),
        (
            "support.apiSupport.passkeyRoutes.sign.in.before.adding.a.passkey",
            passkey_making::SIGN_IN_FIRST,
        ),
        (
            "support.apiSupport.passkeyRoutes.passkeys.can.only.be.linked.to",
            passkey_making::NOT_YOURS,
        ),
        (
            "support.apiSupport.passkeyRoutes.passkey.registration.requires.a.user",
            passkey_making::NO_USER,
        ),
        (
            "support.apiSupport.passkeyRoutes.add.crossSite",
            passkey_making::ELSEWHERE,
        ),
        (
            "support.apiSupport.passkeyRoutes.add.recentRequired",
            passkey_making::RECENT_REQUIRED,
        ),
        (
            "support.apiSupport.passkeyRoutes.add.sessionRequired",
            passkey_making::OWN_SESSION,
        ),
        (
            "support.apiSupport.registerRoutes.a.user.already.exists.for.that",
            passkey_making::TAKEN,
        ),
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
        (
            "support.apiSupport.socialLoginRoutes.provider.not.configured",
            social::NOT_SET_UP,
        ),
        (
            "support.apiSupport.socialLoginRoutes.admin.workspace.not.configured",
            social::NO_WORKSPACE,
        ),
        (
            "support.apiSupport.socialLoginRoutes.unsupported.provider",
            social::UNSUPPORTED,
        ),
        (
            "support.apiSupport.socialLoginRoutes.unsupported.admin.provider",
            social::ONLY_GOOGLE,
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
            "support.apiSupport.registrationGates.registration.requires.an.invitation",
            admission::NEEDS_INVITATION,
        ),
        (
            "support.apiSupport.registrationGates.disposable.email.domains.are.not.allowed",
            admission::DISPOSABLE,
        ),
        (
            "support.apiSupport.invitationRoutes.invitation.is.unavailable",
            invitations::UNAVAILABLE,
        ),
        (
            "support.apiSupport.invitationRoutes.invitation.not.ready",
            invitations::NOT_READY,
        ),
        (
            "support.apiSupport.invitationRoutes.invitation.acceptance.token.invalid.or.expired",
            invitations::NO_PROOF,
        ),
        (
            "support.apiSupport.guestCheckoutRoutes.claim.link.is.invalid.or.expired",
            claiming::NO_LINK,
        ),
        (
            "support.apiSupport.guestCheckoutRoutes.guest.contact.is.locked",
            guests::LOCKED,
        ),
        (
            "support.apiSupport.guestCheckoutRoutes.guest.contact.is.required",
            guests::NO_CONTACT,
        ),
        (
            "support.apiSupport.guestCheckoutRoutes.guest.checkout.token.required",
            guests::NO_GUEST,
        ),
        (
            "support.apiSupport.guestCheckoutRoutes.passkey.challenge.does.not.match.this.email",
            claiming::OTHER_EMAIL,
        ),
        (
            "support.apiSupport.guestCheckoutRoutes.passkey.challenge.is.invalid.or.expired",
            passkey_sign_in::EXPIRED,
        ),
        (
            "support.apiSupport.guestCheckoutRoutes.sign.in.to.continue.checkout.with.this.email",
            guests::SIGN_IN_FIRST,
        ),
        ("invitationAttempt.invalid", accepting::INVALID),
        ("invitationAttempt.required", accepting::REQUIRED),
        ("invitationAttempt.safeRecovery", accepting::RECOVERY),
        ("invitationAttempt.termsNeeded", accepting::TERMS_NEEDED),
        (
            "support.apiSupport.phoneCodeRoutes.phone.is.required",
            requests::NO_PHONE,
        ),
        (
            "support.apiSupport.phoneCodeRoutes.phone.and.code.are.required",
            phone_codes::NO_CODE,
        ),
        (
            "support.apiSupport.phoneCodeRoutes.phone.code.is.invalid.or.has",
            phone_codes::REFUSED,
        ),
        (
            "support.apiSupport.magicLinkRoutes.magic.link.is.invalid.or.has",
            links::REFUSED,
        ),
        (
            "support.routeSupport.authHost.sign.in.temporarily.unavailable",
            links::LATER,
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

#[test]
fn an_agent_reads_the_same_words() {
    for (source, words) in [
        (SESSION_AGENTS, sessions::NOT_FOUND),
        (SESSION_AGENTS, agents::ACCOUNT_UNAVAILABLE),
        (SESSION_DOMAIN, agents::NOT_ACTIVE),
        (SESSION_DOMAIN, agents::ACCOUNT_REQUIRED),
        (SESSION_DOMAIN, agents::ACCOUNT_UNAVAILABLE),
        (SESSION_DOMAIN, agents::ACCOUNT_CURRENT),
        (SESSION_DOMAIN, agents::NOT_BEGUN),
        (ASKING_FOR_LINK, agents::inviting::NOT_SENT),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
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
        // Whoever shows who they are may be somebody already, and is then named by what is stored. So may a browser
        // that another company sends back. The secret of the connector's drill names nobody.
        let shows = rule.method == Method::POST && rule.path != persona::PERSONA
            || routes::COMPANIES.contains(&rule.path);
        let access = match (is_open, shows) {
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
            routes::SIGN_OUT,
            routes::PASSWORD_SIGN_IN,
            routes::CHOICES,
            routes::CHOOSE,
            routes::CHALLENGE,
            routes::PASSKEY_SIGN_IN,
            routes::REGISTER_PASSKEY,
            routes::REGISTER,
            routes::CONSENT,
            routes::LINK,
            routes::CODE,
            routes::USE_CODE,
            routes::USE_LINK,
            routes::INSPECT,
            routes::INVITED,
            routes::ACCEPT,
            routes::ACCEPTED,
            routes::START,
            routes::CLAIM_LINK,
            routes::CLAIM_BY_TOKEN,
            routes::CLAIM_BY_LINK,
            routes::CLAIM_BY_PASSKEY,
            persona::PERSONA,
        ];
        let is_public = is_public.contains(&rule.path) || routes::COMPANIES.contains(&rule.path);
        assert_eq!(is_open, is_public, "{}", rule.path);
    }
}

/// Each limit under the name and the numbers it has there, with every setting that changes it.
#[test]
fn tries_are_counted_as_the_typescript_counts_them() {
    for statement in [attempts::COUNT, attempts::CLEAR, attempts::TAKE_BACK] {
        assert_eq!(COUNTS.replace('\r', "").matches(statement).count(), 1);
    }
    let pair = part(
        PASSWORDS,
        "const passwordSignInFailureRateLimits = ",
        "\n});\n",
    );
    let rule = "rule: { max: 5, windowMs: 5 * 60 * 1000 }";
    assert_eq!(pair.matches(rule).count(), 2);
    let changes = part(
        PASSWORDS,
        "const passwordChangeFailureRateLimits = ",
        "\n});\n",
    );
    assert_eq!(changes.matches(rule).count(), 2);
    for limit in [routes::WRONG_PASSWORDS, password_change::WRONG] {
        assert_eq!(
            (limit.max, limit.window_ms, limit.disabled),
            (5, 300_000, false)
        );
    }
    let domains = part(
        GATES,
        "export const DEFAULT_DISPOSABLE_EMAIL_DOMAINS = [",
        "] as const",
    );
    let domains = domains.split('"').skip(1).step_by(2);
    assert!(domains.eq(admission::DOMAINS));
    let links = part(LINKS, "const magicLinkRequestRateLimits = ", "\n});\n");
    let codes = part(PHONES, "const phoneCodeRequestRateLimits = ", "\n});\n");
    for made in [&links, &codes] {
        for (limit, max) in [(requests::BY_WHOM, 3), (requests::BY_PLACE, 10)] {
            let rule = format!("rule: {{ max: {max}, windowMs: 60 * 60 * 1000 }}");
            assert_eq!(made.matches(&rule).count(), 1);
            assert_eq!(
                (limit.max, limit.window_ms, limit.disabled),
                (max, 3_600_000, false)
            );
        }
    }
    let invited = part(
        INVITATIONS,
        "const invitationAcceptanceLinkIpRateLimiter = ",
        "const invitationAcceptIpRateLimiter = ",
    );
    let most: Vec<&str> = invited
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("max"))
        .collect();
    assert_eq!(most, ["max: 10,", "max: 3,"]);
    assert_eq!(invited.matches("windowMs: 60 * 60 * 1000,").count(), 2);
    assert!(PHONES.contains("const PHONE_CODE_MAX_FAILED_ATTEMPTS = 5;"));
    let used = part(PHONES, "const phoneCodeConsumeRateLimits = ", "\n});\n");
    for (limit, max, told) in [
        (phone_codes::BY_WHOM, 5, "PHONE_CODE_MAX_FAILED_ATTEMPTS"),
        (phone_codes::BY_PLACE, 10, "10"),
    ] {
        let rule = format!("rule: {{ max: {told}, windowMs: 10 * 60 * 1000 }}");
        assert_eq!(used.matches(&rule).count(), 1);
        assert_eq!(
            (limit.max, limit.window_ms, limit.disabled),
            (max, 600_000, false)
        );
    }
    let opened = part(LINKS, "const magicLinkConsumeRateLimits = ", "\n});\n");
    for (limit, max) in [(links::BY_LINK, 5), (links::BY_PLACE, 10)] {
        let rule = format!("rule: {{ max: {max}, windowMs: 10 * 60 * 1000 }}");
        assert_eq!(opened.matches(&rule).count(), 1);
        assert_eq!(
            (limit.max, limit.window_ms, limit.disabled),
            (max, 600_000, false)
        );
    }
    let accepted = part(
        INVITATIONS,
        "const invitationAcceptIpRateLimiter = ",
        "export function registerInvitationRoutes(",
    );
    // Of the place first, as it is counted.
    let most = accepted.lines().map(str::trim);
    let most: Vec<&str> = most.filter(|line| line.starts_with("max")).collect();
    assert_eq!(most, ["max: 10,", "max: 5,"]);
    assert_eq!(accepted.matches("windowMs: 60 * 60 * 1000,").count(), 2);
    for (limit, max) in accepting::MOST.into_iter().zip([5, 10]) {
        assert_eq!(
            (limit.max, limit.window_ms, limit.disabled),
            (max, 3_600_000, false)
        );
    }
    let asked = part(PASSKEYS, "const CHALLENGE_PURPOSES", ");\n");
    let rule = "{ max: 30, windowMs: 5 * 60 * 1000 }";
    assert_eq!(asked.matches(rule).count(), 1);
    let limit = routes::ASKED;
    assert_eq!(
        (limit.max, limit.window_ms, limit.disabled),
        (30, 300_000, false)
    );
    let registers = part(
        REGISTRATION,
        "const registrationIpRateLimiter = ",
        "\n});\n",
    );
    assert_eq!(registers.matches("max: 3,").count(), 1);
    assert_eq!(registers.matches("windowMs: 60 * 60 * 1000,").count(), 1);
    let limit = registering::MOST;
    assert_eq!(
        (limit.max, limit.window_ms, limit.disabled),
        (3, 3_600_000, false)
    );
    let guests_at = part(
        GUESTS,
        "const guestCheckoutStartIpRateLimit = ",
        "function normalizeDisplayName(",
    );
    let most = guests_at.lines().map(str::trim);
    let most: Vec<&str> = most.filter(|line| line.starts_with("max")).collect();
    assert_eq!(
        most,
        ["max: 30,", "max: 20,", "max: 5,", "max: 60,", "max: 300,"]
    );
    assert_eq!(guests_at.matches("windowMs: 5 * 60 * 1000,").count(), 1);
    assert_eq!(guests_at.matches("windowMs: 60 * 60 * 1000,").count(), 4);
    for (limit, max, window) in [
        (guests::STARTS, 30, 300_000),
        (guests::CLAIMS, 20, 3_600_000),
        (guests::STEPS, 5, 3_600_000),
        (guests::READS, 60, 3_600_000),
        (guests::READS_BY_PLACE, 300, 3_600_000),
    ] {
        assert_eq!(
            (limit.max, limit.window_ms, limit.disabled),
            (max, window, false)
        );
    }
    let drill = part(
        PERSONA_ROUTES,
        "const stagingPersonaRateLimits = ",
        "\n});\n",
    );
    for (limit, max) in persona::MOST.into_iter().zip([3, 10]) {
        let rule = format!("rule: {{ max: {max}, windowMs: 10 * 60 * 1000 }}");
        assert_eq!(drill.matches(&rule).count(), 1);
        assert_eq!(
            (limit.max, limit.window_ms, limit.disabled),
            (max, 600_000, false)
        );
    }
    let is_set = |name: &str| routes::SETTINGS.iter().any(|setting| setting.name == name);
    assert!(is_set("CHASE_SETS_RATE_LIMITS_DISABLED"));
    let [persona, persona_from] = persona::TRIES;
    let [link, link_from] = requests::LINKS;
    let [code, code_from] = requests::CODES;
    let [used_code, used_from] = phone_codes::TRIES;
    let [used_link, opened_from] = links::TRIES;
    let [change, change_from] = password_change::TRIES;
    let [invitation, invitation_from] = invitations::LINKS;
    let [accepting, accepting_from] = accepting::TRIES;
    for (surface, made) in [
        (routes::BY_WHOM, &pair),
        (routes::BY_PLACE, &pair),
        (change, &changes),
        (change_from, &changes),
        (routes::ASKED_BY_PLACE, &asked),
        (registering::BY_PLACE, &registers),
        (link, &links),
        (link_from, &links),
        (code, &codes),
        (code_from, &codes),
        (used_code, &used),
        (used_from, &used),
        (used_link, &opened),
        (opened_from, &opened),
        (invitation, &invited),
        (invitation_from, &invited),
        (accepting, &accepted),
        (accepting_from, &accepted),
        (guests::STARTS_FROM, &guests_at),
        (guests::CLAIMS_FROM, &guests_at),
        (guests::STEPS_OF, &guests_at),
        (guests::READS_OF, &guests_at),
        (guests::READS_FROM, &guests_at),
        (persona, &drill),
        (persona_from, &drill),
    ] {
        let named = made.matches(&format!("\"{}\"", surface.name)).count();
        assert_eq!(named, 1, "{}", surface.name);
        let key = surface.name.to_uppercase().replace(['.', '-'], "_");
        assert_eq!(surface.key, key);
        for of in ["MAX", "WINDOW_MS", "DISABLED"] {
            let name = format!("CHASE_SETS_RATE_LIMIT_{key}_{of}");
            assert!(is_set(&name), "{name}");
        }
    }
}

/// Who the drill signs in as, where it asks from and where its links lead.
#[test]
fn the_drill_signs_in_as_there() {
    let count = |source: &str, text: String| source.matches(&text).count();
    for (alias, account, user) in persona::PERSONAS {
        let listed = format!("alias: \"{alias}\",\n    ...representativePersonaIds[\"{alias}\"],");
        assert_eq!(count(&PERSONA_ROUTES.replace('\r', ""), listed), 1);
        let ids = part(
            SEEDED,
            "export const representativePersonaIds = {",
            "\n} as const;",
        );
        let of = part(&ids, &format!("\"{alias}\": {{"), "}");
        assert!(of.contains(&format!("accountId: \"{account}\" as AccountId")));
        assert!(of.contains(&format!("userId: \"{user}\" as UserId")));
    }
    let sites = ["marketplace-web", "admin-web"];
    for ((name, site, page), web) in persona::DESTINATIONS.into_iter().zip(sites) {
        let of = part(ORIGINS, &format!("\"{web}\": {{"), "}");
        assert!(of.contains(&format!("\"staging\": \"{site}\"")), "{name}");
        assert!(PERSONA_ROUTES.contains(&format!("\"{page}\"")), "{name}");
    }
    assert!(CONFIG.contains(&format!("VERIFIER_ENV = \"{}\"", persona::VERIFIER)));
}

/// What closes registration before the launch, and what Identity signs with.
#[test]
fn registering_is_set_as_there() {
    let yes = part(SETTINGS, "const BOOLEAN_TRUE_VALUES = [", "] as const");
    let yes = yes.split('"').skip(1).step_by(2);
    assert!(yes.eq(registering::YES));
    let closed = part(APP, "    app.post(\"/api/auth/register\",", "\n    );\n");
    let told = format!("message: \"{}\",", registering::CLOSED);
    assert_eq!(closed.matches(&told).count(), 1);
    for setting in [registering::PROFILE, registering::OPENED] {
        assert!(CONFIG.contains(&format!("(\"{setting}\"")), "{setting}");
    }
    for setting in [registering::KEY, registering::OLDER_KEYS] {
        let named = format!("_ENV = \"{setting}\";");
        assert_eq!(CONSENTS.matches(&named).count(), 1, "{setting}");
    }
    let known = format!(
        "const DEFAULT_DEV_INTERNAL_AUTH_SECRET = \"{}\";",
        registering::KNOWN
    );
    assert_eq!(REQUESTS.matches(&known).count(), 1);
}

/// A secret everybody can read signs only where we develop.
#[test]
fn a_known_secret_makes_no_key_where_others_come() {
    let has_keys = |environment: Option<&str>, key: Option<&str>, secret: &str| {
        registering::keys(|name| match name {
            admission::ENVIRONMENT => environment,
            registering::KEY => key,
            guests::SECRET => Some(secret),
            _ => None,
        })
        .is_some()
    };
    let known = format!(" {} ", registering::KNOWN);
    for environment in ["test", "dev", "local", "remote-dev"] {
        assert!(has_keys(Some(environment), None, &known), "{environment}");
    }
    let elsewhere = ["preview", "staging", "production", "anything"].map(Some);
    for environment in elsewhere.into_iter().chain([None]) {
        assert!(!has_keys(environment, None, &known), "{environment:?}");
        assert!(
            has_keys(environment, Some("ours"), &known),
            "{environment:?}"
        );
        assert!(has_keys(environment, None, "another"), "{environment:?}");
    }
}

/// Which refusals of a name whoever registers is told.
#[test]
fn a_name_is_refused_for_the_same_reasons() {
    let codes = part(
        SAFEGUARD,
        "export const displayNameRejectionCodes = [",
        "] as const",
    );
    let codes = codes.split('"').skip(1).step_by(2);
    assert!(codes.eq(reached::NAMES_REFUSED));
}

/// `links.rs` turns away a link that holds the details of a registration. Once something makes one, it has to
/// finish it, as `finishPendingRegistration` does.
#[test]
fn no_link_holds_the_details_of_a_registration() {
    let makers = [
        LINKS,
        REGISTRATION,
        INVITATIONS,
        INVITED,
        GUESTS,
        PASSKEYS,
        PHONES,
        SOCIAL,
        SELECTION,
        PASSWORDS,
    ];
    let made = makers.map(|text| text.matches("insertMagicLinkToken(").count());
    assert_eq!(made.iter().sum::<usize>(), 1);
    let kept = part(LINKS, "    await insertMagicLinkToken(", "\n    });\n");
    assert!(!kept.contains("pendingRegistration"));
}

/// Nobody may choose a password that the TypeScript refuses, nor the other way round.
#[test]
fn the_passwords_nobody_may_choose_are_the_same() {
    let words = COMMON.split('`').nth(1).unwrap().split_whitespace();
    assert!(words.eq(strength::WORDS.split_whitespace()));
    let runs = part(STRENGTH, "const RUNS = [\n", "\n].flatMap(");
    let runs = runs
        .lines()
        .skip(1)
        .map(|line| line.split('"').nth(1).unwrap());
    assert!(runs.eq(strength::RUNS));
    let fewest = format!("export const PASSWORD_MIN_LENGTH = {};", strength::FEWEST);
    assert_eq!(STRENGTH.matches(&fewest).count(), 1);
}
