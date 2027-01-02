//! The sections of a release, as the galleries printed with it are: `set-sections.ts`.
use crate::{ReferenceRecord, SET_TYPES, js_whitespace};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const RELEASE_AND_SECTIONS: &str = "SELECT record.reference_record_id, record.slug, record.name,
       CASE WHEN record.reference_record_id = $1 THEN 0 ELSE (
         SELECT count(*)::int
         FROM discovery_search_items
         WHERE status = 'active'
           AND discovery_search_facet_tokens(reference_filter_values, 'typeKey', 'referenceId')
               && ARRAY[length(record.type_key) || ':' || record.type_key || lower(record.reference_record_id)]
       ) END AS items
     FROM discovery_search_catalog_reference_records AS record
     WHERE record.status = 'active' AND record.slug <> '' AND record.type_key = ANY($2::text[])
       AND (
         record.reference_record_id = $1
         OR record.relationships @> jsonb_build_array(
           jsonb_build_object('relationshipType', 'section-of', 'referenceId', $1::text))
       )
     ORDER BY record.name, record.reference_record_id";
const SECTION_OF: &str = "section-of";

/// A release and the sets that say they are sections of it.
#[derive(Debug)]
pub struct SetSections<'a> {
    pub release_id: &'a str,
}

impl SetSections<'_> {
    pub const fn statement(&self) -> &'static str {
        RELEASE_AND_SECTIONS
    }

    pub const fn type_keys(&self) -> &'static [&'static str] {
        &SET_TYPES
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct SectionRow {
    pub reference_record_id: String,
    pub slug: String,
    pub name: String,
    pub items: usize,
}

/// One section of a release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SetSection {
    pub slug: String,
    pub name: String,
    pub item_count: usize,
}

/// The release a section is part of.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SetRelease {
    pub slug: String,
    pub name: String,
}

/// The release of a set that is a section of one, or else the set itself.
pub(crate) fn release_of<'a>(id: &'a str, record: Option<&'a ReferenceRecord>) -> &'a str {
    let edges = record.and_then(|record| record.relationships.as_array());
    let mut edges = edges.into_iter().flatten();
    let section = edges.find(|edge| edge["relationshipType"] == SECTION_OF);
    let release = section.and_then(|edge| edge.get("referenceId").and_then(Value::as_str));
    release.unwrap_or(id)
}

/// What the rows of a release say on the page of `id`.
pub(crate) fn of(
    id: &str,
    release_id: &str,
    rows: &[SectionRow],
) -> (Option<SetRelease>, Vec<SetSection>) {
    let is_release = |row: &&SectionRow| row.reference_record_id == release_id;
    let Some(release) = rows.iter().find(is_release) else {
        return (None, Vec::new());
    };
    let sections = rows.iter().filter(|row| !is_release(row));
    let sections = sections.map(|row| SetSection {
        slug: row.slug.clone(),
        name: section_name(&row.name, &release.name).to_owned(),
        item_count: row.items,
    });
    let above = (release_id != id).then(|| SetRelease {
        slug: release.slug.clone(),
        name: release.name.clone(),
    });
    (above, sections.collect())
}

/// "Galarian Gallery" of "Crown Zenith Galarian Gallery", beside its release's name.
fn section_name<'a>(name: &'a str, release: &str) -> &'a str {
    let rest = name.strip_prefix(release);
    let own = rest.and_then(|rest| {
        [": ", " - ", " "]
            .iter()
            .filter_map(|of| rest.strip_prefix(of))
            .find(|own| own.starts_with(|c| !js_whitespace(c)))
    });
    own.unwrap_or(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_statement_is_the_incumbents() {
        let incumbent = include_str!("../../set-sections.ts");
        let statement = RELEASE_AND_SECTIONS.replace("'section-of'", "'${SECTION_OF}'");
        assert!(incumbent.contains(&statement));
        assert!(incumbent.contains(&format!("const SECTION_OF = \"{SECTION_OF}\";")));
        assert!(incumbent.contains("/^(?:: | - | )(\\S.*)$/s"));
    }

    #[test]
    fn a_section_is_called_by_what_it_adds_to_its_release() {
        for (name, release, own) in [
            (
                "Crown Zenith Galarian Gallery",
                "Crown Zenith",
                "Galarian Gallery",
            ),
            ("Hidden Fates: Shiny Vault", "Hidden Fates", "Shiny Vault"),
            (
                "Celebrations - Classic Collection",
                "Celebrations",
                "Classic Collection",
            ),
            ("Radiant Collection", "Generations", "Radiant Collection"),
            ("Dragonite", "Dragon", "Dragonite"),
            ("Dragon", "Dragon", "Dragon"),
            ("Dragon ", "Dragon", "Dragon "),
            ("Dragon  Vault", "Dragon", "Dragon  Vault"),
        ] {
            assert_eq!(section_name(name, release), own, "{name}");
        }
    }
}
