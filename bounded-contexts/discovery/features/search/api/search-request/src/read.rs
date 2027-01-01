use chase_sets_discovery_search_paging::{
    CursorError, CursorState, DimensionFilter, PagingRequest,
    lexical::{self, LexicalRequest},
};

use crate::{MarketActivity, SearchRequest, Status};

/// Effective filters and cursor information handed off to Discovery retrieval.
/// Kept separate from transport inputs used for request identity and telemetry.
#[derive(Debug)]
pub struct SearchReadInput {
    pub request: LexicalRequest,
    pub cursor_state: CursorState,
    pub fresh: bool,
    pub interpreted: Option<bool>,
}

impl SearchReadInput {
    pub fn prepare(input: SearchRequest) -> Result<Self, CursorError> {
        let (mut request, interpreted) = input.into_raw_read();
        let paging = &mut request.paging;
        // Freshness uses the original JS values, not the effective offset or
        // the absence of a cursor after a restart.
        let fresh = paging.cursor.as_deref().is_none_or(str::is_empty)
            && paging.offset.is_none_or(|n| n == 0.0 || n.is_nan());
        let cursor_state = paging.cursor_state()?;
        if cursor_state != CursorState::Cursor {
            paging.cursor = None;
        }
        if cursor_state == CursorState::Restarted {
            paging.offset = None;
            paging.include_total = true;
        }
        Ok(Self {
            request,
            cursor_state,
            fresh,
            interpreted,
        })
    }
}

impl SearchRequest {
    /// What was asked for, before anything is made of its cursor and its page.
    pub fn into_raw_read(self) -> (LexicalRequest, Option<bool>) {
        let SearchRequest {
            search,
            category,
            categories,
            tag,
            blueprint_id,
            language,
            market_activity,
            price_min,
            price_max,
            price_currency,
            in_stock,
            sort,
            status,
            limit,
            offset,
            cursor,
            include_total,
            interpreted,
            field_filters,
            reference_filters,
            dimension_filters,
        } = self;
        let paging = PagingRequest {
            search,
            sort,
            limit,
            offset,
            cursor,
            include_total,
            dimension_filters: dimension_filters
                .into_iter()
                .map(|filter| DimensionFilter {
                    dimension_id: filter.dimension_id,
                    option_id: filter.option_id,
                })
                .collect(),
        };
        (
            LexicalRequest {
                paging,
                status: status.map(|status| match status {
                    Status::Active => "active".into(),
                }),
                category,
                categories,
                tag,
                blueprint_id,
                language,
                market_activity: market_activity.map(|activity| match activity {
                    MarketActivity::Listings => lexical::MarketActivity::Listings,
                    MarketActivity::Offers => lexical::MarketActivity::Offers,
                    MarketActivity::Any => lexical::MarketActivity::Any,
                }),
                price_min,
                price_max,
                price_currency,
                in_stock,
                field_filters: field_filters
                    .into_iter()
                    .map(|filter| lexical::FieldFilter {
                        field_id: filter.field_id,
                        value: filter.value,
                    })
                    .collect(),
                reference_filters: reference_filters
                    .into_iter()
                    .map(|filter| lexical::ReferenceFilter {
                        type_key: filter.type_key,
                        reference_id: filter.reference_id,
                    })
                    .collect(),
            },
            interpreted,
        )
    }
}

#[cfg(test)]
mod tests {
    use chase_sets_discovery_search_paging::{
        Binding,
        lexical::{LexicalPlan, compile_structured_lookup},
    };

    use super::*;

    fn prepare(query: &str) -> SearchReadInput {
        SearchReadInput::prepare(SearchRequest::from_query(query)).unwrap()
    }

    #[test]
    fn raw_filters_and_active_scope_reach_the_structured_query_as_bindings() {
        let input = prepare(concat!(
            "search=SV04+0007&status=draft&category=cards&tag=featured",
            "&language=ja&blueprintId=main&field.condition=NM&reference.set=SV04",
            "&dimension.form=raw&dimension.form=graded&marketActivity=listings",
            "&priceMin=1.5&priceMax=25&priceCurrency=CAD&inStock=true&interpreted=x&limit=2",
        ));
        assert_eq!(input.interpreted, Some(true));
        assert!(input.fresh);
        assert_eq!(input.cursor_state, CursorState::Fresh);
        let request = &input.request;
        assert!(matches!(
            request.market_activity,
            Some(lexical::MarketActivity::Listings)
        ));
        assert!(request.price_currency.is_none());
        assert!(request.in_stock);
        assert_eq!(request.field_filters[0].field_id, "condition");
        assert_eq!(request.reference_filters[0].reference_id, "SV04");
        assert_eq!(request.paging.dimension_filters[1].option_id, "graded");
        let plan = compile_structured_lookup(request).unwrap().unwrap();
        assert!(plan.sql().contains("category_slugs @>"));
        assert!(plan.sql().contains("language_code = $"));
        assert!(!plan.sql().contains("SV04"));
        assert_eq!(
            plan.bindings().first(),
            Some(&Binding::Text("active".into()))
        );
        assert_eq!(
            &plan.bindings()[plan.bindings().len() - 3..],
            &[
                Binding::Text("sv04".into()),
                Binding::Text("7".into()),
                Binding::Bigint(2)
            ]
        );
    }

    #[test]
    fn malformed_cursor_restarts_with_a_total_and_without_the_original_offset() {
        let raw_query = "cursor=invalid%3F&offset=9&limit=2&includeTotal=false";
        let (raw, _) = SearchRequest::from_query(raw_query).into_raw_read();
        assert_eq!(raw.paging.cursor.as_deref(), Some("invalid?"));
        assert_eq!(raw.paging.offset, Some(9.0));
        assert!(!raw.paging.include_total);
        let input = prepare(raw_query);
        assert_eq!(input.cursor_state, CursorState::Restarted);
        assert!(!input.fresh);
        assert!(input.request.paging.cursor.is_none());
        assert!(input.request.paging.offset.is_none());
        let plan = LexicalPlan::compile(&input.request, None, None, false).unwrap();
        assert_eq!(plan.page.limit, 2);
        assert!(!plan.list.sql().contains(" OFFSET "));
        assert!(plan.count.is_some());
    }

    #[test]
    fn valid_continuation_and_freshness_keep_distinct_meanings() {
        let input = prepare(concat!(
            "search=SV04+7&sort=title_asc&includeTotal=true",
            "&cursor=eyJpZCI6ImNhdF9iZWZvcmUiLCJ0aXRsZSI6IlByZXZpb3VzIn0",
        ));
        assert_eq!(input.cursor_state, CursorState::Cursor);
        assert!(!input.fresh);
        assert!(input.request.paging.cursor.is_some());
        assert!(compile_structured_lookup(&input.request).unwrap().is_none());
        assert!(prepare("offset=invalid").fresh);
        assert!(prepare("offset=-0").fresh);
        assert!(!prepare("offset=-1").fresh);
        assert!(!prepare("offset=1").fresh);
    }
}
