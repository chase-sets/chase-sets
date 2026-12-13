use std::{collections::BTreeMap, io};

use chase_sets_platform_runtime::{
    RunnerDeclaration, RunnerOutcome, RunnerSlot, ScheduledRunner, WorkerSchedule,
    WorkerScheduleHost,
};
use serde_json::{Value, json};

#[derive(Default)]
struct Host {
    parked: Vec<usize>,
    positive: Vec<usize>,
    running: BTreeMap<usize, ScheduledRunner>,
    starts: Vec<usize>,
}

impl WorkerScheduleHost for Host {
    fn blocks_new_acquisition(&mut self, index: usize, _: u64) -> bool {
        self.parked.contains(&index)
    }

    fn has_positive_priority(&mut self, index: usize) -> bool {
        self.positive.contains(&index)
    }

    fn start(&mut self, runner: ScheduledRunner) {
        let index = runner.index();
        assert!(self.running.insert(index, runner).is_none());
        self.starts.push(index);
    }
}

fn list(value: &Value) -> Result<&[Value], &'static str> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or("missing fixture list")
}

fn index(value: &Value) -> Result<usize, &'static str> {
    value
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or("invalid fixture index")
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let input: Value = serde_json::from_reader(io::stdin().lock())?;
    let mut host = Host::default();
    let runners = list(&input["runners"])?
        .iter()
        .map(|runner| {
            Ok::<_, &str>(RunnerDeclaration {
                name: runner["name"]
                    .as_str()
                    .ok_or("missing fixture runner name")?,
                reserved_capacity: runner["reserved"]
                    .as_bool()
                    .ok_or("missing fixture runner class")?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut schedule = WorkerSchedule::new(
        &runners,
        index(&input["capacity"])?,
        index(&input["reservation"])?,
        input["poll"]
            .as_u64()
            .ok_or("missing fixture poll interval")?,
        input["base"].as_u64(),
        input["max"].as_u64(),
    );
    let mut observations = Vec::new();
    for step in list(&input["steps"])? {
        let now = step["now"].as_u64().ok_or("missing fixture time")?;
        host.parked = list(&step["parked"])?
            .iter()
            .map(index)
            .collect::<Result<_, _>>()?;
        host.positive = list(&step["positive"])?
            .iter()
            .map(index)
            .collect::<Result<_, _>>()?;
        for done in list(&step["finish"])? {
            let index = index(&done["index"])?;
            let ticket = host
                .running
                .remove(&index)
                .ok_or("fixture tried to complete an inactive runner")?;
            let outcome = match done["outcome"].as_str() {
                Some("completed") => RunnerOutcome::Completed,
                Some("lease-miss") => RunnerOutcome::LeaseMiss,
                Some("failed") => RunnerOutcome::Failed,
                _ => return Err("invalid fixture outcome".into()),
            };
            schedule
                .complete(ticket, outcome, now)
                .map_err(|_| "fixture ticket in wrong group")?;
        }
        schedule.schedule(now, &mut host);
        observations.push(json!({
            "starts": std::mem::take(&mut host.starts),
            "active": host.running.len(),
            "reserved": host.running.values().filter(|ticket| ticket.slot() == RunnerSlot::Reserved).count(),
        }));
    }
    println!("{}", serde_json::to_string(&observations)?);
    Ok(())
}
