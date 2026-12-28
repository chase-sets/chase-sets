use std::{cmp::Ordering, collections::HashMap};

use crate::{Binding, CursorError, CursorState, clamp, js_whitespace};

use super::{
    CategoryCount, ITEM_COLUMNS, LexicalQueryPort, LexicalReadError, LexicalRequest, LexicalRows,
    PlanError, SearchPage, SearchRow, Statement, bounded_search_text, card_variant_column, filters,
    market_summary_for_transport,
    page::{item_ids, summaries_by_id, with_market_summary},
};

/// Plan Discovery's first structured read. A valid cursor is already paging a
/// result set, so bypass the point lookup. A malformed cursor restarts and may
/// try it. A miss leaves the caller free to attempt ordinary lexical search.
pub fn compile_structured_lookup(
    request: &LexicalRequest,
) -> Result<Option<Statement>, CursorError> {
    if request.paging.cursor_state()? == CursorState::Cursor {
        return Ok(None);
    }
    let bounded = bounded_search_text(request.paging.search.as_deref().unwrap_or(""));
    let Some((set_code, card_number)) = structured_key(bounded) else {
        return Ok(None);
    };

    // The route keeps ordinary filters, but neither applies full-text predicates
    // nor carries sort/keyset/offset to a natural-key point lookup.
    let mut filter = filters::build(request, None, None, filters::Scope::Items);
    let first = filter.bindings.len() + 1;
    filter.conditions.extend([
        format!("set_code = ${first}"),
        format!("card_number = ${}", first + 1),
    ]);
    filter.bindings.extend([
        Binding::Text(set_code),
        Binding::Text(card_number),
        Binding::Bigint(clamp(request.paging.limit, 50, 1, 200) as i64),
    ]);
    Ok(Some(Statement {
        kind: Some(super::StatementKind::StructuredPoint),
        sql: format!(
            "SELECT {ITEM_COLUMNS}, updated_at, {} FROM {} WHERE {} ORDER BY title ASC, catalog_item_id ASC LIMIT ${}",
            card_variant_column("discovery_search_items.catalog_item_id"),
            filter.from,
            filter.conditions.join(" AND "),
            filter.bindings.len(),
        ),
        bindings: filter.bindings,
    }))
}

fn structured_key(value: &str) -> Option<(String, String)> {
    let value = value.trim_matches(js_whitespace);
    if !value.as_bytes().first()?.is_ascii_alphabetic() {
        return None;
    }
    let (code, rest) = value.split_at(value.find(|ch: char| !ch.is_ascii_alphanumeric())?);
    let number_and_total = rest.trim_start_matches(|ch| ch == '-' || js_whitespace(ch));
    let number = if let Some((number, total)) = number_and_total.split_once('/') {
        let total = total.trim_start_matches(js_whitespace);
        if total.is_empty() || !total.bytes().all(|digit| digit.is_ascii_digit()) {
            return None;
        }
        number.trim_end_matches(js_whitespace)
    } else {
        number_and_total
    };
    let digit_count = number.bytes().take_while(u8::is_ascii_digit).count();
    let suffix = &number.as_bytes()[digit_count..];
    if digit_count == 0
        || !(suffix.is_empty() || (suffix.len() == 1 && suffix[0].is_ascii_alphabetic()))
    {
        return None;
    }
    let number = if suffix.is_empty() {
        let unpadded = number.trim_start_matches('0');
        if unpadded.is_empty() {
            "0".into()
        } else {
            unpadded.into()
        }
    } else {
        // Alphanumeric card numbers are significant including their padding.
        number.to_ascii_lowercase()
    };
    Some((code.to_ascii_lowercase(), number))
}

/// Execute the point lookup and return the complete page when it hits. None
/// leaves ordinary retrieval in charge; a read failure is not a point miss.
pub async fn read_structured_page<P: LexicalQueryPort>(
    port: &P,
    request: &LexicalRequest,
    load_market: bool,
    collate: impl Fn(&str, &str) -> Ordering + Send,
) -> Result<Option<SearchPage>, LexicalReadError<P::Error>> {
    let Some(statement) = compile_structured_lookup(request)
        .map_err(|error| LexicalReadError::Plan(PlanError::InvalidCursor(error)))?
    else {
        return Ok(None);
    };
    let rows = port
        .structured_hits(&statement)
        .await
        .map_err(LexicalReadError::Port)?;
    if rows.is_empty() {
        return Ok(None);
    }

    let ids = item_ids(&rows).map_err(LexicalReadError::Rows)?;
    let market = if let Some(statement) = load_market
        .then(|| market_summary_for_transport(request, ids.clone(), port.text_market_price()))
        .flatten()
    {
        port.market_summaries(&statement)
            .await
            .map_err(LexicalReadError::Port)?
    } else {
        Vec::new()
    };
    let summaries = summaries_by_id(market);
    let category_counts = categories_for_items(&rows, collate);
    let total = rows.len() as f64;
    let items = rows
        .into_iter()
        .zip(ids)
        .map(|(row, id)| with_market_summary(row, summaries.get(&id)))
        .collect();

    Ok(Some(SearchPage {
        lexical: LexicalRows {
            items,
            category_counts,
            total: Some(total),
            next_cursor: None,
        },
        facets: Vec::new(),
    }))
}

fn categories_for_items(
    rows: &[SearchRow],
    collate: impl Fn(&str, &str) -> Ordering,
) -> Vec<CategoryCount> {
    let mut counts = Vec::<CategoryCount>::new();
    let mut positions = HashMap::<&str, usize>::new();
    for row in rows {
        let Some(categories) = row.get("category_slugs").and_then(|value| value.as_array()) else {
            continue;
        };
        for slug in categories.iter().filter_map(|value| value.as_str()) {
            if slug.is_empty() {
                continue;
            }
            let position = *positions.entry(slug).or_insert_with(|| {
                counts.push(CategoryCount {
                    slug: slug.into(),
                    count: 0,
                });
                counts.len() - 1
            });
            counts[position].count += 1;
        }
    }
    // Stable sorting preserves first appearance for collation-equivalent slugs.
    counts.sort_by(|left, right| collate(&left.slug, &right.slug));
    counts
}

#[cfg(test)]
mod tests {
    use super::structured_key;

    #[test]
    fn normalizes_only_valid_complete_ascii_keys() {
        for (raw, code, number) in [
            ("SV04 123/182", "sv04", "123"),
            ("\u{feff}OP01-001", "op01", "1"),
            ("SWSH3\u{00a0}007A / 99\u{feff}", "swsh3", "007a"),
            ("A -- 000 / 02", "a", "0"),
        ] {
            assert_eq!(structured_key(raw), Some((code.into(), number.into())));
        }
        for raw in [
            "2024 12",
            "SV04/123",
            "SV04123",
            "sv04 123ab",
            "sv04 123/99x",
            "sv04 １２３",
            "sv04\u{0085}123",
        ] {
            assert_eq!(structured_key(raw), None, "{raw}");
        }
    }
}
