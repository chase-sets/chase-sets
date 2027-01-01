use super::*;
use crate::tests::{bind_test, connect, unbind};
use chase_sets_projection_schedule::postgres::{Address, Context, Control};
use std::collections::HashSet;
use tokio::io::{AsyncRead, ReadHalf, WriteHalf};

const ATTESTED: &str = "fingerprint fixture\n";
const VERBS: [&str; 4] = [
    "fixture.run",
    "fixture.recover",
    "fixture.rebuild",
    "fixture.retry",
];
/// No address the host may use, so every read of a context fails at once.
const NOWHERE: Address<'static> = Address {
    url: "postgresql://fixture:fixture@127.0.0.1:1/fixture",
    database: "fixture",
    role: "fixture",
    schema: "fixture",
};

fn hosted(path: &Path) -> Vec<Hosted<'_>> {
    use chase_sets_discovery_category_runner::REPLAY as CATEGORY;
    use chase_sets_discovery_search_runner::REPLAY as SEARCH;
    [("category", &CATEGORY), ("search", &SEARCH)]
        .map(|(name, replay)| {
            Hosted::new(
                name,
                path,
                VERBS,
                Arc::from(ATTESTED),
                &[replay],
                ["ordering"],
            )
            .unwrap()
        })
        .into()
}

fn named(hosted: &Hosted<'_>) -> String {
    let group = &hosted.group;
    let member = &group.members[0];
    let status = serde_json::json!({
        "projectionName": group.projection, "targetContextName": group.context,
        "projectionRevision": group.revision,
        "subscriptions": [{
            "checkpointKey": member.checkpoint, "sourceContextName": member.source,
            "targetContextName": group.context, "projectionName": group.projection,
        }],
    });
    let line = serde_json::json!({
        "group": hosted.name, "resetStrategy": "truncate-owned-tables",
        "cascadeBudgets": [0], "status": status,
    });
    format!("{line}\n")
}

/// A group of this build whose handlers ask for a checkpoint that no group here keeps, or
/// for one that is not named, would only have its turns in the wrong order.
#[test]
fn every_awaited_checkpoint_is_one_that_a_group_of_this_build_keeps() {
    use crate::shared;
    use chase_sets_catalog_admin_blueprint_runner as blueprint;
    use chase_sets_catalog_admin_component_runner as component;
    let singles = shared::GROUPS
        .iter()
        .map(|group| (group.name, group.replay));
    let multiples = shared::MULTI_GROUPS.iter();
    let multiples = multiples.flat_map(|g| g.members.iter().map(|m| (g.name, m.replay)));
    let kept: Vec<_> = singles.chain(multiples).collect();
    let mut awaiting = Vec::new();
    for (name, _) in &kept {
        for awaited in awaits(name) {
            let by = kept.iter().find(|(_, other)| other.checkpoint == *awaited);
            let (by, other) = by.unwrap_or_else(|| panic!("{name} awaits {awaited}"));
            // Both handle events of one source, which one of its subscriptions reads.
            let mut own = kept.iter().filter(|(group, _)| group == name);
            let reads = own.any(|(_, replay)| replay.source == other.source);
            assert!(by != name && reads, "{name}");
        }
        if !awaits(name).is_empty() {
            awaiting.push(*name);
        }
    }
    awaiting.sort_unstable();
    awaiting.dedup();
    let expected = [
        "admin-blueprint",
        "admin-category",
        "admin-component",
        "channel-sold",
        "desired-state",
        "founders-window",
        "listing-photo",
        "listing-stock",
        "measure-publish",
        "sold-quantity",
    ];
    assert_eq!(awaiting, expected);
    for kind in blueprint::EVENT_TYPES {
        let source = blueprint::source_projection_key(kind).unwrap();
        assert!(awaits("admin-blueprint").contains(&source), "{kind}");
    }
    for kind in component::EVENT_TYPES {
        let source = component::source_projection_key(kind).unwrap();
        assert!(awaits("admin-component").contains(&source), "{kind}");
    }
}

/// What a turn beside another needs: the group's own tables, those it is given further, and
/// those of the group it waits for. Its source is only a session.
#[test]
fn a_group_holds_its_tables_and_those_of_the_group_it_waits_for() {
    use crate::shared::{GROUPS, MULTI_GROUPS, Member};
    let hosted = |name, replays: &[&'static Replay], further: Option<&'static str>| {
        let path = Path::new("fixture");
        Hosted::new(name, path, VERBS, Arc::from(ATTESTED), replays, further).unwrap()
    };
    let photo = GROUPS.iter().find(|group| group.name == "listing-photo");
    let photo = hosted("listing-photo", &[photo.unwrap().replay], None);
    let [awaited] = awaits("listing-photo") else {
        panic!("one checkpoint")
    };
    let writes = |member: &Member| member.replay.checkpoint == *awaited;
    let writer = MULTI_GROUPS.iter().find(|g| g.members.iter().any(writes));
    let writer = writer.unwrap();
    let replays: Vec<_> = writer.members.iter().map(|member| member.replay).collect();
    let writer = hosted(writer.name, &replays, Some("pricing"));
    assert_eq!(photo.share(&[]), None);
    let hosted = [photo, writer];
    let [photo, writer] = [0, 1].map(|i| hosted[i].share(&hosted).unwrap());
    assert_eq!(photo.holds, ["discovery", "marketplace"]);
    // Marketplace's events, Discovery and the lease.
    assert_eq!(photo.sessions, 3);
    assert_eq!(writer.holds, ["marketplace", "pricing"]);
    let sources: HashSet<_> = replays.iter().map(|replay| replay.source).collect();
    assert_eq!(writer.sessions, sources.len() + 3);
}
const RUN: &str = "schedule.run fingerprint fixture\n";
const START: &str = "{\"start\":{\"pollMs\":1000,\"turns\":\"one\"}}\n";

/// The line that names the contexts that refuse, as the worker reads it.
fn refusing(refused: &[(&'static str, Cause)]) -> String {
    wire::refused(refused).trim_end().into()
}

/// The worker's end of one connection.
struct Client<S> {
    read: BufReader<ReadHalf<S>>,
    write: WriteHalf<S>,
}

async fn open(path: &Path) -> Client<impl AsyncRead + AsyncWrite> {
    let (read, write) = tokio::io::split(connect(path).await);
    Client {
        read: BufReader::new(read),
        write,
    }
}

impl<S: AsyncRead + AsyncWrite> Client<S> {
    async fn send(&mut self, text: &str) {
        self.write.write_all(text.as_bytes()).await.unwrap();
    }

    async fn next(&mut self) -> Option<String> {
        timeout(Duration::from_secs(5), line(&mut self.read))
            .await
            .expect("a line in time")
    }

    async fn asked(mut self, text: &str) -> Option<String> {
        self.send(text).await;
        self.next().await
    }
}

/// Serves a schedule of two groups beside `script`, then stops the host.
async fn beside(name: &str, script: impl AsyncFnOnce(&Path, &watch::Sender<bool>)) {
    let refused = watch::Sender::default();
    beside_refusing(name, &refused, script).await;
}

/// The same, for a host that some databases refuse.
async fn beside_refusing(
    name: &str,
    refused: &watch::Sender<Refused>,
    script: impl AsyncFnOnce(&Path, &watch::Sender<bool>),
) {
    let (listener, path) = bind_test(&format!("schedule-{name}"));
    let (stop, stopping) = watch::channel(false);
    of_two(&path, refused, async |scheduler| {
        let (served, ()) = tokio::join!(
            scheduler.serve(listener, stopping, || panic!("the listener failed")),
            async {
                script(&path, &stop).await;
                stop.send_replace(true);
            }
        );
        served.unwrap();
    })
    .await;
    unbind(&path);
}

/// The scheduler of two groups.
async fn of_two(
    path: &Path,
    refused: &watch::Sender<Refused>,
    script: impl AsyncFnOnce(&Scheduler<'_>),
) {
    let hosted = hosted(path);
    let control = Control::new(NOWHERE);
    let databases = Databases {
        contexts: ["catalog", "discovery"]
            .map(|name| Context::new(name, NOWHERE).unwrap())
            .into(),
        control: &control,
        owner: "worker-1",
    };
    let told = Told::default();
    let attested = Arc::from(ATTESTED);
    let places = Places::default();
    let refused = refused.subscribe();
    let scheduler = {
        let jobs = JobSchedule::new(Vec::new());
        Scheduler::new(attested, &hosted, databases, refused, &places, &told, jobs)
    };
    script(&scheduler).await;
}

/// As a worker without Node runs it.
#[tokio::test]
async fn a_schedule_of_its_own_process_is_told_the_same_and_ends_with_it() {
    let path = Path::new("fixture");
    of_two(path, &watch::Sender::default(), async |scheduler| {
        let groups = hosted(path);
        let lines = format!("{}{START}", named(&groups[0]));
        let named = scheduler.groups(&lines).await.expect("its groups");
        assert!(matches!(&named[..], [(0, _)]));
        assert_eq!(scheduler.names(), ["category", "search"]);

        for _ in 0..2 {
            let (stop, stopping) = watch::channel(false);
            let mut told = Vec::new();
            let run = scheduler.driven("schedule.run", &lines, stopping, |line: &str| {
                told.push(line.to_owned());
                if line.contains(r#""event":"failed""#) {
                    stop.send_replace(true);
                }
            });
            let ended = timeout(Duration::from_secs(5), run).await;
            assert!(ended.is_ok(), "{told:?}");
            assert_eq!(told[..2], ["started".to_owned(), refusing(&[])]);
        }
        let wrong = lines.replace("\"category\"", "\"other\"");
        assert!(scheduler.groups(&wrong).await.is_none());
        let (_stop, stopping) = watch::channel(false);
        let mut told = Vec::new();
        let run = scheduler.driven("schedule.run", &wrong, stopping, |line: &str| {
            told.push(line.to_owned());
        });
        timeout(Duration::from_secs(5), run).await.expect("an end");
        assert_eq!(told, ["refused other"]);
    })
    .await;
}

#[tokio::test]
async fn the_schedule_answers_only_a_worker_that_expects_this_host() {
    beside("lines", async |path, _| {
        for (asked, answer) in [
            ("live\n", "live"),
            ("ready\n", "ready"),
            ("fingerprint\n", "fingerprint fixture"),
            ("schedule.run\n", "refused"),
            ("schedule.run fingerprint other\n", "refused"),
            ("schedule.hold search fingerprint other\n", "refused"),
            ("schedule.hold other fingerprint fixture\n", "refused"),
            ("schedule.stop fingerprint fixture\n", "refused"),
            ("\n", "refused"),
        ] {
            let told = open(path).await.asked(asked).await;
            assert_eq!(told.as_deref(), Some(answer), "{asked}");
        }
    })
    .await;
}

#[tokio::test]
async fn a_held_group_is_held_once_and_until_its_worker_hangs_up() {
    const HOLD: &str = "schedule.hold search fingerprint fixture\n";
    beside("hold", async |path, stop| {
        let mut first = open(path).await;
        first.send(HOLD).await;
        assert_eq!(first.next().await.as_deref(), Some("held"));
        let mut second = open(path).await;
        second.send(HOLD).await;
        // Another group is free meanwhile.
        let other = open(path).await;
        let told = other.asked("schedule.hold category fingerprint fixture\n");
        assert_eq!(told.await.as_deref(), Some("held"));
        let waits = timeout(Duration::from_millis(100), second.next()).await;
        assert!(waits.is_err(), "{waits:?}");
        drop(first);
        assert_eq!(second.next().await.as_deref(), Some("held"));

        // A host that stops keeps no hold.
        stop.send_replace(true);
        assert_eq!(second.next().await, None);
    })
    .await;
}

#[tokio::test]
async fn a_schedule_runs_once_and_until_its_worker_ends_it() {
    beside("run", async |path, _| {
        let groups = hosted(path);
        let ask = || format!("{RUN}{}{}{START}", named(&groups[0]), named(&groups[1]));
        let one = named(&groups[0]);
        for (wrong, told) in [
            (format!("{RUN}{START}{START}").replace("1000", "0"), "refused"),
            (format!("{RUN}{START}").replace("start", "begin"), "refused"),
            // The group that is not as this host runs it.
            (format!("{RUN}{one}{one}{START}"), "refused category"),
            (RUN.to_owned() + &one.replace("\"category\"", "\"other\""), "refused other"),
            (RUN.to_owned() + &one.replace("\"category\"", "\"no one\""), "refused"),
        ] {
            let answer = open(path).await.asked(&wrong).await;
            assert_eq!(answer.as_deref(), Some(told), "{wrong}");
        }

        for _ in 0..2 {
            let mut worker = open(path).await;
            worker.send(&ask()).await;
            assert_eq!(worker.next().await.as_deref(), Some("started"));
            assert_eq!(open(path).await.asked(RUN).await.as_deref(), Some("busy"));
            let refused = worker.next().await;
            assert_eq!(refused, Some(refusing(&[])));
            // Neither address is one the host may use, which costs each group its turn and nothing else.
            let mut expected: Vec<serde_json::Value> = [
                r#"{"contexts":["catalog","discovery"],"event":"unread"}"#,
                r#"{"cause":"refused","code":null,"event":"failed","group":"category","stage":"before"}"#,
                r#"{"cause":"refused","code":null,"event":"failed","group":"search","stage":"before"}"#,
            ]
            .map(|line| serde_json::from_str(line).unwrap())
            .into();
            while !expected.is_empty() {
                let told = worker.next().await.expect("an event");
                let told: serde_json::Value = serde_json::from_str(&told).unwrap();
                expected.retain(|line| *line != told);
            }
            let hold = "schedule.hold search fingerprint fixture\n";
            let told = open(path).await.asked(hold).await;
            assert_eq!(told.as_deref(), Some("busy"), "its databases are unread");
            // It may tell of an event, in a source of these groups or any other, and goes on.
            worker.send("look catalog\nlook elsewhere\nlook \n").await;
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert_eq!(open(path).await.asked(RUN).await.as_deref(), Some("busy"));
            worker.send("stop\n").await;
            while worker.next().await.is_some() {}
            // Without a schedule nobody looks, so nothing is known against it.
            let told = open(path).await.asked(hold).await;
            assert_eq!(told.as_deref(), Some("held"));
        }
    })
    .await;
}

/// The worker is told which refuse first and then whenever that changes, and defers what
/// it asks of a group that uses one.
#[tokio::test]
async fn a_database_that_refuses_is_told_and_its_groups_are_not_held() {
    let ordering = ("ordering", Cause::Refused);
    let refused = watch::Sender::new(vec![ordering]);
    beside_refusing("refused", &refused, async |path, _| {
        let groups = hosted(path);
        let hold = "schedule.hold category fingerprint fixture\n";
        let told = open(path).await.asked(hold).await;
        assert_eq!(told.as_deref(), Some("busy"));
        let mut worker = open(path).await;
        let ask = format!("{RUN}{}{START}", named(&groups[0]));
        worker.send(&ask).await;
        for line in ["started".into(), refusing(&[ordering])] {
            assert_eq!(worker.next().await, Some(line));
        }
        refused.send_replace(Vec::new());
        while worker.next().await.expect("an event") != refusing(&[]) {}
    })
    .await;
    // By then nothing refuses, and no schedule reads the databases.
    beside_refusing("answering", &refused, async |path, _| {
        let hold = "schedule.hold category fingerprint fixture\n";
        let told = open(path).await.asked(hold).await;
        assert_eq!(told.as_deref(), Some("held"));
    })
    .await;
}

#[tokio::test]
async fn a_stopping_host_ends_the_schedule() {
    beside("stop", async |path, stop| {
        let groups = hosted(path);
        let mut worker = open(path).await;
        worker
            .send(&format!("{RUN}{}{START}", named(&groups[0])))
            .await;
        assert_eq!(worker.next().await.as_deref(), Some("started"));
        stop.send_replace(true);
        while worker.next().await.is_some() {}
    })
    .await;
}

/// A pass that never reached its socket did not run; one whose answer was cut off may have.
#[tokio::test]
async fn a_request_says_whether_it_ran() {
    let (mut listener, path) = bind_test("schedule-ask");
    let answers = ["contended\n", ""];
    let serving = async {
        for answer in answers {
            let mut stream = Accept::accept(&mut listener).await.unwrap();
            let mut asked = Vec::new();
            read_frame(&mut stream, 64, true, &mut asked).await.unwrap();
            assert_eq!(asked, b"fixture.run fingerprint fixture\n");
            stream.write_all(answer.as_bytes()).await.unwrap();
        }
    };
    let asking = async {
        let first = ask(&path, "fixture.run", ATTESTED).await;
        (first, ask(&path, "fixture.run", ATTESTED).await)
    };
    let ((), (first, second)) = tokio::join!(serving, asking);
    assert_eq!(first, Ok("contended\n".into()));
    // Both read as an answer that is no pass.
    assert!(matches!(second.as_deref(), Ok("") | Err(Cause::Host)));
    drop(listener);
    unbind(&path);
    assert_eq!(
        ask(&path, "fixture.run", ATTESTED).await,
        Err(Cause::NotRun)
    );
}
