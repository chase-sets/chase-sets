use std::{error::Error, fmt};

use chase_sets_discovery_search_paging::{
    PagingRequest,
    lexical::{
        FieldFilter, LexicalQueryPort, LexicalReadError, LexicalReadOptions, LexicalRequest,
        ReferenceFilter, SearchRow, read_lexical_page,
    },
};

use crate::{GridResult, SetGrid};

#[derive(Debug)]
pub enum SetGridError<E> {
    FacetsNotSupported,
    Search(LexicalReadError<E>),
    InvalidTotal,
}

impl<E: Error> fmt::Display for SetGridError<E> {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FacetsNotSupported => out.write_str("Set browse does not read search facets"),
            Self::Search(_) => out.write_str("Set browse search failed"),
            Self::InvalidTotal => out.write_str("Set browse search count is not representable"),
        }
    }
}

impl<E: Error + 'static> Error for SetGridError<E> {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Search(error) => Some(error),
            _ => None,
        }
    }
}

/// Use the shared Discovery search planner and response mapper. The caller
/// supplies the Search read authority; this neither opens a connection nor
/// chooses a different grid if the supplied port fails.
pub async fn read_set_grid<P: LexicalQueryPort>(
    port: &P,
    read: SetGrid<'_>,
) -> Result<GridResult<SearchRow>, SetGridError<P::Error>> {
    if read.load_facets {
        return Err(SetGridError::FacetsNotSupported);
    }
    let request = LexicalRequest {
        paging: PagingRequest {
            limit: Some(read.limit as f64),
            include_total: read.include_total,
            ..PagingRequest::default()
        },
        status: Some(read.status.to_owned()),
        category: None,
        categories: Vec::new(),
        tag: None,
        blueprint_id: None,
        language: None,
        market_activity: None,
        price_min: None,
        price_max: None,
        price_currency: None,
        in_stock: false,
        field_filters: read.edition.map_or_else(Vec::new, |edition| {
            let values = edition.field_values.iter();
            let filter = |value: &String| FieldFilter {
                field_id: edition.field_id.to_owned(),
                value: value.clone(),
            };
            values.map(filter).collect()
        }),
        reference_filters: vec![ReferenceFilter {
            type_key: read.type_key.to_owned(),
            reference_id: read.reference_id.to_owned(),
        }],
    };
    let page = read_lexical_page(
        port,
        &request,
        None,
        LexicalReadOptions {
            protected_query: None,
            load_market: read.load_market_summaries,
            load_facets: false,
        },
        str::cmp,
    )
    .await
    .map_err(SetGridError::Search)?;
    let total = page
        .lexical
        .total
        .map(|count| {
            // Reject overflow before casting: usize::MAX itself can round up
            // when represented as the incumbent JSON number.
            let exclusive_max = 2.0_f64.powi(usize::BITS as i32);
            (count >= 0.0 && count < exclusive_max && count.fract() == 0.0)
                .then_some(count as usize)
                .ok_or(SetGridError::InvalidTotal)
        })
        .transpose()?;
    Ok(GridResult {
        items: page.lexical.items,
        total,
    })
}
