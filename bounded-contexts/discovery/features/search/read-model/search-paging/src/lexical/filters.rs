use super::{FacetKind, LexicalRequest, MarketActivity, SearchTerms, Statement};
use crate::{Binding, js_whitespace};

pub(super) type Groups = Vec<(String, Vec<String>)>;

#[derive(Clone, Copy)]
pub(super) enum Scope {
    Items,
    CategoryCounts,
    AliasedItems,
    DimensionFacets,
    DimensionMarketValues,
}

impl Scope {
    fn column(self, field: &str) -> String {
        match self {
            Self::Items => field.into(),
            _ => format!("item.{field}"),
        }
    }

    fn table(self) -> &'static str {
        match self {
            Self::Items => "discovery_search_items",
            _ => "item",
        }
    }
}

pub(super) struct BaseFilter {
    pub(super) from: String,
    pub(super) selected_price: bool,
    pub(super) conditions: Vec<String>,
    pub(super) bindings: Vec<Binding>,
    pub(super) text_slots: Option<(usize, usize)>,
    first_parameter: usize,
    scope: Scope,
}

pub(super) fn query_function(terms: &SearchTerms) -> &'static str {
    if terms.expanded {
        "to_tsquery"
    } else {
        "plainto_tsquery"
    }
}

impl BaseFilter {
    pub(super) fn next(&self) -> usize {
        self.bindings.len() + self.first_parameter
    }

    fn text(&mut self, value: &str) -> usize {
        self.bind(Binding::Text(value.into()))
    }

    fn bind(&mut self, binding: Binding) -> usize {
        let index = self.next();
        self.bindings.push(binding);
        index
    }

    fn array(&mut self, values: Vec<String>) -> usize {
        self.bind(Binding::TextArray(values))
    }

    fn market_column(&self, field: &'static str) -> String {
        match (self.selected_price, field) {
            (true, "visible_quantity") => "selected_market.total_visible_quantity".into(),
            (true, field) => format!("selected_market.{field}"),
            (false, field) => self.scope.column(field),
        }
    }

    /// One condition per field or reference group, the same in every
    /// statement, so each can use the token index on its column and the
    /// planner has the tokens' statistics.
    fn group_conditions(
        &mut self,
        groups: &Groups,
        column: &'static str,
        name: &'static str,
        value: &'static str,
    ) {
        let column = self.scope.column(column);
        for (id, selections) in groups {
            let tokens: Option<Vec<String>> = selections
                .iter()
                .map(|selection| facet_token(id, selection))
                .collect();
            let Some(tokens) = tokens else {
                // The index holds no text this long, so compare the stored
                // elements themselves.
                let condition = self.element_match(&column, name, value, id, selections);
                self.conditions.push(condition);
                continue;
            };
            let index = self.array(tokens);
            self.conditions.push(format!(
                "discovery_search_facet_tokens({column}, '{name}', '{value}') && ${index}::text[]"
            ));
        }
    }

    /// Whole games share their dimension values, so each distinct list is
    /// compared once and the items are found by their list's key. The walk goes
    /// from one key to the next larger one in the index, so it reads one row per
    /// list and not every item.
    fn dimension_conditions(&mut self, groups: &Groups) {
        let key = self.scope.column("dimension_list_key");
        for (id, selections) in groups {
            let matches = self.element_match(
                "list.dimension_filter_values",
                "dimensionId",
                "optionId",
                id,
                selections,
            );
            self.conditions.push(format!(
                "{key} = ANY(ARRAY(
                   WITH RECURSIVE list AS (
                     (SELECT dimension_list_key, dimension_filter_values
                      FROM discovery_search_items
                      ORDER BY dimension_list_key
                      LIMIT 1)
                     UNION ALL
                     SELECT following.dimension_list_key, following.dimension_filter_values
                     FROM list
                     CROSS JOIN LATERAL (
                       SELECT dimension_list_key, dimension_filter_values
                       FROM discovery_search_items
                       WHERE dimension_list_key > list.dimension_list_key
                       ORDER BY dimension_list_key
                       LIMIT 1
                     ) AS following
                   )
                   SELECT list.dimension_list_key
                   FROM list
                   WHERE {matches}
                 ))"
            ));
        }
    }

    fn element_match(
        &mut self,
        column: &str,
        name: &str,
        value: &str,
        id: &str,
        selections: &[String],
    ) -> String {
        let key_index = self.text(id);
        let value_index = self.array(selections.to_vec());
        format!(
            "EXISTS (
                   SELECT 1
                   FROM jsonb_array_elements({column}) AS facet(value)
                   WHERE facet.value->>'{name}' = ${key_index}
                     AND facet.value->>'{value}' = ANY(${value_index}::text[])
                 )"
        )
    }
}

/// The longest text, in characters, `discovery_search_facet_tokens` keeps. An
/// index entry has a size limit, so longer texts are left out of the index.
const FACET_TOKEN_MAX_CHARACTERS: usize = 512;

/// The text `discovery_search_facet_tokens` holds for one stored element: the
/// id's length in characters, a colon, the id, then the value. The length keeps
/// two different pairs from sharing a text. `None` when the text is longer than
/// the function keeps.
fn facet_token(id: &str, value: &str) -> Option<String> {
    let token = format!("{}:{id}{value}", id.chars().count());
    (token.chars().count() <= FACET_TOKEN_MAX_CHARACTERS).then_some(token)
}

pub(super) fn build(
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    protected: Option<&str>,
    scope: Scope,
) -> BaseFilter {
    build_at(request, terms, protected, scope, 1)
}

pub(super) fn build_at(
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    protected: Option<&str>,
    scope: Scope,
    first_parameter: usize,
) -> BaseFilter {
    build_filter(request, terms, protected, scope, first_parameter, None)
}

pub(super) fn build_without_group(
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    scope: Scope,
    kind: FacetKind,
    id: &str,
) -> BaseFilter {
    build_filter(request, terms, None, scope, 1, Some((kind, id)))
}

fn build_filter(
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    protected: Option<&str>,
    scope: Scope,
    first_parameter: usize,
    excluded: Option<(FacetKind, &str)>,
) -> BaseFilter {
    let keep = |kind, id: &str| excluded != Some((kind, id));
    let use_dimension_market_filters =
        !matches!(scope, Scope::DimensionFacets | Scope::DimensionMarketValues);
    let dimension_groups = if matches!(scope, Scope::DimensionFacets) {
        vec![]
    } else {
        let mut groups = grouped(request, FacetKind::Dimension);
        groups.retain(|(id, _)| keep(FacetKind::Dimension, id));
        groups
    };
    let has_price_bounds = use_dimension_market_filters
        && (request.price_min.is_some() || request.price_max.is_some());
    let selected_price = use_dimension_market_filters
        && !dimension_groups.is_empty()
        && (has_price_bounds
            || request.in_stock
            || matches!(
                request.paging.sort.as_deref(),
                Some("price_asc" | "price_desc")
            ));
    let mut filter = BaseFilter {
        from: match scope {
            Scope::Items => "discovery_search_items",
            _ => "discovery_search_items AS item",
        }
        .into(),
        selected_price,
        conditions: vec![],
        bindings: vec![],
        text_slots: None,
        first_parameter,
        scope,
    };
    let column = |field| scope.column(field);
    let status = filter.text(request.status.as_deref().unwrap_or("active"));
    filter
        .conditions
        .push(format!("{} = ${status}", column("status")));

    if let Some(terms) = terms {
        let english = filter.text(&terms.english);
        let simple = filter.text(&terms.simple);
        filter.text_slots = Some((english, simple));
        let query_function = query_function(terms);
        filter.conditions.push(format!(
            "({} @@ {query_function}('english', ${english}) OR {} @@ {query_function}('simple', ${simple}))",
            column("search_text"),
            column("search_text_simple"),
        ));
    }

    if !matches!(scope, Scope::CategoryCounts) {
        let names = column("category_names");
        let slugs = column("category_slugs");
        let mut category_set: Vec<_> = request
            .categories
            .iter()
            .map(|category| category.trim_matches(js_whitespace))
            .filter(|category| !category.is_empty())
            .map(str::to_owned)
            .collect();
        // JavaScript's default sort compares UTF-16 code units, not scalars.
        category_set.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        category_set.dedup();
        if !category_set.is_empty() {
            let index = filter.array(category_set);
            filter.conditions.push(format!(
                "({names} ?| ${index}::text[] OR {slugs} ?| ${index}::text[])"
            ));
        } else if let Some(category) = nonempty(request.category.as_deref()) {
            let index = filter.bind(Binding::Jsonb(json_set_value(category)));
            filter.conditions.push(format!(
                "({names} @> ${index}::jsonb OR {slugs} @> ${index}::jsonb)"
            ));
        }
    }
    if let Some(tag) = nonempty(request.tag.as_deref()) {
        let index = filter.bind(Binding::Jsonb(json_set_value(tag)));
        filter
            .conditions
            .push(format!("{} @> ${index}::jsonb", column("tags")));
    }
    for (name, value) in [
        ("blueprint_id", &request.blueprint_id),
        ("language_code", &request.language),
    ] {
        if let Some(value) = nonempty(value.as_deref()) {
            let index = filter.text(value);
            filter
                .conditions
                .push(format!("{} = ${index}", column(name)));
        }
    }
    let currency = if has_price_bounds {
        request
            .price_currency
            .as_deref()
            .map(|code| filter.text(code))
    } else {
        None
    };
    if use_dimension_market_filters {
        for (cmp, bound) in [(">=", &request.price_min), ("<=", &request.price_max)] {
            if let Some(bound) = bound {
                let index = filter.bind(Binding::Numeric(bound.clone()));
                let price = filter.market_column("lowest_price_amount");
                filter.conditions.push(match currency {
                    None => format!("{price} {cmp} ${index}::numeric"),
                    Some(currency) => format!(
                        "({} IS DISTINCT FROM ${currency} OR {price} IS NULL OR {price} {cmp} ${index}::numeric)",
                        filter.market_column("lowest_price_currency_code")
                    ),
                });
            }
        }
        if request.in_stock {
            filter
                .conditions
                .push(format!("{} > 0", filter.market_column("visible_quantity")));
        }
    }

    let mut fields = grouped(request, FacetKind::Field);
    fields.retain(|(id, _)| keep(FacetKind::Field, id));
    filter.group_conditions(&fields, "field_filter_values", "fieldId", "value");
    let mut references = grouped(request, FacetKind::Reference);
    references.retain(|(id, _)| keep(FacetKind::Reference, id));
    filter.group_conditions(
        &references,
        "reference_filter_values",
        "typeKey",
        "referenceId",
    );
    filter.dimension_conditions(&dimension_groups);

    if let Some(activity) = request
        .market_activity
        .filter(|_| use_dimension_market_filters)
    {
        apply_market_activity(&mut filter, activity, &dimension_groups);
    }
    if selected_price {
        apply_selected_market(&mut filter, &dimension_groups);
    }
    if let Some(protected) = nonempty(protected) {
        let index = filter.text(protected);
        filter.conditions.push(format!(
            "{} @@ to_tsquery('simple', ${index})",
            column("search_text_simple"),
        ));
    }
    filter
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

fn json_set_value(value: &str) -> String {
    serde_json::to_string(&[value]).expect("text is serializable")
}

pub(super) fn grouped(request: &LexicalRequest, kind: FacetKind) -> Groups {
    match kind {
        FacetKind::Field => groups(
            request
                .field_filters
                .iter()
                .map(|filter| (filter.field_id.as_str(), filter.value.as_str())),
            true,
        ),
        FacetKind::Reference => groups(
            request
                .reference_filters
                .iter()
                .map(|filter| (filter.type_key.as_str(), filter.reference_id.as_str())),
            true,
        ),
        FacetKind::Dimension => groups(
            request
                .paging
                .dimension_filters
                .iter()
                .map(|filter| (filter.dimension_id.as_str(), filter.option_id.as_str())),
            false,
        ),
    }
}

fn groups<'a>(pairs: impl Iterator<Item = (&'a str, &'a str)>, lower_case: bool) -> Groups {
    let mut result: Groups = vec![];
    for (key, value) in pairs {
        let key = key.trim_matches(js_whitespace);
        let value = value.trim_matches(js_whitespace);
        if key.is_empty() || value.is_empty() {
            continue;
        }
        let value = if lower_case {
            value.to_lowercase()
        } else {
            value.into()
        };
        if let Some((_, values)) = result.iter_mut().find(|(existing, _)| existing == key) {
            if !values.contains(&value) {
                values.push(value);
            }
        } else {
            result.push((key.into(), vec![value]));
        }
    }
    result
}

fn selected_option_match(alias: &'static str, groups: &Groups, mut index: usize) -> String {
    let mut dimensions = vec![];
    for (_, options) in groups {
        let mut selected = vec![];
        for _ in options {
            selected.push(format!("{alias}.selected_options @> ${index}::jsonb"));
            index += 1;
        }
        dimensions.push(format!("({})", selected.join(" OR ")));
    }
    if dimensions.is_empty() {
        String::new()
    } else {
        format!("AND {}", dimensions.join(" AND "))
    }
}

fn selected_option_bindings(groups: &Groups) -> impl Iterator<Item = Binding> + '_ {
    groups.iter().flat_map(|(dimension, options)| {
        options.iter().map(move |option| {
            // The incumbent's parameter snapshot keeps dimensionId before optionId.
            let dimension = serde_json::to_string(dimension).expect("text is serializable");
            let option = serde_json::to_string(option).expect("text is serializable");
            Binding::Jsonb(format!(
                r#"[{{"dimensionId":{dimension},"optionId":{option}}}]"#
            ))
        })
    })
}

const VISIBLE_QUANTITY: &str = "LEAST(
    listing.quantity_cap,
    GREATEST(
      COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
      0
    )
  )";

/// `buyerVisibleListingPredicateSql` of a `listing` and its `account`.
pub fn listing_visibility() -> String {
    format!(
        "listing.status = 'active'
         AND account.status = 'active'
         AND listing.price_currency_code IS NOT NULL
         AND listing.listing_stream_version > 0
         AND account.seller_listing_availability_status = 'available'
         AND listing.product_measure_snapshot IS NOT NULL
         AND {VISIBLE_QUANTITY} > 0"
    )
}

const OFFER_VISIBILITY: &str = "offer.status = 'submitted'
    AND offer.price_currency_code IS NOT NULL
    AND offer.offer_stream_version > 0
    AND account.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM discovery_buyer_offer_standing AS standing
      WHERE standing.account_id = offer.buyer_account_id AND standing.offers_away
    )";

fn apply_market_activity(filter: &mut BaseFilter, activity: MarketActivity, dimensions: &Groups) {
    let index = filter.next();
    let item_id = filter.scope.column("catalog_item_id");
    let listings = || {
        if filter.selected_price {
            "selected_market.active_listing_count > 0".into()
        } else {
            format!(
                "EXISTS (
                   SELECT 1
                   FROM discovery_market_listings AS listing
                   INNER JOIN discovery_market_accounts AS account
                     ON account.account_id = listing.account_id
                   WHERE listing.catalog_catalog_item_id = {item_id}
                     AND {}
                     {}
                 )",
                listing_visibility(),
                selected_option_match("listing", dimensions, index)
            )
        }
    };
    let offers = || {
        format!(
            "EXISTS (
               SELECT 1
               FROM discovery_offer_demand_matches AS offer
               INNER JOIN discovery_market_accounts AS account
                 ON account.account_id = offer.buyer_account_id
               WHERE offer.catalog_catalog_item_id = {item_id}
                 AND {OFFER_VISIBILITY}
                 {}
             )",
            selected_option_match("offer", dimensions, index)
        )
    };
    let condition = match activity {
        MarketActivity::Listings => listings(),
        MarketActivity::Offers => offers(),
        MarketActivity::Any if filter.selected_price => format!("({} OR {})", listings(), offers()),
        // One list of the items that have a listing or an offer, as the incumbent writes it: two
        // EXISTS joined by OR are tested on every item and priced high enough to be compiled.
        MarketActivity::Any => format!(
            "{item_id} IN (
               SELECT listing.catalog_catalog_item_id
               FROM discovery_market_listings AS listing
               INNER JOIN discovery_market_accounts AS account
                 ON account.account_id = listing.account_id
               WHERE {}
                 {}
               UNION ALL
               SELECT offer.catalog_catalog_item_id
               FROM discovery_offer_demand_matches AS offer
               INNER JOIN discovery_market_accounts AS account
                 ON account.account_id = offer.buyer_account_id
               WHERE {OFFER_VISIBILITY}
                 {}
             )",
            listing_visibility(),
            selected_option_match("listing", dimensions, index),
            selected_option_match("offer", dimensions, index)
        ),
    };
    filter.conditions.push(condition);
    // A selected-market listing check uses its aggregate, not a second
    // existence check or a second copy of its option bindings.
    if !matches!(activity, MarketActivity::Listings) || !filter.selected_price {
        filter.bindings.extend(selected_option_bindings(dimensions));
    }
}

fn listing_summary_sql(condition: &str, text_price: bool) -> String {
    let visible = listing_visibility();
    let price_cast = if text_price { "::text" } else { "" };
    format!(
        "WITH startable_listing AS (
           SELECT listing.catalog_catalog_item_id, listing.price_amount, listing.price_currency_code,
             {VISIBLE_QUANTITY} AS visible_quantity
           FROM discovery_market_listings AS listing
           INNER JOIN discovery_market_accounts AS account ON account.account_id = listing.account_id
           WHERE {visible}
             {condition}
         )
         SELECT catalog_catalog_item_id,
           CASE WHEN COUNT(DISTINCT price_currency_code) = 1
             THEN MIN(price_amount::numeric) ELSE NULL END{price_cast} AS lowest_price_amount,
           CASE WHEN COUNT(DISTINCT price_currency_code) = 1
             THEN MIN(price_currency_code) ELSE NULL END AS lowest_price_currency_code,
           COUNT(*)::integer AS active_listing_count,
           SUM(visible_quantity)::integer AS total_visible_quantity
         FROM startable_listing GROUP BY catalog_catalog_item_id"
    )
}

fn apply_selected_market(filter: &mut BaseFilter, dimensions: &Groups) {
    let summary = listing_summary_sql(
        &selected_option_match("listing", dimensions, filter.next()),
        false,
    );
    filter.from.push_str(&format!(
        " LEFT JOIN ({summary}) AS selected_market
         ON selected_market.catalog_catalog_item_id = {}.catalog_item_id",
        filter.scope.table(),
    ));
    filter.bindings.extend(selected_option_bindings(dimensions));
}

pub(super) fn market_summary(
    request: &LexicalRequest,
    visible_ids: Vec<String>,
    text_price: bool,
) -> Statement {
    let dimensions = grouped(request, FacetKind::Dimension);
    let selected = selected_option_match("listing", &dimensions, 2);
    let sql = listing_summary_sql(
        &format!("AND listing.catalog_catalog_item_id = ANY($1::text[]) {selected}"),
        text_price,
    );
    let mut bindings = vec![Binding::TextArray(visible_ids)];
    bindings.extend(selected_option_bindings(&dimensions));
    Statement {
        kind: Some(super::StatementKind::MarketSummary),
        sql,
        bindings,
    }
}

pub(super) fn facet_activity_source(dimensions: &Groups, first_parameter: usize) -> Statement {
    let listing_options = selected_option_match("listing", dimensions, first_parameter);
    let offer_options = selected_option_match("offer", dimensions, first_parameter);
    let listing_visibility = listing_visibility();
    let sql = format!(
        "SELECT
           'listing:' || listing.listing_id AS activity_id,
           listing.catalog_catalog_item_id,
           listing.selected_options,
           listing.price_amount::numeric AS price_amount,
           listing.price_currency_code,
           {VISIBLE_QUANTITY} AS visible_quantity
         FROM discovery_market_listings AS listing
         INNER JOIN discovery_market_accounts AS account
           ON account.account_id = listing.account_id
         WHERE {listing_visibility}
           {listing_options}
         UNION ALL
         SELECT
           'offer:' || offer.offer_id AS activity_id,
           offer.catalog_catalog_item_id,
           offer.selected_options,
           NULL::numeric AS price_amount,
           NULL::text AS price_currency_code,
           0::integer AS visible_quantity
         FROM discovery_offer_demand_matches AS offer
         INNER JOIN discovery_market_accounts AS account
           ON account.account_id = offer.buyer_account_id
         WHERE {OFFER_VISIBILITY}
           {offer_options}"
    );
    Statement {
        kind: None,
        sql,
        bindings: selected_option_bindings(dimensions).collect(),
    }
}
