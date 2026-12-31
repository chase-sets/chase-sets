//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT,
    routes::{NO_PAGE, NO_SETTING, UNSAID},
    webhooks,
};
use chase_sets_api_mounts::{Mount, Refusals};
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const SERVICES: &str = include_str!("../../services.ts");
const PREFERENCES: &str = include_str!("../../../../preferences/domain/preferences.ts");
const FEED: &str = include_str!("../../../../../../../infrastructure/web-notifications/index.ts");
const SES: &str = include_str!("../../../../../../../infrastructure/ses-email/index.ts");
const TWILIO: &str = include_str!("../../../../../../../infrastructure/twilio-messaging/index.ts");
const OUTBOUND: &str = include_str!("../../../../../../../contracts/outbound-messaging/index.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");
const CENTER_WORDS: &str = include_str!("../../../ui/localization/locales/en.ts");
const PREFERENCE_WORDS: &str =
    include_str!("../../../../preferences/ui/localization/locales/en.ts");

/// Where the routes a provider calls begin.
const PROVIDERS: &str = "\nexport function buildNotificationsProviderWebhookApi(";

/// What `webhooks` follows.
#[test]
fn a_provider_is_answered_as_the_typescript_answers_it() {
    let function = |source: &str, name: &str| part(source, &format!("function {name}("), "\n}\n");
    changed(&[
        (function(API, "publicRequestUrl"), 0x9595_feba_c364_5a45),
        (
            function(API, "buildNotificationsProviderWebhookApi"),
            0xd9c1_f13f_03f7_3adb,
        ),
        (
            function(SERVICES, "createPostgresEmailProviderEventStore"),
            0xa198_7fb8_78f3_3a43,
        ),
        (
            function(SERVICES, "createPostgresMobileMessageProviderEventStore"),
            0xc9d6_0c8d_6963_65ec,
        ),
        (
            function(SES, "parseSesNotificationEvent"),
            0x812f_2f66_3368_fb68,
        ),
        (
            function(SES, "createSesEmailWebhookGateway"),
            0x71c4_8662_13c6_0730,
        ),
        (
            function(SES, "verifySnsNotificationEnvelope"),
            0xcda2_8123_3e38_58b1,
        ),
        (
            function(SES, "isSnsNotificationEnvelope"),
            0x526b_225c_8ac1_319b,
        ),
        (
            function(SES, "snsSignatureAlgorithm"),
            0x384b_f2b4_47ff_8194,
        ),
        (function(SES, "buildSnsStringToSign"), 0x018e_dc75_bd76_fab9),
        (function(SES, "assertSnsString"), 0x0a82_a473_7b8f_9b4e),
        (
            function(SES, "assertTrustedSnsSigningCertUrl"),
            0xb80a_e014_65b4_a73c,
        ),
        (
            function(SES, "assertTrustedSnsSubscribeUrl"),
            0xf166_37c4_e26f_71fb,
        ),
        (
            function(SES, "fetchSnsSigningCertificate"),
            0x0c37_53b6_2840_fd00,
        ),
        (
            function(SES, "confirmSnsSubscription"),
            0x79fb_3733_43be_7d2d,
        ),
        (function(SES, "mapSesEventKind"), 0x926e_40be_7957_8f12),
        (function(SES, "isSnsTopicArn"), 0x2aa8_f311_1ff2_6e88),
        (
            function(SES, "readSesNotificationEvent"),
            0x302f_015b_32d2_3d4f,
        ),
        (function(SES, "isReadableTime"), 0xbdd9_e008_f768_a262),
        (function(SES, "refusedNotice"), 0xf0d6_fd16_945d_de9b),
        (function(SES, "readJsonObject"), 0xb211_c9cc_aa92_fa12),
        (function(SES, "createTopicCheck"), 0x7387_266a_4fdd_a395),
        (
            function(SES, "createSigningCertificates"),
            0x8813_5f69_3e06_d833,
        ),
        (function(SES, "askSns"), 0x0dae_668f_13b7_3b95),
        (
            part(
                SES,
                "const SNS_ORIGIN = ",
                "\nfunction assertTrustedSnsSigningCertUrl(",
            ),
            0x6a6f_4949_6e18_d7ac,
        ),
        (function(TWILIO, "normalizeOptional"), 0xdee4_e1f6_743f_418c),
        (
            function(TWILIO, "createTwilioMessagingWebhookGateway"),
            0xeb70_87ab_01e9_c6d4,
        ),
        (
            function(TWILIO, "parseTwilioMessagingWebhook"),
            0x913c_2480_cf73_b6d9,
        ),
        (
            function(TWILIO, "buildProviderEventId"),
            0xa815_707b_fa28_6118,
        ),
        (function(TWILIO, "parseFormBody"), 0x57f6_c4c0_b937_1073),
        (
            function(TWILIO, "verifyTwilioSignature"),
            0x1c05_ed9c_c03f_d2e0,
        ),
        (
            part(
                OUTBOUND,
                "export type EmailProviderWebhookEvent ",
                "\n}>;\n",
            ),
            0x8cbc_09ce_4a02_6c64,
        ),
        (
            part(
                OUTBOUND,
                "export type MobileMessageProviderWebhookEvent ",
                "\n}>;\n",
            ),
            0xe27f_ae45_b881_1d1a,
        ),
    ]);
}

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
    changed(&[
        (
            part(API, "const defaultFeedSnapshotQuery", PROVIDERS),
            0xdc34_705e_1cc2_d8c6,
        ),
        (
            part(
                SERVICES,
                "function createPostgresNotificationPreferenceStore(",
                "\n}\n",
            ),
            0x16e6_52e6_dcf5_76c9,
        ),
        (
            part(
                PREFERENCES,
                "export const defaultNotificationPreferences",
                ";\n",
            ),
            0xb5c3_21eb_9388_e4e6,
        ),
        (
            part(
                PREFERENCES,
                "export function isNotificationPreferenceKey(",
                "\n}\n",
            ),
            0x797d_651b_2d46_444f,
        ),
        (
            part(
                FEED,
                "export function createPostgresWebNotificationFeed(",
                "\nfunction assertWebChannel(",
            ),
            0xcb0f_df6d_5ce9_2121,
        ),
        (
            part(
                FEED,
                "function rowToWebNotificationFeedItem(",
                "\nfunction assertSqlIdentifier(",
            ),
            0x5387_b229_a9b9_45ec,
        ),
    ]);
}

#[test]
fn a_provider_who_is_refused_reads_the_same_words() {
    for (key, told) in [
        (
            "notifications.api.email.webhook.failed",
            webhooks::NOT_AN_EMAIL,
        ),
        (
            "notifications.api.mobile.webhook.failed",
            webhooks::NOT_A_MESSAGE,
        ),
    ] {
        let words = format!("\"{key}\": \"{told}\",\n");
        assert!(CENTER_WORDS.replace('\r', "").contains(&words), "{key}");
    }
}

/// Fails with the hash each part has now.
fn changed(pins: &[(String, u64)]) {
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// A route that `api.ts` gains must be moved here, or be left to TypeScript on purpose.
#[test]
fn every_route_is_here() {
    let context = json(CONTEXT_JSON);
    let [accounts, providers] = list(&context["apiMounts"]) else {
        panic!("two mounts");
    };
    let routes = |text: &str, mount: &Value| -> BTreeSet<String> {
        let mount = mount["mountPath"].as_str().unwrap();
        let named = text.split("\n  app.").skip(1).map(|route| {
            let (method, rest) = route.split_once("(\"").unwrap();
            let (path, _) = rest.split_once('"').unwrap();
            format!("{} {mount}{path}", method.to_uppercase())
        });
        named.collect()
    };
    let api = API.replace('\r', "");
    let (for_accounts, for_providers) = api.split_once(PROVIDERS).unwrap();
    let here = |mount: &Mount| -> BTreeSet<String> {
        let rules = mount.rules.iter().map(|rule| {
            let path = rule.path.replace('{', ":").replace('}', "");
            format!("{} {path}", rule.method)
        });
        rules.collect()
    };
    assert_eq!(routes(for_accounts, accounts), here(CONTEXT.mount));
    let told = webhooks::CONTEXT.mount;
    assert_eq!(routes(for_providers, providers), here(told));
}

/// What a read can wait for is what the workers run for the context. None of it is applied inside
/// a request, which this host could not do.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let run: BTreeSet<[&str; 4]> = list(&graph["runners"])
        .iter()
        .map(|runner| {
            assert_eq!(runner["handlerKind"], "projection");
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
    let followed: BTreeSet<[&str; 4]> = CONTEXT
        .mount
        .projections
        .iter()
        .flat_map(|it| {
            it.subscriptions
                .iter()
                .map(|of| [it.context, it.name, of.source, of.checkpoint])
        })
        .collect();
    assert_eq!(followed, run);
}

/// The context names no tables a read depends on, so each read waits for every projection.
#[test]
fn no_read_has_tables_of_its_own_to_wait_for() {
    for mount in list(&json(CONTEXT_JSON)["apiMounts"]) {
        assert_eq!(mount["readFreshnessRoutes"], Value::Null);
    }
}

#[test]
fn a_caller_who_is_refused_reads_the_same_words() {
    let said = |words: &str, key: &str| part(words, &format!("\"{key}\": \""), "\",\n");
    for rule in CONTEXT.mount.rules {
        let Refusals {
            signed_out: Some(signed_out),
            forbidden: Some(forbidden),
        } = rule.refusals
        else {
            panic!("{} has no words", rule.path);
        };
        for (key, told) in [
            ("notifications.api.authentication.required", signed_out),
            ("notifications.api.forbidden", forbidden),
        ] {
            assert_eq!(said(CENTER_WORDS, key), format!("\"{key}\": \"{told}"));
        }
    }
    for (words, key, told) in [
        (CENTER_WORDS, "notifications.api.page.invalid", NO_PAGE),
        (
            PREFERENCE_WORDS,
            "notifications.api.preference.invalid",
            NO_SETTING,
        ),
        (
            PREFERENCE_WORDS,
            "notifications.api.preference.unreadable",
            UNSAID,
        ),
    ] {
        assert_eq!(said(words, key), format!("\"{key}\": \"{told}"));
    }
}
