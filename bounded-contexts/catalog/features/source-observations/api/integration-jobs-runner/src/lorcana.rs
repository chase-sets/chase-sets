//! What both providers of Disney Lorcana have in common.
use chase_sets_projection_runner::js;
use std::collections::BTreeMap;

/// What a target says of a member, if it says anything.
pub fn text<'a>(values: &'a BTreeMap<&str, String>, member: &str) -> Option<&'a str> {
    let text = js::trim(values.get(member)?);
    (!text.is_empty()).then_some(text)
}

/// `normalizeSetCode`
pub fn code(text: &str) -> String {
    js::trim(text).to_uppercase()
}

/// `yearFromDate`
pub fn year(date: Option<&str>) -> Option<&str> {
    let year = date?.get(..4)?;
    let is_year = year.bytes().all(|byte| byte.is_ascii_digit());
    is_year.then_some(year)
}
