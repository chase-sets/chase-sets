//! `tests/cases.json` holds what the TypeScript worker makes of each environment.
//! `scripts/native-worker-settings.test.mjs` keeps it so.

use super::*;
use serde_json::{Map, Value, json};
use std::{cell::RefCell, collections::BTreeSet};

fn file() -> Value {
    serde_json::from_str(include_str!("../tests/cases.json")).expect("the cases")
}

/// Everything the settings say, each under one flat name. A field that is added has to be told here.
fn told(settings: &Settings) -> Map<String, Value> {
    let Settings {
        profile,
        deployment,
        databases,
        port,
        worker_id,
        pace,
        operations,
        wakes,
        relay,
        wakes_ignored_for,
        groups,
        jobs,
        turns,
        intervals,
        lanes,
        lost_dispute_cancellation_from,
        attention_recipients,
        recomputes_display_identities,
        quotes_taxes_with_a_provider,
        asks_catalog_providers_in_windows,
        google_shopping,
        google_merchant,
        voyage,
        stripe,
        postage,
        email,
        mobile_messaging,
        catalog_assets,
        listing_photos,
        evidence,
        channel_keyring,
        ebay,
        ebay_listings,
        rechecks_channel_listings,
        decisions,
    } = settings;
    let mut told = Map::new();
    let mut put = |group: &str, value: Value| match value {
        Value::Object(members) => {
            for (name, value) in members {
                told.insert(format!("{group}.{name}"), value);
            }
        }
        value => {
            told.insert(group.to_owned(), value);
        }
    };
    let profile = match profile {
        Profile::Landing => "landing",
        Profile::Proof => "proof",
        Profile::Public => "public",
    };
    put("profile", json!(profile));
    put("deployment", json!(deployment.name()));
    put("port", json!(port));
    put("workerId", json!(worker_id));
    put("wakesIgnoredFor", json!(wakes_ignored_for));
    put("groups", json!(groups));
    put("jobs", json!(jobs));
    put(
        "turns",
        json!(match turns {
            Turns::One => "one",
            Turns::Small => "small",
            Turns::Any => "any",
        }),
    );
    put(
        "lostDisputeCancellationFrom",
        json!(lost_dispute_cancellation_from),
    );
    put("attentionRecipients", json!(attention_recipients));
    put(
        "recomputesDisplayIdentities",
        json!(recomputes_display_identities),
    );
    put(
        "quotesTaxesWithAProvider",
        json!(quotes_taxes_with_a_provider),
    );
    put(
        "asksCatalogProvidersInWindows",
        json!(asks_catalog_providers_in_windows),
    );
    put("rechecksChannelListings", json!(rechecks_channel_listings));
    put("hasChannelKeyring", json!(channel_keyring.is_some()));
    let Decisions {
        announced,
        searches_aliases,
        is_indexed,
        keeps_added_funds,
    } = decisions;
    put(
        "decisions",
        json!({
            "announced": announced, "searchesAliases": searches_aliases, "isIndexed": is_indexed,
            "keepsAddedFunds": keeps_added_funds,
        }),
    );
    put("voyage", json!({ "embeds": voyage.embeds() }));
    for (variable, interval) in intervals.named() {
        put("intervals", json!({ variable: interval }));
    }
    for (variable, count) in lanes {
        put("lanes", json!({ *variable: count }));
    }
    databases_told(databases, &mut put);
    pace_told(pace, operations, wakes, relay, &mut put);
    let GoogleShopping {
        maintenance_batch,
        refresh_days,
        diagnostics_batch,
        previous_issues,
    } = google_shopping;
    put(
        "googleShopping",
        json!({
            "maintenanceBatch": maintenance_batch, "refreshDays": refresh_days,
            "diagnosticsBatch": diagnostics_batch, "previousIssues": previous_issues,
        }),
    );
    accounts_told(
        stripe,
        postage,
        email,
        *mobile_messaging,
        ebay.as_ref(),
        &mut put,
    );
    put("catalogAssets", store_told(&catalog_assets.0));
    put("listingPhotos", store_told(listing_photos));
    let Evidence {
        binding,
        instance,
        implementation,
    } = evidence;
    put(
        "evidence",
        json!({ "binding": binding, "instance": instance, "implementation": implementation }),
    );
    let EbayListings {
        labels,
        stock,
        photos,
        comparison,
    } = ebay_listings;
    put(
        "ebayListings",
        json!({ "labels": labels, "stock": stock, "photos": photos, "comparison": comparison }),
    );
    let Voyage {
        api_key,
        model,
        batch,
        timeout,
        attempts,
        backoff,
        backoff_at_most,
        rollout,
        rescue,
    } = voyage;
    put(
        "voyage",
        json!({
            "apiKey": api_key, "model": model, "batch": batch, "timeout": timeout, "attempts": attempts,
            "backoff": backoff, "backoffAtMost": backoff_at_most, "rollout": rollout, "rescue": rescue,
        }),
    );
    let GoogleMerchant {
        is_on,
        is_dry,
        account,
        source,
        country,
        language,
        label,
        credential_name,
        approval,
    } = google_merchant;
    put("googleMerchant", json!({ "isOn": is_on, "isDry": is_dry }));
    if *is_on {
        put(
            "googleMerchant",
            json!({
                "account": account, "source": source, "country": country, "language": language,
                "label": label, "credentialName": credential_name, "approval": approval,
            }),
        );
    }
    told
}

fn databases_told(databases: &Databases, put: &mut dyn FnMut(&str, Value)) {
    let Databases {
        control,
        shared,
        contexts,
        direct,
        direct_control,
        listeners,
        signals,
    } = databases;
    put(
        "databases",
        json!({
            "control": control, "shared": shared, "directControl": direct_control, "signals": signals,
        }),
    );
    for (group, named) in [
        ("contexts", contexts),
        ("direct", direct),
        ("listeners", listeners),
    ] {
        for Named { context, url } in named {
            put(&format!("databases.{group}"), json!({ *context: url }));
        }
    }
}

fn pace_told(
    pace: &Pace,
    operations: &Operations,
    wakes: &Wakes,
    relay: &Relay,
    put: &mut dyn FnMut(&str, Value),
) {
    let Pace {
        poll,
        lease,
        renewal,
    } = pace;
    put(
        "pace",
        json!({ "poll": poll, "lease": lease, "renewal": renewal }),
    );
    let Operations {
        runners,
        limit,
        rebuild_limit,
        attempts,
        backoff,
        backoff_at_most,
        lease_wait,
    } = operations;
    put(
        "operations",
        json!({
            "runners": runners, "limit": limit, "rebuildLimit": rebuild_limit, "attempts": attempts,
            "backoff": backoff, "backoffAtMost": backoff_at_most, "leaseWait": lease_wait,
        }),
    );
    let Wakes {
        are_taken,
        are_pushed,
        at_once,
        poll,
        hot_runners,
        standard_runners,
        bulk_runners,
        claims,
        claim,
        statement,
        backoff,
        backoff_at_most,
        attempts,
        cleanup,
    } = wakes;
    put(
        "wakes",
        json!({
            "areTaken": are_taken, "arePushed": are_pushed, "atOnce": at_once, "poll": poll,
            "hotRunners": hot_runners, "standardRunners": standard_runners, "bulkRunners": bulk_runners,
            "claims": claims, "claim": claim, "statement": statement, "backoff": backoff,
            "backoffAtMost": backoff_at_most, "attempts": attempts, "cleanup": cleanup,
        }),
    );
    let Relay {
        is_on,
        batch,
        standby,
        without_sources,
        backoff,
        backoff_at_most,
    } = relay;
    put(
        "relay",
        json!({
            "isOn": is_on, "batch": batch, "standby": standby, "withoutSources": without_sources,
            "backoff": backoff, "backoffAtMost": backoff_at_most,
        }),
    );
}

fn accounts_told(
    stripe: &Stripe,
    postage: &Postage,
    email: &Email,
    mobile_messaging: MobileMessaging,
    ebay: Option<&Ebay>,
    put: &mut dyn FnMut(&str, Value),
) {
    let Stripe { payments, payouts } = stripe;
    for (group, account) in [("payments", payments), ("payouts", payouts)] {
        put(
            &format!("stripe.{group}"),
            account.as_ref().map_or(Value::Null, |account| {
                let StripeAccount {
                    secret_key,
                    api_base,
                } = account;
                json!({ "secretKey": secret_key, "apiBase": api_base })
            }),
        );
    }
    let Postage {
        api_key,
        api_base,
        mode,
    } = postage;
    put(
        "postage",
        api_key.as_ref().map_or(Value::Null, |api_key| {
            let mode = match mode {
                PostageMode::Test => "test",
                PostageMode::Production => "production",
            };
            json!({ "apiKey": api_key, "apiBase": api_base, "mode": mode })
        }),
    );
    put(
        "email",
        match email {
            Email::Off => Value::Null,
            Email::Kept { file } => json!({ "file": file }),
            Email::Ses {
                region,
                access_key_id,
                secret_access_key,
                from,
                configuration_set,
                source_arn,
            } => json!({
                "region": region, "accessKeyId": access_key_id, "secretAccessKey": secret_access_key,
                "from": from, "configurationSet": configuration_set, "sourceArn": source_arn,
            }),
        },
    );
    put(
        "mobileMessaging",
        json!(mobile_messaging == MobileMessaging::Twilio),
    );
    put(
        "ebay",
        ebay.map_or(Value::Null, |ebay| {
            let Ebay {
                is_production,
                client_id,
                client_secret,
                redirect_name,
            } = ebay;
            json!({
                "isProduction": is_production, "clientId": client_id, "clientSecret": client_secret,
                "redirectName": redirect_name,
            })
        }),
    );
}

fn store_told(store: &Store) -> Value {
    match store {
        Store::Folder { root, public_base } => json!({ "root": root, "publicBase": public_base }),
        Store::Bucket {
            bucket,
            region,
            public_base,
            endpoint,
            keys,
            has_path_style,
        } => json!({
            "bucket": bucket, "region": region, "publicBase": public_base, "endpoint": endpoint,
            "accessKeyId": keys.as_ref().map(|(id, _)| id), "secretAccessKey": keys.as_ref().map(|(_, key)| key),
            "hasPathStyle": has_path_style,
        }),
    }
}

/// A whole number is the same whether or not it was written as one.
fn alike(value: Value) -> Value {
    match value {
        Value::Number(number) => json!(number.as_f64()),
        value => value,
    }
}

/// `DATABASE_URL_AUTH` and its like are one variable with a context's name.
fn general(name: &str) -> String {
    let contexts = contexts(Profile::Public).iter();
    let mut contexts = contexts.map(|context| context.replace('-', "_").to_uppercase());
    match name.split_once("DATABASE_URL_") {
        Some((before, rest)) if contexts.any(|context| context == rest) => {
            format!("{before}DATABASE_URL_{{CONTEXT}}")
        }
        _ => name.to_owned(),
    }
}

#[test]
fn each_environment_means_what_it_means_to_the_typescript_worker() {
    let file = file();
    let mut read = BTreeSet::new();
    let defaults = file["defaults"].as_object().expect("the defaults");
    for case in file["cases"].as_array().expect("the cases") {
        let name = &case["name"];
        let asked = RefCell::new(BTreeSet::new());
        let answer = Settings::read(&|name| {
            asked.borrow_mut().insert(general(name));
            case["env"][name].as_str().map(str::to_owned)
        });
        read.append(&mut asked.borrow_mut());
        let settings = match (answer, case["refusal"].as_str()) {
            (Err(refusal), Some(expected)) => {
                assert_eq!(refusal.to_string(), expected, "{name}");
                continue;
            }
            (Err(refusal), None) => panic!("{name}: {refusal}"),
            (Ok(_), Some(expected)) => panic!("{name}: it was not refused with {expected}"),
            (Ok(settings), None) => settings,
        };
        // A case says what differs from the defaults. What is not there any more is null.
        let mut expected = defaults.clone();
        for (key, value) in case["changes"].as_object().expect("the changes") {
            expected.insert(key.clone(), value.clone());
        }
        let without_nulls = |told: Map<String, Value>| -> Map<String, Value> {
            let told = told.into_iter().filter(|(_, value)| !value.is_null());
            told.map(|(key, value)| (key, alike(value))).collect()
        };
        assert_eq!(
            without_nulls(told(&settings)),
            without_nulls(expected),
            "{name}"
        );
    }
    let known = file["read"].as_array().expect("the names").iter();
    let known: BTreeSet<_> = known.filter_map(Value::as_str).map(str::to_owned).collect();
    assert_eq!(read, known, "the variables that are read");
}

#[test]
fn a_worker_has_the_contexts_of_its_profile() {
    let file = file();
    for (name, profile) in [
        ("landing", Profile::Landing),
        ("proof", Profile::Proof),
        ("public", Profile::Public),
    ] {
        assert_eq!(json!(contexts(profile)), file["contexts"][name], "{name}");
    }
}

#[test]
fn a_port_is_a_port() {
    for port in ["", "x", "-1", "65536", "80.5"] {
        let read = Settings::read(&|name| match name {
            "DATABASE_URL" => Some("postgres://localhost/all".to_owned()),
            "PORT" => Some(port.to_owned()),
            _ => None,
        });
        let refusal = read.err().map(|refusal| refusal.to_string());
        assert_eq!(
            refusal.as_deref(),
            Some("PORT must be the number of a port."),
            "{port}"
        );
    }
}
