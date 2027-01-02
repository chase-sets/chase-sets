//! The graded card that a file's row names by its grader and certificate number
//! (inventory-items/domain/grading-company.ts, `rowSlab` of
//! domain/ebay-import-conflicts.ts and
//! inventory-items/integrations/catalog/stated-certificate.ts).
use crate::selection::{Choice, Schema};
use chase_sets_projection_runner::js;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization as _;

/// Catalog's short names, which eBay puts in brackets after a longer one.
const SHORT: [&str; 10] = [
    "PSA", "BGS", "CGC", "SGC", "ACE", "TAG", "RCG", "BCCG", "AGS", "FCG",
];
const NAMES: [(&str, &str); 14] = [
    ("PROFESSIONAL SPORTS AUTHENTICATOR", "PSA"),
    ("BECKETT", "BGS"),
    ("BGS/BECKETT", "BGS"),
    ("BECKETT GRADING SERVICES", "BGS"),
    ("CGC CARDS", "CGC"),
    ("CERTIFIED GUARANTY COMPANY", "CGC"),
    ("SPORTSCARD GUARANTY CORPORATION", "SGC"),
    ("ACE GRADING", "ACE"),
    ("TAG GRADING", "TAG"),
    ("TECHNICAL AUTHENTICATION & GRADING", "TAG"),
    ("REVOLUTION CARD GRADING", "RCG"),
    ("BECKETT COLLECTORS CLUB GRADING", "BCCG"),
    ("AUTOMATED GRADING SYSTEMS", "AGS"),
    ("FORENSIC CARD GRADING", "FCG"),
];

/// `gradingCompanyKey`: one name for a grading company, however it is written.
pub fn company(name: &str) -> String {
    let name = name.nfkc().collect::<String>().to_uppercase();
    let words = name.split(js::is_whitespace);
    let words: Vec<_> = words.filter(|word| !word.is_empty()).collect();
    let name = words.join(" ");
    let short = |short: &&str| name.ends_with(&format!("({short})"));
    let short = SHORT.into_iter().find(short);
    let known = NAMES.into_iter().find(|(known, _)| *known == name);
    let known = short.or(known.map(|(_, short)| short));
    known.map_or(name, str::to_owned)
}

/// One card, by who graded it and its certificate number there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Slab {
    pub company: String,
    pub number: String,
}

impl Slab {
    /// `rowSlab` of what a row was stored with: nothing for one that names no card.
    pub fn of(values: &Value) -> Option<Self> {
        let text = |key: &str| values[key].as_str().unwrap_or_default();
        let company = company(text("ebayGrader"));
        let number = text("ebayCertificate").nfkc().collect::<String>();
        let number = number.to_uppercase().replace(js::is_whitespace, "");
        let number = number.strip_prefix('#').unwrap_or(&number);
        let kept = |byte: u8| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'-';
        let names = !company.is_empty()
            && number.bytes().all(kept)
            && number.bytes().any(|byte| byte.is_ascii_digit())
            && number.bytes().any(|byte| byte != b'0');
        names.then(|| Self {
            number: number.to_owned(),
            company,
        })
    }

    /// `statedCertificationNumber`: the number, for an item whose own options are
    /// graded by the same company.
    pub fn stated(&self, schema: Option<&Schema>, choices: &[Choice]) -> Option<&str> {
        let grade = schema?.graded(choices).ok()??;
        let same = company(&grade.company) == company(&self.company);
        same.then_some(&self.number)
    }
}
