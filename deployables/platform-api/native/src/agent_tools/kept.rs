//! What became of a change under the key its caller gave it, for the tools whose context does not keep that:
//! `createPostgresUcpIdempotencyStore` and `repeatedKeyOutcome`. The TypeScript API keeps its own in the same
//! table and under the same names, so either host knows what the other has done.

use super::calls::{Told, refusal};
use crate::streams::Streams;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{Caller, Failed, agent_answers, agent_tools::KEY};
use chase_sets_event_store::{DbError, Param, Type, column, now};
use chase_sets_projection_runner::js::{self, stringify};
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

const NO_KEY: &str = "An idempotency key is required for this MCP tool.";
const LONG: &str = "The idempotency key must be 200 characters or fewer.";
const UNUSABLE: &str = "The idempotency key contains characters that cannot be used.";
/// `COMMAND_KEY_MAX_LENGTH`, in UTF-16 code units
const LONGEST: usize = 200;

pub const IN_PROGRESS: &str = "A matching MCP tool call is already in progress. Retry later.";
const OTHER_ARGUMENTS: &str = "Idempotency key was already used with different MCP tool arguments.";
/// `IDEMPOTENCY_OUTCOME_UNKNOWN`
pub const UNKNOWN: &str = "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
/// `IDEMPOTENCY_KEY_TOO_OLD`
const TOO_OLD: &str = "This idempotency key was used before and its answer is no longer kept. Look up what that call did. The key will not run it again.";

/// `ANSWER_NOT_KEPT`
const GOOD_ONCE: &str = "This request was already done, and its answer could be used only once. Send it again with a new idempotency key.";
/// What is kept in place of an answer that a repetition makes anew.
pub static NOT_KEPT: LazyLock<String> = LazyLock::new(|| refusal(GOOD_ONCE));

/// `IDEMPOTENCY_IN_PROGRESS_MS`
const UNDER_WAY_MS: f64 = 2.0 * 60.0 * 1_000.0;
/// `retentionMs`, as `main.ts` gives it
const TOLD_AGAIN_MS: i64 = 7 * 24 * 60 * 60 * 1_000;

const RESERVE: &str = "INSERT INTO platform_ucp_idempotency_records \
        (key, request_hash, response, status, created_at, expires_at, updated_at) \
    VALUES ($1, $2, NULL, 'pending', $3::text::timestamptz, NULL, now()) \
    ON CONFLICT (key) DO NOTHING";
/// The answer is read only where it may be told.
const LOOK: &str = "SELECT request_hash = $2, status = 'pending', \
        (extract(epoch FROM clock_timestamp() - updated_at) * 1000)::float8, \
        CASE WHEN request_hash = $2 AND status <> 'pending' THEN (response -> 'result')::text END \
    FROM platform_ucp_idempotency_records WHERE key = $1";
const COMPLETE: &str = "UPDATE platform_ucp_idempotency_records \
    SET response = $3::text::jsonb, status = 'completed', \
        expires_at = now() + $4::bigint * interval '1 millisecond', updated_at = now() \
    WHERE key = $1 AND request_hash = $2 AND status = 'pending'";
const FREE: &str = "DELETE FROM platform_ucp_idempotency_records \
    WHERE key = $1 AND request_hash = $2 AND status = 'pending'";

static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .expect("the collation of en-US is compiled in")
});

/// `idempotencyKeyRefusal`: why nothing can be kept under this key.
pub fn refused(key: Option<&str>) -> Option<&'static str> {
    let key = js::trim(key.unwrap_or_default());
    if key.is_empty() {
        Some(NO_KEY)
    } else if key.encode_utf16().count() > LONGEST {
        Some(LONG)
    } else {
        key.contains(char::is_control).then_some(UNUSABLE)
    }
}

/// `stableJson`: the members of an object in the order of `localeCompare`.
fn stable(value: &Value) -> String {
    let joined = |parts: Vec<String>| parts.join(",");
    match value {
        Value::Array(members) => format!("[{}]", joined(members.iter().map(stable).collect())),
        Value::Object(members) => {
            let mut members: Vec<_> = members.iter().collect();
            members.sort_by(|(left, _), (right, _)| COLLATOR.compare(left, right));
            let members = members.into_iter().map(|(name, value)| {
                let name = stringify(&Value::String(name.clone()));
                format!("{name}:{}", stable(value))
            });
            format!("{{{}}}", joined(members.collect()))
        }
        other => stringify(other),
    }
}

fn digest(value: &Value) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(stable(value)))
}

/// What a call is kept under: whose key it is, and what was asked with it.
#[derive(Debug, Eq, PartialEq)]
pub struct Key {
    name: String,
    asked: String,
}

impl Key {
    /// `mcpIdempotencyKey` and `mcpToolRequestHash`
    pub fn new(tool: &str, arguments: &Map<String, Value>, caller: Option<&Caller>) -> Self {
        let key = arguments.get(KEY).and_then(Value::as_str);
        let whose = |id: fn(&Caller) -> &str| caller.map_or("anonymous", id);
        let name = digest(&json!({
            "transport": "native-mcp",
            "toolName": tool,
            "tenantId": whose(|caller| &caller.tenant_id),
            "accountId": whose(|caller| &caller.account_id),
            "idempotencyKey": js::trim(key.unwrap_or_default()),
        }));
        let mut asked = arguments.clone();
        asked.shift_remove(KEY);
        let asked = json!({ "method": "tools/call", "name": tool, "arguments": asked });
        Self {
            name: format!("mcp:{name}"),
            asked: digest(&asked),
        }
    }
}

/// What a key stands for when a call arrives with it.
#[derive(Debug, Eq, PartialEq)]
pub enum Found {
    /// Nothing until now. Only this call runs.
    Free,
    /// A call that ended, and what its caller was told.
    Answered(Told),
    InProgress,
    Refused(&'static str),
}

/// What is kept under a key that is there: its age counts from when it was reserved or, once its call has
/// ended, from then.
struct Known {
    is_same: bool,
    is_pending: bool,
    age_ms: f64,
    told: Option<String>,
}

impl Known {
    /// `repeatedKeyOutcome`
    fn means(self) -> Found {
        if !self.is_same {
            return Found::Refused(OTHER_ARGUMENTS);
        }
        if self.is_pending {
            return if self.age_ms < UNDER_WAY_MS {
                Found::InProgress
            } else {
                Found::Refused(UNKNOWN)
            };
        }
        if self.age_ms >= TOLD_AGAIN_MS as f64 {
            return Found::Refused(TOO_OLD);
        }
        (self.told).map_or(Found::Refused(UNKNOWN), |told| {
            Found::Answered(Told::Result(told))
        })
    }
}

/// `saysItSucceeded`: whether what is kept says that the call succeeded.
pub fn succeeded(told: &Told) -> bool {
    let Told::Result(told) = told else {
        return false;
    };
    let told: Value = serde_json::from_str(told).unwrap_or_default();
    told["isError"] != true || told["content"][0]["text"] == GOOD_ONCE
}

/// The table of keys. What is refused of a statement is told without what it was about.
pub struct Kept(pub Streams);

impl Kept {
    /// Reserves the key for this call, unless it is there. From then on no other host is asked: it would find
    /// the call under way.
    pub async fn reserve(&self, key: &Key) -> Result<Found, Failed> {
        let at = now();
        let of: [Param<'_>; 3] = [text(&key.name), text(&key.asked), text(&at)];
        let mut session = self.0.database().session().await?;
        if session.execute(RESERVE, &of).await? == 1 {
            return Ok(Found::Free);
        }
        let rows = session.query(LOOK, &of[..2]).await?;
        // Another call was refused and has freed the key in between.
        let Some(row) = rows.first() else {
            return Ok(Found::InProgress);
        };
        let known = Known {
            is_same: column(row, 0)?,
            is_pending: column(row, 1)?,
            age_ms: column(row, 2)?,
            told: column(row, 3)?,
        };
        Ok(known.means())
    }

    /// `keepFinishedAnswer`: what is told again to whoever repeats the call. Where that cannot be stored, a
    /// repetition learns that nobody knows what became of it.
    pub async fn complete(&self, tool: &str, key: &Key, result: &str) {
        let response = stored(result);
        let of: [Param<'_>; 4] = [
            text(&key.name),
            text(&key.asked),
            text(&response),
            (&TOLD_AGAIN_MS, Type::INT8),
        ];
        let stored = async {
            self.0
                .database()
                .session()
                .await?
                .execute(COMPLETE, &of)
                .await
        };
        let why = match stored.await {
            Ok(1) => return,
            Ok(_) => "its key was no longer reserved".to_owned(),
            Err(why) => why.to_string(),
        };
        tracing::error!(
            r#type = "platform-api.native.failed",
            step = "repeat",
            tool,
            reason = why,
            "The answer of a call could not be kept for repetitions."
        );
    }

    /// Frees the key of a call that was refused before it did anything.
    pub async fn free(&self, key: &Key) -> Result<(), DbError> {
        let of = [text(&key.name), text(&key.asked)];
        let mut session = self.0.database().session().await?;
        session.execute(FREE, &of).await.map(drop)
    }
}

/// What is stored of an answer, which is no more than an agent is told.
fn stored(result: &str) -> String {
    let response = format!(r#"{{"jsonrpc":"2.0","id":null,"result":{result}}}"#);
    agent_answers::clean_text(&response).unwrap_or(response)
}

fn text(text: &String) -> Param<'_> {
    (text, Type::TEXT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_is_short_and_plain() {
        for (key, refusal) in [
            (None, Some(NO_KEY)),
            (Some(" \u{feff}\n"), Some(NO_KEY)),
            (Some(" attempt 1\n"), None),
            (Some("a\nb"), Some(UNUSABLE)),
            (Some("a\u{85}b"), Some(UNUSABLE)),
            (Some("a\u{200b}b"), None),
        ] {
            assert_eq!(refused(key), refusal, "{key:?}");
        }
        // Each of these is two code units.
        let long = "\u{1f600}".repeat(100);
        assert_eq!(refused(Some(&format!(" {long} "))), None);
        assert_eq!(refused(Some(&format!("{long}a"))), Some(LONG));
    }

    #[test]
    fn what_was_asked_is_the_same_in_any_order() {
        let value = json!({ "b": [1, { "z": null, "Z": -0.0 }], "a": "\"", "B": 1.5, "\u{e4}": true, "_": {} });
        // `stableJson` of the same.
        let expected =
            "{\"_\":{},\"a\":\"\\\"\",\"\u{e4}\":true,\"b\":[1,{\"z\":null,\"Z\":0}],\"B\":1.5}";
        assert_eq!(stable(&value), expected);
    }

    #[test]
    fn a_key_is_one_accounts_and_one_tools() {
        let caller = |account: &str| Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: account.into(),
            permissions: vec![],
        };
        let of = |tool: &str, arguments: Value, account: &str| {
            Key::new(tool, arguments.as_object().unwrap(), Some(&caller(account)))
        };
        let asked = json!({ "idempotencyKey": " one ", "limit": 2 });
        let key = of("lists.add", asked.clone(), "acc_1");
        // `mcpIdempotencyKey` and `mcpToolRequestHash` of the same.
        assert_eq!(key.name, "mcp:WA3fbN6-WZdob-s_D_r9xD-REwOMcdOaK2bVRdD8HvM");
        assert_eq!(key.asked, "Zhhi2pRMvarzeHFAZnHfX26hfTSAnJmaJ8NFL7Nj-fQ");
        assert_eq!(
            key,
            of(
                "lists.add",
                json!({ "limit": 2.0, "idempotencyKey": "one" }),
                "acc_1"
            )
        );
        for other in [
            of("lists.remove", asked.clone(), "acc_1"),
            of("lists.add", asked.clone(), "acc_2"),
            of(
                "lists.add",
                json!({ "idempotencyKey": "two", "limit": 2 }),
                "acc_1",
            ),
        ] {
            assert_ne!(key.name, other.name);
        }
        let more = of(
            "lists.add",
            json!({ "idempotencyKey": "one", "limit": 3 }),
            "acc_1",
        );
        assert_eq!(more.name, key.name);
        assert_ne!(more.asked, key.asked);
        let nobodys = Key::new("lists.add", asked.as_object().unwrap(), None);
        assert_eq!(
            nobodys.name,
            "mcp:tZODpywRFUYU9HxvVZcNOaxZtvsX7TID4cWs38Tuta0"
        );
    }

    #[test]
    fn no_secret_is_stored() {
        let of = |secret: &str| {
            format!(r#"{{"jsonrpc":"2.0","id":null,"result":{{"client_secret":{secret}}}}}"#)
        };
        let result = r#"{"client_secret":"pi_1_secret_2"}"#;
        assert_eq!(stored(result), of("null"));
        assert_eq!(stored(r#"{"client_secret":null}"#), of("null"));
    }

    #[test]
    fn an_answer_that_is_good_once_is_not_told_again() {
        for (told, is_success) in [
            (r#"{"content":[],"structuredContent":{}}"#, true),
            (r#"{"isError":false,"content":[]}"#, true),
            (NOT_KEPT.as_str(), true),
            (refusal("The seller is unknown.").as_str(), false),
            (r#"{"isError":true}"#, false),
        ] {
            assert_eq!(succeeded(&Told::Result(told.into())), is_success, "{told}");
        }
    }

    #[test]
    fn a_key_that_is_there_runs_nothing() {
        let known = |is_same, is_pending, age_ms, told: Option<&str>| {
            Known {
                is_same,
                is_pending,
                age_ms,
                told: told.map(str::to_owned),
            }
            .means()
        };
        let week = TOLD_AGAIN_MS as f64;
        for (is_pending, age_ms, told) in [
            (true, 0.0, None),
            (false, 0.0, Some("{}")),
            (false, week, None),
        ] {
            let found = known(false, is_pending, age_ms, told);
            assert_eq!(found, Found::Refused(OTHER_ARGUMENTS));
        }
        assert_eq!(
            known(true, true, UNDER_WAY_MS - 1.0, None),
            Found::InProgress
        );
        assert_eq!(
            known(true, true, UNDER_WAY_MS, None),
            Found::Refused(UNKNOWN)
        );
        let again = Found::Answered(Told::Result("{}".into()));
        assert_eq!(known(true, false, week - 1.0, Some("{}")), again);
        assert_eq!(
            known(true, false, week - 1.0, None),
            Found::Refused(UNKNOWN)
        );
        assert_eq!(
            known(true, false, week, Some("{}")),
            Found::Refused(TOO_OLD)
        );
    }
}
