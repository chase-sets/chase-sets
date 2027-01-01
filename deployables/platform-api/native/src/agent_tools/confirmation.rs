//! What a caller has to say before a tool changes something: the part of `authorizeMcpToolInvocation` about
//! the confirmation, and `normalizeConfirmation`.

use super::catalog::expected;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};

const UNCONFIRMED: &str = "Confirmation is required for this MCP tool.";
const UNSAID: &str = "Confirmation text is required for this MCP tool.";

/// What a tool asks to be confirmed with.
#[derive(Debug, Eq, PartialEq)]
pub struct Confirmation {
    /// The argument whose value is said again.
    value_of: Option<String>,
    /// The argument that says the sentence too, and the sentence.
    sentence: Option<(String, String)>,
}

/// What a caller said.
#[derive(Debug, Eq, PartialEq)]
pub struct Said<'a> {
    is_confirmed: bool,
    text: Option<&'a str>,
}

impl<'a> Said<'a> {
    /// Beside the arguments, or among them where nothing is beside them.
    pub fn of(params: &'a Value) -> Self {
        let beside = &params["confirmation"];
        let (from, texts) = if beside.is_null() {
            (&params["arguments"], &["confirmationText"][..])
        } else {
            (beside, &["text", "confirmationText"][..])
        };
        Self {
            is_confirmed: from["confirmed"] == true,
            text: texts.iter().find_map(|name| from[name].as_str()),
        }
    }
}

impl Confirmation {
    /// None for a tool that asks for none.
    pub fn of(tool: &Value) -> Option<Self> {
        let asked = &tool["guardrails"]["confirmation"];
        let named = |name: &str| {
            let named = asked[name].as_str().filter(|named| !named.is_empty());
            named.map(str::to_owned)
        };
        let sentence = expected(tool, asked).as_str().map(str::to_owned);
        (asked["required"] == true).then(|| Self {
            value_of: named("matchInputValue"),
            sentence: named("matchInputField").zip(sentence),
        })
    }

    /// Why it is not confirmed.
    pub fn refused(&self, said: &Said<'_>, given: Option<&Map<String, Value>>) -> Option<String> {
        let given = |name: &str| {
            given
                .and_then(|given| given.get(name))
                .and_then(Value::as_str)
        };
        if !said.is_confirmed {
            return Some(UNCONFIRMED.into());
        }
        let missing = |name: &str| {
            format!("Confirmation input field '{name}' is required for this MCP tool.")
        };
        if let Some(name) = &self.value_of {
            let Some(value) = given(name).filter(|value| !js::trim(value).is_empty()) else {
                return Some(missing(name));
            };
            if said.text != Some(value) {
                let words = "Confirmation text must exactly match the";
                return Some(format!("{words} '{name}' input value."));
            }
        }
        let (name, sentence) = self.sentence.as_ref()?;
        let text = js::trim(said.text.unwrap_or_default());
        if text.is_empty() {
            return Some(UNSAID.into());
        }
        if text != sentence {
            return Some(format!(
                "Confirmation text must exactly match '{sentence}'."
            ));
        }
        let Some(value) = given(name) else {
            return Some(missing(name));
        };
        let is_said = js::trim(value) == sentence;
        (!is_said)
            .then(|| format!("Confirmation input field '{name}' must exactly match '{sentence}'."))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn refused(tool: &Value, params: &Value) -> Option<String> {
        let confirmation = Confirmation::of(tool).unwrap();
        confirmation.refused(&Said::of(params), params["arguments"].as_object())
    }

    fn tool(confirmation: Value) -> Value {
        json!({ "title": " Add  Line ", "guardrails": { "confirmation": confirmation } })
    }

    #[test]
    fn a_change_is_confirmed_by_its_sentence_in_both_places() {
        let line = tool(json!({ "required": true, "matchInputField": "confirmationText" }));
        let told = |params: Value| refused(&line, &params);
        let good = json!({ "confirmed": true, "confirmationText": " Add Line. " });
        assert_eq!(told(json!({ "arguments": good })), None);
        let beside =
            |confirmation: Value| json!({ "arguments": good, "confirmation": confirmation });
        for text in ["text", "confirmationText"] {
            assert_eq!(
                told(beside(json!({ "confirmed": true, text: "Add Line." }))),
                None
            );
        }
        // What is beside the arguments counts even where it says nothing.
        for nothing in [
            json!(true),
            json!([]),
            json!({}),
            json!({ "confirmed": "true" }),
        ] {
            assert_eq!(told(beside(nothing)).as_deref(), Some(UNCONFIRMED));
        }
        assert_eq!(told(beside(Value::Null)), None);
        assert_eq!(
            told(beside(json!({ "confirmed": true }))).as_deref(),
            Some(UNSAID)
        );
        assert_eq!(
            told(beside(json!({ "confirmed": true, "text": "Add line." }))).as_deref(),
            Some("Confirmation text must exactly match 'Add Line.'.")
        );
        let said = json!({ "confirmed": true, "text": "Add Line." });
        for (arguments, words) in [
            (
                json!({}),
                "Confirmation input field 'confirmationText' is required for this MCP tool.",
            ),
            (
                json!({ "confirmationText": "yes" }),
                "Confirmation input field 'confirmationText' must exactly match 'Add Line.'.",
            ),
        ] {
            let told = told(json!({ "arguments": arguments, "confirmation": said }));
            assert_eq!(told.as_deref(), Some(words));
        }
    }

    #[test]
    fn a_value_is_said_again_as_it_is() {
        let grant = tool(json!({ "required": true, "matchInputValue": "grantId" }));
        let told = |grant_id: Value, text: &str| {
            let arguments =
                json!({ "grantId": grant_id, "confirmed": true, "confirmationText": text });
            refused(&grant, &json!({ "arguments": arguments }))
        };
        assert_eq!(told(json!("grt_1"), "grt_1"), None);
        assert_eq!(
            told(json!("grt_1"), " grt_1").as_deref(),
            Some("Confirmation text must exactly match the 'grantId' input value.")
        );
        for none in [json!(" "), json!(5), Value::Null] {
            assert_eq!(
                told(none, " ").as_deref(),
                Some("Confirmation input field 'grantId' is required for this MCP tool.")
            );
        }
        assert_eq!(Confirmation::of(&tool(json!({ "required": false }))), None);
    }
}
