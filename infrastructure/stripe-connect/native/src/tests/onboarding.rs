use super::{asking, asking_slowly, ok, reply};
use crate::{Error, LIMIT, Stripe, VERSION, accounts::AccountsApi, onboarding::*};
use serde_json::{Value, json};
use std::time::Duration;

const FORM: &str = "application/x-www-form-urlencoded";
const KEY: &str = "settlement:payout-account:acc_1";

/// A request's first line, its content type, its key, the connected account it is made as, and its body.
fn sent(request: &str) -> [String; 5] {
    let (head, body) = request.split_once("\r\n\r\n").unwrap();
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap().strip_suffix(" HTTP/1.1").unwrap();
    let headers: Vec<_> = lines.map(|line| line.split_once(": ").unwrap()).collect();
    let header = |name: &str| {
        let named = headers.iter().filter(|(n, _)| n.eq_ignore_ascii_case(name));
        let values: Vec<_> = named.map(|(_, value)| *value).collect();
        values.join(" and ")
    };
    assert_eq!(header("Authorization"), "Basic Zml4dHVyZS1rZXk6");
    assert_eq!(header("Stripe-Version"), VERSION);
    let [kind, key, connected] = ["Content-Type", "Idempotency-Key", "Stripe-Account"].map(header);
    [first.into(), kind, key, connected, body.into()]
}

async fn kept_with<T>(
    api: AccountsApi,
    replies: &[String],
    ask: impl AsyncFn(&Stripe) -> T,
) -> (T, Vec<String>) {
    asking(replies, async |stripe| {
        let stripe = Stripe::new("fixture-key", Some(stripe.base.as_str())).unwrap();
        ask(&stripe.with_accounts(api)).await
    })
    .await
}

/// The bodies are what the incumbent's `toFormBody` and `JSON.stringify` make of the same.
#[tokio::test]
async fn an_account_is_opened_as_the_incumbent_opens_it() {
    let v1 = "&capabilities%5Btransfers%5D%5Brequested%5D=true\
              &controller%5Bstripe_dashboard%5D%5Btype%5D=none\
              &controller%5Blosses%5D%5Bpayments%5D=application\
              &controller%5Bfees%5D%5Bpayer%5D=application\
              &controller%5Brequirement_collection%5D=application\
              &metadata%5Bchase_sets_account_id%5D=acc_1\
              &metadata%5Bfunds_strategy%5D=platform-held-on-demand-payout";
    let v2 = r#""identity":{"country":"US"},"metadata":{"chase_sets_account_id":"acc_1"},"configuration":{"recipient":{"capabilities":{"stripe_balance":{"stripe_transfers":{"requested":true}}}}},"defaults":{"responsibilities":{"losses_collector":"application","fees_collector":"application"}},"dashboard":"none"}"#;
    let json = "application/json";
    for (api, email, path, kind, body) in [
        (
            AccountsApi::V1,
            None,
            "/v1/accounts",
            FORM,
            format!("country=US{v1}"),
        ),
        (
            AccountsApi::V1,
            Some("a+b c@x.test"),
            "/v1/accounts",
            FORM,
            format!("country=US&email=a%2Bb+c%40x.test{v1}"),
        ),
        (
            AccountsApi::V2,
            None,
            "/v2/core/accounts",
            json,
            format!("{{{v2}"),
        ),
        (
            AccountsApi::V2,
            Some("\"\u{e9}\\\n@x.test"),
            "/v2/core/accounts",
            json,
            format!("{{\"contact_email\":\"\\\"\u{e9}\\\\\\n@x.test\",{v2}"),
        ),
    ] {
        let open = async |s: &Stripe| s.open_account("acc_1", email, KEY).await;
        let (made, requests) = kept_with(api, &[ok(json!({ "id": " acct_1 " }))], open).await;
        assert_eq!(made.as_deref(), Ok("acct_1"));
        let post = format!("POST {path}");
        assert_eq!(sent(&requests[0]), [&post, kind, KEY, "", &body]);
        // Without a name nobody can say whose it is.
        for unnamed in [
            json!({}),
            json!({ "id": " " }),
            json!({ "id": 5 }),
            Value::Null,
        ] {
            let (made, _) = kept_with(api, &[ok(unnamed)], open).await;
            assert_eq!(made, Err(Error::Unreadable));
        }
    }
}

#[tokio::test]
async fn what_is_only_told_counts_once_stripe_took_it() {
    let on_demand = async |s: &Stripe| s.pay_out_on_demand("acct_1", "k").await;
    let reached = async |s: &Stripe| s.set_contact_email("acct_1", "a@x.test", "k").await;
    let (told, requests) = kept_with(AccountsApi::V2, &[ok(json!({}))], on_demand).await;
    assert_eq!(told, Ok(()));
    let interval = "payments%5Bpayouts%5D%5Bschedule%5D%5Binterval%5D=manual";
    let settings = ["POST /v1/balance_settings", FORM, "k", "acct_1", interval];
    assert_eq!(sent(&requests[0]), settings);
    for (api, path, kind, body) in [
        (
            AccountsApi::V1,
            "/v1/accounts/acct_1",
            FORM,
            "email=a%40x.test",
        ),
        (
            AccountsApi::V2,
            "/v2/core/accounts/acct_1",
            "application/json",
            r#"{"contact_email":"a@x.test"}"#,
        ),
    ] {
        let (told, requests) = kept_with(api, &[ok(json!({}))], reached).await;
        assert_eq!(told, Ok(()));
        let post = format!("POST {path}");
        assert_eq!(sent(&requests[0]), [&post, kind, "k", "", body]);
    }
    let refused = reply("400 Bad Request", "{}");
    let half = "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\n{".to_owned();
    for (answer, right) in [
        (reply("200 OK", "<html>"), Ok(())),
        (half, Ok(())),
        (refused, Err(Error::Refused(400))),
    ] {
        assert_eq!(asking(&[answer], on_demand).await.0, right);
    }
    let late = LIMIT + Duration::from_millis(500);
    let (told, _) = asking_slowly(late, &[ok(json!({}))], reached).await;
    assert_eq!(told, Err(Error::Unreachable));
}

#[tokio::test]
async fn a_form_is_shown_as_the_incumbent_shows_it() {
    let features = |component: &str| format!("&components%5B{component}%5D%5Bfeatures%5D");
    let trusted = "%5Bdisable_stripe_user_authentication%5D=";
    let whole = |component: &str, known: bool| {
        let (banner, own) = (features("notification_banner"), features(component));
        format!(
            "account=acct_1&components%5B{component}%5D%5Benabled%5D=true\
             &components%5Bnotification_banner%5D%5Benabled%5D=true{banner}{trusted}{known}\
             {own}%5Bexternal_account_collection%5D=true{own}{trusted}{known}"
        )
    };
    let banner = format!(
        "account=acct_1&components%5Bnotification_banner%5D%5Benabled%5D=true{}{trusted}false",
        features("notification_banner")
    );
    let shown = json!({ "client_secret": " sec_1", "expires_at": 5 });
    for (component, known, body) in [
        (
            Component::Onboarding,
            true,
            whole("account_onboarding", true),
        ),
        (
            Component::Management,
            false,
            whole("account_management", false),
        ),
        (Component::Banner, false, banner),
    ] {
        let show = async |s: &Stripe| s.show("acct_1", component, known, "k").await;
        let (session, requests) = asking(&[ok(shown.clone())], show).await;
        let session = session.unwrap();
        assert_eq!(
            (&*session.client_secret.0, &session.expires_at),
            (" sec_1", &json!(5))
        );
        assert!(!format!("{session:?}").contains("sec_1"));
        assert_eq!(
            sent(&requests[0]),
            ["POST /v1/account_sessions", FORM, "k", "", &body]
        );
    }
    let show = async |s: &Stripe| s.show("acct_1", Component::Banner, false, "k").await;
    for none in [
        json!({}),
        json!({ "client_secret": " " }),
        json!({ "client_secret": 5 }),
    ] {
        assert_eq!(asking(&[ok(none)], show).await.0, Err(Error::Unreadable));
    }
}

fn listed(accounts: Value, has_more: bool) -> String {
    ok(json!({ "object": "list", "data": accounts, "has_more": has_more }))
}

/// One that names `owner`.
fn of(id: &str, owner: &str) -> Value {
    json!({ "id": id, "metadata": { OWNER: owner } })
}

/// Both interfaces have the first one's list read, to its end, from a day before the seller was known here.
#[tokio::test]
async fn a_seller_s_accounts_are_looked_for_in_the_whole_list() {
    let pages = [
        listed(
            json!([of("acct_9", "acc_2"), of(" acct_1 ", " acc_1 ")]),
            true,
        ),
        listed(
            json!([{ "id": "acct_8" }, { "id": "acct_7", "metadata": null }]),
            true,
        ),
        listed(
            json!([of("acct_2", "acc_1"), of("acct_3", "acc_10")]),
            false,
        ),
    ];
    // A page may be longer than any other reply.
    let mut pages = pages;
    pages[2] = listed(
        json!([of("acct_2", "acc_1"), { "id": "acct_3", "about": "-".repeat(1 << 20) }]),
        false,
    );
    for (since, from) in [
        (Some(1_469_922_850_259), "&created%5Bgte%5D=1469836450"),
        (None, ""),
    ] {
        for api in [AccountsApi::V1, AccountsApi::V2] {
            let ask = async |stripe: &Stripe| stripe.accounts_of("acc_1", since).await;
            let (found, requests) = kept_with(api, &pages, ask).await;
            let found = found.unwrap().unwrap();
            assert_eq!(found.references, ["acct_1", "acct_2"]);
            assert!(found.is_whole);
            let asked: Vec<_> = requests.iter().map(|request| sent(request)).collect();
            for (request, after) in asked.iter().zip(["", "acct_1", "acct_7"]) {
                let after = match after {
                    "" => String::new(),
                    after => format!("&starting_after={after}"),
                };
                let line = format!("GET /v1/accounts?limit=100{from}{after}");
                assert_eq!(*request, [line.as_str(), "", "", "", ""]);
            }
        }
    }
}

#[tokio::test]
async fn a_list_that_cannot_be_understood_names_nobody() {
    let ask = async |stripe: &Stripe| stripe.accounts_of("acc_1", None).await;
    for (page, found) in [
        (ok(json!({ "data": [] })), Ok(None)),
        (ok(json!({ "data": {}, "has_more": false })), Ok(None)),
        (ok(json!({ "data": [], "has_more": "false" })), Ok(None)),
        (ok(Value::Null), Ok(None)),
        (listed(json!([]), true), Ok(None)),
        (listed(json!([{ "id": " " }]), true), Ok(None)),
        (listed(json!([of(" ", "acc_1")]), false), Ok(None)),
        (listed(json!([null]), false), Err(Error::Unreadable)),
        (reply("200 OK", "["), Err(Error::Unreadable)),
        (
            reply("429 Too Many Requests", "{}"),
            Err(Error::Refused(429)),
        ),
    ] {
        let (told, _) = kept_with(AccountsApi::V2, &[page], ask).await;
        assert_eq!(told, found);
    }
}

/// What was found until then counts.
#[tokio::test]
async fn a_list_that_takes_too_long_is_cut_short() {
    let pages = [
        listed(json!([of("acct_1", "acc_1")]), true),
        listed(json!([of("acct_2", "acc_1")]), false),
    ];
    let ask = async |stripe: &Stripe| {
        let limit = Duration::from_millis(600);
        stripe.accounts_within(limit, "acc_1", None).await
    };
    let (found, _) = asking_slowly(Duration::from_millis(400), &pages, ask).await;
    let found = found.unwrap().unwrap();
    assert_eq!(found.references, ["acct_1"]);
    assert!(!found.is_whole);
    let ask = async |stripe: &Stripe| stripe.accounts_within(Duration::ZERO, "acc_1", None).await;
    let (found, _) = asking(&[], ask).await;
    assert!(!found.unwrap().unwrap().is_whole);
}
