//! The jobs that are claimed whole. The records one is about are read and judged
//! once, before any of them changes, and kept in parts among the workflow's units.
//! Each transaction then serves one part, so a job goes on from the part it had come
//! to. No lane can claim a part: its state is that of a unit that has ended.
use super::{Handler, command, get, records};
use crate::{
    Candidate, Refusal, Unread, come,
    edit::{EDIT_NONE, Operation, Row, edited},
    extension::{Blueprint, Extension, MISSING_SIZE},
    item::{STREAM, State},
    lifecycle::{self, Action, CHOOSE_ONE, Subject},
    progress,
    selection::{ITEMS, List, Selection, total},
    unique, whole_result,
};
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Error,
        append::Context,
        lane::{Ended, Halt, Held},
    },
};
use serde_json::{Value, json};
use std::collections::HashMap;
use tokio_postgres::types::ToSql;

pub(super) const EDIT: &str = "catalog.authoring.items.edit";
/// How many records a part has, but for the first, which has one: the incumbent
/// says how far a job has come after its first record and every ten from there.
pub(super) const PART: usize = 10;

async fn extension(
    handler: &Handler<'_>,
    from: &str,
    to: &str,
) -> Result<Option<Extension>, Error> {
    let read =
        |events: &[Fact]| Blueprint::read(events.iter().map(|e| (e.kind.as_str(), &e.payload)));
    let current = read(
        &handler
            .target_stream(&format!("catalog.blueprint-{from}"))
            .await?,
    );
    let next = read(
        &handler
            .target_stream(&format!("catalog.blueprint-{to}"))
            .await?,
    );
    let Some(proof) = current
        .zip(next)
        .and_then(|(a, b)| a.extension(&b, from, to))
    else {
        return Ok(None);
    };
    let statement = handler.prepare(MISSING_SIZE).await?;
    let missing = handler.query(&statement, &[&from, &to]).await?;
    Ok(Some(proof.with_sizes(missing.is_empty())))
}

const BEGUN: &str =
    "SELECT EXISTS (SELECT FROM catalog_authoring_bulk_work_units WHERE job_id = $1)";
const BEGIN: &str = "INSERT INTO catalog_authoring_bulk_work_units
       (job_id, unit_id, unit_kind, state, payload, created_at, updated_at)
     SELECT $1::text, part.unit_id, 'part', 'completed', part.payload, now(), now()
     FROM unnest($2::text[], $3::jsonb[]) AS part (unit_id, payload)";
const NEXT: &str = "SELECT unit_id, payload
     FROM catalog_authoring_bulk_work_units
     WHERE job_id = $1 AND result IS NULL
     ORDER BY unit_id
     LIMIT 1";
const SERVED: &str = "UPDATE catalog_authoring_bulk_work_units
     SET result = $3, updated_at = now(), completed_at = now()
     WHERE job_id = $1 AND unit_id = $2";
const TAKE: &str = "WITH taken AS (
       DELETE FROM catalog_authoring_bulk_work_units WHERE job_id = $1 RETURNING unit_id, result
     )
     SELECT result FROM taken ORDER BY unit_id";
/// `listCatalogItemsForBulkEdit`.
const EDITED: &str = "SELECT catalog_item_id, title, blueprint_id, status, category_ids, tags
     FROM catalog_items
     WHERE catalog_item_id = ANY($1::text[])";

/// What a job does with each of its records.
enum Task {
    Change(&'static Subject, &'static Action),
    Edit(Operation),
}

/// A job as its payload asks for it.
pub(super) struct Whole<'a> {
    task: Task,
    selection: Selection<'a>,
}

/// Whether the job's records were read before. If not, it says that it is running.
pub(super) async fn begun(held: &mut Held<'_, '_>) -> Result<bool, Halt> {
    let statement = held.prepare(BEGUN).await?;
    let rows = held.query(&statement, &[&held.job().id]).await?;
    let begun: bool = get(rows.first().ok_or(Error::State)?, 0)?;
    if !begun {
        let total = total(&held.job().payload);
        held.save(&progress("running", 0, total), None).await?;
    }
    Ok(begun)
}

impl<'a> Whole<'a> {
    pub(super) fn read(payload: &'a Value) -> Result<Self, Halt> {
        let text = |member: &str| payload.get(member).and_then(Value::as_str);
        let kind = text("kind").ok_or(Unread)?;
        let none = "Catalog authoring bulk job requires a selection.";
        let selection = Selection::read(payload.get("selection"))?.ok_or(Refusal::from(none))?;
        let task = if kind == EDIT {
            Task::Edit(Operation::read(payload.get("operation"))?)
        } else {
            let subject = Subject::of(kind).ok_or(Unread)?;
            Task::Change(
                subject,
                lifecycle::action(subject, text("action").unwrap_or(""))?,
            )
        };
        Ok(Self { task, selection })
    }

    /// Finds the job's records and keeps what each of them is before the first
    /// changes.
    pub(super) async fn begin(&self, held: &mut Held<'_, '_>) -> Result<(), Halt> {
        let ids = self.ids(held).await?;
        let candidates = self.candidates(held, &ids).await?;
        let (of, mut from) = (candidates.len(), 0);
        let mut rest = candidates.into_iter().map(|candidate| candidate.0);
        let (mut units, mut parts) = (Vec::new(), Vec::new());
        while from < of {
            let size = if from == 0 { 1 } else { PART };
            let part: Vec<_> = rest.by_ref().take(size).collect();
            units.push(format!("{from:010}"));
            parts.push(json!({ "from": from, "of": of, "candidates": part }));
            from += part.len();
        }
        let statement = held.prepare(BEGIN).await?;
        let job = &held.job().id;
        held.execute(&statement, &[job, &units, &parts]).await?;
        Ok(())
    }

    async fn ids(&self, handler: &Handler<'_>) -> Result<Vec<String>, Halt> {
        let (list, none): (&List, _) = match &self.task {
            Task::Change(subject, _) => (&subject.list, CHOOSE_ONE),
            Task::Edit(_) => (&ITEMS, EDIT_NONE),
        };
        let ids = match &self.selection {
            Selection::Ids(ids) => unique(ids.iter().copied()),
            Selection::Filter(query) => {
                let binds = list.values(*query)?;
                let binds: Vec<_> = binds
                    .iter()
                    .map(|bind| bind as &(dyn ToSql + Sync))
                    .collect();
                let statement = handler.prepare(list.find).await?;
                let rows = handler.query(&statement, &binds).await?;
                let ids: Result<Vec<&str>, _> = rows.iter().map(|row| get(row, 0)).collect();
                unique(ids?)
            }
        };
        if ids.is_empty() {
            return Err(Refusal::from(none).into());
        }
        Ok(ids)
    }

    async fn candidates(
        &self,
        handler: &Handler<'_>,
        ids: &[String],
    ) -> Result<Vec<Candidate>, Halt> {
        let operation = match &self.task {
            Task::Edit(operation) => operation,
            Task::Change(subject, action) => {
                let rows = records(handler, &subject.list, ids).await?;
                let row = |id| {
                    rows.get(id)
                        .map(|(label, status)| (label.as_str(), status.as_str()))
                };
                return Ok(ids.iter().map(|id| action.candidate(id, row(id))).collect());
            }
        };
        let statement = handler.prepare(EDITED).await?;
        let rows = handler.query(&statement, &[&ids]).await?;
        let read = |row| {
            let item = Row {
                title: get(row, 1)?,
                blueprint: get(row, 2)?,
                status: get(row, 3)?,
                categories: get(row, 4)?,
                tags: get(row, 5)?,
            };
            Ok((get(row, 0)?, item))
        };
        let rows: Result<HashMap<String, Row>, Error> = rows.iter().map(read).collect();
        let rows = rows?;
        let mut proofs = HashMap::new();
        for row in rows.values() {
            if let Some((from, to)) = operation.change_of(&row.status, row.blueprint.as_deref())
                && !proofs.contains_key(from)
            {
                proofs.insert(from, extension(handler, from, to).await?);
            }
        }
        let candidates = ids.iter().map(|id| {
            let row = rows.get(id);
            let proof = row
                .and_then(|row| proofs.get(row.blueprint.as_deref()?))
                .and_then(Option::as_ref);
            operation.candidate(id, row, proof)
        });
        Ok(candidates.collect::<Result<_, _>>()?)
    }

    /// Serves the next part. The last one ends the job, whose parts go with it.
    pub(super) async fn serve(
        &self,
        held: &mut Held<'_, '_>,
        context: &Context,
    ) -> Result<Option<Ended>, Halt> {
        let job = held.job().id.clone();
        let statement = held.prepare(NEXT).await?;
        let rows = held.query(&statement, &[&job]).await?;
        let row = rows.first().ok_or(Error::State)?;
        let (unit, part): (&str, Value) = (get(row, 0)?, get(row, 1)?);
        let count = |member: &str| usize::try_from(part.get(member)?.as_u64()?).ok();
        let (from, of) = count("from").zip(count("of")).ok_or(Error::State)?;
        let mut candidates = listed(part.get("candidates"))?;
        for candidate in candidates.iter_mut().filter(|candidate| candidate.ready()) {
            self.change(held, context, candidate).await?;
        }
        let (size, last) = (candidates.len(), candidates.last().ok_or(Error::State)?);
        let running = come(from + size, of, last);
        let served: Value = candidates
            .into_iter()
            .map(|candidate| candidate.0)
            .collect();
        let statement = held.prepare(SERVED).await?;
        held.execute(&statement, &[&job, &unit, &served]).await?;
        if from == 0 || size == PART {
            held.save(&running, None).await?;
        }
        if from + size < of {
            return Ok(None);
        }
        let statement = held.prepare(TAKE).await?;
        let mut candidates = Vec::with_capacity(of);
        for row in &held.query(&statement, &[&job]).await? {
            candidates.extend(listed(get::<Option<Value>>(row, 0)?.as_ref())?);
        }
        let result = match &self.task {
            Task::Change(_, action) => whole_result(action.name, "ids", candidates),
            Task::Edit(operation) => whole_result(operation.action(), "item_ids", candidates),
        };
        let total = total(&held.job().payload);
        let done = progress("completed", total, total);
        let ended = held.complete(&done, &result).await?;
        Ok(Some(ended))
    }

    /// Runs the command of one record that is ready for it.
    async fn change(
        &self,
        handler: &mut Handler<'_>,
        context: &Context,
        candidate: &mut Candidate,
    ) -> Result<(), Error> {
        match &self.task {
            Task::Change(subject, action) => {
                let stream = format!("{}{}", subject.stream, candidate.id());
                let decide = |history: &[Fact]| {
                    let refusal = subject.decide(action, history)?;
                    Ok(refusal.map_or(Ok((action.event, json!({}))), Err))
                };
                match command(handler, context, &stream, "Bulk action failed.", decide).await? {
                    Some(Refusal(words)) => candidate.fail(&words),
                    None => action.done(candidate),
                }
            }
            Task::Edit(operation) => {
                let stream = format!("{STREAM}{}", candidate.id());
                // Re-read the rules. The command also checks the item's stream still names this source.
                let proof = match operation.change_of(
                    candidate.text("status"),
                    candidate.0["blueprint_id"].as_str(),
                ) {
                    Some((from, to)) => extension(handler, from, to).await?,
                    None => None,
                };
                let mut left = None;
                let decide = |history: &[Fact]| {
                    let state = State::read(history)?;
                    let decided = operation.decide(&state, proof.as_ref())?;
                    if let Ok((kind, payload)) = &decided {
                        left = Some(state.after(kind, payload)?);
                    }
                    Ok(decided)
                };
                match command(handler, context, &stream, "Bulk edit failed.", decide).await? {
                    Some(Refusal(words)) => candidate.fail(&words),
                    None => edited(candidate, &left.ok_or(Error::State)?),
                }
            }
        }
        Ok(())
    }
}

/// The candidates a part was stored with.
fn listed(part: Option<&Value>) -> Result<Vec<Candidate>, Error> {
    let listed = part.and_then(Value::as_array).ok_or(Error::State)?.iter();
    let listed = listed.map(|candidate| candidate.as_object().cloned().map(Candidate));
    listed.collect::<Option<_>>().ok_or(Error::State)
}
