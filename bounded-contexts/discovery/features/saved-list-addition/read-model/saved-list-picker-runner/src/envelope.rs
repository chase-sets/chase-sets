use chase_sets_discovery_saved_list_picker_projection::{Event, Refusal, Statement, Timing, plan};
pub(crate) use chase_sets_projection_runner::Fact;

/// The stored fact as the incumbent handler receives it. A stream version
/// outside int4 is refused, as PostgreSQL refuses the incumbent's bind.
pub(crate) fn event(row: &Fact) -> Result<Event, Refusal> {
    Ok(Event {
        event_type: row.kind.clone(),
        stream_id: row.stream.clone(),
        stream_version: i32::try_from(row.version)
            .map_err(|_| Refusal::InvalidField("streamVersion"))?,
        data: row.payload.clone(),
        timing: Timing {
            recorded_at: row.recorded_at.clone(),
        },
    })
}

/// The one statement this fact applies, if any.
pub(crate) fn statement(event: &Event) -> Result<Option<Statement<'_>>, Refusal> {
    plan(event)
}
