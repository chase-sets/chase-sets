use std::io::{self, Read};

use chase_sets_discovery_saved_list_picker::{
    RecentListRow, RecentListsQuery, decode_recent_lists,
};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct WireRow {
    list_id: String,
    title: String,
    line_count: i32,
    tracked_unit_count: i32,
    list_version: i32,
    changed_at_pg_micros: String,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    io::stdin().take(1 << 20).read_to_string(&mut input)?;
    let output = match std::env::args().nth(1).as_deref() {
        Some("--query") => {
            let account: String = serde_json::from_str(&input)?;
            let query = RecentListsQuery::for_actor_account(&account);
            let (owner, limit) = query.parameters();
            if owner != account {
                return Err(io::Error::other("Expected the actor account bind").into());
            }
            json!({"sql": query.statement(), "params": ["actor-account", limit]})
        }
        Some("--decode") => {
            let rows: Vec<WireRow> = serde_json::from_str(&input)?;
            let rows = rows
                .into_iter()
                .map(|row| {
                    Ok(RecentListRow {
                        list_id: row.list_id,
                        title: row.title,
                        line_count: row.line_count,
                        tracked_unit_count: row.tracked_unit_count,
                        list_version: row.list_version,
                        changed_at_pg_micros: row.changed_at_pg_micros.parse()?,
                    })
                })
                .collect::<Result<_, std::num::ParseIntError>>()?;
            serde_json::to_value(decode_recent_lists(rows)?)?
        }
        _ => return Err(io::Error::other("Expected --query or --decode").into()),
    };
    serde_json::to_writer(io::stdout().lock(), &output)?;
    Ok(())
}
