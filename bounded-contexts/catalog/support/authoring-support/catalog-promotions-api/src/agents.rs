//! What agents of who operates the platform take from an item at `/mcp`: `catalog.detach-promotion-target-reference`
//! of `features/catalog-items/api/mcp.ts`. It ends in what the route does. Before that it refuses in its own order, and
//! why nothing was taken it tells by a code where the route has a sentence. The host keeps the keys.

use crate::{
    CATALOG, NAME,
    detach::{self, Asked, Undone},
    routes::DETACH,
    store::ODD_ROW,
};
use chase_sets_api_mounts::{
    Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_catalog_api::{
    agents::{
        changes::{SIGNED_OUT, unconfirmed},
        listed, refusal,
    },
    requests::without_nul,
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{
    Refusal,
    detach::Kept,
    keys::{Key, MOST, Pair},
};
use chase_sets_event_store::{Context, Pool};
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[Tool {
        name: "catalog.detach-promotion-target-reference",
        same_as: (Method::POST, DETACH),
        answers_once: false,
        reads_too: &[],
    }],
    runs: |hosted| {
        Arc::new(Agents {
            catalog: hosted.database(CATALOG),
        })
    },
};

struct Agents {
    catalog: Pool,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { take(&self.catalog, &call).await })
    }
}

async fn take(db: &Pool, call: &ToolCall) -> Result<Value, Stopped> {
    let caller = call.caller.as_ref();
    // The host lets in nobody else.
    let caller = caller.filter(|_| call.is_admins());
    let caller = caller.ok_or_else(|| Stopped::told(SIGNED_OUT))?;
    let asked = asked(call)?;
    let context = Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace: None,
    };
    let (answer, _) = detach::carry_out(db, &context, &asked)
        .await
        .map_err(told)?;
    Ok(answer)
}

/// How many references one call names at most.
const MOST_AT_ONCE: usize = 50;

/// The arguments fit the catalog's schema, which says nothing of an id's kind, of how long a list may be and of texts
/// that are empty.
fn asked(call: &ToolCall) -> Result<Asked, Stopped> {
    let item = call.id("catalogItemId", "cat")?;
    let sent = call.arguments.get("references").unwrap_or(&Value::Null);
    let issues = unconfirmed(&call.arguments).into_iter();
    let issues: Vec<Value> = issues.chain(unfit(sent)).collect();
    if !issues.is_empty() {
        return Err(Stopped::Told(listed(&issues)));
    }
    without_nul(sent).map_err(|refused| Stopped::Told(refused.0))?;
    let keys = sent.as_array().into_iter().flatten().map(key);
    Ok(Asked {
        item,
        keys: keys.collect::<Result<_, _>>()?,
    })
}

/// What the tool's own schema has against the list: that it is too long, or else each empty text.
fn unfit(sent: &Value) -> Vec<Value> {
    let list = sent.as_array().map_or(&[][..], Vec::as_slice);
    if list.len() > MOST_AT_ONCE {
        return vec![json!({
            "origin": "array",
            "code": "too_big",
            "maximum": MOST_AT_ONCE,
            "inclusive": true,
            "path": ["references"],
            "message": format!("Too big: expected array to have <={MOST_AT_ONCE} items"),
        })];
    }
    let empty = |(at, one): (usize, &Value)| {
        let names = ["providerKey", "externalKey"].into_iter();
        let names = names.filter(|name| one[*name].as_str() == Some(""));
        let issues = names.map(|name| short(json!(["references", at, name])));
        issues.collect::<Vec<_>>()
    };
    list.iter().enumerate().flat_map(empty).collect()
}

fn short(path: Value) -> Value {
    json!({
        "origin": "string",
        "code": "too_small",
        "minimum": 1,
        "inclusive": true,
        "path": path,
        "message": "Too small: expected string to have >=1 characters",
    })
}

/// `canonicalPromotionTargetKey`: a key has to fit as it was sent, and in the one spelling that imports use.
fn key(sent: &Value) -> Result<Key, Stopped> {
    let odd = || Failed("a reference does not fit the schema".into());
    let pair = Pair::of(sent).ok_or_else(odd)?;
    fits(&pair)?;
    let pair = pair.canonical();
    fits(&pair)?;
    match sent["level"].as_str() {
        Some("item") => Ok(Key::Item(pair)),
        Some("product") => Ok(Key::Product(pair)),
        _ => Err(odd().into()),
    }
}

/// `keyText`, in the words of a `ZodError`.
fn fits(pair: &Pair) -> Result<(), Stopped> {
    let texts = [
        ("providerKey", &pair.provider),
        ("externalKey", &pair.external),
    ];
    let issues = texts
        .into_iter()
        .filter_map(|(name, text)| match text.chars().count() {
            0 => Some(short(json!([name]))),
            count if count > MOST => Some(json!({
                "origin": "string",
                "code": "too_big",
                "maximum": MOST,
                "inclusive": true,
                "path": [name],
                "message": format!("Too big: expected string to have <={MOST} characters"),
            })),
            _ => None,
        });
    let issues: Vec<Value> = issues.collect();
    match issues.is_empty() {
        true => Ok(()),
        false => Err(Stopped::Told(listed(&issues))),
    }
}

/// Why nothing was taken, as `promotion-target-exclusion.ts` names it.
fn told(undone: Undone) -> Stopped {
    let code = match undone {
        Undone::Kept(Kept::Unknown) => "promotion-target-detach-item-not-found",
        Undone::Kept(Kept::Elsewhere) => "promotion-target-detach-bound-elsewhere",
        Undone::Kept(Kept::Unfinished) => "promotion-target-detach-execution-incomplete",
        Undone::Kept(Kept::Refused(words)) => return Stopped::Told(words),
        Undone::Unread(Refusal { words, .. }) if words == ODD_ROW => {
            return Failed(words).into();
        }
        Undone::Unread(Refusal { words, .. }) => return Stopped::Told(words),
        Undone::Stopped(stop) => return refusal(stop),
    };
    Stopped::told(code)
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// What a caller is told of each reason that has a code of its own.
    pub fn codes() -> Vec<String> {
        let all = [Kept::Unknown, Kept::Elsewhere, Kept::Unfinished];
        let all = all.into_iter().map(|kept| told(Undone::Kept(kept)));
        all.map(words).collect()
    }

    fn words(stopped: Stopped) -> String {
        match stopped {
            Stopped::Told(words) => words,
            other => panic!("{other:?}"),
        }
    }

    fn sent(change: Value) -> Result<Vec<Value>, String> {
        let mut arguments =
            json!({ "catalogItemId": " cat_1 ", "confirmed": true, "references": [] });
        for (name, value) in change.as_object().unwrap() {
            arguments[name] = value.clone();
        }
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        let call = ToolCall {
            tool: &TOOLS.tools[0],
            arguments,
            caller: None,
            acting: None,
            is_operators: true,
            is_repeat: false,
            origin: String::new(),
            address: None,
            trace: None,
        };
        let asked = asked(&call).map_err(words)?;
        assert_eq!(asked.item, "cat_1");
        Ok(asked.keys.iter().map(Key::value).collect())
    }

    fn reference(provider: &str, external: &str) -> Value {
        json!({ "level": "product", "providerKey": provider, "externalKey": external })
    }

    #[test]
    fn keys_are_read_in_the_one_spelling_that_imports_use() {
        let keys = json!({ "references": [reference(" P", "SKU-1 ")] });
        assert_eq!(sent(keys), Ok(vec![reference("p", "sku-1")]));
        assert_eq!(sent(json!({})), Ok(vec![]));
        let longest = "a".repeat(MOST);
        let keys = json!({ "references": [reference("p", &longest)] });
        assert!(sent(keys).is_ok());
    }

    #[test]
    fn what_does_not_fit_is_refused_in_the_order_it_is_looked_at() {
        let odd = json!({ "references": [reference(" ", "\u{a0}"), reference("\0", "a")] });
        let mut all = odd.clone();
        all["confirmed"] = false.into();
        all["catalogItemId"] = "ctg_1".into();
        assert_eq!(
            sent(all.clone()),
            Err("catalogItemId must start with cat_.".into())
        );
        all["catalogItemId"] = "cat_1".into();
        let refused = sent(all).unwrap_err();
        assert!(refused.contains("expected true"), "{refused}");
        let nul = "Text cannot hold the character NUL.";
        assert_eq!(sent(odd), Err(nul.into()));
        let blank = sent(json!({ "references": [reference("p", "a"), reference(" ", "\u{a0}")] }));
        let expected = r#"[
  {
    "origin": "string",
    "code": "too_small",
    "minimum": 1,
    "inclusive": true,
    "path": [
      "providerKey"
    ],
    "message": "Too small: expected string to have >=1 characters"
  },
  {
    "origin": "string",
    "code": "too_small",
    "minimum": 1,
    "inclusive": true,
    "path": [
      "externalKey"
    ],
    "message": "Too small: expected string to have >=1 characters"
  }
]"#;
        assert_eq!(blank, Err(expected.into()));
        // The small form of this letter is two characters.
        for long in ["a".repeat(MOST + 1), "\u{130}".repeat(MOST)] {
            let refused = sent(json!({ "references": [reference("p", &long)] }));
            let refused: Value = serde_json::from_str(&refused.unwrap_err()).unwrap();
            let message = "Too big: expected string to have <=2048 characters";
            assert_eq!(refused[0]["message"], message);
        }
    }

    #[test]
    fn a_list_is_judged_whole_before_any_key_is() {
        let issues = |change: Value| {
            let refused = sent(change).unwrap_err();
            let refused: Vec<Value> = serde_json::from_str(&refused).unwrap();
            let named = refused
                .iter()
                .map(|one| format!("{} {}", one["code"].as_str().unwrap(), one["path"]));
            named.collect::<Vec<_>>()
        };
        let mut keys = vec![reference("p", "a"); 51];
        assert_eq!(
            issues(json!({ "references": keys })),
            [r#"too_big ["references"]"#]
        );
        keys[1] = reference("", "");
        keys[2] = reference("p", &"a".repeat(MOST + 1));
        // Of a list that is too long nothing else is said.
        let long = json!({ "references": keys });
        assert_eq!(issues(long), [r#"too_big ["references"]"#]);
        keys.pop();
        let all = json!({ "references": keys, "confirmed": false });
        let expected = [
            r#"invalid_value ["confirmed"]"#,
            r#"too_small ["references",1,"providerKey"]"#,
            r#"too_small ["references",1,"externalKey"]"#,
        ];
        assert_eq!(issues(all), expected);
        keys.truncate(1);
        assert!(sent(json!({ "references": vec![keys.remove(0); 50] })).is_ok());
    }

    #[test]
    fn only_damage_to_a_row_is_a_failure() {
        let unread = |words: &str| told(Undone::Unread(Refusal::plain(words)));
        let code = "promotion-target-invalid-binding";
        assert_eq!(unread(code), Stopped::told(code));
        assert!(matches!(unread(ODD_ROW), Stopped::Failed(_)));
        let archived = Undone::Kept(Kept::Refused("It is archived.".into()));
        assert_eq!(told(archived), Stopped::told("It is archived."));
    }
}
