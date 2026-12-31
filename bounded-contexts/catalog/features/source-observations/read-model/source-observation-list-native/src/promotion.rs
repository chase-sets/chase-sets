//! What a promotion of all that a filter finds would take, before anybody confirms it:
//! `previewSourceObservationPromotionScope`, `lockSourceObservationsForPromotion` and
//! `listSourceObservationIdsForPromotionValidation` of `queries.ts`.

use crate::{ListInput, Parameter, Select, filter, reviewed};

#[derive(Debug, Eq, PartialEq)]
pub struct Promotion<'a> {
    /// How many the filter finds, as `count`.
    pub matched: Select<'a>,
    /// None where the filter asks for some that nobody can promote.
    pub eligible: Option<Eligible<'a>>,
}

/// Of those that can be promoted.
#[derive(Debug, Eq, PartialEq)]
pub struct Eligible<'a> {
    /// Keeps them as they are until the transaction ends.
    pub lock: Select<'a>,
    /// How many there are, and a fingerprint of what they say.
    pub count: Select<'a>,
    /// The first `most` ids that come after one.
    pub page: Select<'a>,
}

pub fn promotion<'a>(input: &ListInput<'a>, after: Option<&'a str>, most: i64) -> Promotion<'a> {
    let (all, parameters) = filter(input, None);
    let matched = Select {
        sql: format!("SELECT COUNT(*) AS count FROM catalog_source_observations {all}"),
        parameters,
    };
    let eligible = reviewed(input).map(|statuses| {
        let (filter, parameters) = filter(input, Some(statuses));
        let select = |sql: String, parameters: &[Parameter<'a>]| Select {
            sql,
            parameters: parameters.to_vec(),
        };
        let mut paged = parameters.clone();
        let mut beyond = String::new();
        if let Some(after) = after {
            paged.push(Parameter::Text(after));
            beyond = format!(" AND observation_id > ${}", paged.len());
        }
        paged.push(Parameter::Integer(most));
        let last = paged.len();
        Eligible {
            lock: select(
                format!(
                    "SELECT observation_id FROM catalog_source_observations {filter} ORDER BY observation_id FOR SHARE"
                ),
                &parameters,
            ),
            count: select(
                format!(
                    "SELECT COUNT(*) AS count, MD5(COALESCE(STRING_AGG(observation_id || ':' || source_record_hash, ',' ORDER BY observation_id), '')) AS fingerprint FROM catalog_source_observations {filter}"
                ),
                &parameters,
            ),
            page: select(
                format!(
                    "SELECT observation_id FROM catalog_source_observations {filter}{beyond} ORDER BY observation_id ASC LIMIT ${last}"
                ),
                &paged,
            ),
        }
    });
    Promotion { matched, eligible }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_can_be_promoted_is_counted_locked_and_paged_by_one_filter() {
        let of = |status| ListInput {
            provider: Some(" tcgdex "),
            status,
            ..ListInput::default()
        };
        let input = of(None);
        let asked = promotion(&input, Some("obs_1"), 101);
        assert_eq!(asked.matched.parameters, [Parameter::Text("tcgdex")]);
        let eligible = asked.eligible.unwrap();
        let bound = [
            Parameter::Text("tcgdex"),
            Parameter::TextArray(&["observed", "changed"]),
        ];
        let filter = "WHERE provider_key = $1 AND status = ANY($2::text[])";
        for one in [&eligible.lock, &eligible.count] {
            assert!(one.sql.contains(filter));
            assert_eq!(one.parameters, bound);
        }
        let end = format!("{filter} AND observation_id > $3 ORDER BY observation_id ASC LIMIT $4");
        assert!(eligible.page.sql.ends_with(&end));
        let more = [Parameter::Text("obs_1"), Parameter::Integer(101)];
        assert_eq!(eligible.page.parameters, [&bound[..], &more].concat());
        let first = promotion(&input, None, 101).eligible.unwrap().page;
        assert!(first.sql.ends_with("ORDER BY observation_id ASC LIMIT $3"));
        assert_eq!(promotion(&of(Some("rejected")), None, 101).eligible, None);
    }
}
