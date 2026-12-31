use super::{asking, asking_slowly, ok, reply};
use crate::{Error, Fault, LIMIT, Stripe, VERSION, payouts::*};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const FORM: Option<&str> = Some("application/x-www-form-urlencoded");
const TRANSFER: &str = "settlement:payout:pay_1:transfer";
const PAYOUT: &str = "settlement:payout:pay_1:payout";
const BAD: &str = "400 Bad Request";

fn sending() -> Sending<'static> {
    Sending {
        payout_id: "pay_1",
        account_id: "acc_1",
        connected: "acct_1",
        amount: 2450,
        currency: "usd",
    }
}

/// A request's first line, its body, and the headers that matter to Stripe: its content
/// type, its idempotency key and the connected account it is made as.
type Sent<'a> = (&'a str, &'a str, [Option<&'a str>; 3]);

fn sent(request: &str) -> Sent<'_> {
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
    let kept = ["Content-Type", "Idempotency-Key", "Stripe-Account"];
    (first, body, kept.map(header))
}

fn with(mut made: Value, more: Value) -> Value {
    let more = more.as_object().unwrap().clone();
    made.as_object_mut().unwrap().extend(more);
    made
}

fn transferred(more: Value) -> Value {
    let made = json!({
        "id": "tr_1",
        "object": "transfer",
        "amount": 2450,
        "amount_reversed": 0,
        "reversed": false,
        "currency": "usd",
        "destination": "acct_1",
        "metadata": { "payout_id": "pay_1" },
        "reversals": { "data": [], "has_more": false },
    });
    with(made, more)
}

fn paid_out(more: Value) -> Value {
    let made = json!({
        "id": "po_1",
        "object": "payout",
        "status": "pending",
        "amount": 2450,
        "currency": "usd",
        "failure_code": null,
        "failure_message": null,
        "metadata": { "payout_id": "pay_1" },
    });
    with(made, more)
}

fn made(reference: &str, status: &str) -> Made {
    Made {
        reference: reference.into(),
        status: status.into(),
    }
}

fn page(made: &[Value], more: Value) -> String {
    ok(json!({ "data": made, "has_more": more }))
}

fn expected_payout() -> Payout {
    Payout {
        reference: "po_1".into(),
        status: "pending".into(),
        payout_id: Some("pay_1".into()),
        amount: Some(2450),
        currency: Some("usd".into()),
        failure_code: None,
        failure_message: None,
    }
}

#[tokio::test]
async fn a_reference_is_one_part_of_the_address() {
    let ask = async |s: &Stripe| s.payout("acct_1", "po_1/cancel?a=b#c").await;
    let (_, requests) = asking(&[ok(paid_out(json!({})))], ask).await;
    let (first, ..) = sent(&requests[0]);
    assert_eq!(first, "GET /v1/payouts/po_1%2Fcancel%3Fa=b%23c");
    for nothing in ["", ".", ".."] {
        let ask = async |s: &Stripe| s.payout("acct_1", nothing).await;
        assert_eq!(asking(&[], ask).await.0, Err(Error::Unreadable.into()));
    }
}

#[tokio::test]
async fn a_transfer_is_sent_as_the_incumbent_sends_it() {
    let send = async |s: &Stripe| s.transfer_out(&sending(), TRANSFER).await;
    let (sent_out, requests) = asking(&[ok(transferred(json!({})))], send).await;
    assert_eq!(sent_out, Ok(made("tr_1", "created")));
    let body = "amount=2450&currency=usd&destination=acct_1&transfer_group=payout%3Apay_1\
                &metadata%5Bfunds_strategy%5D=platform-held-on-demand-payout\
                &metadata%5Bpayout_id%5D=pay_1&metadata%5Baccount_id%5D=acc_1\
                &metadata%5Bsource_balance%5D=platform";
    let headers = [FORM, Some(TRANSFER), None];
    assert_eq!(sent(&requests[0]), ("POST /v1/transfers", body, headers));
    // Without a reference nobody knows what was made, so it is no answer.
    for body in [json!({}), json!({ "id": " " }), json!({ "id": 4 })] {
        let unread = Err(Error::Unreadable.into());
        assert_eq!(asking(&[ok(body)], send).await.0, unread);
    }
}

#[tokio::test]
async fn a_payout_is_sent_once_its_account_pays_out_only_when_asked() {
    let send = async |s: &Stripe| s.pay_out(&sending(), PAYOUT).await;
    let replies = [ok(json!({})), ok(paid_out(json!({})))];
    let (sent_out, requests) = asking(&replies, send).await;
    assert_eq!(sent_out, Ok(made("po_1", "pending")));
    let setting = "settlement:payout:pay_1:payout:manual-payouts";
    let manual = "payments%5Bpayouts%5D%5Bschedule%5D%5Binterval%5D=manual";
    let headers = [FORM, Some(setting), Some("acct_1")];
    let first = ("POST /v1/balance_settings", manual, headers);
    assert_eq!(sent(&requests[0]), first);
    let body = "amount=2450&currency=usd\
                &metadata%5Bfunds_strategy%5D=platform-held-on-demand-payout\
                &metadata%5Btransfer_group%5D=payout%3Apay_1\
                &metadata%5Bpayout_id%5D=pay_1&metadata%5Baccount_id%5D=acc_1";
    let headers = [FORM, Some(PAYOUT), Some("acct_1")];
    assert_eq!(sent(&requests[1]), ("POST /v1/payouts", body, headers));

    // What it says of the setting is not read once it took it.
    for unread in [reply("200 OK", "<html></html>"), reply("200 OK", "")] {
        let replies = [unread, ok(paid_out(json!({})))];
        let sent_out = asking(&replies, send).await.0;
        assert_eq!(sent_out, Ok(made("po_1", "pending")));
    }

    // One call was answered, and no other came.
    let refused = [reply("403 Forbidden", "{}")];
    let later = Err(Error::Refused(403).into());
    assert_eq!(asking(&refused, send).await.0, later);
}

#[tokio::test]
async fn only_what_the_seller_alone_can_change_is_refused_for_good() {
    let transfer = async |s: &Stripe| s.transfer_out(&sending(), TRANSFER).await;
    let payout = async |s: &Stripe| s.pay_out(&sending(), PAYOUT).await;
    let no = |status: &str, error: Value| reply(status, &json!({ "error": error }).to_string());
    let invalid = |code: &str| {
        let kind = "invalid_request_error";
        json!({ "type": kind, "code": code, "message": "No bank." })
    };
    for code in [
        "bank_account_unusable",
        "insufficient_capabilities_for_transfer",
        "payouts_not_allowed",
    ] {
        let refused = Err(Unmade::Refused("No bank.".into()));
        let answer = no(BAD, invalid(code));
        let alone = [answer.clone()];
        assert_eq!(asking(&alone, transfer).await.0, refused, "{code}");
        // The setting that comes first can be refused as well as the payout.
        assert_eq!(asking(&alone, payout).await.0, refused, "{code}");
        let second = [ok(json!({})), answer];
        assert_eq!(asking(&second, payout).await.0, refused, "{code}");
    }
    let unsaid = json!({ "type": "invalid_request_error", "code": "payouts_not_allowed" });
    let own = "Stripe request failed with status 400.";
    let (refused, _) = asking(&[no(BAD, unsaid)], transfer).await;
    assert_eq!(refused, Err(Unmade::Refused(own.into())));

    let closed = invalid("payouts_not_allowed");
    let (busy, short) = ("provider_unavailable", "balance_insufficient");
    for (answer, status, category) in [
        (
            no("402 Payment Required", closed.clone()),
            402,
            "provider_declined",
        ),
        (no("403 Forbidden", closed.clone()), 403, "authentication"),
        (
            no("409 Conflict", closed.clone()),
            409,
            "capability_missing",
        ),
        (no("429 Too Many Requests", closed.clone()), 429, busy),
        (no("500 Internal Server Error", closed.clone()), 500, busy),
        (
            no(BAD, with(closed, json!({ "type": "api_error" }))),
            400,
            "configuration",
        ),
        (no(BAD, invalid("balance_insufficient")), 400, short),
        (
            no(BAD, invalid("PAYOUTS_NOT_ALLOWED")),
            400,
            "configuration",
        ),
        (
            no(BAD, json!({ "type": "invalid_request_error" })),
            400,
            "configuration",
        ),
        (no(BAD, json!("payouts_not_allowed")), 400, "configuration"),
        (no(BAD, json!(null)), 400, "configuration"),
        (reply(BAD, "null"), 400, "configuration"),
        (reply(BAD, "<html>"), 400, "configuration"),
    ] {
        let (refused, _) = asking(std::slice::from_ref(&answer), transfer).await;
        let later = Unmade::Failed(Fault {
            error: Error::Refused(status),
            class: format!("provider:{category}:{status}"),
        });
        assert_eq!(refused, Err(later), "{answer}");
    }
}

#[tokio::test]
async fn a_failure_is_named_as_the_incumbent_names_it() {
    let ask = async |s: &Stripe| {
        s.payout("acct_1", "po_1")
            .await
            .map_err(|fault| fault.class)
    };
    for (status, code, message, class) in [
        (
            "400 Bad Request",
            "",
            "This account was Rejected.",
            "provider_declined:400",
        ),
        (
            "400 Bad Request",
            "",
            "Insufficient funds.",
            "balance_insufficient:400",
        ),
        (
            "403 Forbidden",
            "missing_capability",
            "No.",
            "capability_missing:403",
        ),
        (
            "404 Not Found",
            "",
            "No requirements.",
            "capability_missing:404",
        ),
        (
            "500 Internal Server Error",
            "",
            "Expired API Key.",
            "authentication:500",
        ),
        (
            "402 Payment Required",
            "url_invalid",
            "No.",
            "configuration:402",
        ),
        (
            "404 Not Found",
            "resource_missing",
            "No such payout.",
            "configuration:404",
        ),
        ("418 I'm a teapot", "", "No.", "unknown:418"),
        (
            "503 Service Unavailable",
            "",
            "No.",
            "provider_unavailable:503",
        ),
    ] {
        let error = json!({ "error": { "code": code, "message": message } });
        let (named, _) = asking(&[reply(status, &error.to_string())], ask).await;
        assert_eq!(named, Err(format!("provider:{class}")));
    }
    // A reply that cannot be used is no answer of Stripe's.
    for lost in [
        ok(json!({})),
        "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n{".to_owned(),
    ] {
        assert_eq!(asking(&[lost], ask).await.0, Err("internal".into()));
    }

    let own = include_str!("../../../index.ts").replace("\r\n", "\n");
    let rules = include_str!("../../../../../contracts/http/provider-errors.ts");
    let rules = rules.replace("\r\n", "\n");
    for (rules, text) in [
        (
            &own,
            r#"const classifiedText = [code, message].filter(Boolean).join(" ");
  if (classifiedText.toLowerCase().includes("rejected")) {
    return "provider_declined";
  }

  return providerFailureCategory(classifiedText, status);"#,
        ),
        (
            &rules,
            r#"  if (status === 401 || status === 403) {
    return "authentication";
  }
  if (status === 400 || status === 404) {
    return "configuration";
  }
  if (status === 402) {
    return "provider_declined";
  }
  if (status === 409) {
    return "capability_missing";
  }
  if (status === 429 || status >= 500) {
    return "provider_unavailable";
  }
  return "unknown";"#,
        ),
        (
            &rules,
            r#"  const normalized = value.toLowerCase();
  if (normalized.includes("balance") || normalized.includes("insufficient")) {
    return "balance_insufficient";
  }
  if (normalized.includes("capability") || normalized.includes("requirement")) {
    return "capability_missing";
  }
  if (normalized.includes("api key") || normalized.includes("auth")) {
    return "authentication";
  }
  if (normalized.includes("config") || normalized.includes("url")) {
    return "configuration";
  }
  return fallback;"#,
        ),
    ] {
        assert!(rules.contains(text), "{text}");
    }
}

#[tokio::test]
async fn a_payout_is_read_as_the_incumbent_reads_it() {
    let ask = async |s: &Stripe| s.payout("acct_1", "po_1").await;
    let failed = json!({
        "status": " failed ",
        "failure_code": "account_closed",
        "failure_message": " The bank account has been closed. ",
    });
    let read = Payout {
        status: "failed".into(),
        failure_code: Some("account_closed".into()),
        failure_message: Some("The bank account has been closed.".into()),
        ..expected_payout()
    };
    let blank = json!({ "status": "", "failure_code": " ", "metadata": null, "amount": "2450" });
    let nothing_said = Payout {
        payout_id: None,
        amount: None,
        ..expected_payout()
    };
    for (more, payout) in [
        (json!({}), expected_payout()),
        (failed, read),
        (blank, nothing_said),
    ] {
        let (found, requests) = asking(&[ok(paid_out(more))], ask).await;
        assert_eq!(found, Ok(payout));
        let headers = [None, None, Some("acct_1")];
        assert_eq!(sent(&requests[0]), ("GET /v1/payouts/po_1", "", headers));
    }
    for id in [json!(null), json!("po_2")] {
        let other = [ok(paid_out(json!({ "id": id })))];
        assert_eq!(asking(&other, ask).await.0, Err(Error::Unreadable.into()));
    }
    let missing = [reply("404 Not Found", "{}")];
    assert_eq!(
        asking(&missing, ask).await.0,
        Err(Error::Refused(404).into())
    );
}

#[tokio::test]
async fn a_transfer_is_looked_up_before_it_comes_back() {
    let ask = async |s: &Stripe| s.transfer("tr_1").await;
    let (found, requests) = asking(&[ok(transferred(json!({})))], ask).await;
    let out = Transfer {
        amount: Some(2450),
        returned: 0,
        return_reference: "tr_1".into(),
    };
    assert_eq!(found, Ok(out));
    let none = [None, None, None];
    assert_eq!(sent(&requests[0]), ("GET /v1/transfers/tr_1", "", none));
    let back = json!({ "amount_reversed": 2450, "reversals": { "data": [{ "id": "trr_1" }] } });
    let (found, _) = asking(&[ok(transferred(back))], ask).await;
    let found = found.unwrap();
    assert_eq!((found.returned, &*found.return_reference), (2450, "trr_1"));
    let another = [ok(transferred(json!({ "id": "tr_2" })))];
    assert_eq!(asking(&another, ask).await.0, Err(Error::Unreadable.into()));

    let key = "settlement:payout:pay_1:transfer-reversal";
    let back = async |s: &Stripe| s.return_transfer("tr_1", &sending(), key).await;
    let (made, requests) = asking(&[ok(json!({ "id": "trr_1" }))], back).await;
    assert_eq!(made, Ok("trr_1".into()));
    let body = "amount=2450&metadata%5Bpayout_id%5D=pay_1&metadata%5Baccount_id%5D=acc_1";
    let headers = [FORM, Some(key), None];
    let path = "POST /v1/transfers/tr_1/reversals";
    assert_eq!(sent(&requests[0]), (path, body, headers));
    assert_eq!(
        asking(&[ok(json!({}))], back).await.0,
        Err(Error::Unreadable.into())
    );
}

#[tokio::test]
async fn an_earlier_transfer_is_the_only_one_for_its_payout_and_all_of_it() {
    let ask = async |s: &Stripe| s.earlier_transfer(&sending()).await;
    let list = "GET /v1/transfers?transfer_group=payout%3Apay_1&limit=100";
    let found = Earlier::Found(made("tr_1", "created"));
    for more in [
        json!({}),
        json!({ "destination": { "id": "acct_1" }, "currency": "USD" }),
    ] {
        let listed = [page(&[transferred(more)], json!(false))];
        let (earlier, requests) = asking(&listed, ask).await;
        assert_eq!(earlier, Ok(found.clone()));
        assert_eq!(sent(&requests[0]), (list, "", [None, None, None]));
    }
    let none = asking(&[page(&[], json!(false))], ask).await.0;
    assert_eq!(none, Ok(Earlier::Nothing));

    let one = |more: Value| page(&[transferred(more)], json!(false));
    let other = "Stripe's transfer for the payout does not match it.";
    let returned = "Stripe's transfer for the payout was returned.";
    let partial = "Stripe's list of transfers for the payout is incomplete.";
    let twice = [transferred(json!({})), transferred(json!({ "id": "tr_2" }))];
    for (listed, why) in [
        (one(json!({ "id": null })), other),
        (one(json!({ "id": " " })), other),
        (one(json!({ "metadata": null })), other),
        (one(json!({ "metadata": { "payout_id": "pay_2" } })), other),
        (one(json!({ "destination": "acct_2" })), other),
        (one(json!({ "destination": { "id": "acct_2" } })), other),
        (one(json!({ "destination": null })), other),
        (one(json!({ "amount": 2449 })), other),
        (one(json!({ "amount": null })), other),
        (one(json!({ "currency": "eur" })), other),
        (one(json!({ "currency": null })), other),
        (one(json!({ "reversed": true })), returned),
        (one(json!({ "reversed": null })), returned),
        (one(json!({ "amount_reversed": 1 })), returned),
        (one(json!({ "amount_reversed": null })), returned),
        (page(&[json!(null)], json!(false)), other),
        (
            page(&twice, json!(false)),
            "Stripe has more than one transfer for the payout.",
        ),
        // What a page leaves out may be the one that was made.
        (page(&[transferred(json!({}))], json!(true)), partial),
        (page(&[], json!(true)), partial),
        (page(&[], json!(null)), partial),
        (ok(json!({ "data": {}, "has_more": false })), partial),
        (ok(json!({})), partial),
        (reply("200 OK", "<html>"), partial),
    ] {
        let (earlier, _) = asking(std::slice::from_ref(&listed), ask).await;
        assert_eq!(earlier, Ok(Earlier::Unclear(why)), "{listed}");
    }
    let failed = asking(&[reply("500 Internal Server Error", "{}")], ask).await;
    assert_eq!(failed.0, Err(Error::Refused(500).into()));
}

#[tokio::test]
async fn an_earlier_payout_is_looked_for_on_every_page() {
    let ask = async |s: &Stripe| s.earlier_payout(&sending(), 1_766_534_400).await;
    let another = |id: &str| paid_out(json!({ "id": id, "metadata": { "payout_id": "pay_9" } }));
    let plain = paid_out(json!({ "id": "po_8", "metadata": {} }));
    let pages = [
        page(&[another("po_9"), plain], json!(true)),
        page(&[paid_out(json!({ "status": "paid" }))], json!(true)),
        page(&[another("po_7")], json!(false)),
    ];
    let (found, requests) = asking(&pages, ask).await;
    assert_eq!(found, Ok(Earlier::Found(made("po_1", "paid"))));
    let list = "GET /v1/payouts?created%5Bgte%5D=1766534400&limit=100";
    let after = |last: &str| format!("{list}&starting_after={last}");
    let own = [None, None, Some("acct_1")];
    assert_eq!(sent(&requests[0]), (list, "", own));
    assert_eq!(sent(&requests[1]), (&*after("po_8"), "", own));
    assert_eq!(sent(&requests[2]), (&*after("po_1"), "", own));

    let unsaid = [page(&[paid_out(json!({ "status": null }))], json!(false))];
    let found = asking(&unsaid, ask).await.0;
    assert_eq!(found, Ok(Earlier::Found(made("po_1", "pending"))));
    for none in [
        page(&[], json!(false)),
        page(&[another("po_9")], json!(false)),
    ] {
        assert_eq!(asking(&[none], ask).await.0, Ok(Earlier::Nothing));
    }

    let one = |more: Value| vec![page(&[paid_out(more)], json!(false))];
    let other = "Stripe's payout carrying this payout's marker does not match it.";
    let twice = "Stripe has more than one payout carrying this payout's marker.";
    let partial = "Stripe's list of payouts for the account is incomplete.";
    let again = paid_out(json!({ "id": "po_2" }));
    let first = page(&[paid_out(json!({}))], json!(true));
    let endless = (0..10).map(|at| page(&[another(&format!("po_{at}"))], json!(true)));
    for (pages, why) in [
        (one(json!({ "id": null })), other),
        (one(json!({ "amount": 2451 })), other),
        (one(json!({ "currency": "eur" })), other),
        (one(json!({ "currency": null })), other),
        (vec![first.clone(), page(&[again], json!(false))], twice),
        // A payout that was found counts for nothing until the list is whole.
        (vec![first.clone(), page(&[], json!(true))], partial),
        (vec![first.clone(), page(&[], json!("false"))], partial),
        (vec![first, reply("200 OK", "<html>")], partial),
        (vec![page(&[json!({ "id": 4 })], json!(true))], partial),
        (vec![ok(json!({ "has_more": false }))], partial),
        (endless.collect(), partial),
    ] {
        let (earlier, _) = asking(&pages, ask).await;
        assert_eq!(earlier, Ok(Earlier::Unclear(why)), "{pages:?}");
    }
    let failed = [
        page(&[another("po_9")], json!(true)),
        reply("429 Too Many Requests", "{}"),
    ];
    assert_eq!(
        asking(&failed, ask).await.0,
        Err(Error::Refused(429).into())
    );
}

#[tokio::test]
async fn a_search_that_takes_too_long_asks_for_no_further_page() {
    let limit = Duration::from_millis(200);
    let search = async |s: &Stripe| {
        let started = Instant::now();
        let found = s.search(&sending(), 1_766_534_400, limit).await;
        (found, started.elapsed())
    };
    let first = [page(&[paid_out(json!({}))], json!(true))];
    let ((found, took), _) = asking_slowly(limit, &first, search).await;
    // What is on that page counts for nothing, since a later one may have another.
    assert_eq!(found, Err(Fault::late()));
    // Nothing answers a second request, which would then take as long as any call may.
    assert!(took < LIMIT, "{took:?}");
}

#[test]
fn the_payout_requests_are_the_incumbent_s() {
    let gateway = include_str!("../../../index.ts").replace("\r\n", "\n");
    for text in [
        r#"stripeRequest<StripeTransferResponse>("/v1/transfers", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: toFormBody({
          amount: String(amountMinorUnits),
          currency: input.currencyCode,
          destination: input.providerReference,
          transfer_group: `payout:${input.payoutId}`,
          "metadata[funds_strategy]": "platform-held-on-demand-payout",
          "metadata[payout_id]": input.payoutId,
          "metadata[account_id]": input.accountId,
          "metadata[source_balance]": "platform",
        }),
        idempotencyKey: input.idempotencyKey,
      });"#,
        "providerStatus: transfer.status?.trim() || \"created\",",
        "await stripeRequest<StripeReversibleTransferResponse>(transferPath, { method: \"GET\" });",
        "if (amountMinorUnits > 0 && (transfer.amount_reversed ?? 0) >= amountMinorUnits) {",
        "transfer.reversals?.data?.[0]?.id?.trim() || transfer.id };",
        r#"(`${transferPath}/reversals`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: toFormBody({
          amount: String(amountMinorUnits),
          "metadata[payout_id]": input.payoutId,
          "metadata[account_id]": input.accountId,
        }),
        idempotencyKey: input.idempotencyKey,
      });"#,
        r#"stripeRequest<unknown>("/v1/balance_settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: toFormBody({
        "payments[payouts][schedule][interval]": "manual",
      }),
      idempotencyKey,
      stripeAccount: providerReference,
    });"#,
        "configureOnDemandPayouts(input.providerReference, `${input.idempotencyKey}:manual-payouts`);",
        r#"stripeRequest<StripePayoutResponse>("/v1/payouts", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: toFormBody({
          amount: String(amountMinorUnits),
          currency: input.currencyCode,
          "metadata[funds_strategy]": "platform-held-on-demand-payout",
          "metadata[transfer_group]": `payout:${input.payoutId}`,
          "metadata[payout_id]": input.payoutId,
          "metadata[account_id]": input.accountId,
        }),
        idempotencyKey: input.idempotencyKey,
        stripeAccount: input.providerReference,
      });"#,
        r#"`/v1/payouts/${encodeURIComponent(input.providerPayoutReference)}`,
        {
          method: "GET",
          stripeAccount: input.providerReference,"#,
        "failureCode: payout.failure_code?.trim() || null,",
        "failureMessage: payout.failure_message?.trim() || null,",
        // What an earlier try made.
        "const query = new URLSearchParams({ transfer_group: `payout:${input.payoutId}`, limit: \"100\" });",
        r#"if (!Array.isArray(listed?.data) || listed.has_more !== false) {
        return { outcome: "unclear", reason: "Stripe's list of transfers for the payout is incomplete." };
      }
      if (listed.data.length === 0) {
        return { outcome: "none" };
      }
      if (listed.data.length > 1) {
        return { outcome: "unclear", reason: "Stripe has more than one transfer for the payout." };
      }"#,
        r#"!providerTransferReference ||
        transfer.metadata?.payout_id !== input.payoutId ||
        destination !== input.providerReference ||
        transfer.amount !== amountMinorUnits ||
        transfer.currency?.toLowerCase() !== input.currencyCode
      ) {
        return { outcome: "unclear", reason: "Stripe's transfer for the payout does not match it." };
      }
      if (transfer.reversed !== false || transfer.amount_reversed !== 0) {
        return { outcome: "unclear", reason: "Stripe's transfer for the payout was returned." };
      }
      return { outcome: "found", providerTransferReference, providerStatus: "created" };"#,
        "const PAYOUT_LOOKUP_PAGE_LIMIT = 10;",
        "new URLSearchParams({ \"created[gte]\": String(createdSince), limit: \"100\" });",
        "query.set(\"starting_after\", startingAfter);",
        "if (!Array.isArray(listed?.data) || typeof listed.has_more !== \"boolean\") {",
        "listed.data.filter((payout) => payout.metadata?.payout_id === input.payoutId)",
        "startingAfter = listed.data.at(-1)?.id?.trim() || null;",
        r#"return { outcome: "unclear", reason: "Stripe has more than one payout carrying this payout's marker." };"#,
        r#"!providerPayoutReference ||
        payout.amount !== amountMinorUnits ||
        payout.currency?.toLowerCase() !== input.currencyCode
      ) {
        return { outcome: "unclear", reason: "Stripe's payout carrying this payout's marker does not match it." };"#,
        // Which refusals are final.
        r#"new Set([
  "bank_account_unusable",
  "insufficient_capabilities_for_transfer",
  "payouts_not_allowed",
]);"#,
        r#"answer.status === 400 &&
    error?.type === "invalid_request_error" &&
    typeof error.code === "string" &&
    STRIPE_CODES_ONLY_THE_SELLER_CAN_RESOLVE.has(error.code);"#,
        ": `Stripe request failed with status ${response.status}.`;",
    ] {
        assert!(gateway.contains(text), "{text}");
    }
    let pending = "providerStatus: payout.status?.trim() || \"pending\",";
    assert_eq!(gateway.matches(pending).count(), 2);
    let found = "providerPayoutReference, providerStatus: payout.status?.trim() || \"pending\" };";
    assert!(gateway.contains(found));
}
