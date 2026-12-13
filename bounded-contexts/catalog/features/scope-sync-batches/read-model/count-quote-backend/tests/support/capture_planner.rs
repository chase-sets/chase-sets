use catalog_scope_sync_count_quote::ResolvedCapturePlannerRead;
use serde_json::{Value, from_str, json, value::to_raw_value};

pub struct Fixture {
    pub preview: Value,
    pub scopes: Vec<Value>,
    pub winners: Vec<Value>,
    pub expected: Value,
    pub confirmation: Value,
}

fn blockers(rows: &mut Value) {
    for row in rows.as_array_mut().unwrap() {
        row["message"] = json!("private diagnostic or provider explanation");
    }
}

fn expanded_codes(codes: Value) -> Value {
    json!(
        codes
            .as_array()
            .unwrap()
            .iter()
            .map(|code| json!({"code":code,"message":"private diagnostic"}))
            .collect::<Vec<_>>()
    )
}

impl Fixture {
    pub fn incumbent() -> Self {
        // Prior shared oracle fixture: capture rows produced by the actual
        // TypeScript planner/read observer. Rehydrate the input fields it
        // projects and add ignored prose/samples to check their omission.
        let fixture: Value = from_str(include_str!("../capture-planner-cases.json")).unwrap();
        let expected = fixture["preview"].clone();
        let mut preview = expected["plan"].clone();
        let mut scopes = preview
            .as_object_mut()
            .unwrap()
            .remove("scopes")
            .unwrap()
            .as_array()
            .unwrap()
            .clone();
        preview["planFingerprint"] = expected["planFingerprint"].clone();
        preview["confirmAllowed"] = json!(true);
        preview["operatorCopy"] = json!("the full preview response stays unchanged");
        blockers(&mut preview["blockers"]);
        let mut winners = expected["winners"].as_array().unwrap().clone();
        for winner in &mut winners {
            winner.as_object_mut().unwrap().remove("kind");
        }
        // The order of resolution and the order of retained rows can differ.
        winners.reverse();
        for scope in &mut scopes {
            let fields = scope.as_object_mut().unwrap();
            let mut units = fields.remove("units").unwrap();
            for unit in units.as_array_mut().unwrap() {
                let codes = std::mem::take(&mut unit["blockers"]);
                unit["blockers"] = expanded_codes(codes);
                let estimate = unit["estimate"].as_object_mut().unwrap();
                let source_id = estimate.remove("countSourceId").unwrap();
                if let Some(source) = winners
                    .iter()
                    .find(|w| w["source"]["sourceId"] == source_id)
                {
                    estimate.insert("countSource".into(), source["source"].clone());
                }
                if estimate["usageCheckState"].is_null() {
                    estimate.remove("usageCheckState");
                }
                estimate.insert("sample".into(), json!("provider-sample-omitted"));
            }
            let participation = json!({
                "status":fields.remove("status").unwrap(),
                "startAllowed":fields.remove("startAllowed").unwrap(),
                "blockers":expanded_codes(fields.remove("participationBlockers").unwrap()),
                "units":units,
            });
            fields.insert("participationPreview".into(), participation);
            blockers(&mut scope["blockers"]);
        }
        Self {
            preview,
            scopes,
            winners,
            expected,
            confirmation: fixture["confirmation"].clone(),
        }
    }

    pub fn resolved(&self) -> ResolvedCapturePlannerRead {
        ResolvedCapturePlannerRead {
            preview: to_raw_value(&self.preview).unwrap(),
            plans: self
                .scopes
                .iter()
                .map(|scope| to_raw_value(scope).unwrap())
                .collect(),
            winners: self
                .winners
                .iter()
                .map(|winner| to_raw_value(winner).unwrap())
                .collect(),
        }
    }
}
