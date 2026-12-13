use super::{DEFAULT_EVENTS_TABLE, GapSafeEventStoreHead};

const MAX_PAGE_SIZE: u16 = 500;
const EVENT_COLUMNS: &str = concat!(
    "event_id, stream_id, stream_version, global_position, tenant_id, stream_context_name, ",
    "stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id, ",
    "for_account_id, trace_id, span_id, parent_span_id, trace_state",
);

#[derive(Clone, Copy, Debug)]
pub struct EventPageInput<'a> {
    pub after: i64,
    pub through: Option<i64>,
    pub tenant_id: Option<&'a str>,
    pub event_types: &'a [&'a str],
    pub stream_prefixes: &'a [&'a str],
    pub limit: u16,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EventPageRefusal {
    InvalidPosition,
    InvalidLimit,
    EmptyTenant,
    HorizonUnavailable { requested: i64, available: i64 },
}

#[derive(Debug, Eq, PartialEq)]
pub enum EventPageParam<'a> {
    Position(i64),
    Text(&'a str),
    TextArray(Vec<&'a str>),
    LikePrefix(String),
    Limit(i64),
}

#[derive(Debug, Eq, PartialEq)]
pub struct EventPageStatement<'a> {
    sql: String,
    params: Vec<EventPageParam<'a>>,
}

impl<'a> EventPageStatement<'a> {
    pub fn sql(&self) -> &str {
        &self.sql
    }

    pub fn params(&self) -> &[EventPageParam<'a>] {
        &self.params
    }
}

#[derive(Clone, Copy, Debug)]
pub struct EventPage<'a>(EventPageInput<'a>);

impl<'a> EventPage<'a> {
    pub fn new(input: EventPageInput<'a>) -> Result<Self, EventPageRefusal> {
        if input.after < 0 || input.through.is_some_and(|through| through < 0) {
            return Err(EventPageRefusal::InvalidPosition);
        }
        if !(1..=MAX_PAGE_SIZE).contains(&input.limit) {
            return Err(EventPageRefusal::InvalidLimit);
        }
        if input.tenant_id == Some("") {
            return Err(EventPageRefusal::EmptyTenant);
        }
        Ok(Self(input))
    }

    /// Bind only to the fenced head observed on this page's source store.
    /// A caller-supplied cap above that head refuses instead of being clamped.
    pub fn at(
        self,
        head: GapSafeEventStoreHead,
    ) -> Result<EventPageStatement<'a>, EventPageRefusal> {
        use EventPageParam::{LikePrefix, Limit, Position, Text, TextArray};

        let input = self.0;
        let available = head.global_position();
        let mut params = vec![Position(input.after), Position(available)];
        let mut predicates = vec![
            "events.global_position > $1::bigint".into(),
            "events.global_position <= $2::bigint".into(),
        ];
        if let Some(requested) = input.through {
            if requested > available {
                return Err(EventPageRefusal::HorizonUnavailable {
                    requested,
                    available,
                });
            }
            params.push(Position(requested));
            predicates.push(format!(
                "events.global_position <= ${}::bigint",
                params.len()
            ));
        }
        if let Some(tenant) = input.tenant_id {
            params.push(Text(tenant));
            predicates.push(format!("events.tenant_id = ${}", params.len()));
        }
        if !input.event_types.is_empty() {
            params.push(TextArray(unique(input.event_types)));
            predicates.push(format!(
                "events.event_type = ANY(${}::text[])",
                params.len()
            ));
        }
        let mut stream_predicates = Vec::new();
        for prefix in unique(input.stream_prefixes) {
            let context = prefix.split_once('.').map(|(context, _)| context);
            let context_param = context.filter(|name| !name.is_empty()).map(|context| {
                params.push(Text(context));
                params.len()
            });
            params.push(LikePrefix(escape_like(prefix)));
            let like = format!("stream_id LIKE ${} || '%' ESCAPE '\\'", params.len());
            stream_predicates.push(match context_param {
                Some(index) => format!("(stream_context_name = ${index} AND {like})"),
                None => format!("({like})"),
            });
        }
        if !stream_predicates.is_empty() {
            predicates.push(format!("({})", stream_predicates.join(" OR ")));
        }
        params.push(Limit(i64::from(input.limit)));
        let sql = format!(
            "SELECT {EVENT_COLUMNS} FROM {DEFAULT_EVENTS_TABLE} AS events WHERE {} ORDER BY events.global_position ASC LIMIT ${}",
            predicates.join(" AND "),
            params.len()
        );
        Ok(EventPageStatement { sql, params })
    }
}

fn unique<'a>(values: &[&'a str]) -> Vec<&'a str> {
    let mut seen = std::collections::HashSet::with_capacity(values.len());
    values
        .iter()
        .copied()
        .filter(|value| seen.insert(*value))
        .collect()
}

fn escape_like(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}
