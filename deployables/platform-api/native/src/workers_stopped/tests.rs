//! With a stand-in for Kubernetes on this machine, and real commands.
#![cfg(unix)]

use super::{cluster::WITHIN, *};
use reqwest::Url;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

const WORKER: &str = "chase-platform-worker";
const ME: &str = "helm-hook:me";
const OWNER_AT: &str = "chase-sets.com/quiesce-owner";
const BEFORE_AT: &str = "chase-sets.com/replicas-before-quiesce";
const PAUSED_AT: &str = "autoscaling.keda.sh/paused-replicas";

#[derive(Default)]
struct State {
    deployments: BTreeMap<String, Value>,
    scaled: BTreeMap<String, Value>,
    /// Pods that stay although nothing should run, and None where they may not be listed.
    lingering: Option<usize>,
    /// Pods that are listed beside those, as Kubernetes says them.
    listed: Vec<Value>,
    /// A worker that does not go.
    is_stuck: bool,
    /// So many changes are answered with 503 from now on, and not made.
    failing: usize,
    /// So many questions that change nothing are answered with 503 from now on.
    busy: usize,
    /// So many questions that change nothing get no answer from now on.
    silent: usize,
    /// Whether those wait for one until they give up. Otherwise the connection is closed.
    hangs: bool,
    /// Every question is refused with this status.
    refuses: Option<u16>,
    asked: Vec<String>,
}

/// As an API server applies a JSON patch: whole or not at all.
fn patched(value: &Value, patch: &Value) -> Option<Value> {
    let mut value = value.clone();
    for change in patch.as_array()? {
        let path = change["path"].as_str()?;
        match change["op"].as_str()? {
            "test" if value.pointer(path) == Some(&change["value"]) => {}
            "replace" => *value.pointer_mut(path)? = change["value"].clone(),
            "remove" => {
                let (parent, key) = path.rsplit_once('/')?;
                let parent = value.pointer_mut(parent)?.as_object_mut()?;
                parent.remove(&key.replace("~1", "/"))?;
            }
            _ => return None,
        }
    }
    Some(value)
}

fn merge(value: &mut Value, patch: &Value) {
    let Some(patch) = patch.as_object() else {
        *value = patch.clone();
        return;
    };
    if !value.is_object() {
        *value = json!({});
    }
    for (name, change) in patch {
        if change.is_null() {
            value.as_object_mut().unwrap().remove(name);
        } else {
            merge(&mut value[name], change);
        }
    }
}

impl State {
    fn answer(&mut self, method: &str, path: &str, kind: &str, body: &str) -> (u16, Value) {
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let parts: Vec<_> = path.trim_start_matches('/').split('/').collect();
        self.asked.push(format!(
            "{method} {}",
            parts[if parts[0] == "api" { 4 } else { 5 }..].join("/")
        ));
        let secret = json!({"message": "secret words"});
        if let Some(status) = self.refuses {
            return (status, secret);
        }
        if method == "GET" && self.busy > 0 {
            self.busy -= 1;
            return (503, secret);
        }
        if method == "PATCH" && self.failing > 0 {
            self.failing -= 1;
            return (503, secret);
        }
        if parts[..] == ["api", "v1", "namespaces", "here", "pods"] {
            assert_eq!(query, "labelSelector=app%3Dplatform-worker");
            let running = self.deployments[WORKER]["status"]["replicas"].as_u64();
            let pods = running.unwrap() as usize;
            return match self.lingering {
                Some(more) => {
                    let mut items = vec![json!({}); pods + more];
                    items.extend(self.listed.iter().cloned());
                    (200, json!({"items": items}))
                }
                None => (403, secret),
            };
        }
        let is_scaled = parts[..5] == ["apis", "keda.sh", "v1alpha1", "namespaces", "here"];
        let things = if is_scaled {
            &mut self.scaled
        } else {
            assert_eq!(parts[..5], ["apis", "apps", "v1", "namespaces", "here"]);
            &mut self.deployments
        };
        let Some(thing) = things.get_mut(parts[6]) else {
            return (404, secret);
        };
        if method == "PATCH" {
            let patch: Value = serde_json::from_str(body).unwrap();
            let spec = thing["spec"].clone();
            match kind {
                "application/merge-patch+json" => merge(thing, &patch),
                "application/json-patch+json" => match patched(thing, &patch) {
                    Some(after) => *thing = after,
                    None => return (422, secret),
                },
                _ => return (415, secret),
            }
            if thing["spec"] != spec {
                let generation = thing["metadata"]["generation"].as_u64();
                thing["metadata"]["generation"] = json!(generation.unwrap_or(0) + 1);
            }
        } else {
            // The role of the Job may not read what KEDA has.
            assert!(!is_scaled);
        }
        if !is_scaled && !self.is_stuck {
            let count = thing["spec"]["replicas"].clone();
            thing["status"] =
                json!({"replicas": count, "availableReplicas": count, "readyReplicas": count});
        }
        (200, thing.clone())
    }
}

#[derive(Clone)]
struct Kubernetes(Arc<Mutex<State>>);

impl Kubernetes {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap()
    }

    fn with(count: u64, is_scaled: bool) -> Self {
        let mut state = State {
            lingering: Some(0),
            ..State::default()
        };
        let worker = json!({
            "metadata": {"generation": 4},
            "spec": {"replicas": count, "selector": {"matchLabels": {"app": "platform-worker"}}},
            "status": {"replicas": count, "availableReplicas": count, "readyReplicas": count},
        });
        state.deployments.insert(WORKER.into(), worker);
        if is_scaled {
            let scaled = json!({"metadata": {"annotations": {"other": "stays"}}});
            state.scaled.insert(WORKER.into(), scaled);
        }
        Self(Arc::new(Mutex::new(state)))
    }

    /// As somebody sets it by hand.
    fn set(&self, count: u64) {
        let patch = json!({"spec": {"replicas": count}}).to_string();
        let path = format!("/apis/apps/v1/namespaces/here/deployments/{WORKER}/scale");
        let kind = "application/merge-patch+json";
        let (status, _) = self.state().answer("PATCH", &path, kind, &patch);
        assert_eq!(status, 200);
    }

    fn count(&self) -> u64 {
        let state = self.state();
        state.deployments[WORKER]["spec"]["replicas"]
            .as_u64()
            .unwrap()
    }

    fn notes(&self) -> Value {
        self.state().deployments[WORKER]["metadata"]["annotations"].clone()
    }

    fn pause(&self) -> Value {
        self.state().scaled[WORKER]["metadata"]["annotations"].clone()
    }

    async fn serve(&self, mut stream: TcpStream) {
        let mut read = Vec::new();
        let (head, body_at, length) = loop {
            let mut some = [0; 4096];
            let count = stream.read(&mut some).await.unwrap_or(0);
            if count == 0 {
                return;
            }
            read.extend_from_slice(&some[..count]);
            let text = String::from_utf8_lossy(&read).into_owned();
            if let Some((head, _)) = text.split_once("\r\n\r\n") {
                let length = header(head, "content-length").parse().unwrap_or(0);
                break (head.to_owned(), head.len() + 4, length);
            }
        };
        while read.len() < body_at + length {
            let mut some = [0; 4096];
            let count = stream.read(&mut some).await.unwrap();
            read.extend_from_slice(&some[..count]);
        }
        assert_eq!(header(&head, "authorization"), "Bearer hidden");
        let body = String::from_utf8_lossy(&read[body_at..]).into_owned();
        let mut words = head.split(' ');
        let (method, path) = (words.next().unwrap(), words.next().unwrap());
        let kind = header(&head, "content-type");
        let (is_silent, hangs) = {
            let mut state = self.state();
            let is_silent = method == "GET" && state.silent > 0;
            if is_silent {
                state.silent -= 1;
                state.asked.push("GET without an answer".into());
            }
            (is_silent, state.hangs)
        };
        if is_silent {
            if hangs {
                let _ = stream.read(&mut [0]).await;
            }
            return;
        }
        let (status, answer) = self.state().answer(method, path, &kind, &body);
        let answer = answer.to_string();
        let answer = format!(
            "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
            answer.len()
        );
        let _ = stream.write_all(answer.as_bytes()).await;
    }

    async fn cluster(&self) -> Cluster {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let this = this.clone();
                tokio::spawn(async move { this.serve(stream).await });
            }
        });
        let base = Url::parse(&base).unwrap();
        let within = if self.state().hangs {
            Duration::from_millis(250)
        } else {
            WITHIN
        };
        Cluster::at(base, "here".into(), "hidden".into(), Vec::new(), within).unwrap()
    }
}

fn header(head: &str, name: &str) -> String {
    let lines = head.lines().filter_map(|line| line.split_once(": "));
    let found = lines
        .filter(|(known, _)| known.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.to_owned())
        .next();
    found.unwrap_or_default()
}

fn options(script: &str) -> Options {
    Options {
        owner: ME.into(),
        deployments: vec![WORKER.into()],
        command: ["sh", "-c", script].map(str::to_owned).to_vec(),
        patience: Duration::from_millis(300),
        longest: Some(Duration::from_secs(20)),
        pause: Duration::from_millis(10),
        after_failure: true,
        after_success: false,
        may_lack: true,
    }
}

/// The exit code and what was said.
async fn ran(
    kubernetes: &Kubernetes,
    options: &Options,
    stop: Option<watch::Receiver<bool>>,
) -> (u8, String) {
    let cluster = kubernetes.cluster().await;
    let lines = Mutex::new(Vec::new());
    let (_tell, told) = watch::channel(false);
    let stop = Stop(stop.unwrap_or(told));
    let say = |line: &str| lines.lock().unwrap().push(line.to_owned());
    let code = held(options, &cluster, &stop, &say).await;
    let said = lines.into_inner().unwrap().join("\n");
    assert!(
        !said.contains("hidden") && !said.contains("secret words"),
        "{said}"
    );
    (code, said)
}

/// A file of this test's own.
fn file(name: &str) -> PathBuf {
    let file = std::env::temp_dir().join(format!("workers-stopped-{}-{name}", std::process::id()));
    let _ = fs_remove(&file);
    file
}

fn fs_remove(file: &Path) -> std::io::Result<()> {
    std::fs::remove_file(file)
}

async fn until(what: impl Fn() -> bool) {
    let waited = timeout(Duration::from_secs(10), async {
        while !what() {
            sleep(Duration::from_millis(5)).await;
        }
    });
    waited.await.expect("it never came");
}

const UNPAUSED: &str = r#"{"other":"stays"}"#;

#[tokio::test]
async fn the_command_runs_while_no_worker_does_and_keda_goes_on_afterwards() {
    let kubernetes = Kubernetes::with(2, true);
    let told = file("told");
    let script = format!("printf %s \"$CHASE_SETS_QUIESCED_DEPLOYMENTS\" > {told:?}");
    let (code, said) = ran(&kubernetes, &options(&script), None).await;
    assert_eq!(code, 0, "{said}");
    assert_eq!(std::fs::read_to_string(&told).unwrap(), WORKER);
    fs_remove(&told).unwrap();
    assert_eq!(kubernetes.pause().to_string(), UNPAUSED);
    // KEDA decides the count, so this neither sets it back nor leaves a note.
    assert_eq!((kubernetes.count(), kubernetes.notes()), (0, Value::Null));
    let worker = format!("deployments/{WORKER}");
    assert_eq!(
        kubernetes.state().asked,
        [
            format!("GET {worker}"),
            format!("PATCH scaledobjects/{WORKER}"),
            format!("PATCH {worker}/scale"),
            format!("GET {worker}"),
            format!("GET {worker}"),
            "GET pods".into(),
            format!("PATCH scaledobjects/{WORKER}"),
        ]
    );
}

#[tokio::test]
async fn a_command_that_fails_lets_the_worker_come_back() {
    let kubernetes = Kubernetes::with(2, true);
    let (code, said) = ran(&kubernetes, &options("exit 17"), None).await;
    assert_eq!(
        (code, kubernetes.pause().to_string()),
        (17, UNPAUSED.into()),
        "{said}"
    );

    let kubernetes = Kubernetes::with(3, false);
    let (code, said) = ran(&kubernetes, &options("exit 17"), None).await;
    assert_eq!((code, kubernetes.count()), (17, 3), "{said}");
    assert_eq!(kubernetes.notes(), json!({}));

    // A command that is not there, and one that a signal ends.
    let mut missing = options("");
    missing.command = vec!["/nowhere/at-all".into()];
    for (options, code) in [(missing, 1), (options("kill -9 $$"), 1)] {
        let kubernetes = Kubernetes::with(3, false);
        let (ended, said) = ran(&kubernetes, &options, None).await;
        assert_eq!((ended, kubernetes.count()), (code, 3), "{said}");
    }
}

#[tokio::test]
async fn the_rollout_sets_the_count_after_a_command_that_is_done() {
    let kubernetes = Kubernetes::with(3, false);
    let (code, _) = ran(&kubernetes, &options("true"), None).await;
    assert_eq!((code, kubernetes.count()), (0, 0));
    assert_eq!(kubernetes.notes(), json!({}));

    let mut options = options("true");
    options.after_success = true;
    let kubernetes = Kubernetes::with(3, false);
    let (code, _) = ran(&kubernetes, &options, None).await;
    assert_eq!((code, kubernetes.count()), (0, 3));
}

/// Starts something that writes to a file for as long as it lives, and waits for it.
fn heartbeat(file: &Path) -> String {
    format!("(while true; do echo x >> {file:?}; sleep 0.02; done) & wait")
}

async fn is_silent(file: &Path) -> bool {
    let length = || std::fs::metadata(file).unwrap().len();
    sleep(Duration::from_millis(60)).await;
    let before = length();
    sleep(Duration::from_millis(200)).await;
    before == length()
}

#[tokio::test]
async fn a_command_that_takes_too_long_ends_with_what_it_started() {
    let beats = file("too-long");
    let mut options = options(&heartbeat(&beats));
    options.longest = Some(Duration::from_millis(400));
    for is_scaled in [true, false] {
        let kubernetes = Kubernetes::with(2, is_scaled);
        let (code, said) = ran(&kubernetes, &options, None).await;
        assert_eq!(code, TOO_LONG, "{said}");
        assert!(is_silent(&beats).await);
        if is_scaled {
            assert_eq!(kubernetes.pause().to_string(), UNPAUSED);
        } else {
            assert_eq!(kubernetes.count(), 2);
        }
    }
    fs_remove(&beats).unwrap();
}

#[tokio::test]
async fn a_stop_ends_the_command_and_lets_the_worker_come_back() {
    for is_scaled in [true, false] {
        let beats = file(&format!("stop-{is_scaled}"));
        let kubernetes = Kubernetes::with(2, is_scaled);
        let (tell, told) = watch::channel(false);
        let options = options(&heartbeat(&beats));
        let stops = async {
            until(|| beats.exists()).await;
            tell.send(true).unwrap();
        };
        let ((code, said), ()) = tokio::join!(ran(&kubernetes, &options, Some(told)), stops);
        assert_eq!(code, STOPPED, "{said}");
        assert!(is_silent(&beats).await);
        if is_scaled {
            assert_eq!(kubernetes.pause().to_string(), UNPAUSED);
        } else {
            assert_eq!((kubernetes.count(), kubernetes.notes()), (2, json!({})));
        }
        fs_remove(&beats).unwrap();
    }
}

#[tokio::test]
async fn a_stop_while_the_worker_still_goes_runs_no_command() {
    let ran_at = file("never");
    let kubernetes = Kubernetes::with(2, false);
    kubernetes.state().is_stuck = true;
    let (tell, told) = watch::channel(false);
    let mut options = options(&format!("touch {ran_at:?}"));
    options.patience = Duration::from_secs(20);
    let stops = async {
        until(|| kubernetes.count() == 0).await;
        tell.send(true).unwrap();
    };
    let ((code, _), ()) = tokio::join!(ran(&kubernetes, &options, Some(told)), stops);
    assert_eq!((code, kubernetes.count()), (STOPPED, 2));
    assert!(!ran_at.exists());
}

#[tokio::test]
async fn a_run_after_one_that_was_killed_gives_back_what_that_one_took() {
    // Killed without a word: the worker is at none, and the note says how many it ran.
    let killed = async |kubernetes: &Kubernetes| {
        let cluster = kubernetes.cluster().await;
        let found = cluster.deployment(WORKER).await.unwrap().unwrap();
        let lowered = cluster.lower(WORKER, "helm-hook:killed", &found).await;
        assert!(lowered.is_ok());
        assert_eq!(
            kubernetes.notes(),
            json!({OWNER_AT: "helm-hook:killed", BEFORE_AT: "3@5"})
        );
    };
    let kubernetes = Kubernetes::with(3, false);
    killed(&kubernetes).await;
    // The next one is killed too.
    killed(&kubernetes).await;
    let (code, said) = ran(&kubernetes, &options("exit 9"), None).await;
    assert_eq!((code, kubernetes.count()), (9, 3), "{said}");
    assert_eq!(kubernetes.notes(), json!({}));

    // Once somebody has set a count, the note says nothing, also where they want none.
    for counts in [&[1][..], &[3, 0]] {
        let kubernetes = Kubernetes::with(3, false);
        killed(&kubernetes).await;
        for count in counts {
            kubernetes.set(*count);
        }
        let (code, said) = ran(&kubernetes, &options("exit 9"), None).await;
        let last = counts[counts.len() - 1];
        assert_eq!((code, kubernetes.count()), (9, last), "{said}");
        assert_eq!(kubernetes.notes(), json!({}));
    }

    let kubernetes = Kubernetes::with(0, true);
    merge(
        kubernetes.state().scaled.get_mut(WORKER).unwrap(),
        &json!({"metadata": {"annotations": {PAUSED_AT: "0", OWNER_AT: "helm-hook:killed"}}}),
    );
    let (code, said) = ran(&kubernetes, &options("exit 9"), None).await;
    assert_eq!(
        (code, kubernetes.pause().to_string()),
        (9, UNPAUSED.into()),
        "{said}"
    );
}

#[tokio::test]
async fn nobody_else_loses_what_they_set_meanwhile() {
    // A newer run took over, so its worker stays stopped.
    for is_scaled in [true, false] {
        let begun = file(&format!("begun-{is_scaled}"));
        let kubernetes = Kubernetes::with(2, is_scaled);
        let script = format!("touch {begun:?}; sleep 0.3; exit 4");
        let takes_over = async {
            until(|| begun.exists()).await;
            let newer = json!({"metadata": {"annotations": {OWNER_AT: "helm-hook:newer"}}});
            let mut state = kubernetes.state();
            let state = &mut *state;
            let things = if is_scaled {
                &mut state.scaled
            } else {
                &mut state.deployments
            };
            merge(things.get_mut(WORKER).unwrap(), &newer);
        };
        let options = options(&script);
        let ((code, said), ()) = tokio::join!(ran(&kubernetes, &options, None), takes_over);
        assert_eq!(code, 4, "{said}");
        assert_eq!(kubernetes.count(), 0);
        let notes = if is_scaled {
            kubernetes.pause()
        } else {
            kubernetes.notes()
        };
        assert_eq!(notes[OWNER_AT], "helm-hook:newer");
        fs_remove(&begun).unwrap();
    }

    // Somebody set a count, higher or lower than before.
    for count in [1, 5] {
        let begun = file(&format!("count-{count}"));
        let kubernetes = Kubernetes::with(2, false);
        let script = format!("touch {begun:?}; sleep 0.3; exit 4");
        let sets = async {
            until(|| begun.exists()).await;
            kubernetes.set(count);
        };
        let options = options(&script);
        let (_, ()) = tokio::join!(ran(&kubernetes, &options, None), sets);
        assert_eq!((kubernetes.count(), kubernetes.notes()), (count, json!({})));
        fs_remove(&begun).unwrap();
    }
}

#[tokio::test]
async fn it_says_that_keda_has_gone() {
    let begun = file("gone");
    let kubernetes = Kubernetes::with(2, true);
    let goes = async {
        until(|| begun.exists()).await;
        kubernetes.state().scaled.clear();
    };
    let options = options(&format!("touch {begun:?}; sleep 0.3"));
    let ((code, said), ()) = tokio::join!(ran(&kubernetes, &options, None), goes);
    assert!(
        code == 0 && said.contains("does not scale chase-platform-worker any more"),
        "{said}"
    );
    fs_remove(&begun).unwrap();
}

#[tokio::test]
async fn a_first_install_has_no_worker_to_stop() {
    let kubernetes = Kubernetes::with(2, true);
    kubernetes.state().deployments.clear();
    let told = file("first");
    let script = format!("printf %s \"$CHASE_SETS_QUIESCED_DEPLOYMENTS\" > {told:?}");
    let (code, said) = ran(&kubernetes, &options(&script), None).await;
    assert_eq!(code, 0, "{said}");
    assert_eq!(std::fs::read_to_string(&told).unwrap(), WORKER);
    fs_remove(&told).unwrap();

    let mut strict = options(&script);
    strict.may_lack = false;
    let (code, _) = ran(&kubernetes, &strict, None).await;
    assert!(code == 1 && !told.exists());
}

#[tokio::test]
async fn a_pod_that_may_still_run_is_told_by_leaving_it_out() {
    for lingering in [Some(1), None] {
        let kubernetes = Kubernetes::with(2, true);
        kubernetes.state().lingering = lingering;
        let told = file(&format!("lingering-{lingering:?}").replace(['(', ')'], ""));
        let script = format!("printf '<%s>' \"$CHASE_SETS_QUIESCED_DEPLOYMENTS\" > {told:?}");
        let (code, said) = ran(&kubernetes, &options(&script), None).await;
        assert_eq!(code, 0, "{said}");
        assert_eq!(std::fs::read_to_string(&told).unwrap(), "<>");
        assert!(said.contains("may still run"));
        fs_remove(&told).unwrap();
    }
}

fn evicted() -> Value {
    let ended =
        json!({"state": {"terminated": {"exitCode": 137, "reason": "ContainerStatusUnknown"}}});
    json!({
        "metadata": {"name": "evicted"},
        "spec": {"containers": [{"name": "platform-worker"}]},
        "status": {"phase": "Failed", "reason": "Evicted", "containerStatuses": [ended]},
    })
}

#[tokio::test]
async fn a_finished_pod_that_is_still_listed_is_gone() {
    let kubernetes = Kubernetes::with(2, true);
    kubernetes.state().listed = vec![evicted()];
    let told = file("finished");
    let script = format!("printf '<%s>' \"$CHASE_SETS_QUIESCED_DEPLOYMENTS\" > {told:?}");
    let (code, said) = ran(&kubernetes, &options(&script), None).await;
    assert_eq!(code, 0, "{said}");
    assert_eq!(
        std::fs::read_to_string(&told).unwrap(),
        format!("<{WORKER}>")
    );
    fs_remove(&told).unwrap();
}

#[tokio::test]
async fn only_a_pod_that_has_surely_ended_counts_as_finished() {
    let kubernetes = Kubernetes::with(0, true);
    let cluster = kubernetes.cluster().await;
    let labels = [("app".to_owned(), "platform-worker".to_owned())];
    let changed = |change: Value| {
        let mut pod = evicted();
        merge(&mut pod, &change);
        pod
    };
    let other = |kind: &str, statuses: Value| {
        changed(json!({
            "spec": {format!("{kind}s"): [{"name": "other"}]},
            "status": {format!("{kind}Statuses"): statuses},
        }))
    };
    let running = json!([{"state": {"running": {"startedAt": "2027-01-01T22:32:49Z"}}}]);
    let ended = evicted()["status"]["containerStatuses"].clone();
    let finished = [
        evicted(),
        changed(json!({"status": {"phase": "Succeeded"}})),
        other("initContainer", ended),
    ];
    for pod in finished {
        kubernetes.state().listed = vec![pod.clone()];
        assert_eq!(cluster.pods(&labels).await.unwrap(), 0, "{pod}");
    }
    let may_run = [
        changed(json!({"status": {"containerStatuses": running}})),
        changed(json!({"status": {"phase": "Succeeded", "containerStatuses": running}})),
        changed(json!({"status": {"containerStatuses": [{"state": {"waiting": {}}}]}})),
        other("initContainer", running.clone()),
        other("initContainer", Value::Null),
        other("ephemeralContainer", running.clone()),
        other("ephemeralContainer", json!([])),
        changed(json!({"status": {"containerStatuses": [{}]}})),
        changed(json!({"status": {"containerStatuses": null}})),
        changed(json!({"status": {"containerStatuses": []}})),
        changed(json!({"spec": {"containers": [{"name": "platform-worker"}, {"name": "other"}]}})),
        changed(json!({"metadata": {"deletionTimestamp": "2027-01-02T00:26:00Z"}})),
        changed(json!({"status": {"phase": "Running", "containerStatuses": running}})),
        changed(json!({"status": {"phase": "Running"}})),
        changed(json!({"status": {"phase": "Pending", "containerStatuses": null}})),
        changed(json!({"status": {"phase": "Unknown"}})),
        changed(json!({"status": null})),
        Value::Null,
    ];
    for pod in may_run {
        kubernetes.state().listed = vec![evicted(), pod.clone()];
        assert_eq!(cluster.pods(&labels).await.unwrap(), 1, "{pod}");
    }
}

#[tokio::test]
async fn no_command_runs_beside_a_worker_that_does_not_go() {
    let ran_at = file("beside");
    let kubernetes = Kubernetes::with(2, false);
    kubernetes.state().is_stuck = true;
    let (code, said) = ran(&kubernetes, &options(&format!("touch {ran_at:?}")), None).await;
    assert!(
        code == 1 && said.contains("did not reach no replicas"),
        "{said}"
    );
    assert!(!ran_at.exists());
    assert_eq!(kubernetes.count(), 2);
}

#[tokio::test]
async fn it_asks_again_before_it_leaves_a_worker_stopped() {
    let begun = file("again");
    for (failing, code) in [(2, 0), (3, 1)] {
        let kubernetes = Kubernetes::with(2, true);
        let fails = async {
            until(|| begun.exists()).await;
            kubernetes.state().failing = failing;
        };
        let options = options(&format!("touch {begun:?}; sleep 0.3"));
        let ((ended, said), ()) = tokio::join!(ran(&kubernetes, &options, None), fails);
        assert_eq!(ended, code, "{said}");
        assert_eq!(kubernetes.pause()[PAUSED_AT].is_null(), code == 0);
        assert_eq!(said.contains("is still paused"), code == 1);
        assert_eq!(said.contains("answered 503"), code == 1);
        fs_remove(&begun).unwrap();
    }
}

#[tokio::test]
async fn a_question_without_an_answer_is_asked_again() {
    for (hangs, how) in [
        (false, "the connection was lost"),
        (true, "it took too long"),
    ] {
        let kubernetes = Kubernetes::with(2, true);
        {
            let mut state = kubernetes.state();
            (state.silent, state.hangs) = (2, hangs);
        }
        let mut options = options("true");
        options.patience = Duration::from_secs(10);
        let (code, said) = ran(&kubernetes, &options, None).await;
        assert_eq!(code, 0, "{said}");
        let again = format!("was not answered ({how}), and is asked again");
        assert_eq!(said.matches(&again).count(), 2, "{said}");
        let state = kubernetes.state();
        let worker = format!("GET deployments/{WORKER}");
        // Nothing is changed before the first answer.
        assert_eq!(
            state.asked[..4],
            [
                "GET without an answer".to_owned(),
                "GET without an answer".to_owned(),
                worker,
                format!("PATCH scaledobjects/{WORKER}"),
            ]
        );
        let changes = state.asked.iter().filter(|one| one.starts_with("PATCH"));
        assert_eq!(changes.count(), 3);
    }
}

#[tokio::test]
async fn a_kubernetes_that_is_busy_is_asked_again() {
    let kubernetes = Kubernetes::with(2, true);
    kubernetes.state().busy = 2;
    let mut options = options("true");
    options.patience = Duration::from_secs(10);
    let (code, said) = ran(&kubernetes, &options, None).await;
    assert_eq!(code, 0, "{said}");
    let again = "answered 503, and is asked again";
    assert_eq!(said.matches(again).count(), 2, "{said}");
}

#[tokio::test]
async fn looks_at_a_worker_that_goes_are_asked_again_too() {
    let kubernetes = Kubernetes::with(2, true);
    kubernetes.state().is_stuck = true;
    let mut options = options("true");
    options.patience = Duration::from_secs(10);
    let goes = async {
        until(|| kubernetes.state().asked.len() > 4).await;
        let mut state = kubernetes.state();
        (state.silent, state.is_stuck) = (2, false);
    };
    let ((code, said), ()) = tokio::join!(ran(&kubernetes, &options, None), goes);
    assert_eq!(code, 0, "{said}");
    assert_eq!(said.matches("is asked again").count(), 2, "{said}");
}

#[tokio::test]
async fn nothing_is_changed_while_kubernetes_never_answers() {
    let ran_at = file("never");
    let kubernetes = Kubernetes::with(2, false);
    kubernetes.state().silent = usize::MAX;
    let begun = Instant::now();
    let (code, said) = ran(&kubernetes, &options(&format!("touch {ran_at:?}")), None).await;
    assert_eq!(code, 1, "{said}");
    assert!(said.contains("failed: Kubernetes GET") && !ran_at.exists());
    assert!(begun.elapsed() < Duration::from_secs(8));
    let state = kubernetes.state();
    assert!(state.asked.len() > 2);
    assert!(state.asked.iter().all(|one| one == "GET without an answer"));
}

#[tokio::test]
async fn a_stop_ends_the_questions_too() {
    let kubernetes = Kubernetes::with(2, false);
    {
        let mut state = kubernetes.state();
        (state.silent, state.hangs) = (usize::MAX, true);
    }
    let mut options = options("true");
    options.patience = Duration::from_secs(60);
    let (tell, told) = watch::channel(false);
    let stops = async {
        until(|| kubernetes.state().asked.len() > 1).await;
        tell.send(true).unwrap();
    };
    let ((code, _), ()) = tokio::join!(ran(&kubernetes, &options, Some(told)), stops);
    assert_eq!(code, STOPPED);
}

#[tokio::test]
async fn a_refusal_is_not_asked_again() {
    for status in [401, 403, 404] {
        let kubernetes = Kubernetes::with(2, false);
        kubernetes.state().refuses = Some(status);
        let mut options = options("true");
        options.may_lack = false;
        let (code, said) = ran(&kubernetes, &options, None).await;
        assert_eq!(code, 1, "{said}");
        assert_eq!(kubernetes.state().asked.len(), 1, "{said}");
    }
}

#[test]
fn a_long_wait_before_the_command_shortens_it() {
    let mut options = options("true");
    options.patience = Duration::from_secs(45);
    options.longest = Some(Duration::from_secs(780));
    for (before, longest) in [(5, 780), (45, 780), (85, 740), (900, 0)] {
        let after = options.longest_after(Duration::from_secs(before));
        assert_eq!(after, Some(Duration::from_secs(longest)));
    }
    options.longest = None;
    assert_eq!(options.longest_after(Duration::from_secs(900)), None);
}

#[test]
fn a_setting_it_cannot_follow_is_refused() {
    let command: Vec<_> = ["--", "true"].map(str::to_owned).to_vec();
    let read = |settings: &[(&str, &str)], command: &[String]| {
        let usual = [(OWNER, ME), (DEPLOYMENTS, " a, ,b ")];
        Options::read(command, |name| {
            let mut all = settings.iter().chain(&usual);
            let found = all.find(|(known, _)| *known == name);
            found.map(|(_, value)| (*value).to_owned())
        })
    };
    let options = read(&[], &command).unwrap();
    assert_eq!(options.deployments, ["a", "b"]);
    assert_eq!(options.command, ["true"]);
    assert_eq!(
        (options.patience, options.longest, options.pause),
        (
            Duration::from_secs(300),
            Some(Duration::from_secs(780)),
            Duration::from_secs(2)
        )
    );
    assert!(options.after_failure && !options.after_success && options.may_lack);
    assert_eq!(read(&[(LONGEST, "0")], &command).unwrap().longest, None);

    for (name, value) in [
        (MODE, "scenario-seed"),
        (OWNER, "helm-hook:"),
        (OWNER, "scenario-seed:one"),
        (DEPLOYMENTS, " , "),
        (PATIENCE, "soon"),
        (LONGEST, "-1"),
        (PAUSE, "1.5"),
    ] {
        let refused = read(&[(name, value)], &command).unwrap_err();
        assert!(refused.contains(name), "{refused}");
    }
    for command in [&[][..], &command[..1], &command[1..]] {
        assert!(read(&[], command).unwrap_err().contains("usage"));
    }
}

/// By hand: `WORKERS_STOPPED_TLS=<folder>` holds ca.crt, token and namespace, and a server with a certificate for
/// 127.0.0.1 from that authority listens at KUBERNETES_SERVICE_PORT.
#[tokio::test]
#[ignore = "needs a TLS server"]
async fn it_trusts_the_authority_of_the_service_account_alone() {
    let folder = PathBuf::from(std::env::var("WORKERS_STOPPED_TLS").unwrap());
    let setting = |name: &str| match name {
        "KUBERNETES_SERVICE_HOST" => Some("127.0.0.1".to_owned()),
        name => std::env::var(name).ok(),
    };
    let cluster = Cluster::around(setting, &folder).unwrap();
    assert!(cluster.deployment("nobody").await.unwrap().is_none());
    let base = Url::parse(&format!(
        "https://127.0.0.1:{}",
        std::env::var("KUBERNETES_SERVICE_PORT").unwrap()
    ));
    let stranger = Cluster::at(
        base.unwrap(),
        "here".into(),
        "hidden".into(),
        Vec::new(),
        WITHIN,
    )
    .unwrap();
    let refused = stranger.deployment("nobody").await.err().unwrap();
    assert!(refused.to_string().contains("was not answered"));
}
