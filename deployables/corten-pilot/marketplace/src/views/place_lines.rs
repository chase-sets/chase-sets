//! An address as people read it: its lines, and its country by name.
use corten::prelude::*;

use crate::text::Pilot;

/// A place's address, one line each.
#[component(css)]
pub fn PlaceLines(lines: Vec<String>) -> impl Render {
    html! {
        <address class={Lines}>
            for line in lines {
                <span>{line}</span>
            }
        </address>
    }
}

/// The lines an address is written in, without the empty ones.
pub fn written(
    name: &str,
    company: Option<&str>,
    line1: &str,
    line2: Option<&str>,
    (city, state, postal_code): (&str, &str, &str),
    country: &str,
) -> Vec<String> {
    let place = if city.trim().is_empty() { String::new() } else { format!("{city}, {state} {postal_code}") };
    [name, company.unwrap_or_default(), line1, line2.unwrap_or_default(), &place, country]
        .into_iter()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_owned)
        .collect()
}

/// The country checkout sends to and most places are in.
pub const UNITED_STATES: &str = "US";

/// A country as people read it: its name when it is the United States, else the code it was saved as.
pub fn country_name(p: Pilot, code: &str) -> &str {
    if code.trim().eq_ignore_ascii_case(UNITED_STATES) { p.addresses_united_states() } else { code }
}
