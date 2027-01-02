//! The few things asked of Kubernetes, from inside the cluster.

use reqwest::{Certificate, Client, Method, StatusCode, Url, redirect::Policy};
use serde_json::{Value, json};
use std::{fmt, fs, path::Path, time::Duration};

/// Shorter than the time Kubernetes gives a pod to end.
pub const WITHIN: Duration = Duration::from_secs(10);

/// KEDA keeps a deployment at the count this says.
const PAUSED: &str = "autoscaling.keda.sh/paused-replicas";
/// Which run stopped a worker. The TypeScript writes and reads it too.
const OWNER: &str = "chase-sets.com/quiesce-owner";
/// How many replicas a deployment ran that this lowered, for the run after one that was killed. Behind the `@` is the
/// generation the lowering gave it: each later change of its spec gives it another, and the note then says nothing.
const BEFORE: &str = "chase-sets.com/replicas-before-quiesce";

/// A question that was not answered as it should be. Its words are safe to tell.
#[derive(Debug)]
pub struct Refused {
    what: String,
    why: Why,
}

#[derive(Clone, Copy, Debug)]
enum Why {
    Status(StatusCode),
    /// No answer, or none that came to its end.
    Lost(&'static str),
    Unreadable,
}

impl Why {
    fn lost(error: &reqwest::Error) -> Self {
        Self::Lost(if error.is_timeout() {
            "it took too long"
        } else if error.is_connect() {
            "no connection"
        } else {
            "the connection was lost"
        })
    }
}

impl Refused {
    fn status(&self) -> Option<StatusCode> {
        match self.why {
            Why::Status(status) => Some(status),
            _ => None,
        }
    }

    /// Whether Kubernetes did not get to the question. Another try may then go better.
    pub fn may_pass(&self) -> bool {
        match self.why {
            Why::Lost(_) => true,
            Why::Status(status) => {
                status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS
            }
            Why::Unreadable => false,
        }
    }
}

impl fmt::Display for Refused {
    fn fmt(&self, to: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.why {
            Why::Status(status) => write!(to, "{} answered {}", self.what, status.as_u16()),
            Why::Lost(how) => write!(to, "{} was not answered ({how})", self.what),
            Why::Unreadable => write!(to, "{} answered what cannot be read", self.what),
        }
    }
}

/// An evicted pod stays listed until its ReplicaSet goes, many releases later. Whatever the status does not say counts
/// as running.
fn has_finished(pod: &Value) -> bool {
    let (spec, status) = (&pod["spec"], &pod["status"]);
    let count = |kind: &str| spec[format!("{kind}s")].as_array().map_or(0, Vec::len);
    let have_ended = |kind: &str| match &status[format!("{kind}Statuses")] {
        Value::Null => count(kind) == 0,
        Value::Array(all) => {
            let ended = |container: &Value| container["state"]["terminated"].is_object();
            all.len() == count(kind) && all.iter().all(ended)
        }
        _ => false,
    };
    matches!(status["phase"].as_str(), Some("Failed" | "Succeeded"))
        && pod["metadata"]["deletionTimestamp"].is_null()
        && count("container") > 0
        && ["container", "initContainer", "ephemeralContainer"]
            .into_iter()
            .all(have_ended)
}

/// What became of a change that only its owner may make.
#[derive(Debug, Eq, PartialEq)]
pub enum Patched {
    Done,
    /// It has another owner by now, none, or another count.
    NotMine,
    Missing,
}

pub struct Deployment {
    replicas: u64,
    generation: u64,
    noted: Option<(u64, u64)>,
    pub running: u64,
    pub available: u64,
    pub ready: u64,
    /// By which it selects its pods.
    pub labels: Vec<(String, String)>,
}

impl Deployment {
    fn of(value: &Value) -> Self {
        let count = |path: &str| value.pointer(path).and_then(Value::as_u64).unwrap_or(0);
        let labels = value.pointer("/spec/selector/matchLabels");
        let labels = labels.and_then(Value::as_object).into_iter().flatten();
        Self {
            replicas: count("/spec/replicas"),
            generation: count("/metadata/generation"),
            noted: value["metadata"]["annotations"][BEFORE]
                .as_str()
                .and_then(|noted| noted.split_once('@'))
                .and_then(|(count, at)| Some((count.parse().ok()?, at.parse().ok()?))),
            running: count("/status/replicas"),
            available: count("/status/availableReplicas"),
            ready: count("/status/readyReplicas"),
            labels: labels
                .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
                .collect(),
        }
    }

    /// How many it runs when no run has stopped it. One that was killed has left it at none, with a note. Where the
    /// spec was changed since, the count it has is what somebody wants, also none.
    pub fn before(&self) -> u64 {
        match (self.replicas, self.noted) {
            (0, Some((noted, at))) if at == self.generation => noted,
            (replicas, _) => replicas,
        }
    }

    /// The note of a run that lowers it now. Should somebody else change it at the same time, the generation is
    /// another one, and nobody believes the note.
    fn note(&self) -> String {
        let at = self.generation + u64::from(self.replicas > 0);
        format!("{}@{at}", self.before())
    }
}

pub struct Cluster {
    base: Url,
    namespace: String,
    token: String,
    client: Client,
}

impl Cluster {
    /// The one this pod runs in.
    pub fn around(
        setting: impl Fn(&str) -> Option<String>,
        account: &Path,
    ) -> Result<Self, String> {
        let setting = |name: &str| setting(name).filter(|value| !value.trim().is_empty());
        let host = setting("KUBERNETES_SERVICE_HOST")
            .ok_or_else(|| "KUBERNETES_SERVICE_HOST is not set".to_owned())?;
        let port = setting("KUBERNETES_SERVICE_PORT").unwrap_or_else(|| "443".into());
        let host = if host.contains(':') {
            format!("[{host}]")
        } else {
            host
        };
        let base = Url::parse(&format!("https://{host}:{port}"))
            .map_err(|_| "KUBERNETES_SERVICE_HOST and its port are no address".to_owned())?;
        let read = |file: &str| {
            let text = fs::read_to_string(account.join(file));
            text.map_err(|error| {
                format!(
                    "the service account's {file} cannot be read: {}",
                    error.kind()
                )
            })
        };
        let authorities = Certificate::from_pem_bundle(read("ca.crt")?.as_bytes())
            .map_err(|_| "the service account's ca.crt holds no certificate".to_owned())?;
        let namespace = match setting("CHASE_SETS_KUBERNETES_NAMESPACE") {
            Some(namespace) => namespace,
            None => read("namespace")?.trim().to_owned(),
        };
        let token = read("token")?.trim().to_owned();
        Self::at(base, namespace, token, authorities, WITHIN)
    }

    pub fn at(
        base: Url,
        namespace: String,
        token: String,
        authorities: Vec<Certificate>,
        within: Duration,
    ) -> Result<Self, String> {
        // It trusts nobody else, asks no proxy and follows nobody, so the token reaches this cluster alone.
        let client = Client::builder()
            .tls_built_in_root_certs(false)
            .no_proxy()
            .redirect(Policy::none())
            .timeout(within);
        let client = authorities
            .into_iter()
            .fold(client, |client, one| client.add_root_certificate(one));
        let client = client
            .build()
            .map_err(|_| "no client for Kubernetes could be made".to_owned())?;
        Ok(Self {
            base,
            namespace,
            token,
            client,
        })
    }

    /// The answer, or the status it was refused with.
    async fn ask(
        &self,
        method: Method,
        path: &[&str],
        labels: Option<&str>,
        patch: Option<(&str, &Value)>,
    ) -> Result<Value, Refused> {
        let mut url = self.base.clone();
        if let Ok(mut segments) = url.path_segments_mut() {
            segments.clear().extend(path);
        }
        if let Some(labels) = labels {
            url.query_pairs_mut().append_pair("labelSelector", labels);
        }
        let refused = |why| Refused {
            what: format!("Kubernetes {method} {}", url.path()),
            why,
        };
        let request = self.client.request(method.clone(), url.clone());
        let mut request = request
            .bearer_auth(&self.token)
            .header("accept", "application/json");
        if let Some((kind, patch)) = patch {
            let kind = format!("application/{kind}+json");
            request = request.header("content-type", kind).body(patch.to_string());
        }
        let answer = request.send().await;
        let answer = answer.map_err(|error| refused(Why::lost(&error)))?;
        let status = answer.status();
        if !status.is_success() {
            return Err(refused(Why::Status(status)));
        }
        let body = answer.bytes().await;
        let body = body.map_err(|error| refused(Why::lost(&error)))?;
        serde_json::from_slice(&body).map_err(|_| refused(Why::Unreadable))
    }

    fn deployment_path<'a>(&'a self, name: &'a str) -> [&'a str; 7] {
        let namespace = self.namespace.as_str();
        [
            "apis",
            "apps",
            "v1",
            "namespaces",
            namespace,
            "deployments",
            name,
        ]
    }

    fn scaled_path<'a>(&'a self, name: &'a str) -> [&'a str; 7] {
        let namespace = self.namespace.as_str();
        [
            "apis",
            "keda.sh",
            "v1alpha1",
            "namespaces",
            namespace,
            "scaledobjects",
            name,
        ]
    }

    pub async fn deployment(&self, name: &str) -> Result<Option<Deployment>, Refused> {
        let path = self.deployment_path(name);
        match self.ask(Method::GET, &path, None, None).await {
            Ok(value) => Ok(Some(Deployment::of(&value))),
            Err(refused) if refused.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(refused) => Err(refused),
        }
    }

    /// How many pods may still run.
    pub async fn pods(&self, labels: &[(String, String)]) -> Result<usize, Refused> {
        let labels: Vec<_> = labels
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect();
        let labels = labels.join(",");
        let path = ["api", "v1", "namespaces", &self.namespace, "pods"];
        let answer = self.ask(Method::GET, &path, Some(&labels), None);
        let answer = answer.await?;
        let pods = answer["items"].as_array().ok_or_else(|| Refused {
            what: "Kubernetes GET pods".into(),
            why: Why::Unreadable,
        })?;
        Ok(pods.iter().filter(|pod| !has_finished(pod)).count())
    }

    /// Keeps KEDA from starting a worker, whoever has paused it before. False where KEDA has none of that name.
    pub async fn pause(&self, name: &str, owner: &str) -> Result<bool, Refused> {
        let patch = json!({"metadata": {"annotations": {PAUSED: "0", OWNER: owner}}});
        let path = self.scaled_path(name);
        match self
            .ask(Method::PATCH, &path, None, Some(("merge-patch", &patch)))
            .await
        {
            Ok(_) => Ok(true),
            Err(refused) if refused.status() == Some(StatusCode::NOT_FOUND) => Ok(false),
            Err(refused) => Err(refused),
        }
    }

    pub async fn scale_to_none(&self, name: &str) -> Result<(), Refused> {
        let [a, b, c, d, e, f, g] = self.deployment_path(name);
        let (path, patch) = (
            [a, b, c, d, e, f, g, "scale"],
            json!({"spec": {"replicas": 0}}),
        );
        let patch = Some(("merge-patch", &patch));
        self.ask(Method::PATCH, &path, None, patch).await.map(drop)
    }

    /// The same where nobody else knows how many it ran, with a note of that in the same change.
    pub async fn lower(&self, name: &str, owner: &str, found: &Deployment) -> Result<(), Refused> {
        let patch = json!({
            "metadata": {"annotations": {OWNER: owner, BEFORE: found.note()}},
            "spec": {"replicas": 0},
        });
        let path = self.deployment_path(name);
        let patch = Some(("merge-patch", &patch));
        self.ask(Method::PATCH, &path, None, patch).await.map(drop)
    }

    /// A change that Kubernetes makes whole or, where one of its tests does not hold, not at all.
    async fn if_mine(&self, path: &[&str], patch: &Value) -> Result<Patched, Refused> {
        let patch = Some(("json-patch", patch));
        let answer = self.ask(Method::PATCH, path, None, patch).await;
        match answer.map_err(|refused| (refused.status(), refused)) {
            Ok(_) => Ok(Patched::Done),
            Err((Some(StatusCode::UNPROCESSABLE_ENTITY), _)) => Ok(Patched::NotMine),
            Err((Some(StatusCode::NOT_FOUND), _)) => Ok(Patched::Missing),
            Err((_, refused)) => Err(refused),
        }
    }

    pub async fn resume(&self, name: &str, owner: &str) -> Result<Patched, Refused> {
        let patch = json!([
            {"op": "test", "path": annotation(OWNER), "value": owner},
            {"op": "remove", "path": annotation(PAUSED)},
            {"op": "remove", "path": annotation(OWNER)},
        ]);
        self.if_mine(&self.scaled_path(name), &patch).await
    }

    /// Where nobody has changed the count since.
    pub async fn raise(&self, name: &str, owner: &str, count: u64) -> Result<Patched, Refused> {
        let patch = json!([
            {"op": "test", "path": annotation(OWNER), "value": owner},
            {"op": "test", "path": "/spec/replicas", "value": 0},
            {"op": "replace", "path": "/spec/replicas", "value": count},
            {"op": "remove", "path": annotation(BEFORE)},
            {"op": "remove", "path": annotation(OWNER)},
        ]);
        self.if_mine(&self.deployment_path(name), &patch).await
    }

    pub async fn forget(&self, name: &str, owner: &str) -> Result<Patched, Refused> {
        let patch = json!([
            {"op": "test", "path": annotation(OWNER), "value": owner},
            {"op": "remove", "path": annotation(BEFORE)},
            {"op": "remove", "path": annotation(OWNER)},
        ]);
        self.if_mine(&self.deployment_path(name), &patch).await
    }
}

/// Where a JSON patch finds an annotation.
fn annotation(name: &str) -> String {
    format!("/metadata/annotations/{}", name.replace('/', "~1"))
}
