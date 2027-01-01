//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, FORBIDDEN, SIGNED_OUT, account_commands, accounts, activation, addresses, agreements,
    api_keys, attempts::Action, capabilities, cohort, consents, fences, hub, invitations,
    memberships, owners, preference_changes, preferences, registering, registration_consent,
    reports, user_commands, users,
};
use chase_sets_api_mounts::{Access, PLATFORM_ADMIN, Waits};
use chase_sets_policy_documents::agreements::{REGISTRATION as ASKED, TEXTS};
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../../api.ts");
const ACCOUNT_ROUTES: &str = include_str!("../../route.ts");
const ACCOUNT_RUNTIME: &str = include_str!("../../runtime.ts");
const ACCOUNT_DOMAIN: &str = include_str!("../../../domain/domain.ts");
const ENFORCEMENT: &str = include_str!("../../account-enforcement.ts");
const CLOSURE: &str = include_str!("../../account-closure.ts");
const WALLET: &str =
    include_str!("../../../../../../settlement/features/wallets/api/account-wallet-reader.ts");
const PAYOUTS: &str =
    include_str!("../../../../../../settlement/features/payouts/read-model/unfinished-payouts.ts");
const WALLET_QUERIES: &str =
    include_str!("../../../../../../settlement/features/wallets/read-model/queries.ts");
const MONEY: &str = include_str!("../../../../../../../contracts/localization/money.ts");
const ACCOUNT_QUERIES: &str = include_str!("../../../read-model/queries.ts");
const ACCOUNT_SCHEMA: &str = include_str!("../../../read-model/schema.ts");
const REPORT_ROUTES: &str = include_str!("../../../../account-profile-reports/api/route.ts");
const REPORT_RUNTIME: &str = include_str!("../../../../account-profile-reports/api/runtime.ts");
const REPORT_SCHEMA: &str = include_str!("../../../../account-profile-reports/api/schema.ts");
const REPORT_DOMAIN: &str =
    include_str!("../../../../account-profile-reports/domain/submission.ts");
const PAYLOADS: &str =
    include_str!("../../../../../../../contracts/event-core/public-event-payloads/identity.ts");
const ATTEMPT_ROUTES: &str = include_str!("../../../../account-management/api/route-support.ts");
const ATTEMPT_RUNTIME: &str = include_str!("../../../../account-management/api/runtime.ts");
const ATTEMPT_FENCES: &str = include_str!("../../../../account-management/api/fences.ts");
const ATTEMPT_OWNERS: &str = include_str!("../../../../account-management/api/owners.ts");
const ATTEMPT_DOMAIN: &str = include_str!("../../../../account-management/domain/attempt.ts");
const ATTEMPT_CONTRACT: &str = include_str!("../../../../account-management/domain/contract.ts");
const ATTEMPT_EVENTS: &str = include_str!("../../../../account-management/domain/owner-event.ts");
const ADDRESS_DOMAIN: &str = include_str!("../../../../shipping-addresses/domain/domain.ts");
const SAFEGUARD: &str = include_str!("../../../domain/display-name-safeguard.ts");
const EPOCHS: &str = include_str!("../../owner-epochs.ts");
const FRESHNESS: &str = include_str!("../../../../../../../contracts/http/responses.ts");
const REGISTRATION: &str =
    include_str!("../../../../../support/runtime-support/registration-operation.ts");
const LIFECYCLE: &str = include_str!("../../../../../support/request-support/lifecycle-events.ts");
const BUNDLES: &str = include_str!("../../../../consents/domain/consent-bundle.ts");
const ACCOUNT_AGENTS: &str = include_str!("../../mcp.ts");
const USER_AGENTS: &str = include_str!("../../../../users/api/mcp.ts");
const KEY_AGENTS: &str = include_str!("../../../../api-keys/api/mcp.ts");
const INVITATION_AGENTS: &str = include_str!("../../../../invitations/api/mcp.ts");
const MEMBERSHIP_AGENTS: &str = include_str!("../../../../memberships/api/mcp.ts");
const HUB_AGENTS: &str = include_str!("../../../../access-hub/api/mcp.ts");
const MCP: &str = include_str!("../../../../../../../infrastructure/platform-runtime/mcp.ts");
const HUB_ROUTES: &str = include_str!("../../../../access-hub/api/route.ts");
const HUB_RUNTIME: &str = include_str!("../../../../access-hub/api/runtime.ts");
const HUB_QUERIES: &str = include_str!("../../../../access-hub/read-model/queries.ts");
const CAPABILITY_ROUTES: &str = include_str!("../../../../account-capabilities/api/route.ts");
const KEY_ROUTES: &str = include_str!("../../../../api-keys/api/route.ts");
const KEY_STORE: &str = include_str!("../../../../api-keys/api/secret-store.ts");
const KEY_ADAPTERS: &str = include_str!("../../../../api-keys/api/secret-adapters.ts");
const DIGESTS: &str = include_str!("../../../../../support/runtime-support/secret-digests.ts");
const KEY_DOMAIN: &str = include_str!("../../../../api-keys/domain/domain.ts");
const TABLES: &str = include_str!("../../../../../support/runtime-support/schema.ts");
const KEY_QUERIES: &str = include_str!("../../../../api-keys/read-model/queries.ts");
const KEY_SCHEMA: &str = include_str!("../../../../api-keys/read-model/schema.ts");
const CONSENT_ROUTES: &str = include_str!("../../../../consents/api/route.ts");
const CONSENT_DOMAIN: &str = include_str!("../../../../consents/domain/domain.ts");
const CONSENT_SIGNED: &str = include_str!("../../../../consents/domain/registration-consent.ts");
const SIGNING: &str =
    include_str!("../../../../../support/runtime-support/registration-consent-signing.ts");
const PAYLOAD_SIGNING: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/signed-payload.ts");
const CONSENT_AUTHORITY: &str =
    include_str!("../../../../consents/domain/consent-recording-authorization.ts");
const CONSENT_PROJECTION: &str = include_str!("../../../../consents/read-model/projection.ts");
const CONSENT_QUERIES: &str = include_str!("../../../../consents/read-model/queries.ts");
const CONSENT_SCHEMA: &str = include_str!("../../../../consents/read-model/schema.ts");
const ACTIVATION_ROUTES: &str =
    include_str!("../../../../consents/api/consent-activation-route.ts");
const TERMS_ROUTES: &str = include_str!("../../../../consents/api/terms-route.ts");
const AGREEMENT_ROUTES: &str = include_str!("../../../../consents/api/agreements-route.ts");
const CONSENT_RUNTIME: &str = include_str!("../../../../consents/api/runtime.ts");
const COHORT_DOMAIN: &str = include_str!("../../../../founders-cohort/domain/domain.ts");
const COHORT_QUERIES: &str = include_str!("../../../../founders-cohort/read-model/queries.ts");
const INVITATION_ROUTES: &str = include_str!("../../../../invitations/api/route.ts");
const INVITATION_RUNTIME: &str = include_str!("../../../../invitations/api/runtime.ts");
const INVITATION_DOMAIN: &str = include_str!("../../../../invitations/domain/domain.ts");
const ACCEPTANCE: &str = include_str!("../../../../invitations/api/acceptance-operation.ts");
const INVITATION_QUERIES: &str = include_str!("../../../../invitations/read-model/queries.ts");
const INVITATION_SCHEMA: &str = include_str!("../../../../invitations/read-model/schema.ts");
const MEMBERSHIP_ROUTES: &str = include_str!("../../../../memberships/api/route.ts");
const MEMBERSHIP_READER: &str = include_str!("../../../../memberships/api/reader.ts");
const MEMBERSHIP_RUNTIME: &str = include_str!("../../../../memberships/api/runtime.ts");
const MEMBERSHIP_DOMAIN: &str = include_str!("../../../../memberships/domain/domain.ts");
const MEMBERSHIP_PROJECTION: &str =
    include_str!("../../../../memberships/read-model/projection.ts");
const MEMBERSHIP_QUERIES: &str = include_str!("../../../../memberships/read-model/queries.ts");
const MEMBERSHIP_SCHEMA: &str = include_str!("../../../../memberships/read-model/schema.ts");
const PREFERENCE_ROUTES: &str = include_str!("../../../../preferences/api/route.ts");
const PREFERENCE_RUNTIME: &str = include_str!("../../../../preferences/api/runtime.ts");
const PREFERENCE_DOMAIN: &str = include_str!("../../../../preferences/domain/domain.ts");
const PREFERENCE_QUERIES: &str = include_str!("../../../../preferences/read-model/queries.ts");
const PREFERENCE_SCHEMA: &str = include_str!("../../../../preferences/read-model/schema.ts");
const ADDRESS_ROUTES: &str = include_str!("../../../../shipping-addresses/api/route.ts");
const ADDRESS_CHECK: &str =
    include_str!("../../../../shipping-addresses/api/address-verification.ts");
const ADDRESS_ERRORS: &str = include_str!("../../../../shipping-addresses/domain/errors.ts");
const EASYPOST: &str =
    include_str!("../../../../../../../infrastructure/easypost-postage/index.ts");
const ADDRESS_QUERIES: &str = include_str!("../../../../shipping-addresses/read-model/queries.ts");
const ADDRESS_SCHEMA: &str = include_str!("../../../../shipping-addresses/read-model/schema.ts");
const USER_ROUTES: &str = include_str!("../../../../users/api/route.ts");
const CONTACT_ID: &str = include_str!("../../../../users/api/contact-method-id.ts");
const OWNERSHIP: &str = include_str!("../../../../users/api/social-login-ownership.ts");
const HOLDER: &str = include_str!("../../../../users/api/contact-method-holder.ts");
const CONTACT_PROOF: &str = include_str!("../../../../users/api/contact-proof.ts");
const SWITCHED_OFF: &str = include_str!("../../../../users/api/switched-off-methods.ts");
const USER_RUNTIME: &str = include_str!("../../../../users/api/runtime.ts");
const USER_DOMAIN: &str = include_str!("../../../../users/domain/domain.ts");
const USER_QUERIES: &str = include_str!("../../../../users/read-model/queries.ts");
const USER_SCHEMA: &str = include_str!("../../../../users/read-model/schema.ts");
const SHOWN: &str = include_str!("../../../../../support/shell-support/current-actor-display.ts");
const COMMANDS: &str =
    include_str!("../../../../../../../contracts/event-core/aggregate-command-handler.ts");
const COMMON: &str = include_str!("../../../../../support/runtime-support/common.ts");
const LISTS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/list-query.ts");
const EVENT_STORE: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/event-store.ts");
const IDS: &str = include_str!("../../../../../../../contracts/http/typed-id.ts");
const TYPED_IDS: &str = include_str!("../../../../../../../contracts/primitives/typed-ids.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/identity.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const CAPABILITY_DOMAIN: &str = include_str!("../../../../account-capabilities/domain/domain.ts");
const CAPABILITY_RUNTIME: &str = include_str!("../../../../account-capabilities/api/runtime.ts");
const CAPABILITY_AUTHORITY: &str =
    include_str!("../../../../account-capabilities/api/authority.ts");
const CAPABILITY_ADMISSION: &str =
    include_str!("../../../../account-capabilities/api/admission.ts");
const CAPABILITY_CHANGES: &str =
    include_str!("../../../../account-capabilities/api/administration.ts");
const PREFERENCE_ATTEMPTS: &str = include_str!("../../../../preferences/domain/write-attempt.ts");
const PREFERENCE_COOKIE: &str = include_str!("../../../../preferences/api/color-mode-cookie.ts");
const TERMS_ACCEPTANCE: &str = include_str!("../../../../consents/read-model/terms-acceptance.ts");
const ADMINISTRATOR: &str =
    include_str!("../../../../../support/runtime-support/production-bootstrap.ts");
const NOBODY: &str = include_str!("../../../../../support/runtime-support/bootstrap-context.ts");
const HOST_CONFIG: &str =
    include_str!("../../../../../../../deployables/platform-api/src/config.ts");
const CONSENT_POLICIES: &str =
    include_str!("../../../../consents/domain/terms-of-service-policy.ts");
const TERMS_CONSENT: &str = include_str!("../../../../consents/domain/terms-of-service.ts");
const CASES: &str = include_str!("../../../../../../platform-operations/context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");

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
fn a_key_is_made_with_the_same_label() {
    let named = format!("_KEY_LABEL = \"{}\";", registration_consent::LABEL);
    assert_eq!(SIGNING.matches(&named).count(), 1);
}

/// What an agent is told, in the words it is told now.
#[test]
fn an_agent_is_refused_in_the_same_words() {
    use crate::agents;
    for (source, words) in [
        (MCP, agents::SIGNED_OUT),
        (ACCOUNT_AGENTS, agents::UNSUPPORTED),
        (ACCOUNT_AGENTS, accounts::NOT_FOUND),
        (KEY_AGENTS, api_keys::NOT_FOUND),
        (INVITATION_AGENTS, invitations::NOT_FOUND),
        (MEMBERSHIP_AGENTS, memberships::NOT_FOUND),
        (ACCOUNT_AGENTS, agents::changes::SIGNED_OUT),
        (ACCOUNT_AGENTS, agents::changes::NO_ADMIN),
        (ACCOUNT_DOMAIN, account_commands::A_HOLD),
        (USER_AGENTS, agents::changes::LAST_WAY),
        (INVITATION_AGENTS, agents::changes::NO_SUCH_ROLE),
        (INVITATION_AGENTS, agents::changes::NO_SUCH_END),
        (INVITATION_AGENTS, invitations::OVER),
        (MEMBERSHIP_AGENTS, agents::changes::NO_SUCH_ROLE),
        (MEMBERSHIP_AGENTS, agents::changes::BY_PEOPLE_ALONE),
        (MEMBERSHIP_AGENTS, agents::changes::ABOVE),
        (MEMBERSHIP_AGENTS, agents::changes::LAST_OWNER),
        (ATTEMPT_FENCES, agents::changes::UNSURE),
        (HUB_AGENTS, accounts::NOT_FOUND),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            ACCOUNT_AGENTS,
            "function requiredString(",
            "\nfunction optionalString(",
            0x4153_e903_5eb4_3d27,
        ),
        (
            ACCOUNT_AGENTS,
            "function enumString<",
            "\nexport function createAccountMcpHandlers(",
            0x34b1_54b1_c222_bfec,
        ),
        (
            ACCOUNT_AGENTS,
            "  const updateAccountProfile: McpToolHandler",
            "\n  const readAccountResource: McpResourceHandler",
            0x809d_c02d_76c5_f5eb,
        ),
        (
            USER_AGENTS,
            "function requirePlatformAdmin(",
            "\nfunction optionalString(",
            0xfde6_82e4_95a1_56c5,
        ),
        (
            USER_AGENTS,
            "function enumString<",
            "\nexport function createUserMcpHandlers(",
            0xb9ad_93fa_f128_beab,
        ),
        (
            USER_AGENTS,
            "  const updateUserProfile: McpToolHandler",
            "\n  return {",
            0xd5cf_d548_a937_a26f,
        ),
        (
            KEY_AGENTS,
            "  const revokeApiKey: McpToolHandler",
            "\n  return {",
            0xae7c_589b_db31_6999,
        ),
        (
            INVITATION_AGENTS,
            "function requiredString(",
            "\nfunction canManageInvitation(",
            0xc187_e624_2fe2_e466,
        ),
        (
            INVITATION_AGENTS,
            "function assignmentAuthority(",
            "\nexport function createInvitationMcpHandlers(",
            0xdcf0_6476_81ac_6025,
        ),
        (
            INVITATION_AGENTS,
            "  const createInvitation: McpToolHandler",
            "\n  const createAndSendInvitation: McpToolHandler",
            0x71b1_426b_0acb_3991,
        ),
        (
            INVITATION_AGENTS,
            "  const resendInvitation: McpToolHandler",
            "\n  const resendAndSendInvitation: McpToolHandler",
            0x469c_4f52_668a_8e03,
        ),
        (
            INVITATION_AGENTS,
            "  const cancelInvitation: McpToolHandler",
            "\n  return {",
            0xa3bb_d228_43cd_872b,
        ),
        (
            MEMBERSHIP_AGENTS,
            "function requiredString(",
            "\nfunction canManageMembership(",
            0xd42e_9021_2867_903d,
        ),
        (
            MEMBERSHIP_AGENTS,
            "function requireManageableMembership(",
            "\nexport function createMembershipMcpHandlers(",
            0xf10e_261c_a9de_9d2f,
        ),
        (
            MEMBERSHIP_AGENTS,
            "  const loadMembership = async (",
            "\n  const loadMembershipForRead = async (",
            0xa579_52c5_241d_391f,
        ),
        (
            MEMBERSHIP_AGENTS,
            "  const changeMembershipRole: McpToolHandler",
            "\n  return {",
            0xc297_88dc_de39_e639,
        ),
        (
            ACCOUNT_AGENTS,
            "function accountUriParts(",
            "\nfunction requiredString(",
            0xf327_f35f_c21e_f6e9,
        ),
        (
            ACCOUNT_AGENTS,
            "function optionalString(",
            "\nfunction enumString<",
            0x3f94_baff_6b16_8ec5,
        ),
        (
            ACCOUNT_AGENTS,
            "  const getAccount: McpToolHandler",
            "\n  const updateAccountProfile: McpToolHandler",
            0xd48b_c2e1_12ab_8720,
        ),
        (
            ACCOUNT_AGENTS,
            "  const readAccountResource: McpResourceHandler",
            "",
            0x34a4_e20f_620a_00bf,
        ),
        (
            USER_AGENTS,
            "function requireOperator(",
            "\nfunction requirePlatformAdmin(",
            0x984a_b9d6_0a1c_71fe,
        ),
        (
            USER_AGENTS,
            "function optionalString(",
            "\nfunction enumString<",
            0x0fc8_9a7a_4466_191c,
        ),
        (
            USER_AGENTS,
            "  const listUsers: McpToolHandler",
            "\n  const updateUserProfile: McpToolHandler",
            0x154b_336f_51cc_bf17,
        ),
        (
            KEY_AGENTS,
            "function requireOperator(",
            "\n  const revokeApiKey: McpToolHandler",
            0xc2e4_cb63_e4b2_9dd2,
        ),
        (
            INVITATION_AGENTS,
            "function requireOperator(",
            "\nfunction requiredString(",
            0x17f9_7e8a_9211_2712,
        ),
        (
            INVITATION_AGENTS,
            "function canManageInvitation(",
            "\nfunction assignmentAuthority(",
            0xc807_2a39_179d_26f2,
        ),
        (
            INVITATION_AGENTS,
            "  const loadInvitation = async (",
            "\n  const resendInvitation: McpToolHandler",
            0xa3ea_8002_f744_e22c,
        ),
        (
            INVITATION_AGENTS,
            "  const getInvitation: McpToolHandler",
            "\n  const cancelInvitation: McpToolHandler",
            0xa01c_01cf_c45b_e3f0,
        ),
        (
            MEMBERSHIP_AGENTS,
            "function requireViewer(",
            "\nfunction requiredString(",
            0x6cb9_0b3f_b3e9_839c,
        ),
        (
            MEMBERSHIP_AGENTS,
            "function canManageMembership(",
            "\nfunction requireManageableMembership(",
            0x407c_36ae_cdce_0c1a,
        ),
        (
            MEMBERSHIP_AGENTS,
            "  const loadMembershipForRead = async (",
            "\n  const changeMembershipRole: McpToolHandler",
            0x9990_375d_d6c9_af63,
        ),
        (
            HUB_AGENTS,
            "function requireOperator(",
            "",
            0xd35d_bd07_78ad_9fa1,
        ),
        (
            MCP,
            "export function ensureMcpActorAccount(",
            "\n}\n",
            0x07f6_7b6a_0c09_1dee,
        ),
        (
            MCP,
            "async function admitMcpCapability(",
            "\n}\n",
            0x424d_3363_ca12_60dc,
        ),
        (
            CONSENT_SIGNED,
            "export const REGISTRATION_CONSENT_BUNDLE_KEY = ",
            "",
            0x4b44_1a55_5edd_caa5,
        ),
        (
            SIGNING,
            "const REGISTRATION_CONSENT_SIGNING_KEY_LABEL = ",
            "",
            0x725a_b216_c4a6_aaef,
        ),
        (
            PAYLOAD_SIGNING,
            "export type SigningKeySet =",
            "",
            0xcbf9_42dc_b645_d1ba,
        ),
        (
            API,
            "  app.get(\"/internal/auth/registration-consent\",",
            "\n  });\n",
            0x44a7_dfa0_568b_9bb4,
        ),
        (
            API,
            "function requirePermission(",
            "\n}\n",
            0x55aa_dc3e_c84b_0a58,
        ),
        (
            API,
            "async function getCurrentActorMembershipDisplay(",
            "\n}\n",
            0xb9aa_4a18_9b54_f5e3,
        ),
        (
            API,
            "  app.get(\"/current-actor-display\", async (c) => {",
            "\n  });\n",
            0xfb55_53c2_503d_c5d0,
        ),
        (
            API,
            "export function normalizeAccountDisplayNameKey(",
            "\n}\n",
            0x42d8_15ea_edc9_8fca,
        ),
        (
            API,
            "async function reservePersonalAccountDisplayName(",
            "\n}\n",
            0x2b63_9234_61d4_22b0,
        ),
        (
            API,
            "async function reclaimStrandedDisplayNameReservation(",
            "\n}\n",
            0x6a3b_579b_beca_d12e,
        ),
        (
            API,
            "async function releaseUnclaimedDisplayNameReservation(",
            "\n}\n",
            0x36bf_132f_802c_dd0f,
        ),
        (
            API,
            "const accountRegistrationHistory: ",
            "async function readRegistrationParticipant<",
            0x70fd_a22f_3c0a_3702,
        ),
        (
            API,
            "async function readRegistrationParticipant<",
            "\n}\n",
            0x72a5_0e8c_ed85_d21d,
        ),
        (
            API,
            "async function createGuestAccountForAuth(",
            "\n}\n",
            0x95f0_832c_da4a_4407,
        ),
        (
            API,
            "async function createUserForAuth(",
            "\n}\n",
            0xf1ee_e611_d90f_9370,
        ),
        (
            API,
            "async function grantGuestAccountForAuth(",
            "\n}\n",
            0x20aa_49c1_5941_fbd4,
        ),
        (
            API,
            "  app.post(\"/internal/auth/guest-accounts\", async (c) => {",
            "\n  });\n",
            0x7cf2_cec8_9d18_2c58,
        ),
        (
            API,
            "  app.post(\"/internal/auth/users\", async (c) => {",
            "\n  });\n",
            0x4192_2455_92f9_b9a1,
        ),
        (
            API,
            "  app.post(\"/internal/auth/guest-accounts/:id/claim\", async (c) => {",
            "\n  });\n",
            0x7f2e_f765_86c4_4faf,
        ),
        (
            API,
            "async function createPersonalIdentityForAuth(",
            "\n}\n",
            0x00f6_d331_6e1b_ef34,
        ),
        (
            API,
            "async function planPersonalIdentityRegistration(",
            "\n}\n",
            0xe99f_73ea_b015_d481,
        ),
        (
            API,
            "function registrationUserContactAgrees(",
            "\n}\n",
            0xa387_e335_fdf4_4f9a,
        ),
        (
            API,
            "async function appendPersonalIdentityRegistration(",
            "\n}\n",
            0x1782_86ba_3af9_4ae8,
        ),
        (
            API,
            "async function enableSmsCodeForAuth(",
            "\n}\n",
            0xb789_a3f4_cd87_7a3b,
        ),
        (
            API,
            "async function verifyContactMethodForAuth(",
            "\n}\n",
            0xaab7_deae_37d0_93ff,
        ),
        (
            API,
            "  app.post(\"/internal/auth/personal-identities\", async (c) => {",
            "\n  });\n",
            0x1619_a57a_fa00_6b62,
        ),
        (
            API,
            "  app.post(\"/internal/auth/users/:id/sms-code\", async (c) => {",
            "\n  });\n",
            0xf46f_66b4_aff5_6e63,
        ),
        (
            API,
            "  app.post(\"/internal/auth/users/:id/phone-verification\", async (c) => {",
            "\n  });\n",
            0xcdcb_e286_7dc0_533e,
        ),
        (
            API,
            "  app.get(\"/internal/auth/users/:id/contact-proof\", async (c) => {",
            "\n  });\n",
            0xe5f3_be78_6f77_23d2,
        ),
        (
            API,
            "  app.post(\"/internal/auth/users/:id/agent-grants/end\", async (c) => {",
            "\n  });\n",
            0x2efa_d01d_8864_e3e0,
        ),
        (
            REGISTRATION,
            "export const REGISTRATION_OPERATION_KEY_NAMESPACE = ",
            "",
            0x9f2a_6b1f_86ca_8f9e,
        ),
        (
            LIFECYCLE,
            "export async function appendRegistrationCompleted(",
            "\n}\n",
            0x859a_72e9_e26a_19ea,
        ),
        (
            LIFECYCLE,
            "export async function appendOnboardingCompleted(",
            "\n}\n",
            0x621d_a94c_97c8_4e18,
        ),
        (
            LIFECYCLE,
            "async function appendLifecycleEvent(",
            "",
            0x941a_39a8_bec9_8d90,
        ),
        (
            BUNDLES,
            "export function bindRegistrationConsentSubject(",
            "\n}\n",
            0x50fe_290e_c269_7d87,
        ),
        (
            BUNDLES,
            "export function isConsentActivatablePublication(",
            "\n}\n",
            0x4b6a_f10e_bc94_d90d,
        ),
        (
            API,
            "async function enablePasswordCredentialForAuth(",
            "\n}\n",
            0x0c54_5236_0846_d233,
        ),
        (
            API,
            "  app.post(\"/internal/auth/users/:id/password-credential\", async (c) => {",
            "\n  });\n",
            0x502e_e6ff_842a_edcd,
        ),
        (
            API,
            "async function registerPasskeyCredentialForAuth(",
            "\n}\n",
            0x63fd_c5ec_0ad1_d8fe,
        ),
        (
            API,
            "async function disablePasskeySignInForAuth(",
            "\n}\n",
            0x5023_03f7_30a3_483e,
        ),
        (
            API,
            "  app.post(\"/internal/auth/users/:id/passkey-credential\", async (c) => {",
            "\n  });\n",
            0x1677_0891_e392_738b,
        ),
        (
            API,
            "  app.post(\"/internal/auth/users/:id/passkey-credential/disable\", async (c) => {",
            "\n  });\n",
            0x26f7_20eb_7ccb_70bc,
        ),
        (
            API,
            "  app.post(\"/internal/auth/social-login-subjects/resolve\", async (c) => {",
            "\n  });\n",
            0xe11d_40b3_ff38_c348,
        ),
        (
            API,
            "  app.post(\"/internal/auth/users/:id/social-login-link\", async (c) => {",
            "\n  });\n",
            0xe586_376a_a706_bd4f,
        ),
        (
            OWNERSHIP,
            "export function parseSocialLoginLinkBody(",
            "\n}\n",
            0xcc8c_178b_53cc_c4da,
        ),
        (
            OWNERSHIP,
            "export async function linkSocialLogin(",
            "\n}\n",
            0x09aa_3230_50c2_d002,
        ),
        (
            USER_DOMAIN,
            "    case \"LinkSocialLogin\": {\n      requireCreatedUser",
            "\n    }\n",
            0x8701_2acf_c8e2_eaeb,
        ),
        (
            OWNERSHIP,
            "const SOCIAL_LOGIN_LINKED = ",
            "\nconst SIGNAL_USER_ID_LIMIT",
            0x4843_4fb2_11fe_818a,
        ),
        (
            OWNERSHIP,
            "export function socialLoginLinkKey(",
            "\n}\n",
            0xe580_8e68_2f96_9b09,
        ),
        (
            OWNERSHIP,
            "function boundedString(",
            "\n}\n",
            0x7be1_f3ed_6209_9eb5,
        ),
        (
            OWNERSHIP,
            "export function parseSocialLoginResolveBody(",
            "\n}\n",
            0xdd27_1536_beee_9a1f,
        ),
        (
            OWNERSHIP,
            "function stringList(",
            "\n}\n",
            0x8926_1772_728e_31e3,
        ),
        (
            OWNERSHIP,
            "function readClaim(",
            "\n}\n",
            0x8a99_5957_1a16_a82f,
        ),
        (
            OWNERSHIP,
            "function readLinkFact(",
            "\n}\n",
            0x1d0d_b073_d3c8_0c1f,
        ),
        (
            OWNERSHIP,
            "async function readCatchUpHorizon(",
            "\n}\n",
            0x8723_5c7a_edca_9ef2,
        ),
        (
            OWNERSHIP,
            "export async function catchUpSocialLoginOwnership(",
            "\n}\n",
            0xcb57_4a36_c34d_3291,
        ),
        (
            OWNERSHIP,
            "async function hasLinkHistoryPastHorizon(",
            "\n}\n",
            0xedf3_a0ca_796c_95d6,
        ),
        (
            OWNERSHIP,
            "const CATCH_UP_SCOPE = ",
            "\n",
            0x886a_9e4a_61d7_78b6,
        ),
        (
            OWNERSHIP,
            "export async function resolveSocialLoginSubject(",
            "\n}\n",
            0x61e1_3038_f130_ab40,
        ),
        (
            EVENT_STORE,
            "export function gapSafeHeadSql(",
            "\n}\n",
            0x4a0f_1039_1bf0_7f65,
        ),
        (
            USER_DOMAIN,
            "    case \"AttachPasswordCredential\":\n",
            "    case \"LinkSocialLogin\": {\n",
            0x3770_5c01_50f2_512b,
        ),
        (
            API,
            "  app.get(\"/founders-cohort\", ",
            "\n",
            0x3ba1_2325_083c_4c81,
        ),
        (
            SHOWN,
            "export function buildCurrentActorDisplay(",
            "",
            0xe14d_d227_d036_d87f,
        ),
        (
            ACCOUNT_ROUTES,
            "function canManageAccount(",
            "\n}\n",
            0xb28f_d0e2_a790_b041,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xb1f1_6c10_739c_03cc,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x27b8_bfaa_e47d_17a4,
        ),
        (
            ACCOUNT_RUNTIME,
            "function accountRowFromState(",
            "\n}\n",
            0x82bc_7322_49e9_b738,
        ),
        (
            ACCOUNT_RUNTIME,
            "    getAccountForRead: async (",
            "\n    },\n",
            0x8387_6470_ad38_1485,
        ),
        (
            ACCOUNT_QUERIES,
            "export const accountPublicColumns =",
            "",
            0x849b_f734_5248_beb1,
        ),
        (LISTS, "const defaultListLimit =", "", 0x2fc0_8bfd_251e_2a6d),
        (
            IDS,
            "export function parseTypedIdBoundary<",
            "\n}\n",
            0x6848_9291_50d0_3423,
        ),
        (
            ADDRESS_ROUTES,
            "function canAccessAccount(",
            "\n}\n",
            0xd58e_01cf_a26c_6c93,
        ),
        (
            ADDRESS_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xa157_492d_4977_87fe,
        ),
        (
            ADDRESS_QUERIES,
            "export async function listShippingAddresses(",
            "\n}\n",
            0x861b_c98f_2f25_44da,
        ),
        (
            COHORT_QUERIES,
            "export async function getFoundersCohortCount(",
            "\n}\n",
            0xd861_d079_1a51_c635,
        ),
        (
            CONSENT_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x7263_5d82_1c20_aef6,
        ),
        (
            CONSENT_QUERIES,
            "export async function listConsents(",
            "\n}\n",
            0x7d3f_01d2_1173_6b00,
        ),
        (
            INVITATION_ROUTES,
            "function canManageInvitation(",
            "\n}\n",
            0x30cb_c07c_863e_56e6,
        ),
        (
            INVITATION_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x4186_65d8_027c_4616,
        ),
        (
            INVITATION_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xf151_f737_3854_9ad2,
        ),
        (
            INVITATION_RUNTIME,
            "function invitationRowFromState(",
            "\n}\n",
            0x5789_c2d1_13e2_300a,
        ),
        (
            INVITATION_RUNTIME,
            "    getInvitationForRead: async (",
            "\n    },\n",
            0xa9c0_b050_368d_d785,
        ),
        (
            INVITATION_DOMAIN,
            "export const evolveInvitation:",
            "\n};\n",
            0x9c6c_bbe4_4164_c98c,
        ),
        (
            INVITATION_QUERIES,
            "export async function listInvitations(",
            "\n}\n",
            0xee41_f3bc_762b_a07e,
        ),
        (
            INVITATION_QUERIES,
            "export async function getInvitation(",
            "\n}\n",
            0xb94b_9dda_b137_1bd5,
        ),
        (
            MEMBERSHIP_ROUTES,
            "function canManageMembership(",
            "\n}\n",
            0x407d_2958_8488_f120,
        ),
        (
            MEMBERSHIP_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xa001_8e6f_fc1e_a57c,
        ),
        (
            MEMBERSHIP_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xbab6_1b24_4a87_4789,
        ),
        (
            MEMBERSHIP_READER,
            "export function membershipReader(",
            "\n}\n",
            0x8580_2830_0912_e8b6,
        ),
        (
            MEMBERSHIP_READER,
            "export function membershipForReader(",
            "\n}\n",
            0xec3c_e8a1_780a_7902,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export function withholdMemberContacts<",
            "\n}\n",
            0x7940_f386_3d0c_26be,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export function seesFormerMembers(",
            "\n}\n",
            0x47e7_957c_d50f_9c77,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export async function listMemberships(",
            "\n}\n",
            0x2ca0_0f8f_ae91_f42c,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export async function getMembership(",
            "\n}\n",
            0x19e1_2f43_19f0_604e,
        ),
        (
            MEMBERSHIP_RUNTIME,
            "    getMembershipState: async (",
            "\n    },\n",
            0x1f5d_120a_8dc4_8ab1,
        ),
        (
            MEMBERSHIP_DOMAIN,
            "export const evolveMembership:",
            "\n};\n",
            0x7674_9314_1304_b6d9,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export async function getActiveMembershipForUserAccount(",
            "\n}\n",
            0x2872_fe14_bb15_9328,
        ),
        (
            PREFERENCE_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x52ea_a510_45c7_1864,
        ),
        (
            PREFERENCE_QUERIES,
            "export async function getUserPreferences(",
            "\n}\n",
            0xa573_1896_79dd_6cf5,
        ),
        (
            USER_ROUTES,
            "function canManageUser(",
            "\n}\n",
            0x3bbf_dc2f_b9dc_6812,
        ),
        (
            USER_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x40c3_1ea5_212a_d52d,
        ),
        (
            USER_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x9b6c_a61b_075a_d6af,
        ),
        (
            USER_QUERIES,
            "export async function listUsers(",
            "\n}\n",
            0x636d_61bd_ae1b_bf78,
        ),
        (
            USER_RUNTIME,
            "    getUserState: async (",
            "\n    },\n",
            0x4cd1_5237_2f1a_277f,
        ),
        (
            USER_DOMAIN,
            "export const evolveUser:",
            "\n};\n",
            0xb664_1607_41cb_47c5,
        ),
        (
            USER_QUERIES,
            "export async function getUser(",
            "\n}\n",
            0x0b7e_2cb5_5321_bddd,
        ),
        (
            HUB_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x8d1e_3912_b410_f8da,
        ),
        (
            HUB_ROUTES,
            "  app.get(\"/accounts/:accountId\", async (c) => {",
            "\n  });\n",
            0x4fc1_0750_ee61_b3b9,
        ),
        (
            HUB_ROUTES,
            "  app.get(\"/users/:userId/account\", async (c) => {",
            "\n  });\n",
            0x9e6f_f509_c231_d86a,
        ),
        (
            HUB_RUNTIME,
            "const MAX_FOCUS_ID_LENGTH =",
            "",
            0xdb6a_43e1_0df7_244e,
        ),
        (
            HUB_QUERIES,
            "const attentionLimit =",
            "",
            0x58ad_173e_bcde_4927,
        ),
        (
            KEY_ROUTES,
            "function canManageApiKey(",
            "\n}\n",
            0xcdbe_470a_8f5f_3f90,
        ),
        (
            KEY_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x3187_70d9_1aae_d155,
        ),
        (
            KEY_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xd262_5d8d_2081_8d9e,
        ),
        (
            KEY_QUERIES,
            "export async function listApiKeys(",
            "",
            0x452d_0937_361a_21a2,
        ),
        (
            API,
            "  app.get(\"/account-management/attempts\", async (c) => {",
            "\n  });\n",
            0x4565_cc1f_ba2f_767d,
        ),
        (
            ATTEMPT_ROUTES,
            "export async function submitAccountManagement(",
            "",
            0x92ef_ff22_5304_08e9,
        ),
        (
            ATTEMPT_RUNTIME,
            "function bindingOf(",
            "\n}\n",
            0x069b_abd1_ed06_7edd,
        ),
        (
            ATTEMPT_RUNTIME,
            "export function assertMutationPermission(",
            "\n}\n",
            0x7889_945d_1137_33ec,
        ),
        (
            ATTEMPT_RUNTIME,
            "function safeOwner(",
            "\n}\n",
            0x5d55_aac3_eabc_23ec,
        ),
        (
            ATTEMPT_RUNTIME,
            "function ownerReadDestination(",
            "\n}\n",
            0x840a_f1de_1268_0511,
        ),
        (
            ATTEMPT_RUNTIME,
            "export function createAccountManagementRuntime(",
            "\n}\n",
            0x0a50_1f59_42f0_1e8d,
        ),
        (
            ATTEMPT_RUNTIME,
            "export function validateReceiptHistory(",
            "",
            0xfb1c_3411_7da9_78f0,
        ),
        (
            ATTEMPT_FENCES,
            "export function eligibilityScopeKeys(",
            "\n}\n",
            0xb36d_4418_4e8a_3dc1,
        ),
        (
            ATTEMPT_FENCES,
            "  async function attempt<T>(",
            "\n        append: async",
            0x8027_8135_cb46_1ec4,
        ),
        (
            ATTEMPT_OWNERS,
            "export function ownerForRequest(",
            "\n}\n",
            0x2b57_a46e_6c1a_5d01,
        ),
        (
            ATTEMPT_OWNERS,
            "export function assertOwnerAuthorization(",
            "\n}\n",
            0x2fde_d62e_495d_57ec,
        ),
        (
            USER_ROUTES,
            "  app.put(\"/:id\", async (c) => {",
            "\n  });\n",
            0x1821_facc_49b9_3ac7,
        ),
        (
            ATTEMPT_OWNERS,
            "    case \"user\": {\n",
            "\n    }\n",
            0x1b70_573e_0b52_975b,
        ),
        (
            ATTEMPT_OWNERS,
            "export function validateOwnerHistory(",
            "\n}\n",
            0xfcdf_ce9d_6755_a0a7,
        ),
        (
            ATTEMPT_DOMAIN,
            "export function digest(",
            "",
            0x59e9_9a13_6a7e_09c8,
        ),
        (
            ATTEMPT_CONTRACT,
            "export function validateEventProofs(",
            "\n}\n",
            0xabb5_79eb_278d_4642,
        ),
        (
            ATTEMPT_CONTRACT,
            "export function closedObject(",
            "",
            0x4e69_1c87_f35f_9c95,
        ),
        (
            ATTEMPT_EVENTS,
            "type Validator =",
            "\nconst messages:",
            0x3e31_c3e1_22c3_c324,
        ),
        (
            ATTEMPT_OWNERS,
            "  const roleKey = parseGrantableRoleKey(",
            "  let events:",
            0x46ce_7326_ee25_c771,
        ),
        (
            ATTEMPT_OWNERS,
            "      if (request.action === \"create-invitation\") {\n",
            "    case \"api-key\":\n",
            0x9762_ca2e_96d7_20c3,
        ),
        (
            ATTEMPT_RUNTIME,
            "function generatedId(",
            "\n}\n",
            0xe5d0_5f9a_94fe_b26e,
        ),
        (
            ATTEMPT_RUNTIME,
            "async function assertNewEligibility(",
            "  if (owner.kind === \"membership\") {",
            0x3739_4c20_23fc_7354,
        ),
        (
            ATTEMPT_FENCES,
            "export async function lockEligibilityScopes(",
            "\n}\n",
            0xb365_6ced_0148_ac98,
        ),
        (
            ATTEMPT_EVENTS,
            "const contact = object({",
            "\n});\n",
            0xb623_c21e_f7bb_3199,
        ),
        (
            ATTEMPT_EVENTS,
            "  \"identity.user.created\": object({",
            "\n  \"identity.shipping-address.added\"",
            0x5951_2bff_8df5_5edc,
        ),
        (
            ATTEMPT_EVENTS,
            "const role = enumeration(",
            ";\n",
            0x35b1_156c_624d_cfa6,
        ),
        (
            ATTEMPT_EVENTS,
            "  \"identity.account.created\": object({",
            "\n  \"identity.membership.granted\"",
            0x809c_b018_85c1_3179,
        ),
        (
            ATTEMPT_EVENTS,
            "  \"identity.invitation.created\": object({",
            "\n  \"identity.user.created\"",
            0x8b6c_68c5_e628_a3cd,
        ),
        (
            ATTEMPT_EVENTS,
            "const redactionActionId:",
            "\n};\n",
            0xdce2_b8ea_993a_f786,
        ),
        (
            ATTEMPT_EVENTS,
            "const enforcement = object({",
            "\n\nconst schemas",
            0xec1b_cb18_8665_b9d0,
        ),
        (
            COMMON,
            "export const ROLE_KEYS =",
            ";\n",
            0x8acb_5958_553d_7fb4,
        ),
        (
            COMMON,
            "const ROLE_ASSIGNMENT_RANK = {",
            "\n}",
            0x02fc_da48_8197_3ea7,
        ),
        (
            COMMON,
            "export function parseRoleKey(",
            "\n}\n",
            0x873b_2573_7c79_88f5,
        ),
        (
            COMMON,
            "export function parseGrantableRoleKey(",
            "\n}\n",
            0xa0b4_cf68_1980_f478,
        ),
        (
            COMMON,
            "export function canAssignRole(",
            "\n}\n",
            0x8aa4_655d_f2cc_8a30,
        ),
        (
            COMMON,
            "export function assertRoleAssignmentAllowed(",
            "\n}\n",
            0x0a31_7be5_71b1_ef56,
        ),
        (
            COMMON,
            "export function normalizeEmail(",
            "\n}\n",
            0xbef9_8397_e252_318d,
        ),
        (
            INVITATION_DOMAIN,
            "    case \"CreateInvitation\":\n",
            "    case \"IssueInvitationAcceptanceToken\":\n",
            0xd90f_66cf_b6e7_7f08,
        ),
        (
            INVITATION_DOMAIN,
            "    case \"IssueInvitationAcceptanceToken\":\n",
            "    case \"CancelInvitation\":\n",
            0x6f59_6720_212b_8bdc,
        ),
        (
            INVITATION_DOMAIN,
            "export function validateInvitationAcceptanceToken(",
            "\n}\n",
            0xa8f0_0cbd_5a83_eb4e,
        ),
        (
            DIGESTS,
            "function isSha256HexDigest(",
            "",
            0x6e38_92dc_dce9_47a9,
        ),
        (
            API,
            "async function requirePendingInvitationForAuth(",
            "\n}\n",
            0x19ce_cc96_d6de_a1c3,
        ),
        (
            API,
            "async function issueInvitationAcceptanceTokenForAuth(",
            "\n}\n",
            0x954b_575d_1f94_b1ba,
        ),
        (
            API,
            "async function verifyInvitationAcceptanceTokenForAuth(",
            "\n}\n",
            0x2925_354e_05d7_181b,
        ),
        (
            API,
            "  app.post(\"/internal/auth/invitations/:id/accept\", async (c) => {",
            "\n  });\n",
            0xb2ae_0ddd_54f8_b121,
        ),
        (
            API,
            "  app.post(\"/internal/auth/invitations/:id/acceptance-authority\", async (c) => {",
            "\n  });\n",
            0xecfc_2250_de88_d5b9,
        ),
        (
            ACCEPTANCE,
            "export type InvitationAcceptanceOperation = ",
            "",
            0xa55b_f867_a8f6_d717,
        ),
        (
            API,
            "  app.post(\"/internal/auth/invitations/:id/acceptance-token\", async (c) => {",
            "\n  });\n",
            0x55b4_2286_ffae_ffce,
        ),
        (
            API,
            "  app.post(\"/internal/auth/invitations/:id/verify-acceptance-token\", async (c) => {",
            "\n  });\n",
            0xf5fe_a839_ac7f_0c3d,
        ),
        (
            INVITATION_DOMAIN,
            "    case \"CancelInvitation\":\n",
            "    case \"AcceptInvitation\":\n",
            0x944c_e33d_fade_e06e,
        ),
        (
            INVITATION_DOMAIN,
            "function requirePendingInvitation(",
            "\n}\n",
            0x2b4e_bb16_997c_57b8,
        ),
        (
            INVITATION_ROUTES,
            "  app.post(\"/\",",
            "\n  });\n",
            0x8079_24cd_270a_1280,
        ),
        (
            INVITATION_ROUTES,
            "  app.post(\"/:id/resend\",",
            "\n  });\n",
            0x53b3_3392_aabd_eb44,
        ),
        (
            INVITATION_ROUTES,
            "  app.post(\"/:id/cancel\",",
            "\n  });\n",
            0xd7f7_c428_874c_e0fd,
        ),
        (
            SAFEGUARD,
            "export function assertSafeDisplayName(",
            "",
            0x2518_b368_872f_851e,
        ),
        (
            ACCOUNT_DOMAIN,
            "    case \"UpdateAccountProfile\": {\n",
            "\n    }\n",
            0x1935_cb4e_b511_cc37,
        ),
        (
            ACCOUNT_DOMAIN,
            "function requiredProfileLabel(",
            "\n}\n",
            0x3e51_dfa0_7ba7_3386,
        ),
        (
            ATTEMPT_OWNERS,
            "    case \"account\": {\n",
            "\n    }\n",
            0x58c3_3345_3d9a_7c3d,
        ),
        (
            ATTEMPT_OWNERS,
            "      if (request.action === \"default\")",
            "      else {\n",
            0x4298_f378_35e3_994e,
        ),
        (
            ATTEMPT_EVENTS,
            "const messages:",
            "\nconst role =",
            0x062e_94a2_d109_94f9,
        ),
        (
            ATTEMPT_EVENTS,
            "  \"identity.shipping-address.added\": object({",
            "\n};\n",
            0x346a_d970_7b3c_8afd,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.put(\"/:id\",",
            "\n  });\n",
            0x533c_fc8d_7e4f_bd2b,
        ),
        (
            ADDRESS_ROUTES,
            "type AddressBody =",
            "function canAccessAccount(",
            0xd44b_454b_6594_d4ef,
        ),
        (
            ADDRESS_ROUTES,
            "  app.post(\"/\",",
            "\n  });\n",
            0x5604_4aa4_685b_b1db,
        ),
        (
            ADDRESS_ROUTES,
            "  app.put(\"/:shippingAddressId\",",
            "\n  });\n",
            0xe872_d31b_6707_c284,
        ),
        (
            ADDRESS_CHECK,
            "export type AddressVerificationDecision =",
            "",
            0x90dc_1502_7545_058b,
        ),
        (
            ADDRESS_ERRORS,
            "export const SHIPPING_ADDRESS_REQUIRED_MESSAGES =",
            "",
            0xbdc3_505b_7073_1abe,
        ),
        (
            ADDRESS_DOMAIN,
            "function normalizeOptionalText(",
            "function activeAddresses(",
            0xb122_0e0a_cf99_376c,
        ),
        (
            ADDRESS_DOMAIN,
            "function requireAccount(",
            "function newestActiveFallback(",
            0x85e2_cad2_f254_473e,
        ),
        (
            ADDRESS_DOMAIN,
            "    case \"AddShippingAddress\": {\n",
            "    case \"SetDefaultShippingAddress\": {\n",
            0xcce2_360e_53f3_27f1,
        ),
        (
            ATTEMPT_OWNERS,
            "    case \"shipping-address-book\": {\n",
            "\n    }\n",
            0xf2d9_a7fa_71d4_6bd7,
        ),
        (
            EASYPOST,
            "function normalizeAddress(",
            "\n}\n",
            0x4b52_db99_4064_82b7,
        ),
        (
            EASYPOST,
            "function postageAddressFromEasyPost(",
            "/** EasyPost's names, in lower case,",
            0x364a_dc0c_d85c_eb7b,
        ),
        (
            EASYPOST,
            "    async verifyAddress(request) {",
            "\n    },\n",
            0xad92_1eab_62b5_39c6,
        ),
        (
            ADDRESS_ROUTES,
            "function accountIdParam(",
            "\n}\n",
            0x691e_a137_2182_d940,
        ),
        (
            ADDRESS_ROUTES,
            "  app.post(\"/:shippingAddressId/default\",",
            "\n  });\n",
            0xecf5_e4c2_5da3_7ab4,
        ),
        (
            ADDRESS_ROUTES,
            "  app.post(\"/:shippingAddressId/archive\",",
            "\n  });\n",
            0x1bde_8194_2c74_d8bd,
        ),
        (
            ADDRESS_DOMAIN,
            "function activeAddresses(",
            "\n}\n",
            0x0543_5e3f_b500_2914,
        ),
        (
            ADDRESS_DOMAIN,
            "function newestActiveFallback(",
            "\n}\n",
            0xc887_e9d6_d776_2da8,
        ),
        (
            ADDRESS_DOMAIN,
            "    case \"SetDefaultShippingAddress\": {\n",
            "    default:\n",
            0xb5f7_da3f_c5da_45fc,
        ),
        (
            ADDRESS_DOMAIN,
            "function applyDefaultSelection(",
            "",
            0xcdc4_9524_df15_83a3,
        ),
        (
            EPOCHS,
            "export const identityAuthorityEventClassification = {",
            "\n} satisfies",
            0x4dd0_188c_86ec_1974,
        ),
        (
            EPOCHS,
            "    async enroll(",
            "\n    },\n",
            0xb28d_1dc4_8ad4_53e4,
        ),
        (
            FRESHNESS,
            "function encodeReceiptSources(",
            "\n}\n",
            0x038c_6887_6877_89e3,
        ),
        (
            FRESHNESS,
            "export function encodeFreshWriteReceipt(",
            "\n}\n",
            0xbe1d_b7f1_bb49_6c5e,
        ),
        (
            FRESHNESS,
            "export function appendFreshWriteTokenFromSources(",
            "\n}\n",
            0xac9a_e03b_f7a2_87c0,
        ),
        (
            FRESHNESS,
            "function freshWriteReceiptFromMetadataSources(",
            "\n}\n",
            0x2dda_98a6_5536_9c60,
        ),
        (
            USER_DOMAIN,
            "    case \"UpdateUserProfile\":\n",
            "\n      ];\n",
            0x29ab_e064_6217_10d8,
        ),
        (
            USER_DOMAIN,
            "function requiredDisplayName(",
            "\n}\n",
            0x2be0_7fd6_d6a6_f089,
        ),
        (
            REPORT_ROUTES,
            "function readTargetId(",
            "",
            0xc234_72c2_c61f_dc54,
        ),
        (
            REPORT_RUNTIME,
            "const received =",
            "",
            0x7b3c_c737_2ab0_be4f,
        ),
        (
            REPORT_SCHEMA,
            "// A private attempt binding",
            "",
            0xffcb_2267_170a_cc18,
        ),
        (
            REPORT_DOMAIN,
            "export function parseAccountProfileReportSubmission(",
            "",
            0xd09a_8bd8_7fce_c400,
        ),
        (
            PAYLOADS,
            "const accountProfileReportKeys = [",
            "\n}\n",
            0xfa8c_8dd5_4d43_c5e8,
        ),
        (
            TYPED_IDS,
            "export function parseAccountId(",
            "\n}\n",
            0x5e94_bbaf_df80_4b51,
        ),
        (
            CONSENT_ROUTES,
            "  app.post(\"/:id/withdraw\",",
            "\n  });\n",
            0x2c02_73fd_4507_34ea,
        ),
        (
            CONSENT_DOMAIN,
            "    case \"WithdrawConsent\":\n",
            "    default:\n",
            0xf6a4_3022_00fb_e82d,
        ),
        (
            CONSENT_DOMAIN,
            "export const decideAuthorizedConsent:",
            "",
            0xb57c_a4b8_32e7_e904,
        ),
        (
            CONSENT_AUTHORITY,
            "const sharedUserIds =",
            "\n\n",
            0xa279_06e5_4cfd_0867,
        ),
        (
            CONSENT_AUTHORITY,
            "export function authorizeConsentForActor(",
            "\n}\n",
            0xcaf9_3717_0047_c6cb,
        ),
        (
            CONSENT_AUTHORITY,
            "export function assertConsentCommandAuthorization(",
            "\n}\n",
            0x3a42_7aad_998e_53fc,
        ),
        (
            CONSENT_AUTHORITY,
            "function assertActorSubjectMatches(",
            "\n}\n",
            0x5f7e_5fc2_b1d1_c5ff,
        ),
        (
            CONSENT_AUTHORITY,
            "function assertSubjectIsNotShared(",
            "\n}\n",
            0x6125_5410_4774_442a,
        ),
        (
            ATTEMPT_OWNERS,
            "    case \"consent\":\n      events =",
            "      break;\n",
            0xecf1_0c5d_f1a9_485c,
        ),
        (
            ATTEMPT_RUNTIME,
            "  if (owner.kind === \"consent\") {",
            "\n}\n",
            0x4a26_c56b_5198_d531,
        ),
        (
            ATTEMPT_FENCES,
            "function readIdentityHorizon(",
            "\n}\n",
            0x36e0_7ae6_5217_4e29,
        ),
        (
            ATTEMPT_FENCES,
            "        projectionPredicate: async (",
            "\n        },\n",
            0xe5b3_8cc1_760c_fb8d,
        ),
        (
            ATTEMPT_EVENTS,
            "const consentFields = {",
            "\n};\n",
            0xc9ba_34c0_b8db_e12e,
        ),
        (
            ATTEMPT_EVENTS,
            "  \"identity.consent.recorded\": object({",
            "\n  \"identity.api-key.created\"",
            0x6c79_7fa6_4e8e_9ccf,
        ),
        (
            PREFERENCE_RUNTIME,
            "  const load = async (",
            "\n  };\n",
            0xd0d9_7cb7_bd0f_a9c9,
        ),
        (
            PREFERENCE_RUNTIME,
            "    getUserPreferences: async (",
            "\n    },\n",
            0x79ad_c361_409b_ba2d,
        ),
        (
            PREFERENCE_DOMAIN,
            "export function canonicalPreferences(",
            "\n}\n",
            0xcef1_2e15_a670_705b,
        ),
        (
            PREFERENCE_DOMAIN,
            "export function canonicalPreferenceChanges(",
            "\n}\n",
            0xa04c_970a_537a_15aa,
        ),
        (
            MEMBERSHIP_ROUTES,
            "function canChangeMember(",
            "\n}\n",
            0x7311_c7f8_5eb5_b273,
        ),
        (
            MEMBERSHIP_ROUTES,
            "function canAssignRequestedRole(",
            "function lastOwnerConflict(",
            0x2cc7_4ce4_66dc_fe07,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export async function countActiveOwnersForAccount(",
            "\n}\n",
            0x7a26_d4e5_f141_beaf,
        ),
        (
            CONSENT_QUERIES,
            "const isCurrent = ",
            "END`;",
            0x78a6_3e01_8500_5f03,
        ),
        (
            CONSENT_QUERIES,
            "export async function getConsent(",
            "\n}\n",
            0xbc15_4d86_7afc_07f6,
        ),
        (
            CONSENT_AUTHORITY,
            "export function assertConsentAuthorizationForContext(",
            "\n}\n",
            0x5df6_c326_c344_b22a,
        ),
        (
            ATTEMPT_FENCES,
            "async function enforceLegacyEligibility(",
            "",
            0xb7be_6a73_e03e_994a,
        ),
        (
            MEMBERSHIP_ROUTES,
            "  app.put(\"/:id/role\",",
            "\n  });\n",
            0x4c97_8d88_b72f_4be4,
        ),
        (
            MEMBERSHIP_ROUTES,
            "  app.post(\"/:id/revoke\",",
            "\n  });\n",
            0xc483_4887_d5a6_159d,
        ),
        (
            MEMBERSHIP_ROUTES,
            "  app.post(\"/:id/reinstate\",",
            "\n  });\n",
            0x09ac_84c4_2b73_cebf,
        ),
        (
            ATTEMPT_OWNERS,
            "    case \"membership\": {\n",
            "\n    }\n",
            0x3d47_bac9_0fd9_08a1,
        ),
        (
            ATTEMPT_RUNTIME,
            "  if (owner.kind === \"membership\") {",
            "\n  }\n",
            0x4182_8031_115d_906e,
        ),
        (
            ATTEMPT_FENCES,
            "  async function transaction<T>(",
            "\n  async function attempt<T>(",
            0x6de1_6faf_693b_b853,
        ),
        (
            ATTEMPT_FENCES,
            "      if (error instanceof IdentityClosureRequired) {",
            "\n  async function append(",
            0xac1a_f9ea_6df4_54ba,
        ),
        (
            EPOCHS,
            "export function createIdentityOwnerEpochs(",
            "    async enroll(",
            0x7cca_28d1_2fe6_a130,
        ),
        (
            MEMBERSHIP_DOMAIN,
            "export const decideMembership:",
            "",
            0x604a_cd46_1078_0cb0,
        ),
        (
            COMMON,
            "export function canManageRole(",
            "\n}\n",
            0x9fcd_b621_2c88_3db2,
        ),
        (
            COMMANDS,
            "export function createAggregateCommandHandler<",
            "",
            0xfbed_15c0_cfc4_5a32,
        ),
        (
            ATTEMPT_FENCES,
            "  async function append(",
            "\n  return {",
            0xb4b7_b492_b4b5_7981,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x521f_9682_e434_7608,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.post(\"/:id/suspend\", async (c) => {",
            "\n  app.post(\"/:id/close\"",
            0x91f2_9cac_804e_6d71,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.post(\"/:id/close\", async (c) => {",
            "\n  app.post(\"/:id/badges\"",
            0x396d_5bd3_b724_3118,
        ),
        (
            CLOSURE,
            "export type AccountWallet = ",
            "",
            0xb8a9_227a_2fce_32d9,
        ),
        (
            WALLET,
            "export function createAccountWalletReader(",
            "",
            0xf00a_4605_2928_21ce,
        ),
        (
            PAYOUTS,
            "export type UnfinishedPayouts = ",
            "",
            0x7b97_a728_e201_fb07,
        ),
        (
            WALLET_QUERIES,
            "export async function hasKeptWalletFundingFacts(",
            "\n}\n",
            0xf0ff_8475_a930_f59f,
        ),
        (
            MONEY,
            "export function formatMoney(",
            "\n}\n",
            0x478b_b346_d745_4780,
        ),
        (
            WORDS,
            "  \"identity.features.accounts.api.closure.available\":",
            "isn't finished yet.\",",
            0x572b_e7ee_ea44_0ee6,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.post(\"/:id/badges\", async (c) => {",
            "\n  app.get(",
            0x59d9_44fc_42a6_63fa,
        ),
        (
            ENFORCEMENT,
            "export async function readAccountEnforcementRequest<",
            "",
            0x17c3_b5e1_9fb8_0e33,
        ),
        (
            ACCOUNT_DOMAIN,
            "    case \"CreateAccount\": {\n",
            "    case \"UpdateAccountProfile\": {\n",
            0xe3c2_1d15_e81d_071a,
        ),
        (
            ACCOUNT_DOMAIN,
            "    case \"SuspendAccount\": {\n",
            "    case \"CloseAccount\": {\n",
            0x0768_2b5f_404e_aeef,
        ),
        (
            ACCOUNT_DOMAIN,
            "    case \"CloseAccount\": {\n",
            "    case \"OpenFoundersWindow\": {\n",
            0x992b_4325_bc2b_373d,
        ),
        (
            ACCOUNT_DOMAIN,
            "    case \"AssignAccountBadge\":\n",
            "\n};\n",
            0x38aa_4c59_48e9_4c77,
        ),
        (
            ACCOUNT_DOMAIN,
            "function parseNewAccountEnforcementData<",
            "function evolveAccountEnforcement(",
            0xb92a_010c_af91_09ae,
        ),
        (
            TYPED_IDS,
            "export function parseSupportRequestId(",
            "\n}\n",
            0xb8f4_3e48_aa69_7ba7,
        ),
        (
            USER_ROUTES,
            "  app.post(\"/\", async (c) => {",
            "\n  });\n",
            0xe5c6_9a71_6875_4394,
        ),
        (
            USER_ROUTES,
            "  app.post(\"/:id/contact-methods\", async (c) => {",
            "\n  app.get(",
            0xfe6e_5018_59a0_fd34,
        ),
        (
            CONTACT_ID,
            "export function parseContactMethodId(",
            "\n}\n",
            0x27ff_3e4e_7a3a_50d9,
        ),
        (
            SWITCHED_OFF,
            "const MAX_ATTEMPTS = 5;\n",
            "",
            0xe29a_612a_af79_cd21,
        ),
        (
            CONTACT_PROOF,
            "export function contactProofOf(",
            "",
            0x03a5_a1f2_d8e3_3a9b,
        ),
        (
            USER_RUNTIME,
            "    enableOwnAuthMethod: (params) =>\n",
            "    getUserByEmail:",
            0xdc74_700e_367f_d10e,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export async function isPlatformAdminUser(",
            "\n}\n",
            0xcb13_c63c_5f37_f9e0,
        ),
        (
            COMMON,
            "export const IDENTITY_BOOTSTRAP_USER_ID = ",
            ";\n",
            0xc669_68ca_6e4c_74b6,
        ),
        (
            API,
            "  app.get(\"/internal/auth/users/:id/contact-proof\", async (c) => {",
            "\n  });\n",
            0xe5f3_be78_6f77_23d2,
        ),
        (
            HOLDER,
            "export async function isHeldByAnotherUser(",
            "\n}\n",
            0x0aa3_b33d_0401_d1c8,
        ),
        (
            USER_QUERIES,
            "export async function getUserByEmail(",
            "\n}\n",
            0xcbfc_cb4f_969b_9bb2,
        ),
        (
            USER_QUERIES,
            "export async function getUserByPhone(",
            "\n}\n",
            0xd707_d4a5_f33b_b155,
        ),
        (
            USER_DOMAIN,
            "    case \"CreateUser\":\n",
            "    case \"UpdateUserProfile\":\n",
            0xb9cd_7026_e513_529c,
        ),
        (
            USER_DOMAIN,
            "    case \"AddContactMethod\":\n",
            "    case \"AttachPasswordCredential\":\n",
            0xd63a_234f_8a3c_9e3e,
        ),
        (
            USER_DOMAIN,
            "    case \"SuspendUser\":\n",
            "\n};\n",
            0xfd77_5c14_cfd1_75ec,
        ),
        (
            USER_DOMAIN,
            "function normalizeContactValue(",
            "function requiredDisplayName(",
            0xb6da_0806_7d53_b38c,
        ),
        (
            COMMON,
            "export function normalizePhoneNumber(",
            "\n}\n",
            0xafb3_6c45_e8a6_b71d,
        ),
        (
            MEMBERSHIP_ROUTES,
            "  app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x7dbb_8f35_1170_3605,
        ),
        (
            INVITATION_ROUTES,
            "  app.post(\"/:id/decline\", async (c) => {",
            "\n  });\n",
            0x7f3f_d411_32aa_55c7,
        ),
        (
            INVITATION_DOMAIN,
            "    case \"DeclineInvitation\":\n",
            "    case \"ExpireInvitation\":\n",
            0x456f_06e8_3b2a_068b,
        ),
        (
            KEY_ROUTES,
            "  app.post(\"/\", async (c) => {",
            "\n  });\n",
            0xb177_a24a_723c_8084,
        ),
        (
            KEY_ROUTES,
            "  app.post(\"/:id/rotate\", async (c) => {",
            "\n  });\n",
            0xc88c_596a_8d9b_c7eb,
        ),
        (
            KEY_ROUTES,
            "  app.post(\"/:id/revoke\", async (c) => {",
            "\n  });\n",
            0x843b_6004_58f9_28c0,
        ),
        (
            KEY_STORE,
            "export async function upsertApiKeySecret(",
            "",
            0x2a08_a2ad_ffa5_62c3,
        ),
        (
            KEY_ADAPTERS,
            "export function createIdentitySecretAdapters(",
            "",
            0x299a_c610_27a4_3c72,
        ),
        (
            DIGESTS,
            "function isSha256HexDigest(",
            "",
            0x6e38_92dc_dce9_47a9,
        ),
        (
            KEY_DOMAIN,
            "export const initialApiKeyState:",
            "\n};\n",
            0xcdc6_1abf_5ed3_a764,
        ),
        (
            KEY_DOMAIN,
            "export const decideApiKey:",
            "",
            0x7a55_9ddf_2f4a_104f,
        ),
        (
            ATTEMPT_OWNERS,
            "    case \"api-key\":\n      if (request.action",
            "      break;\n",
            0xa494_05a2_7866_9f58,
        ),
        (
            ATTEMPT_EVENTS,
            "  \"identity.api-key.created\": object({",
            "\n  \"identity.invitation.created\"",
            0x0463_6e36_999e_bb92,
        ),
        (
            TABLES,
            "CREATE TABLE IF NOT EXISTS identity_api_key_secrets (",
            ";",
            0xbea9_6f3a_dffb_b04c,
        ),
        (
            CAPABILITY_DOMAIN,
            "const ID_SEGMENT =",
            "",
            0x7157_3bef_b7e2_4db2,
        ),
        (
            CAPABILITY_RUNTIME,
            "export function createAccountCapabilityRuntime(",
            "",
            0x6e4f_14f0_7322_0159,
        ),
        (
            CAPABILITY_ROUTES,
            "export function accountCapabilityRoutes(",
            "",
            0xbf21_d9dd_77e8_376c,
        ),
        (
            CAPABILITY_AUTHORITY,
            "export const DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY:",
            "",
            0x8787_707f_c8b1_633e,
        ),
        (
            CAPABILITY_ADMISSION,
            "export function mintAccountCapabilityAssignmentAdmission(",
            "",
            0xdae8_6b72_da3a_9692,
        ),
        (
            CAPABILITY_CHANGES,
            "export const AUTHORITY_RECEIPT_STREAM =",
            "",
            0x75dd_b55a_db3a_72d2,
        ),
        (
            PREFERENCE_ATTEMPTS,
            "export const preferenceWriteAttemptEventType =",
            "",
            0x2b53_7111_6670_aafe,
        ),
        (
            PREFERENCE_COOKIE,
            "export const USER_PREFERENCES_COLOR_MODE_COOKIE_NAME =",
            "",
            0xaea5_7614_7689_4380,
        ),
        (
            PREFERENCE_DOMAIN,
            "const supportedColorModes =",
            "",
            0xe40a_81ac_2ae0_ef92,
        ),
        (
            PREFERENCE_RUNTIME,
            "export class PreferenceWriteConflict extends",
            "",
            0x74e0_5680_e05e_4420,
        ),
        (
            PREFERENCE_ROUTES,
            "  app.put(\"/\", async (c) => {",
            "",
            0x102e_2f5c_c44e_7305,
        ),
        (
            CONSENT_POLICIES,
            "export function decodeConsentPolicyVersionValue(",
            "\n}\n",
            0x0e88_2989_353a_61c1,
        ),
        (
            CONSENT_POLICIES,
            "export const identityTermsOfServicePolicy:",
            "\n});\n",
            0xd5e8_ba41_fe69_9bc8,
        ),
        (
            TERMS_CONSENT,
            "export const TERMS_OF_SERVICE_CONSENT_VERSION_PATTERN =",
            "\n",
            0x7180_8fe4_782e_3583,
        ),
        (
            TERMS_ROUTES,
            "export function termsOfServiceConsentRoutes(",
            "",
            0x3c48_fe81_3da5_d532,
        ),
        (
            AGREEMENT_ROUTES,
            "async function agreements(",
            "",
            0x5d77_d361_6e14_afb5,
        ),
        (
            CONSENT_RUNTIME,
            "export function agreementScope(",
            "\ntype SubjectInput",
            0xf647_b984_ac1a_3e80,
        ),
        (
            CONSENT_RUNTIME,
            "export function nextConsentTime(",
            "\n}\n",
            0xe992_fb5c_6d36_77d9,
        ),
        (
            CONSENT_RUNTIME,
            "  const recordConsentAgreement = async (",
            "\n  return {\n    commandHandler,",
            0x7948_19fa_a3ed_d372,
        ),
        (
            CONSENT_RUNTIME,
            "    recordAgreement: (input) => {",
            "\n    getConsent:",
            0x21fe_2b6e_ad0d_0ef1,
        ),
        (
            CONSENT_QUERIES,
            "export async function listSubjectExactCurrentConsents(",
            "\n}\n",
            0xe541_7360_5643_52c9,
        ),
        (
            CONSENT_QUERIES,
            "export async function agreementsElsewhere(",
            "\n}\n",
            0x8aea_c34f_4ae1_749d,
        ),
        (
            TERMS_ACCEPTANCE,
            "export async function resolveTermsAcceptanceStatus(",
            "",
            0xb1e1_9140_be7d_5fa9,
        ),
        (
            ACTIVATION_ROUTES,
            "export const CONSENT_ACTIVATION_RECENT_AUTH_MAX_AGE_MINUTES =",
            "",
            0x8968_698f_b50f_4710,
        ),
        (
            ADMINISTRATOR,
            "const DEFAULT_USER_ID =",
            "",
            0x6078_8cdc_fefe_41f8,
        ),
        (
            NOBODY,
            "export function createIdentityBootstrapContext(",
            "",
            0x1ea6_ad89_ad1f_6a50,
        ),
        (
            HOST_CONFIG,
            "    capabilityAdministrationAuthority: parseCapabilityAdministrationAuthority(",
            "\n    ),\n",
            0xe59a_3cd7_bd24_c19a,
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

const BASE: &str = "/api/identity";
const PUBLIC: &str = "/api/public/identity";

/// Between services, or whose key a secret is.
const LEFT: [&str; 20] = [
    "GET /api/identity/internal/auth/registration-consent",
    "GET /api/identity/internal/auth/users/{id}/contact-proof",
    "POST /api/identity/api-keys/resolve",
    "POST /api/identity/internal/auth/guest-accounts",
    "POST /api/identity/internal/auth/guest-accounts/{id}/claim",
    "POST /api/identity/internal/auth/invitations/{id}/accept",
    "POST /api/identity/internal/auth/invitations/{id}/acceptance-authority",
    "POST /api/identity/internal/auth/invitations/{id}/acceptance-token",
    "POST /api/identity/internal/auth/invitations/{id}/verify-acceptance-token",
    "POST /api/identity/internal/auth/personal-identities",
    "POST /api/identity/internal/auth/social-login-subjects/resolve",
    "POST /api/identity/internal/auth/users",
    "POST /api/identity/internal/auth/users/{id}/agent-grants/end",
    "POST /api/identity/internal/auth/users/{id}/email-verification",
    "POST /api/identity/internal/auth/users/{id}/passkey-credential",
    "POST /api/identity/internal/auth/users/{id}/passkey-credential/disable",
    "POST /api/identity/internal/auth/users/{id}/password-credential",
    "POST /api/identity/internal/auth/users/{id}/phone-verification",
    "POST /api/identity/internal/auth/users/{id}/sms-code",
    "POST /api/identity/internal/auth/users/{id}/social-login-link",
];

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 14] = [
    ("accountProfileReportRoutes", REPORT_ROUTES),
    ("accessHubRoutes", HUB_ROUTES),
    ("accountRoutes", ACCOUNT_ROUTES),
    ("shippingAddressRoutes", ADDRESS_ROUTES),
    ("userRoutes", USER_ROUTES),
    ("membershipRoutes", MEMBERSHIP_ROUTES),
    ("invitationRoutes", INVITATION_ROUTES),
    ("apiKeyRoutes", KEY_ROUTES),
    ("consentRoutes", CONSENT_ROUTES),
    ("agreementRoutes", AGREEMENT_ROUTES),
    ("consentActivationRoutes", ACTIVATION_ROUTES),
    ("accountCapabilityRoutes", CAPABILITY_ROUTES),
    ("termsOfServiceConsentRoutes", TERMS_ROUTES),
    ("userPreferencesRoutes", PREFERENCE_ROUTES),
];

/// The routes some code registers, with their parameters as a rule writes them.
fn registered(under: &str, code: &str) -> Vec<String> {
    // Another way to register a route would go unseen.
    for unseen in ["app.on(", "app.all(", ".basePath(", "app\n    ."] {
        assert!(!code.contains(unseen), "{under} {unseen}");
    }
    let methods = ["get", "post", "put", "patch", "delete"];
    let registered = methods.iter().flat_map(|method| {
        let start = format!("app.{method}(");
        let routes = code.split(&start).skip(1);
        let routes: Vec<_> = routes.map(|rest| (method.to_uppercase(), rest)).collect();
        routes
    });
    registered
        .map(|(method, rest)| {
            let path = format!("{under}{}", rest.split('"').nth(1).unwrap());
            let segments = path.trim_end_matches('/').split('/');
            let segments = segments.map(|segment| match segment.strip_prefix(':') {
                Some(name) => format!("{{{name}}}"),
                None => segment.to_owned(),
            });
            format!("{method} {}", segments.collect::<Vec<_>>().join("/"))
        })
        .collect()
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_or_left_on_purpose() {
    let api = part(API, "export function buildIdentityApi(", "\n}\n");
    let public = part(API, "export function buildIdentityPublicApi(", "\n}\n");
    assert!(!public.contains("app.route("));
    let mut offered = registered(BASE, &api);
    offered.extend(registered(PUBLIC, &public));
    let mounts: String = api.split_whitespace().collect();
    let mut mounted = Vec::new();
    for route in mounts.split("app.route(\"").skip(1) {
        let (under, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mut parts = PARTS.iter();
        let (_, source) = parts
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        // Two of one body.
        let both =
            "for (const action of [\"grant\", \"revoke\"] as const) {\n    app.post(`/${action}`";
        let code = code.replace(both, "app.post(\"/grant\" app.post(\"/revoke\"");
        offered.extend(registered(&format!("{BASE}{under}"), &code));
        mounted.push(function);
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    let mount = CONTEXT.mount;
    for left in LEFT {
        let (method, path) = left.split_once(' ').unwrap();
        let mut rules = mount.rules.iter();
        let is_taken = rules.any(|rule| rule.method == method && takes(rule.path, path));
        assert!(!is_taken, "{left}");
    }
    let here = mount.rules.iter();
    let here = here.map(|rule| format!("{} {}", rule.method, rule.path));
    let mut here: Vec<String> = here.chain(LEFT.map(str::to_owned)).collect();
    here.sort_unstable();
    assert_eq!(here, offered);
}

/// Every change is made here, with a key or without. What came of one with a key is looked up where it was made.
#[test]
fn every_change_is_made_and_looked_up_in_one_place() {
    assert!(CONTEXT.mount.relayed.is_empty());
    let mut looked_up = Action::ALL.map(Action::name);
    let fields = part(
        ATTEMPT_CONTRACT,
        "export const actionFields = {\n",
        "\n} as const;",
    );
    let mut known: Vec<&str> = fields
        .lines()
        .filter_map(|line| {
            line.strip_prefix("  ")
                .filter(|line| !line.starts_with(' '))
        })
        .filter_map(|line| Some(line.split_once(": [")?.0.trim_matches('"')))
        .collect();
    known.sort_unstable();
    looked_up.sort_unstable();
    assert_eq!(looked_up[..], known);
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

/// The columns a table is created with, in their order.
fn created(schema: &str, table: &str) -> Vec<String> {
    let table = part(schema, &format!("TABLE IF NOT EXISTS {table} (\n"), "\n);");
    let columns = table.lines().skip(1);
    let columns = columns.map(|line| line.split_whitespace().next().unwrap().to_owned());
    columns.collect()
}

/// These answers are personal. A column a table gains is told only once somebody has said so here.
#[test]
fn every_column_is_told_or_kept_back_on_purpose() {
    let told = |columns: &str| -> Vec<String> { columns.split(", ").map(str::to_owned).collect() };
    // Of a list that joins others, what comes from its own table.
    let own = |columns: &str, table: &str| -> Vec<String> {
        let columns = columns.split(", ");
        let columns = columns.filter_map(|it| it.strip_prefix(table)?.strip_prefix('.'));
        columns.map(str::to_owned).collect()
    };
    let (consents, _) = consents::CONSENTS.columns.split_once(", CASE ").unwrap();
    for (schema, table, told, kept) in [
        (
            ACCOUNT_SCHEMA,
            "identity_accounts",
            told(accounts::COLUMNS),
            &[
                "last_enforcement_action_id",
                "last_enforcement_reason",
                "last_enforcement_reference",
                "last_enforcement_at",
                "last_global_position",
            ][..],
        ),
        (
            ADDRESS_SCHEMA,
            "identity_shipping_addresses",
            told(addresses::COLUMNS),
            &[],
        ),
        (CONSENT_SCHEMA, "identity_consents", told(consents), &[]),
        (
            INVITATION_SCHEMA,
            "identity_invitations",
            own(invitations::INVITATIONS.columns, "invitations"),
            &[],
        ),
        (
            MEMBERSHIP_SCHEMA,
            "identity_memberships",
            own(memberships::MEMBERSHIPS.columns, "memberships"),
            &[],
        ),
        (
            KEY_SCHEMA,
            "identity_api_keys",
            own(api_keys::KEYS.columns, "api_keys"),
            &[],
        ),
        (USER_SCHEMA, "identity_users", told(users::COLUMNS), &[]),
        (
            PREFERENCE_SCHEMA,
            "identity_user_preferences",
            told("user_id, color_mode, density, reduced_motion, locale, time_zone"),
            &["updated_at"],
        ),
    ] {
        let mut created = created(schema, table);
        created.retain(|column| !kept.contains(&column.as_str()));
        assert_eq!(told, created, "{table}");
    }
}

/// The columns of a key are all that is told of one, and an event of the hub is known by its name, whom and
/// when. No statement of these reads gets to what proves a key.
#[test]
fn what_proves_a_key_is_never_read() {
    assert_eq!(
        api_keys::KEYS.columns.split(", ").collect::<Vec<_>>(),
        [
            "api_keys.api_key_id",
            "api_keys.user_id",
            "users.display_name AS user_display_name",
            "users.primary_email AS user_primary_email",
            "api_keys.name",
            "api_keys.key_prefix",
            "api_keys.status",
            "api_keys.last_used_at",
            "api_keys.updated_at",
        ]
    );
    assert_eq!(
        hub::EVENT,
        "event_id, stream_id, event_type, performed_by_user_id, recorded_at"
    );
    let code = |source: &'static str| {
        let lines = source.lines();
        lines.filter(|line| !line.trim_start().starts_with("//"))
    };
    for source in [include_str!("api_keys.rs"), include_str!("hub.rs")] {
        for line in code(source) {
            for word in ["payload", "secret", "hash", "verifier", "SELECT *", ".*"] {
                assert!(!line.contains(word), "{line}");
            }
        }
    }
    // The other reads of streams are of accounts, users, memberships and invitations.
    for line in code(include_str!("history.rs")) {
        assert!(!line.contains("api-key"), "{line}");
    }
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do. Their order is the one
/// `sortProjectionGroups` gives them, in which an answer names those that are behind. Each has one source.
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
    let mounts = list(&context["apiMounts"]);
    let paths: Vec<&Value> = mounts.iter().map(|mount| &mount["mountPath"]).collect();
    assert_eq!(paths, [BASE, PUBLIC]);
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    for rule in CONTEXT.mount.rules {
        if rule.method != Method::GET {
            assert_eq!(rule.waits, Waits::None, "{}", rule.path);
            continue;
        }
        let route = mounts.iter().find_map(|mount| {
            let path = rule.path.strip_prefix(mount["mountPath"].as_str()?)?;
            let mut routes = mount["readFreshnessRoutes"].as_array()?.iter();
            routes.find(|route| takes(route["routePath"].as_str().unwrap(), path))
        });
        let Some(route) = route else {
            assert_eq!(rule.waits, Waits::All, "{}", rule.path);
            continue;
        };
        let Waits::On(on) = rule.waits else {
            panic!("{}", rule.path);
        };
        let owners = list(&route["dependencies"]).iter().map(|one| {
            assert!(one["targetContextName"].is_null(), "{}", rule.path);
            owner(&one["readModelTable"])
        });
        assert_eq!(on, owners.collect::<Vec<_>>(), "{}", rule.path);
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    for (key, told) in [
        ("accounts.api.route.forbidden", FORBIDDEN),
        ("accounts.api.route.account.not.found", accounts::NOT_FOUND),
        ("apiKeys.api.route.forbidden", FORBIDDEN),
        ("apiKeys.api.route.api.key.not.found", api_keys::NOT_FOUND),
        ("apiKeys.api.route.user.not.found", users::NOT_FOUND),
        ("consents.api.route.authentication.required", SIGNED_OUT),
        ("invitations.api.route.forbidden", FORBIDDEN),
        (
            "invitations.api.route.invitation.not.found",
            invitations::NOT_FOUND,
        ),
        ("memberships.api.route.forbidden", FORBIDDEN),
        (
            "memberships.api.route.membership.not.found",
            memberships::NOT_FOUND,
        ),
        ("memberships.api.route.last.owner", memberships::LAST_OWNER),
        (
            "invitations.api.route.account.not.found",
            invitations::NO_SUCH_ACCOUNT,
        ),
        (
            "invitations.api.route.expires.at.invalid",
            invitations::NO_SUCH_END,
        ),
        ("consents.api.route.consent.not.found", consents::NOT_FOUND),
        (
            "consents.api.route.withdraw.forbidden",
            consents::NOT_THEIRS,
        ),
        (
            "consents.api.route.consent.superseded",
            consents::SUPERSEDED,
        ),
        (
            "consents.api.termsRoute.authentication.required",
            SIGNED_OUT,
        ),
        (
            "consents.api.termsRoute.no.active.version",
            activation::NOT_IN_FORCE,
        ),
        ("preferences.api.route.authentication.required", SIGNED_OUT),
        (
            "preferences.api.route.validation.failed",
            preference_changes::INVALID,
        ),
        ("shippingAddresses.api.route.forbidden", FORBIDDEN),
        (
            "shippingAddresses.api.route.address.standardization.suggested",
            addresses::SUGGESTED,
        ),
        ("users.api.route.forbidden", FORBIDDEN),
        ("users.api.route.user.not.found", users::NOT_FOUND),
        (
            "users.api.route.auth.method.invalid",
            user_commands::NO_SUCH_WAY,
        ),
        ("users.api.route.auth.method.last", user_commands::LAST),
        (
            "users.api.route.contact.method.in.use",
            user_commands::IN_USE,
        ),
        (
            "accounts.api.route.account.badge.not.supported",
            account_commands::UNSUPPORTED,
        ),
        ("users.errors.displayName.required", owners::NO_NAME.1),
        ("accounts.errors.name.required", owners::NO_LEGAL_NAME.1),
        (
            "accounts.errors.displayName.required",
            owners::NO_SHOP_NAME.1,
        ),
    ] {
        let line = format!("\"identity.features.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    let role = "memberships.api.route.role.key.invalid";
    let line = format!(
        "\"identity.features.{role}\": \"Role key is invalid. Valid role keys: {{validRoleKeys}}.\","
    );
    assert_eq!(words.matches(&line).count(), 1);
    let named = memberships::NO_SUCH_ROLE.split_once("keys: ").unwrap().1;
    let named = named.trim_end_matches('.').split(", ");
    let named: Vec<String> = named.map(|role| format!("\"{role}\"")).collect();
    let roles = part(COMMON, "export const ROLE_KEYS =", ";\n");
    let known = format!("[\"{PLATFORM_ADMIN}\", {}]", named.join(", "));
    assert!(roles.contains(&known), "{roles}");
}

/// Which texts there are and which are agreed to for whom. That each is the one that is published is for the policy
/// documents' own tests.
#[test]
fn the_same_texts_are_agreed_to_for_the_same() {
    let known = part(
        CONSENT_POLICIES,
        "export const IDENTITY_CONSENT_POLICY_KEYS = [",
        "] as const",
    );
    assert_eq!(known.matches(",\n").count(), TEXTS.len());
    for text in TEXTS {
        let key = text.key;
        assert!(known.contains(&format!("\"{key}\"")), "{key}");
        let corpus = format!("\"{key}\": publicPolicyPublicationRecords[\"{key}\"]");
        assert_eq!(BUNDLES.matches(&corpus).count(), 1, "{key}");
    }
    let bundles = ["registration", "\"seller-onboarding\""];
    for (bundle, (sort, texts)) in bundles.iter().zip(agreements::BUNDLES) {
        let bundle = part(
            BUNDLES,
            &format!("  {bundle}: Object.freeze({{"),
            "\n  }),\n",
        );
        let members = texts.map(|text| format!("\"{}\"", text.key)).join(", ");
        for line in [
            format!("    subjectScope: \"{sort}\","),
            format!("    members: Object.freeze([{members}] as const),"),
        ] {
            assert_eq!(bundle.matches(&line).count(), 1, "{line}");
        }
    }
}

/// Whoever agrees is refused in the same words.
#[test]
fn an_agreement_is_refused_in_the_same_words() {
    let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let (agreements, terms) = (plain(AGREEMENT_ROUTES), plain(TERMS_ROUTES));
    let words = plain(WORDS);
    let of = |(_, code, why): agreements::Refusal| (code, why);
    for (source, (code, why), key) in [
        (
            &agreements,
            of(agreements::CHANGED),
            "agreementsRoute.changed",
        ),
        (
            &agreements,
            of(agreements::FORBIDDEN),
            "agreementsRoute.forbidden",
        ),
        (&agreements, of(agreements::AGENT), "agreementsRoute.agent"),
        (
            &agreements,
            of(agreements::VISITOR),
            "agreementsRoute.guest",
        ),
        (
            &agreements,
            of(agreements::UNAVAILABLE),
            "agreementsRoute.unavailable",
        ),
        (
            &agreements,
            of(agreements::REQUIRED),
            "agreementsRoute.required",
        ),
        (&terms, activation::NOT_A_PERSON, "agreementsRoute.agent"),
        (&terms, activation::OTHER_TEXT, "termsRoute.changed"),
    ] {
        let key = format!("identity.features.consents.api.{key}");
        let told = format!("code: \"{code}\", message: t(\"{key}\")");
        assert_eq!(source.matches(&told).count(), 1, "{told}");
        let line = format!("\"{key}\": \"{why}\",");
        assert_eq!(words.matches(&line).count(), 1, "{line}");
    }
}

/// The one thing an account may be given beyond its role, which it does not have until then.
#[test]
fn what_an_account_is_given_is_declared() {
    let declared = json(CASES);
    let mut declared = list(&declared["accountCapabilities"]).iter();
    let one = declared.find(|one| one["key"] == capabilities::ANY_CASE);
    assert_eq!(one.unwrap()["kind"], "boolean");
    assert_eq!(one.unwrap()["defaultValue"], false);
}

/// Somebody new is told why they are not registered, and is asked for the texts of the bundle for that, in its order.
#[test]
fn a_registration_is_refused_in_the_same_words() {
    for told in [
        registering::NO_CONTACT,
        registering::OTHER_CONSENT,
        registering::DISAGREES,
    ] {
        assert_eq!(API.matches(&format!("super(\"{told}\")")).count(), 1);
    }
    let line = format!(
        "\"identity.api.display.name.already.taken\": \"{}\",",
        registering::TAKEN
    );
    assert_eq!(WORDS.matches(&line).count(), 1);
    assert_eq!(agreements::BUNDLES[0], (consents::FOR_USER, ASKED));
}

/// What a page sends back is refused in the same words.
#[test]
fn what_was_agreed_to_is_refused_in_the_same_words() {
    use registration_consent as consent;
    for told in [
        consent::ABSENT,
        consent::NO_OBJECT,
        consent::MORE,
        consent::NO_ANSWER,
        consent::NO_RESOLUTION,
        consent::MORE_RESOLVED,
        consent::OTHER_BUNDLE,
        consent::NO_TIME,
        consent::NO_LIST,
        consent::NO_REQUIREMENT,
        consent::MORE_REQUIRED,
        consent::NOT_WHOLE,
        consent::NO_TEXT,
        consent::UNSIGNED,
        consent::FORGED,
        consent::STALE,
        consent::TOO_EARLY,
        consent::NOT_AFFIRMED,
    ] {
        let count = CONSENT_SIGNED.matches(&format!("\"{told}\"")).count();
        assert_eq!(count, 1, "{told}");
    }
    let superseded = format!("message: \"{}\"", consent::SUPERSEDED);
    assert_eq!(API.matches(&superseded).count(), 1);
    for code in [consent::NOT_OURS, consent::EXPIRED, consent::UNAFFIRMED] {
        assert_eq!(CONSENT_SIGNED.matches(&format!("\"{code}\"")).count(), 1);
    }
}

/// Who is an administrator, which badges there are, how many founders, and what pages look like to
/// one who never said.
#[test]
fn what_is_fixed_here_is_fixed_there() {
    let quoted = accounts::BADGES
        .map(|badge| format!("\"{badge}\""))
        .join(", ");
    for (source, line) in [
        (
            COMMON,
            format!("export const PLATFORM_ADMIN_ROLE_KEY = \"{PLATFORM_ADMIN}\""),
        ),
        (
            ACCOUNT_DOMAIN,
            format!("export const accountBadgeKeys = [{quoted}] as const;"),
        ),
        (
            COHORT_DOMAIN,
            format!("export const FOUNDERS_COHORT_CAP = {};", cohort::CAP),
        ),
        (
            HUB_QUERIES,
            format!("const attentionLimit = {};", hub::ATTENTION),
        ),
        (
            HUB_QUERIES,
            format!("const ACCOUNT_ACCESS_HUB_PAGE_SIZE = {};", hub::PAGE),
        ),
        (
            HUB_QUERIES,
            format!("const ACCOUNT_ACCESS_HUB_AUDIT_LIMIT = {};", hub::AUDIT),
        ),
        (
            HUB_RUNTIME,
            format!("const MAX_FOCUS_ID_LENGTH = {};", hub::LONGEST_ID),
        ),
        (
            PREFERENCE_RUNTIME,
            format!("super(\"{}\");", preference_changes::OVERTAKEN),
        ),
        (HUB_QUERIES, "const apiKeyRotationIntervalDays = 90;".into()),
        (HUB_QUERIES, "const apiKeyRotationWarningDays = 14;".into()),
    ] {
        assert_eq!(source.matches(&line).count(), 1, "{line}");
    }
    let usual = part(
        PREFERENCE_DOMAIN,
        "export const defaultUserPresentationPreferences = {",
        "\n}",
    );
    let usual = usual.lines().skip(1).map(|line| {
        let (name, value) = line.trim().trim_end_matches(',').split_once(": ").unwrap();
        (name.to_owned(), json(value))
    });
    let mut here = preferences::usual("usr_1");
    let here = here.as_object_mut().unwrap();
    assert_eq!(here.shift_remove("userId"), Some("usr_1".into()));
    assert_eq!(
        here.clone().into_iter().collect::<Vec<_>>(),
        usual.collect::<Vec<_>>()
    );
}

#[test]
fn a_report_gives_a_reason_there_is() {
    let reasons = part(
        PAYLOADS,
        "export const identityAccountProfileReportReasons = [",
        "] as const",
    );
    let reasons = reasons.lines().skip(1).map(|line| line.trim());
    let known = reports::REASONS.map(|reason| format!("\"{reason}\","));
    assert_eq!(reasons.collect::<Vec<_>>(), known);
    let longest = reports::LONGEST;
    let line = format!("identityAccountProfileReportDetailsMaxLength = {longest};");
    assert_eq!(PAYLOADS.matches(&line).count(), 1);
}

/// Why an account is suspended or given back, which sorts of account there are and how a person signs in.
#[test]
fn a_command_knows_what_the_typescript_does() {
    for (name, known) in [
        (
            "accountEnforcementReasonCodes",
            &account_commands::REASONS[..],
        ),
        (
            "accountEnforcementReversalReasonCodes",
            &account_commands::REVERSAL_REASONS,
        ),
    ] {
        let codes = part(PAYLOADS, &format!("export const {name} = ["), "] as const");
        let codes = codes.lines().skip(1).map(|line| line.trim().to_owned());
        let known = known.iter().map(|code| format!("\"{code}\","));
        assert!(codes.eq(known), "{name}");
    }
    let kinds = COMMON.split_whitespace().collect::<Vec<_>>().join(" ");
    for (name, known) in [
        ("AccountType", &account_commands::SORTS[..]),
        ("AuthMethodKey", &user_commands::WAYS),
    ] {
        let kind = part(&kinds, &format!("export type {name} = "), ";");
        let (_, codes) = kind.split_once("= ").unwrap();
        let known: Vec<String> = known.iter().map(|code| format!("\"{code}\"")).collect();
        assert_eq!(codes.trim_start_matches("| "), known.join(" | "));
    }
    let not_one = account_commands::NOT_AN_ID;
    assert_eq!(TYPED_IDS.matches(not_one).count(), 1, "{not_one}");
}

/// What a change asks of a projection is told by the one that handles these events, in its first revision.
#[test]
fn a_projection_is_asked_that_reads_what_is_named() {
    let context = json(CONTEXT_JSON);
    for (asked, source, handlers) in [
        (
            fences::PERSONAL_CONSENT,
            CONSENT_PROJECTION,
            "export function buildConsentProjectionHandlers(",
        ),
        (
            fences::SHARED_CONSENT,
            CONSENT_PROJECTION,
            "export function buildConsentCurrentStateProjectionHandlers(",
        ),
        (
            fences::OWNERS,
            MEMBERSHIP_PROJECTION,
            "export function buildMembershipProjectionHandlers(",
        ),
    ] {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| group["projectionName"] == asked.projection);
        let group = group.unwrap();
        assert!(group["projectionRevision"].is_null());
        assert_eq!(list(&group["sourceContextNames"]), ["identity"]);
        let handlers = part(source, handlers, "\n}\n");
        let handled = handlers.lines().filter_map(|line| {
            let name = line.strip_prefix("    \"")?;
            Some(name.split_once("\": async")?.0)
        });
        assert_eq!(handled.collect::<Vec<_>>(), asked.events);
    }
}

/// The host lets nobody without a session or a grant to a path of Identity that `anonymousRoutes` does
/// not name, whatever the mount says of itself.
#[test]
fn nobody_reads_without_being_known() {
    let context = json(CONTEXT_JSON);
    let open = list(&context["anonymousRoutes"]).iter();
    let open: Vec<&str> = open.map(|it| it["routePath"].as_str().unwrap()).collect();
    for rule in CONTEXT.mount.rules {
        assert_ne!(rule.access, Access::Open, "{}", rule.path);
        assert!(!open.contains(&rule.path), "{}", rule.path);
    }
}
