//! What a request says about a Product Measure Profile, and what is wrong with it in the words the
//! TypeScript's schema has for it: `product-measures/api/profile-input.ts`.

use crate::{Refused, sent};
use chase_sets_projection_runner::js;
use serde_json::{Map, Number, Value, json};

const FLAGS: [&str; 5] = ["rigid", "bendable", "metal", "jumbo", "irregular"];
const STACKS: [&str; 3] = ["stackable-thickness", "stackable-height", "non-stackable"];
const KNOWN: [&str; 2] = ["measured", "provider"];
const ACTIONS: [&str; 3] = ["create", "revise", "archive"];

/// The largest whole number JavaScript counts with.
const MOST: f64 = 9_007_199_254_740_991.0;

/// What a request changes about a profile. What it does not say is not there.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Changes {
    pub key: Option<String>,
    pub name: Option<String>,
    /// It can take the Blueprint away.
    pub blueprint: Option<Option<String>>,
    pub categories: Option<Vec<String>>,
    pub options: Option<Vec<(String, String)>>,
    pub fields: Option<Vec<(String, String)>>,
    pub precedence: Option<i64>,
    pub length: Option<Number>,
    pub width: Option<Number>,
    pub height: Option<Number>,
    pub weight: Option<Number>,
    pub flags: Option<Vec<String>>,
    pub stack: Option<String>,
    pub confidence: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    Create(Changes),
    Revise(Changes),
    Archive,
}

/// What is asked of one profile, and the others that may give items to it or take them.
#[derive(Clone, Debug, PartialEq)]
pub struct Asked {
    pub id: String,
    pub accepted: Vec<String>,
    pub command: Command,
}

/// A step on the way to what is wrong.
#[derive(Clone, Debug)]
enum Step {
    Name(&'static str),
    At(usize),
}

struct Issue {
    path: Vec<Step>,
    told: String,
}

/// A value, or none where something is wrong with it. An id of another kind is told at once.
type Read<T> = Result<Option<T>, Refused>;

#[derive(Default)]
struct Reader {
    issues: Vec<Issue>,
    path: Vec<Step>,
}

/// How JavaScript calls a value that is not what it should be.
fn received(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn listed(names: &[&str], between: &str) -> String {
    let names: Vec<String> = names.iter().map(|name| format!("\"{name}\"")).collect();
    names.join(between)
}

/// The names of an object as JavaScript goes through them: whole numbers first, in their order.
pub fn names(object: &Map<String, Value>) -> Vec<&str> {
    let index = |name: &str| {
        let is_one = name == "0" || !name.starts_with('0');
        let is_one = is_one && name.bytes().all(|byte| byte.is_ascii_digit());
        let index = name.parse::<u32>().ok().filter(|_| is_one);
        index.filter(|index| *index < u32::MAX)
    };
    let mut names: Vec<&str> = object.keys().map(String::as_str).collect();
    names.sort_by_key(|name| index(name).map_or((true, 0), |index| (false, index)));
    names
}

impl Reader {
    fn is_wrong<T>(&mut self, told: String) -> Read<T> {
        let path = self.path.clone();
        self.issues.push(Issue { path, told });
        Ok(None)
    }

    fn expected<T>(&mut self, what: &str, value: Option<&Value>) -> Read<T> {
        let received = received(value);
        self.is_wrong(format!(
            "Invalid input: expected {what}, received {received}"
        ))
    }

    fn at<T>(&mut self, step: Step, read: impl FnOnce(&mut Self) -> Read<T>) -> Read<T> {
        self.path.push(step);
        let value = read(self);
        self.path.pop();
        value
    }

    fn object<'v>(&mut self, value: Option<&'v Value>) -> Option<&'v Map<String, Value>> {
        let object = value.and_then(Value::as_object);
        if object.is_none() {
            let _: Read<()> = self.expected("object", value);
        }
        object
    }

    /// What an object says beside what it may.
    fn no_more(&mut self, object: &Map<String, Value>, known: &[&str]) {
        let mut more = names(object);
        more.retain(|name| !known.contains(name));
        if !more.is_empty() {
            let many = if more.len() > 1 { "s" } else { "" };
            let more = listed(&more, ", ");
            let _: Read<()> = self.is_wrong(format!("Unrecognized key{many}: {more}"));
        }
    }

    fn text(&mut self, value: Option<&Value>) -> Read<String> {
        match value {
            Some(Value::String(text)) => Ok(Some(text.clone())),
            value => self.expected("string", value),
        }
    }

    fn id(&mut self, value: Option<&Value>, (prefix, name): (&str, &'static str)) -> Read<String> {
        let id = self.text(value)?;
        id.map(|id| sent::id(Some(&id), prefix, name)).transpose()
    }

    fn one_of(&mut self, value: Option<&Value>, known: &[&str]) -> Read<String> {
        let one = value.and_then(Value::as_str);
        match one.filter(|one| known.contains(one)) {
            Some(one) => Ok(Some(one.to_owned())),
            None => {
                let known = listed(known, "|");
                self.is_wrong(format!("Invalid option: expected one of {known}"))
            }
        }
    }

    fn number(&mut self, value: Option<&Value>) -> Read<Number> {
        match value.map(sent::as_written) {
            Some(Value::Number(number)) => Ok(Some(number)),
            _ => self.expected("number", value),
        }
    }

    fn whole(&mut self, value: Option<&Value>) -> Read<i64> {
        let Some(number) = self.number(value)?.and_then(|number| number.as_f64()) else {
            return Ok(None);
        };
        if number.fract() != 0.0 {
            return self.expected("int", value);
        }
        if number > MOST {
            return self.is_wrong(format!("Too big: expected int to be <={MOST}"));
        }
        if number < -MOST {
            return self.is_wrong(format!("Too small: expected int to be >=-{MOST}"));
        }
        Ok(Some(number as i64))
    }

    fn list<T>(
        &mut self,
        value: Option<&Value>,
        mut read: impl FnMut(&mut Self, &Value) -> Read<T>,
    ) -> Read<Vec<T>> {
        let Some(items) = value.and_then(Value::as_array) else {
            return self.expected("array", value);
        };
        let mut found = Vec::new();
        for (at, item) in items.iter().enumerate() {
            found.push(self.at(Step::At(at), |reader| read(reader, item))?);
        }
        Ok(found.into_iter().collect())
    }

    /// What says why nothing can be done with a request, if something is wrong with it.
    fn ended(mut self) -> Result<(), Refused> {
        if self.issues.is_empty() {
            return Ok(());
        }
        self.issues.sort_by_key(|issue| issue.path.len());
        let mut lines = Vec::new();
        for Issue { path, told } in self.issues {
            lines.push(format!("\u{2716} {told}"));
            let mut place = String::new();
            for step in path {
                match step {
                    Step::At(at) => place += &format!("[{at}]"),
                    Step::Name(name) if place.is_empty() => place += name,
                    Step::Name(name) => place += &format!(".{name}"),
                }
            }
            if !place.is_empty() {
                lines.push(format!("  \u{2192} at {place}"));
            }
        }
        let lines = lines.join("\n");
        Err(Refused(format!(
            "Product Measure Profile is not valid. {lines}"
        )))
    }
}

const TARGET: [&str; 2] = ["profileId", "acceptedProfileIds"];
const VALUES: [&str; 13] = [
    "name",
    "matchBlueprintId",
    "matchCategoryIds",
    "matchSelectedOptions",
    "matchFieldValues",
    "precedence",
    "unitLengthInches",
    "unitWidthInches",
    "unitHeightInches",
    "unitWeightOunces",
    "physicalFlags",
    "stackBehavior",
    "confidence",
];

/// The members of one object. One that `is_whole` misses what has to be there.
struct Members<'r, 'v> {
    reader: &'r mut Reader,
    of: &'v Map<String, Value>,
    is_whole: bool,
}

impl<'v> Members<'_, 'v> {
    fn may<T>(
        &mut self,
        name: &'static str,
        read: impl FnOnce(&mut Reader, Option<&'v Value>) -> Read<T>,
    ) -> Read<T> {
        match self.of.get(name) {
            None => Ok(None),
            value => (self.reader).at(Step::Name(name), |reader| read(reader, value)),
        }
    }

    fn must<T>(
        &mut self,
        name: &'static str,
        read: impl FnOnce(&mut Reader, Option<&'v Value>) -> Read<T>,
    ) -> Read<T> {
        if !self.is_whole {
            return self.may(name, read);
        }
        let value = self.of.get(name);
        (self.reader).at(Step::Name(name), |reader| read(reader, value))
    }

    /// Two texts of an object that says nothing else.
    fn pair(
        reader: &mut Reader,
        value: &Value,
        names: [&'static str; 2],
        read: impl Fn(&mut Reader, &'static str, Option<&Value>) -> Read<String>,
    ) -> Read<(String, String)> {
        let Some(object) = reader.object(Some(value)) else {
            return Ok(None);
        };
        let [first, second] = names.map(|name| {
            reader.at(Step::Name(name), |reader| {
                read(reader, name, object.get(name))
            })
        });
        let (first, second) = (first?, second?);
        reader.no_more(object, &names);
        Ok(first.zip(second))
    }

    fn values(&mut self) -> Result<Changes, Refused> {
        let (options, fields) = (["dimensionId", "optionId"], ["fieldId", "value"]);
        let blueprint = |reader: &mut Reader, value: Option<&Value>| match value {
            Some(Value::Null) => Ok(Some(None)),
            value => Ok(reader.id(value, ("bpr", "matchBlueprintId"))?.map(Some)),
        };
        Ok(Changes {
            key: None,
            name: self.must("name", |reader, value| reader.text(value))?,
            blueprint: self.may("matchBlueprintId", blueprint)?,
            categories: self.may("matchCategoryIds", |reader, value| {
                reader.list(value, |reader, id| {
                    reader.id(Some(id), ("ctg", "matchCategoryIds"))
                })
            })?,
            options: self.may("matchSelectedOptions", |reader, value| {
                reader.list(value, |reader, option| {
                    Self::pair(reader, option, options, |reader, name, id| {
                        let prefix = if name == options[0] { "dim" } else { "chc" };
                        reader.id(id, (prefix, name))
                    })
                })
            })?,
            fields: self.may("matchFieldValues", |reader, value| {
                reader.list(value, |reader, field| {
                    Self::pair(reader, field, fields, |reader, name, text| {
                        if name == fields[0] {
                            reader.id(text, ("fld", name))
                        } else {
                            reader.text(text)
                        }
                    })
                })
            })?,
            precedence: self.may("precedence", |reader, value| reader.whole(value))?,
            length: self.must("unitLengthInches", |reader, value| reader.number(value))?,
            width: self.must("unitWidthInches", |reader, value| reader.number(value))?,
            height: self.must("unitHeightInches", |reader, value| reader.number(value))?,
            weight: self.must("unitWeightOunces", |reader, value| reader.number(value))?,
            flags: self.must("physicalFlags", |reader, value| {
                reader.list(value, |reader, flag| reader.one_of(Some(flag), &FLAGS))
            })?,
            stack: self.must("stackBehavior", |reader, value| {
                reader.one_of(value, &STACKS)
            })?,
            confidence: self.must("confidence", |reader, value| reader.one_of(value, &KNOWN))?,
        })
    }
}

/// `readCreate`, `readRevise` and `readArchive`
fn command(action: &str, sent: &Value) -> Result<Asked, Refused> {
    let mut reader = Reader::default();
    let Some(object) = reader.object(Some(sent)) else {
        reader.ended()?;
        return Err(Refused(String::new()));
    };
    let mut members = Members {
        reader: &mut reader,
        of: object,
        is_whole: true,
    };
    let id = members.must("profileId", |reader, value| {
        reader.id(value, ("pmp", "profileId"))
    })?;
    let accepted = members.may("acceptedProfileIds", |reader, value| {
        reader.list(value, |reader, id| reader.text(Some(id)))
    })?;
    let mut known = TARGET.to_vec();
    let command = match action {
        "create" => {
            let key = members.must("key", |reader, value| reader.text(value))?;
            known.push("key");
            known.extend(VALUES);
            let values = members.values()?;
            Command::Create(Changes { key, ..values })
        }
        "revise" => {
            members.is_whole = false;
            known.extend(VALUES);
            Command::Revise(members.values()?)
        }
        _ => Command::Archive,
    };
    reader.no_more(object, &known);
    reader.ended()?;
    Ok(Asked {
        id: id.unwrap_or_default(),
        accepted: accepted.unwrap_or_default(),
        command,
    })
}

pub fn create(sent: &Value) -> Result<Asked, Refused> {
    command("create", sent)
}

/// A command whose path names the profile. A body gives it the members it has, and a text or a list
/// has one for each of its places.
pub fn about(action: &str, id: &str, sent: Value) -> Result<Asked, Refused> {
    let places = |length: usize| {
        (0..length)
            .map(|at| (at.to_string(), Value::Null))
            .collect()
    };
    let mut members = match sent {
        Value::Object(members) => members,
        Value::Array(items) => places(items.len()),
        Value::String(text) => places(js::length(&text)),
        _ => Map::new(),
    };
    members.insert("profileId".into(), json!(id));
    command(action, &Value::Object(members))
}

/// `readPreview`: any of the three, by its `action`.
pub fn preview(sent: &Value) -> Result<Asked, Refused> {
    let mut reader = Reader::default();
    let object = reader.object(Some(sent));
    let action = object.map(|object| {
        let action = object.get("action");
        reader.at(Step::Name("action"), |reader| {
            reader.one_of(action, &ACTIONS)
        })
    });
    let action = action.transpose()?.flatten();
    reader.ended()?;
    let mut change = object.cloned().unwrap_or_default();
    // The schema of the action leaves this one name out of what it hands on.
    change.retain(|name, _| name != "action" && name != "__proto__");
    command(&action.unwrap_or_default(), &Value::Object(change))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn whole() -> Value {
        json!({
            "profileId": " pmp_1 ", "key": "shirt", "name": "Shirt",
            "unitLengthInches": 12, "unitWidthInches": 10.5, "unitHeightInches": 1.0,
            "unitWeightOunces": 6, "physicalFlags": ["bendable"],
            "stackBehavior": "stackable-height", "confidence": "measured",
        })
    }

    fn told<T: std::fmt::Debug>(asked: Result<T, Refused>) -> String {
        let told = asked.unwrap_err().0;
        let told = told.strip_prefix("Product Measure Profile is not valid. ");
        told.unwrap_or("another refusal").to_owned()
    }

    #[test]
    fn a_whole_profile_is_read_and_what_it_leaves_out_is_not_there() {
        let asked = create(&whole()).unwrap();
        assert_eq!((asked.id.as_str(), asked.accepted.len()), ("pmp_1", 0));
        let Command::Create(changes) = asked.command else {
            panic!("another command");
        };
        assert_eq!(changes.height, Some(Number::from(1)));
        assert_eq!((changes.blueprint, changes.precedence), (None, None));
        let revised =
            json!({ "matchBlueprintId": null, "acceptedProfileIds": ["a"], "profileId": 7 });
        let asked = about("revise", "pmp_2", revised).unwrap();
        let blueprint = Some(None);
        let changes = Changes {
            blueprint,
            ..Changes::default()
        };
        assert_eq!(
            asked,
            Asked {
                id: "pmp_2".into(),
                accepted: vec!["a".into()],
                command: Command::Revise(changes),
            }
        );
    }

    #[test]
    fn everything_that_is_wrong_is_told_the_shortest_path_first() {
        let mut sent = whole();
        sent["name"] = json!(null);
        sent["10"] = json!(1);
        sent["other"] = json!(1);
        sent["9"] = json!(1);
        sent["precedence"] = json!(1.5);
        sent["physicalFlags"] = json!(["rigid", "soft"]);
        sent["matchFieldValues"] = json!([{ "fieldId": "fld_1", "value": 1, "x": 1 }, []]);
        assert_eq!(
            told(create(&sent)),
            "\u{2716} Unrecognized keys: \"9\", \"10\", \"other\"\n\
             \u{2716} Invalid input: expected string, received null\n  \u{2192} at name\n\
             \u{2716} Invalid input: expected int, received number\n  \u{2192} at precedence\n\
             \u{2716} Unrecognized key: \"x\"\n  \u{2192} at matchFieldValues[0]\n\
             \u{2716} Invalid input: expected object, received array\n  \u{2192} at matchFieldValues[1]\n\
             \u{2716} Invalid option: expected one of \"rigid\"|\"bendable\"|\"metal\"|\"jumbo\"|\"irregular\"\n  \u{2192} at physicalFlags[1]\n\
             \u{2716} Invalid input: expected string, received number\n  \u{2192} at matchFieldValues[0].value"
        );
        for (precedence, wrong) in [
            (
                json!(1e16),
                "Too big: expected int to be <=9007199254740991",
            ),
            (
                json!(-1e16),
                "Too small: expected int to be >=-9007199254740991",
            ),
            (
                json!("1"),
                "Invalid input: expected number, received string",
            ),
        ] {
            let revised = about("revise", "pmp_1", json!({ "precedence": precedence }));
            let place = "\n  \u{2192} at precedence";
            assert_eq!(told(revised), format!("\u{2716} {wrong}{place}"));
        }
    }

    #[test]
    fn an_id_of_another_kind_is_told_before_anything_else() {
        let mut sent = whole();
        sent["name"] = json!(1);
        sent["matchCategoryIds"] = json!(["ctg_1", "bpr_1"]);
        let refused = create(&sent).unwrap_err();
        assert_eq!(refused.0, "matchCategoryIds must start with ctg_.");
    }

    #[test]
    fn a_body_that_is_no_object_is_told_as_what_it_is() {
        let object = |what| format!("\u{2716} Invalid input: expected object, received {what}");
        assert_eq!(told(create(&json!([]))), object("array"));
        assert_eq!(told(preview(&json!("a"))), object("string"));
        let places = "\u{2716} Unrecognized keys: \"0\", \"1\"";
        assert_eq!(told(about("archive", "pmp_1", json!("ab"))), places);
        assert_eq!(told(about("archive", "pmp_1", json!([1, 2]))), places);
        assert!(about("archive", "pmp_1", json!(7)).is_ok());
    }

    #[test]
    fn a_preview_is_read_as_the_command_it_names() {
        let of = |action: &str| {
            preview(&json!({ "action": action, "profileId": "pmp_1", "__proto__": 1 }))
        };
        assert_eq!(of("archive").unwrap().command, Command::Archive);
        assert_eq!(
            of("revise").unwrap().command,
            Command::Revise(Changes::default())
        );
        assert!(told(of("create")).contains("at key"));
        assert_eq!(
            told(of("remove")),
            "\u{2716} Invalid option: expected one of \"create\"|\"revise\"|\"archive\"\n  \u{2192} at action"
        );
    }
}
