//! What another way to read a provider's records would touch: `summarizeSourceObservationReplayImpact`
//! and `summarizeSourceObservationLifecycleImpact` of `queries.ts`.

use crate::{ListInput, Parameter, Select, filter, query_text};

/// The first of what is touched. The items and the references say in each row how many there are.
#[derive(Debug, Eq, PartialEq)]
pub struct Samples<'a> {
    pub items: Select<'a>,
    pub references: Select<'a>,
    pub observations: Select<'a>,
}

impl<'a> Samples<'a> {
    fn of(filter: &str, parameters: &[Parameter<'a>]) -> Self {
        let select = |sql: &str| Select {
            sql: sql.replace("{filter}", filter),
            parameters: parameters.to_vec(),
        };
        Self {
            items: select(ITEMS),
            references: select(REFERENCES),
            observations: select(OBSERVATIONS),
        }
    }
}

const ITEMS: &str = "WITH impacted AS (SELECT DISTINCT promoted_catalog_item_id FROM catalog_source_observations {filter} AND promoted_catalog_item_id IS NOT NULL) SELECT promoted_catalog_item_id, COUNT(*) OVER ()::integer AS total_count FROM impacted ORDER BY promoted_catalog_item_id ASC LIMIT 25";
const REFERENCES: &str = "WITH scoped AS (SELECT observation_id, promoted_catalog_item_id, normalized FROM catalog_source_observations {filter}), told AS (SELECT observation_id, promoted_catalog_item_id, kind.name AS reference_kind, reference->>'providerKey' AS provider_key, reference->>'externalKey' AS external_key FROM scoped CROSS JOIN (VALUES ('externalCatalogItemReferences', 'catalog-item-reference'), ('externalProductReferences', 'product-reference'), ('skuReferences', 'product-reference')) AS kind(member, name) CROSS JOIN LATERAL jsonb_array_elements(coalesce(normalized->kind.member, '[]'::jsonb)) AS reference) SELECT observation_id, reference_kind, provider_key, external_key, promoted_catalog_item_id AS catalog_item_id, COUNT(*) OVER ()::integer AS reference_count FROM told WHERE provider_key IS NOT NULL AND external_key IS NOT NULL ORDER BY observation_id ASC, reference_kind ASC, external_key ASC LIMIT 25";
const OBSERVATIONS: &str = "SELECT observation_id FROM catalog_source_observations {filter} ORDER BY updated_at DESC, observation_id ASC LIMIT 25";

/// What reading the observations of a filter again would touch.
#[derive(Debug, Eq, PartialEq)]
pub struct Replay<'a> {
    pub matched: Select<'a>,
    /// How many can be read again, and what of them. None where the filter asks for others.
    pub eligible: Option<(Select<'a>, Samples<'a>)>,
}

fn count<'a>((filter, parameters): &(String, Vec<Parameter<'a>>)) -> Select<'a> {
    Select {
        sql: format!("SELECT COUNT(*) as count FROM catalog_source_observations {filter}"),
        parameters: parameters.clone(),
    }
}

pub fn replay<'a>(input: &ListInput<'a>) -> Replay<'a> {
    let is_promoted = matches!(query_text(input.status), None | Some("promoted"));
    let eligible = is_promoted.then(|| filter(input, Some(&["promoted"])));
    Replay {
        matched: count(&filter(input, None)),
        eligible: eligible.map(|of| (count(&of), Samples::of(&of.0, &of.1))),
    }
}

/// `listSourceObservationIdsForReapply`: what was promoted of those a filter finds, the last observed
/// first, and of those only the ones of `kind` where there is one. None where the filter asks for
/// others.
pub fn promoted<'a>(input: &ListInput<'a>, kind: Option<&'a str>) -> Option<Select<'a>> {
    matches!(query_text(input.status), None | Some("promoted")).then(|| {
        let (mut filter, mut parameters) = filter(input, Some(&["promoted"]));
        if let Some(kind) = query_text(kind) {
            parameters.push(Parameter::Text(kind));
            filter.push_str(&format!(" AND normalized->>'kind' = ${}", parameters.len()));
        }
        Select {
            sql: format!(
                "SELECT observation_id FROM catalog_source_observations {filter} ORDER BY observed_at DESC"
            ),
            parameters,
        }
    })
}

/// How many observations were read or promoted with a version, and what of them. The names are
/// compared as they are.
pub fn of_version<'a>(provider: &'a str, version: &'a str) -> (Select<'a>, Samples<'a>) {
    let filter = "WHERE provider_key = $1 AND (source_profile_version = $2 OR promotion_profile_version = $2)";
    let parameters = [Parameter::Text(provider), Parameter::Text(version)];
    let counts = Select {
        sql: format!(
            "SELECT COUNT(*)::integer AS referenced, (COUNT(*) FILTER (WHERE source_profile_version = $2))::integer AS source, (COUNT(*) FILTER (WHERE promotion_profile_version = $2))::integer AS promotion FROM catalog_source_observations {filter}"
        ),
        parameters: parameters.to_vec(),
    };
    (counts, Samples::of(filter, &parameters))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_was_promoted_can_be_read_again() {
        let of = |status| ListInput {
            provider: Some(" tcgdex "),
            status,
            ..ListInput::default()
        };
        let whole = replay(&of(None));
        assert_eq!(whole.matched.parameters, [Parameter::Text("tcgdex")]);
        let (count, samples) = whole.eligible.unwrap();
        let bound = [
            Parameter::Text("tcgdex"),
            Parameter::TextArray(&["promoted"]),
        ];
        let filter = "WHERE provider_key = $1 AND status = ANY($2::text[])";
        for one in [
            &count,
            &samples.items,
            &samples.references,
            &samples.observations,
        ] {
            assert!(one.sql.contains(filter) && !one.sql.contains('{'));
            assert_eq!(one.parameters, bound);
        }
        assert!(replay(&of(Some("promoted"))).eligible.is_some());
        for status in ["observed", "eligible"] {
            assert_eq!(replay(&of(Some(status))).eligible, None);
            assert_eq!(promoted(&of(Some(status)), None), None);
        }
        let all = promoted(&of(None), Some(" ")).unwrap();
        assert_eq!(all.parameters, bound);
        assert!(
            all.sql
                .ends_with(&format!("{filter} ORDER BY observed_at DESC"))
        );
        let some = promoted(&of(None), Some("magic-card")).unwrap();
        assert_eq!(some.parameters[2], Parameter::Text("magic-card"));
        let filter = format!("{filter} AND normalized->>'kind' = $3 ORDER BY observed_at DESC");
        assert!(some.sql.ends_with(&filter));
    }
}
