use super::*;
use crate::{creation::*, payments::*};
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

mod creation;
mod disputes;
mod events;
mod fundings;
mod keys;
mod onboarding;
mod payouts;
mod refunds;
mod standing;
mod webhooks;

/// Answers each call with the next of `replies`, and returns what `ask` made of them
/// and what each call sent. Every reply must be asked for.
async fn asking<T>(replies: &[String], ask: impl AsyncFnOnce(&Stripe) -> T) -> (T, Vec<String>) {
    asking_slowly(Duration::ZERO, replies, ask).await
}

/// `asking`, where each reply comes this long after its request.
async fn asking_slowly<T>(
    wait: Duration,
    replies: &[String],
    ask: impl AsyncFnOnce(&Stripe) -> T,
) -> (T, Vec<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let stripe = Stripe::new("fixture-key", Some(&base)).unwrap();
    let serve = async {
        let mut requests = Vec::new();
        for reply in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !whole(&request) {
                assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
            }
            std::thread::sleep(wait);
            // The client hangs up on a reply it refuses to read to its end.
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.shutdown().await;
            requests.push(String::from_utf8(request).unwrap());
        }
        requests
    };
    tokio::join!(ask(&stripe), serve)
}

/// Whether a request's headers, and the body whose length they give, have come.
fn whole(request: &[u8]) -> bool {
    let text = String::from_utf8_lossy(request).to_ascii_lowercase();
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return false;
    };
    let length = head
        .split_once("\r\ncontent-length: ")
        .map_or("0", |(_, rest)| rest.split("\r\n").next().unwrap());
    body.len() == length.parse::<usize>().unwrap()
}

/// Answers one request for the balance with `reply` and returns what it sent.
async fn asked(reply: &str) -> (Result<i64, Error>, String) {
    let balance = async |stripe: &Stripe| stripe.available_balance("usd").await;
    let (balance, mut requests) = asking(&[reply.to_owned()], balance).await;
    (balance, requests.remove(0))
}

fn reply(status: &str, body: &str) -> String {
    let length = body.len();
    format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}")
}

fn ok(body: Value) -> String {
    reply("200 OK", &body.to_string())
}

/// A request's first line, its idempotency key and its body. Every payment request
/// carries the version, the key and the content type the incumbent gives it.
fn parts(request: &str) -> (&str, Option<&str>, &str) {
    let (head, body) = request.split_once("\r\n\r\n").unwrap();
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap().strip_suffix(" HTTP/1.1").unwrap();
    let headers: Vec<_> = lines.map(|line| line.split_once(": ").unwrap()).collect();
    let header = |name: &str| {
        let mut named = headers.iter().filter(|(n, _)| n.eq_ignore_ascii_case(name));
        let value = named.next().map(|(_, value)| *value);
        assert_eq!(named.next(), None, "{name}");
        value
    };
    assert_eq!(header("Authorization"), Some("Basic Zml4dHVyZS1rZXk6"));
    assert_eq!(header("Stripe-Version"), Some(VERSION));
    let form = Some("application/x-www-form-urlencoded");
    assert_eq!(header("Content-Type"), form);
    (first, header("Idempotency-Key"), body)
}

#[tokio::test]
async fn a_balance_is_asked_for_as_the_incumbent_asks() {
    let body = r#"{"available":[{"amount":-250,"currency":"usd"}]}"#;
    let (balance, request) = asked(&reply("200 OK", body)).await;
    assert_eq!(balance, Ok(-250));
    let request = request.to_ascii_lowercase();
    assert!(request.starts_with("get /v1/balance http/1.1\r\n"));
    // `fixture-key:` in base64.
    assert!(request.contains("\r\nauthorization: basic zml4dhvyzs1rzxk6\r\n"));
    assert!(request.contains(&format!("\r\nstripe-version: {VERSION}\r\n")));
}

#[tokio::test]
async fn anything_but_a_whole_reply_is_an_error() {
    let refused = r#"{"error":{"message":"Invalid API Key"}}"#;
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{";
    let long = " ".repeat(LARGEST_REPLY + 1);
    let elsewhere =
        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\n\r\n";
    for (text, error) in [
        (reply("401 Unauthorized", refused), Error::Refused(401)),
        (elsewhere.to_owned(), Error::Refused(302)),
        (reply("200 OK", "<html>"), Error::Unreadable),
        (reply("200 OK", "{}"), Error::Unreadable),
        (reply("200 OK", &long), Error::Unreadable),
        (cut.to_owned(), Error::Unreachable),
    ] {
        assert_eq!(asked(&text).await.0, Err(error));
    }
    let closed = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        format!("http://{}", listener.local_addr().unwrap())
    };
    let stripe = Stripe::new("fixture-key", Some(&closed)).unwrap();
    let balance = stripe.available_balance("usd").await;
    assert_eq!(balance, Err(Error::Unreachable));
}

#[test]
fn only_the_currency_asked_for_counts() {
    let entry = |currency: &str, amount: Value| json!({ "currency": currency, "amount": amount });
    let balance = |entries: &[Value]| json!({ "available": entries, "pending": [] });
    let usd = |entries: &[Value]| available(&balance(entries), "usd");
    let five = entry("usd", json!(500));
    assert_eq!(usd(&[five.clone(), entry("usd", json!(-20))]), Some(480));
    assert_eq!(usd(&[five.clone(), entry("eur", json!(7))]), Some(500));
    assert_eq!(usd(&[entry("eur", json!(null))]), Some(0));
    assert_eq!(usd(&[]), Some(0));
    for wrong in [json!(null), json!("500"), json!(5.5)] {
        assert_eq!(usd(&[five.clone(), entry("usd", wrong)]), None);
    }
    let most = entry("usd", json!(i64::MAX));
    assert_eq!(usd(&[most, five.clone()]), None);
    // The incumbent throws on an entry that is null and passes over any other without a currency.
    assert_eq!(usd(&[five.clone(), json!(null)]), None);
    assert_eq!(usd(&[five.clone(), json!("usd"), json!({})]), Some(500));
    assert_eq!(available(&json!({ "available": {} }), "usd"), None);
    assert_eq!(available(&json!(null), "usd"), None);
}

#[test]
fn a_balance_is_shown_without_what_stripe_leaves_out() {
    let of = |available: Value| shown(&json!({ "available": available }), "usd");
    let five = json!({ "currency": "usd", "amount": 500 });
    let less = json!({ "currency": "usd", "amount": -720 });
    assert_eq!(of(json!([five, less])), Some(-220));
    let nothing = json!({ "currency": "usd", "amount": null });
    let unsaid = json!({ "currency": "usd" });
    let euros = json!({ "currency": "eur", "amount": "7" });
    assert_eq!(
        of(json!([five, nothing, unsaid, euros, "usd", {}])),
        Some(500)
    );
    for none in [json!(null), json!([])] {
        assert_eq!(of(none), Some(0));
    }
    assert_eq!(shown(&json!({}), "usd"), Some(0));
    assert_eq!(shown(&json!([]), "usd"), Some(0));
    for wrong in [json!({}), json!("usd"), json!([five, null])] {
        assert_eq!(of(wrong), None);
    }
    for amount in [json!("500"), json!(5.5), json!(true)] {
        assert_eq!(of(json!([{ "currency": "usd", "amount": amount }])), None);
    }
    assert_eq!(shown(&json!(null), "usd"), None);
}

#[tokio::test]
async fn a_balance_that_is_shown_is_asked_for_once() {
    let body = json!({ "available": [{ "currency": "usd", "amount": 1 }] });
    for (reply, told) in [
        (ok(body), Ok(1)),
        (reply("200 OK", ""), Err(Error::Unreadable)),
        (
            reply("429 Too Many Requests", "{}"),
            Err(Error::Refused(429)),
        ),
    ] {
        let ask = async |stripe: &Stripe| stripe.balance_shown("usd").await;
        let (balance, requests) = asking(&[reply], ask).await;
        assert_eq!(balance, told);
        assert!(requests[0].starts_with("GET /v1/balance HTTP/1.1\r\n"));
    }
}

#[tokio::test]
async fn an_account_is_read_by_the_interface_it_was_created_with() {
    use crate::accounts::AccountsApi;
    let account = json!({ "id": "acct_1/2" });
    let ask = async |stripe: &Stripe| {
        assert_eq!(stripe.accounts(), AccountsApi::V2);
        let stripe = Stripe::new(&stripe.key, Some(stripe.base.as_str())).unwrap();
        let stripe = stripe.with_accounts(AccountsApi::V1);
        assert_eq!(stripe.accounts(), AccountsApi::V1);
        stripe.account("acct_1/2").await
    };
    let (told, requests) = asking(&[ok(account.clone())], ask).await;
    assert_eq!(told, Ok(Some(account)));
    assert_eq!(requests.len(), 1);
    assert!(requests[0].starts_with("GET /v1/accounts/acct_1%2F2 HTTP/1.1\r\n"));
    assert!(requests[0].ends_with("\r\n\r\n"));
    for (name, accounts) in [
        ("v1", Some(AccountsApi::V1)),
        ("v2", Some(AccountsApi::V2)),
        ("V1", None),
        ("", None),
    ] {
        assert_eq!(AccountsApi::named(name), accounts, "{name}");
    }
}

/// An account of the second interface that is told of so, and its bank accounts and cards in these pages after it.
async fn with_destinations(
    account: Value,
    pages: &[Value],
) -> (Result<Option<Value>, Error>, Vec<String>) {
    let replies: Vec<String> = [&account]
        .into_iter()
        .chain(pages)
        .cloned()
        .map(ok)
        .collect();
    let (told, requests) = asking(&replies, async |stripe| stripe.account("acct_1/2").await).await;
    let path = |request: String| request.split(' ').nth(1).unwrap().to_owned();
    (told, requests.into_iter().map(path).collect())
}

#[tokio::test]
async fn an_account_of_the_second_interface_is_told_apart_from_where_it_is_paid_out_to() {
    let bank = |id: &str, is_default: Value| {
        json!({
            "id": id,
            "object": "bank_account",
            "country": "US",
            "currency": "usd",
            "last4": "6789",
            "default_for_currency": is_default,
        })
    };
    let page = |data: Value, has_more: bool| json!({ "data": data, "has_more": has_more });
    let (other, dollars) = (bank(" ba_1 ", json!(false)), bank("ba_2", json!(true)));

    let open = json!({ "id": "acct_1/2", "external_accounts": "none of it" });
    let pages = [page(json!([other]), true), page(json!([dollars]), true)];
    let (told, requests) = with_destinations(open.clone(), &pages).await;
    let account = told.unwrap().unwrap();
    assert_eq!(account["id"], "acct_1/2");
    assert_eq!(
        account["external_accounts"]["data"],
        json!([other, dollars])
    );
    assert_eq!(
        requests,
        [
            "/v2/core/accounts/acct_1%2F2?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
            "/v1/accounts/acct_1%2F2/external_accounts?limit=100",
            "/v1/accounts/acct_1%2F2/external_accounts?limit=100&starting_after=ba_1",
        ]
    );

    let mut bare = other.clone();
    bare.as_object_mut().unwrap().remove("default_for_currency");
    let mut unnumbered = other.clone();
    unnumbered["last4"] = " ".into();
    let mut card = other.clone();
    card["object"] = "card".into();
    card["country"] = Value::Null;
    for (pages, is_said) in [
        (vec![page(json!([]), false)], true),
        (vec![page(json!([bare]), false)], true),
        (vec![page(json!([card]), false)], true),
        (vec![page(json!([bare, other]), false)], false),
        (vec![page(json!([unnumbered]), false)], false),
        (vec![page(json!([null]), false)], false),
        (vec![page(json!([]), true)], false),
        (vec![json!(null)], false),
        (vec![json!({ "data": [] })], false),
        (vec![json!({ "data": {}, "has_more": false })], false),
        (vec![page(json!([other]), true); 5], false),
    ] {
        let (told, _) = with_destinations(open.clone(), &pages).await;
        assert_eq!(told.unwrap().is_some(), is_said, "{pages:?}");
    }

    // What a closed one could be paid out to is not asked for, nor that of one that Stripe says nothing of.
    let closed = json!({ "id": "acct_1/2", "closed": true });
    let (told, requests) = with_destinations(closed.clone(), &[]).await;
    assert_eq!((told, requests.len()), (Ok(Some(closed)), 1));
    let (told, requests) = with_destinations(Value::Null, &[]).await;
    assert_eq!((told, requests.len()), (Err(Error::Unreadable), 1));
}

#[test]
fn a_key_goes_only_to_an_https_origin_or_this_machine() {
    let taken = |base| Stripe::new("fixture-key", base).is_some();
    for base in [
        None,
        Some("https://api.stripe.com"),
        Some("https://stripe.example.test:8443/"),
        Some("http://localhost:12111"),
        Some("http://127.0.0.1:12111"),
        Some("http://[::1]:12111"),
    ] {
        assert!(taken(base), "{base:?}");
    }
    for base in [
        "",
        "api.stripe.com",
        "http://api.stripe.com",
        "http://localhost.example.test",
        "https://user@api.stripe.com",
        "https://:word@api.stripe.com",
        "https://api.stripe.com/v1",
        "https://api.stripe.com/?a=b",
        "https://api.stripe.com/#a",
        "file:///etc/hosts",
    ] {
        assert!(!taken(Some(base)), "{base}");
    }
    for key in ["", "a key", "a:key", "key\n", "k\u{e9}y"] {
        assert!(Stripe::new(key, None).is_none(), "{key:?}");
    }
}

#[test]
fn the_api_version_is_the_incumbent_s() {
    let registry: Value =
        serde_json::from_str(include_str!("../../../stripe-config/webhook-events.json")).unwrap();
    assert_eq!(registry["apiVersion"], VERSION);
    let gateway = include_str!("../../index.ts");
    assert!(gateway.contains(&format!("|| \"{LIVE}\"")));
    assert!(gateway.contains("stripeRequest<StripeBalanceResponse>(\"/v1/balance\", {"));
    let sum = "(balance.available ?? [])
        .filter((entry) => entry.currency === input.currencyCode)
        .reduce((sum, entry) => sum + (entry.amount ?? 0), 0);";
    assert!(gateway.replace('\r', "").contains(sum));
}

fn intent(more: Value) -> Value {
    let mut intent = json!({
        "id": "pi_1",
        "object": "payment_intent",
        "status": "succeeded",
        "amount": 2640,
        "amount_received": 2640,
        "currency": "usd",
        "last_payment_error": null,
        "metadata": { "payment_id": "pay_1" },
    });
    let more = more.as_object().unwrap().clone();
    intent.as_object_mut().unwrap().extend(more);
    intent
}

#[tokio::test]
async fn a_payment_is_asked_for_and_read_as_the_incumbent_does() {
    let declined = json!({ "code": "card_declined" });
    for (more, outcome, amount) in [
        (json!({}), Outcome::Captured, Some(2640)),
        // What was collected, not what was asked for.
        (json!({ "amount_received": 1 }), Outcome::Captured, Some(1)),
        (json!({ "amount_received": null }), Outcome::Captured, None),
        (
            json!({ "status": "requires_capture" }),
            Outcome::Authorized,
            Some(2640),
        ),
        (
            json!({ "status": "canceled" }),
            Outcome::Cancelled,
            Some(2640),
        ),
        (
            json!({ "status": "processing" }),
            Outcome::Pending,
            Some(2640),
        ),
        (
            json!({ "status": "requires_action" }),
            Outcome::Pending,
            Some(2640),
        ),
        (
            json!({ "status": "requires_confirmation" }),
            Outcome::Pending,
            Some(2640),
        ),
        (
            json!({ "status": "requires_payment_method" }),
            Outcome::Pending,
            Some(2640),
        ),
        (
            json!({ "status": "requires_payment_method", "last_payment_error": declined }),
            Outcome::Failed,
            Some(2640),
        ),
        (
            json!({ "status": "repainted" }),
            Outcome::Unknown,
            Some(2640),
        ),
        (json!({ "status": null }), Outcome::Unknown, Some(2640)),
    ] {
        let replies = [ok(intent(more.clone()))];
        let (payment, requests) =
            asking(&replies, async |s: &Stripe| s.standing("pi_1").await).await;
        let word = |status: &Value| status.as_str().unwrap_or("unknown").to_owned();
        let expected = Payment {
            kind: Kind::Intent,
            reference: "pi_1".into(),
            outcome,
            status: more.get("status").map_or("succeeded".into(), word),
            payment_id: Some("pay_1".into()),
            amount,
            currency: Some("usd".into()),
            failure_code: more["last_payment_error"]["code"]
                .as_str()
                .map(str::to_owned),
            failure_message: None,
            redirect_url: None,
            client_secret: None,
            declined: false,
            liability: None,
            returned: None,
        };
        assert_eq!(payment, Ok(Some(expected)), "{more}");
        assert_eq!(
            parts(&requests[0]),
            ("GET /v1/payment_intents/pi_1", None, "")
        );
    }
    for (body, read) in [
        (intent(json!({ "id": "ch_1" })), Ok(None)),
        (intent(json!({ "object": "charge" })), Ok(None)),
        (json!({}), Ok(None)),
        (json!(null), Err(Error::Unreadable)),
        (intent(json!({ "status": 4 })), Err(Error::Unreadable)),
    ] {
        let ask = async |s: &Stripe| s.standing("pi_1").await;
        assert_eq!(asking(&[ok(body.clone())], ask).await.0, read, "{body}");
    }
    let missing = [reply(
        "404 Not Found",
        r#"{"error":{"message":"No such payment_intent"}}"#,
    )];
    let (payment, _) = asking(&missing, async |s: &Stripe| s.standing("pi_1").await).await;
    assert_eq!(payment, Err(Error::Refused(404)));
}

#[tokio::test]
async fn a_reference_is_one_part_of_the_address() {
    let ask = async |s: &Stripe| s.standing("pi_1/cancel?a=b#c").await;
    let (_, requests) = asking(&[ok(intent(json!({})))], ask).await;
    let (first, ..) = parts(&requests[0]);
    assert_eq!(first, "GET /v1/payment_intents/pi_1%2Fcancel%3Fa=b%23c");
    for nothing in ["", ".", ".."] {
        let ask = async |s: &Stripe| s.standing(nothing).await;
        assert_eq!(asking(&[], ask).await.0, Err(Error::Unreadable));
    }
}

#[tokio::test]
async fn a_payment_is_searched_for_by_the_id_it_was_created_with() {
    let find = async |s: &Stripe| s.standing_for("wfp_1").await;
    let (found, requests) = asking(&[ok(json!({ "data": [intent(json!({}))] }))], find).await;
    assert_eq!(found.unwrap().unwrap().reference, "pi_1");
    let search =
        "GET /v1/payment_intents/search?query=metadata%5B%27payment_id%27%5D%3A%27wfp_1%27&limit=1";
    assert_eq!(parts(&requests[0]), (search, None, ""));
    assert_eq!(asking(&[ok(json!({ "data": [] }))], find).await.0, Ok(None));
    // Anything but an empty list does not say that there is none.
    for odd in [
        json!({}),
        json!({ "data": [null] }),
        json!({ "data": [{}] }),
    ] {
        assert_eq!(asking(&[ok(odd)], find).await.0, Err(Error::Unreadable));
    }
    // What was returned of its money is read from its charge.
    let charged = json!({ "data": [intent(json!({ "latest_charge": "ch_1" }))] });
    let charge = json!({ "id": "ch_1", "refunded": true });
    let (found, requests) = asking(&[ok(charged), ok(charge)], find).await;
    assert_eq!(found.unwrap().unwrap().returned, Some(Returned::All));
    assert_eq!(parts(&requests[1]), ("GET /v1/charges/ch_1", None, ""));
    // An id cannot end the text it is searched as.
    let odd = async |s: &Stripe| s.standing_for(r"a'\b").await;
    let (_, requests) = asking(&[ok(json!({ "data": [] }))], odd).await;
    assert!(requests[0].contains("%3A%27a%5C%27%5C%5Cb%27&limit=1"));
}

#[tokio::test]
async fn a_payment_is_cancelled_without_a_key_or_a_body() {
    let cancel = async |s: &Stripe| s.cancel("pi_1").await;
    let cancelled = ok(intent(json!({ "status": "canceled" })));
    let (payment, requests) = asking(&[cancelled], cancel).await;
    assert_eq!(payment.unwrap().outcome, Outcome::Cancelled);
    let path = "POST /v1/payment_intents/pi_1/cancel";
    assert_eq!(parts(&requests[0]), (path, None, ""));
    let body = r#"{"error":{"code":"payment_intent_unexpected_state"}}"#;
    let refused = [reply("400 Bad Request", body)];
    assert_eq!(asking(&refused, cancel).await.0, Err(Error::Refused(400)));
    let nothing = [ok(json!({}))];
    assert_eq!(asking(&nothing, cancel).await.0, Err(Error::Unreadable));
    // Only a payment intent can be cancelled, so nothing is asked.
    let session = async |s: &Stripe| s.cancel("cs_1").await;
    assert_eq!(asking(&[], session).await.0, Err(Error::Unreadable));
}

#[test]
fn only_a_refusal_says_that_nothing_was_done() {
    for (error, is_unclear) in [
        (Error::Unreachable, true),
        (Error::Unreadable, true),
        (Error::Refused(302), true),
        (Error::Refused(400), false),
        (Error::Refused(407), false),
        (Error::Refused(408), true),
        (Error::Refused(409), true),
        (Error::Refused(410), false),
        (Error::Refused(429), false),
        (Error::Refused(499), false),
        (Error::Refused(500), true),
        (Error::Refused(503), true),
    ] {
        assert_eq!(error.is_unclear(), is_unclear, "{error:?}");
    }
    let incumbent = include_str!("../../../platform-runtime/provider-failure.ts");
    let rule = "return providerStatus < 400 || providerStatus === 408 || providerStatus === 409 || providerStatus >= 500;";
    assert!(incumbent.contains(rule));
}

#[test]
fn the_payment_requests_are_the_incumbent_s() {
    let gateway = include_str!("../../../stripe-payments/index.ts").replace("\r\n", "\n");
    for text in [
        "headers.set(\"Content-Type\", \"application/x-www-form-urlencoded\");",
        "`/v1/payment_intents/${encodeURIComponent(reference)}`,\n        { method: \"GET\" },",
        "? `/v1/checkout/sessions/${encodeURIComponent(reference)}/expire`\n          : null",
        "? `/v1/payment_intents/${encodeURIComponent(reference)}/cancel`\n          : null;",
        "await stripeRequest(path, { method: \"POST\" });",
        "`/v1/payment_intents/${encodeURIComponent(reference)}/cancel`,\n        { method: \"POST\" },",
        "if (governance.kind === \"ungoverned\") return undefined;",
        "if (!Array.isArray(result?.data)) throw new Error(",
        "const query = `metadata['payment_id']:'${stripeSearchLiteral(normalizedPaymentId)}'`;",
        "new URLSearchParams({ query, limit: \"1\" });",
        "payment_intent: paymentIntentReference,\n            amount: String(amount),\n            reason: \"requested_by_customer\",",
        "new URLSearchParams({ payment_intent: input.processorPaymentReference, limit: \"100\" });",
        "if (page === 10) return indeterminate(\"page-limit\");",
    ] {
        assert!(gateway.contains(text), "{text}");
    }
}
