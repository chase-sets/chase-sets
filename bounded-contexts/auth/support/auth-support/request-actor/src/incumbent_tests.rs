//! The TypeScript this crate follows. Its permission tables are compared in `permissions.rs`. When one of these parts changes, carry the change over, or see that nothing
//! here depends on it, and then take the hash the failure names.

const RUNTIME: &str = include_str!("../../../runtime-support/runtime.ts");
const SERVICES: &str = include_str!("../../../runtime-support/services.ts");
const HTTP: &str = include_str!("../../http.ts");
const AUTH_CONTEXT: &str = include_str!("../../../../../../contracts/auth-context/index.ts");
const IDENTITY_PROJECTION: &str = include_str!("../../identity-projection.ts");
const STORE: &str = include_str!("../../store.ts");
const SESSION_DOMAIN: &str = include_str!("../../../../features/sessions/domain/domain.ts");
const SESSION_GENERATION: &str =
    include_str!("../../../../features/sessions/domain/session-generation.ts");
const SESSION_RUNTIME: &str = include_str!("../../../../features/sessions/api/runtime.ts");
const GRANT_AUTHORITY: &str = include_str!("../../../../features/agent-grants/api/authority.ts");
const GRANT_STORE: &str =
    include_str!("../../../../../identity/support/ucp-support/linked-platform-authorizations.ts");
const GRANT_REVOCATION: &str =
    include_str!("../../../../../identity/features/agent-grants/api/revocation.ts");

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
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
            part(
                RUNTIME,
                "export const AUTH_GUEST_CHECKOUT_USER_ID",
                "\n\nexport type AuthLinkedPlatformAuthorization ",
            ),
            0xd7e8_0834_c544_52a0,
        ),
        (
            part(
                RUNTIME,
                "async function resolveSessionTokenId(",
                "\nexport function isGuestCheckoutActor(",
            ),
            0xc7b0_b145_ae00_3ec4,
        ),
        (
            part(
                RUNTIME,
                "export function createGuestCheckoutActor(",
                "\nasync function resolveLinkedPlatformActor(",
            ),
            0xad18_08f6_1f41_d3d8,
        ),
        (
            part(
                RUNTIME,
                "async function resolveLinkedPlatformActor(",
                "\n}\n",
            ),
            0x58a6_2d9f_3392_2ae6,
        ),
        (
            part(
                SERVICES,
                "const emailVerificationRestrictedPermissions",
                "\nexport type AuthSessionStartResult =",
            ),
            0x4ed4_8dbe_06d5_8c2e,
        ),
        (
            part(SERVICES, "function toSessionRowFromState(", "\n}\n"),
            0x2ace_3841_3da8_3bda,
        ),
        (
            part(SERVICES, "function isAuthMethod(", "\n}\n"),
            0xeae5_f0f8_d639_2125,
        ),
        (
            part(SERVICES, "function getSessionForAuth(", "\n}\n"),
            0xf555_39cb_0776_d35d,
        ),
        (
            part(SERVICES, "function resolveActorForSession(", "\n}\n"),
            0xe98a_83bf_3d47_a468,
        ),
        (
            part(AUTH_CONTEXT, "export function parseCookieHeader(", "\n}\n"),
            0xd215_abb6_0be2_f4fe,
        ),
        (
            part(HTTP, "export function readCookie(", "\n}\n"),
            0x0504_3aec_39ff_457e,
        ),
        (
            part(HTTP, "function readAuthSessionToken(", "\n}\n"),
            0xd947_9eb4_7d6c_e5bc,
        ),
        (
            part(IDENTITY_PROJECTION, "function normalizeAuthEmail(", "\n}\n"),
            0x65bb_fcca_74b0_859f,
        ),
        (
            part(
                IDENTITY_PROJECTION,
                "function getActiveAuthMembershipForUserAccount(",
                "\n}\n",
            ),
            0x2b61_c640_2006_9d88,
        ),
        (
            part(
                IDENTITY_PROJECTION,
                "function getActingAuthMembershipForUserAccount(",
                "\n}\n",
            ),
            0xd603_ec95_65ed_ce6c,
        ),
        (
            part(
                SESSION_RUNTIME,
                "export function resolveSessionAuthenticatedAt(",
                "\nexport function createSessionRuntime(",
            ),
            0x4a60_8721_dc81_d27e,
        ),
        (
            part(
                SERVICES,
                "      getActiveMembershipForUserAccount: (userId, accountId) =>",
                "\n      getInvitation:",
            ),
            0x7a9c_464f_a089_1afa,
        ),
        (
            part(STORE, "function getSessionByTokenHash(", "\n}\n"),
            0xa529_9eae_a144_78c1,
        ),
        (
            part(STORE, "function getGuestCheckoutTokenByHash(", "\n}\n"),
            0xa376_d521_27d2_f205,
        ),
        (
            part(SESSION_DOMAIN, "export const evolveSession:", "\n};\n"),
            0xb250_ceb3_ce68_d8d6,
        ),
        (
            part(
                SESSION_GENERATION,
                "export const USER_SESSION_AUTHORITY_STREAM_PREFIX",
                "\nexport function sessionGenerationCapabilityReport(",
            ),
            0xc0aa_3405_4108_2085,
        ),
        (
            part(
                SESSION_RUNTIME,
                "function readUserSessionAuthority(",
                "\n}\n",
            ),
            0x8f54_89e4_d8af_42eb,
        ),
        (
            part(
                SESSION_RUNTIME,
                "    readAuthenticatedSession: async",
                "\n    },\n",
            ),
            0x18d0_655d_a369_5982,
        ),
        (
            part(GRANT_AUTHORITY, "function fenceAgentGrantActor(", "\n}\n"),
            0x5991_d867_76d0_36c3,
        ),
        (
            part(GRANT_STORE, "    resolveAccessToken: async", "\n    },\n"),
            0xe76b_8882_69c4_c644,
        ),
        (
            part(
                GRANT_STORE,
                "function mapLinkedPlatformAuthorizationRow(",
                "\n}\n",
            ),
            0xe717_edab_7c00_e631,
        ),
        (
            part(GRANT_REVOCATION, "    isActiveGrant: async", "\n    },\n"),
            0xc2cb_3bc4_6ff4_14a7,
        ),
        (
            part(
                RUNTIME,
                "export async function resolveAdminActorFromRequest(",
                "\n}\n",
            ),
            0x8dd6_0c85_56bd_2ee4,
        ),
        (
            part(
                RUNTIME,
                "export async function resolveOwnSessionToEnd(",
                "\n}\n",
            ),
            0x9760_52f8_d4a7_9bde,
        ),
        (
            part(
                SERVICES,
                "export async function resolveAdminActorFromSessionId(",
                "\n}\n",
            ),
            0xb3e3_b056_97cc_8158,
        ),
        (
            part(
                AUTH_CONTEXT,
                "export function normalizeAgentOAuthScopes(",
                "\n}\n",
            ),
            0x8f25_b413_a948_6949,
        ),
        (
            part(
                AUTH_CONTEXT,
                "export const SOCIAL_LOGIN_PROVIDERS",
                "\n\nexport type ResolvedActor",
            ),
            0xa261_0044_366a_8cd6,
        ),
        (
            part(
                IDENTITY_PROJECTION,
                "export async function listGrantedAuthAccountCapabilities(",
                "\n}\n",
            ),
            0x1358_d644_b3e4_22ee,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
