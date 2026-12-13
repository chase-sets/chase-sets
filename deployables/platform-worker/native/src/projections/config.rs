use chase_sets_discovery_category_runner::postgres::{Endpoint, Endpoints, Error};
use std::{path::Path, time::Duration};
use tokio::time::{sleep, timeout};
use url::Url;

struct Target {
    url: String,
    /// The URL's server address: not secret, and attested with the names.
    server: String,
    role: String,
    database: String,
    schema: String,
}

impl Target {
    fn endpoint<'a>(&'a self, comment: Option<&'a str>) -> Endpoint<'a> {
        Endpoint {
            url: &self.url,
            database: &self.database,
            role: &self.role,
            schema: &self.schema,
            database_comment: comment,
        }
    }
}

pub struct Config {
    pub socket: String,
    targets: [Target; 3],
    comment: Option<String>,
}

fn identifier(s: &str) -> bool {
    (1..=63).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && !s.starts_with("pg_")
}

impl Config {
    pub fn load(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let socket = get("DISCOVERY_CATEGORY_SOCKET")?;
        if !Path::new(&socket).is_absolute() || socket.len() > 107 {
            return None;
        }
        let comment = match get("DISCOVERY_CATEGORY_MARKER") {
            None => None,
            Some(s) if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) => {
                Some(format!("category-runner-parity:{s}"))
            }
            _ => return None,
        };
        let target = |name: &str| {
            let field = |key: &str| get(&format!("DISCOVERY_CATEGORY_{name}_{key}"));
            let role = field("ROLE")?;
            let database = field("DATABASE")?;
            let schema = field("SCHEMA")?;
            let url = field("URL")?;
            let parsed = Url::parse(&url).ok()?;
            // Expectations come from the host, never from the URL. The connector
            // enforces verified transport; Session checks the actual SQL identity.
            if ![&role, &database, &schema].iter().all(|s| identifier(s))
                || !matches!(parsed.scheme(), "postgresql" | "postgres")
                || parsed.username() != role
                || parsed.path().strip_prefix('/')? != database
                || parsed.password()?.is_empty()
                || (comment.is_some()
                    && (database != "category_runner_parity"
                        || parsed.host_str() != Some("localhost")
                        || !matches!(parsed.port(), Some(p) if p != 0 && p != 5432)))
            {
                return None;
            }
            let server = format!("{}:{}", parsed.host_str()?, parsed.port().unwrap_or(5432));
            Some(Target {
                url,
                server,
                role,
                database,
                schema,
            })
        };
        let targets = [target("CATALOG")?, target("DISCOVERY")?, target("CONTROL")?];
        for (i, a) in targets.iter().enumerate() {
            if targets[..i]
                .iter()
                .any(|b| a.role == b.role || (a.database == b.database && a.schema == b.schema))
            {
                return None;
            }
        }
        Some(Self {
            socket,
            targets,
            comment,
        })
    }

    /// The database binding the host attests: names and server address, never
    /// credentials or connection parameters.
    pub fn binding(&self) -> String {
        let [catalog, discovery, control] = &self.targets;
        [
            ("catalog", catalog),
            ("discovery", discovery),
            ("control", control),
        ]
        .map(|(name, t)| format!("{name}={}.{}.{}@{}", t.database, t.schema, t.role, t.server))
        .join(" ")
    }

    pub fn endpoints(&self) -> Endpoints<'_> {
        let [catalog, discovery, control] = &self.targets;
        let comment = self.comment.as_deref();
        Endpoints {
            catalog: catalog.endpoint(comment),
            discovery: discovery.endpoint(comment),
            control: control.endpoint(comment),
        }
    }

    pub async fn verify(&self) -> Result<(), ()> {
        for delay in [0, 200, 800] {
            sleep(Duration::from_millis(delay)).await;
            let verify = async {
                for target in &self.targets {
                    target.endpoint(self.comment.as_deref()).verify().await?;
                }
                Ok(())
            };
            match timeout(Duration::from_secs(16), verify).await {
                Ok(Ok(())) => return Ok(()),
                Ok(Err(Error::Session)) => continue,
                _ => return Err(()),
            }
        }
        Err(())
    }
}
