use chase_sets_discovery_category_runner::postgres::{Endpoint, Endpoints, Error};
use chase_sets_discovery_saved_list_picker_runner::postgres::Endpoints as PickerEndpoints;
use chase_sets_discovery_search_runner::postgres::Endpoints as SearchEndpoints;
use chase_sets_inventory_channel_allocation_runner::postgres::Endpoints as AllocationEndpoints;
#[cfg(unix)]
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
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

/// The search projection's private socket and the alias contribution setting
/// the worker resolved for it. Both or neither are configured.
pub struct Search {
    pub socket: String,
    pub aliases: bool,
}

/// The Saved List picker projection's private socket. It reads Collections, so
/// it brings a fourth binding; socket and binding are configured together.
pub struct Picker {
    pub socket: String,
    collections: Target,
}

/// The Inventory channel allocation projection's private socket. It reads and
/// writes Inventory, so it brings its own binding; socket and binding are
/// configured together.
pub struct Allocation {
    pub socket: String,
    inventory: Target,
}

pub struct Config {
    pub socket: String,
    pub search: Option<Search>,
    pub picker: Option<Picker>,
    pub allocation: Option<Allocation>,
    targets: [Target; 3],
    comment: Option<String>,
}

/// An absolute socket path in normal form (no `.`, `..`, repeated or trailing
/// separators), so two distinct strings never name the same socket.
#[cfg(unix)]
fn socket_path(socket: &str) -> bool {
    let path = Path::new(socket);
    path.is_absolute()
        && socket.len() <= 107
        && path
            .components()
            .all(|part| matches!(part, Component::RootDir | Component::Normal(_)))
        && path.components().collect::<PathBuf>().as_os_str() == socket
}

/// A named pipe on this machine. Pipe names ignore case, so only lowercase
/// letters, digits and hyphens: two distinct strings never name the same pipe.
#[cfg(windows)]
fn socket_path(socket: &str) -> bool {
    socket.strip_prefix(r"\\.\pipe\").is_some_and(|name| {
        (1..=200).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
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
        if !socket_path(&socket) {
            return None;
        }
        let search = match (
            get("DISCOVERY_SEARCH_SOCKET"),
            get("DISCOVERY_SEARCH_ALIASES"),
        ) {
            (None, None) => None,
            (Some(path), Some(aliases)) if socket_path(&path) && path != socket => Some(Search {
                socket: path,
                aliases: match aliases.as_str() {
                    "on" => true,
                    "off" => false,
                    _ => return None,
                },
            }),
            _ => return None,
        };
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
        let picker = match get("DISCOVERY_PICKER_SOCKET") {
            None if ["URL", "ROLE", "DATABASE", "SCHEMA"]
                .iter()
                .all(|key| get(&format!("DISCOVERY_CATEGORY_COLLECTIONS_{key}")).is_none()) =>
            {
                None
            }
            Some(path)
                if socket_path(&path)
                    && path != socket
                    && search.as_ref().is_none_or(|s| s.socket != path) =>
            {
                Some(Picker {
                    socket: path,
                    collections: target("COLLECTIONS")?,
                })
            }
            _ => return None,
        };
        let allocation = match get("INVENTORY_ALLOCATION_SOCKET") {
            None if ["URL", "ROLE", "DATABASE", "SCHEMA"]
                .iter()
                .all(|key| get(&format!("DISCOVERY_CATEGORY_INVENTORY_{key}")).is_none()) =>
            {
                None
            }
            Some(path)
                if socket_path(&path)
                    && path != socket
                    && search.as_ref().is_none_or(|s| s.socket != path)
                    && picker.as_ref().is_none_or(|p| p.socket != path) =>
            {
                Some(Allocation {
                    socket: path,
                    inventory: target("INVENTORY")?,
                })
            }
            _ => return None,
        };
        let all = targets
            .iter()
            .chain(picker.as_ref().map(|p| &p.collections))
            .chain(allocation.as_ref().map(|a| &a.inventory));
        for (i, a) in all.clone().enumerate() {
            if all
                .clone()
                .take(i)
                .any(|b| a.role == b.role || (a.database == b.database && a.schema == b.schema))
            {
                return None;
            }
        }
        // The parity marker selects the category fixture's database only.
        if comment.is_some() && (search.is_some() || picker.is_some() || allocation.is_some()) {
            return None;
        }
        Some(Self {
            socket,
            search,
            picker,
            allocation,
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

    /// The picker's attested binding: its Collections source in place of Catalog.
    pub fn picker_binding(&self) -> Option<String> {
        let [_, discovery, control] = &self.targets;
        let picker = self.picker.as_ref()?;
        Some(
            [
                ("collections", &picker.collections),
                ("discovery", discovery),
                ("control", control),
            ]
            .map(|(name, t)| format!("{name}={}.{}.{}@{}", t.database, t.schema, t.role, t.server))
            .join(" "),
        )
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

    /// The same three bindings: the search projection reads Catalog and writes
    /// Discovery under the same roles, with its own lease on the control plane.
    pub fn search_endpoints(&self) -> SearchEndpoints<'_> {
        let Endpoints {
            catalog,
            discovery,
            control,
        } = self.endpoints();
        SearchEndpoints {
            catalog,
            discovery,
            control,
        }
    }

    /// The picker reads Collections and writes Discovery under the Discovery
    /// role, with its own lease on the control plane.
    pub fn picker_endpoints(&self) -> Option<PickerEndpoints<'_>> {
        let picker = self.picker.as_ref()?;
        let Endpoints {
            discovery, control, ..
        } = self.endpoints();
        Some(PickerEndpoints {
            collections: picker.collections.endpoint(self.comment.as_deref()),
            discovery,
            control,
        })
    }

    /// The allocation's attested binding: Inventory, its source and target, and
    /// the control plane that holds its lease.
    pub fn allocation_binding(&self) -> Option<String> {
        let [_, _, control] = &self.targets;
        let allocation = self.allocation.as_ref()?;
        Some(
            [("inventory", &allocation.inventory), ("control", control)]
                .map(|(name, t)| {
                    format!("{name}={}.{}.{}@{}", t.database, t.schema, t.role, t.server)
                })
                .join(" "),
        )
    }

    /// The allocation reads and writes Inventory under the Inventory role, with
    /// its own lease on the control plane.
    pub fn allocation_endpoints(&self) -> Option<AllocationEndpoints<'_>> {
        let allocation = self.allocation.as_ref()?;
        let [_, _, control] = &self.targets;
        let comment = self.comment.as_deref();
        Some(AllocationEndpoints {
            source: allocation.inventory.endpoint(comment),
            target: allocation.inventory.endpoint(comment),
            control: control.endpoint(comment),
        })
    }

    pub async fn verify(&self) -> Result<(), ()> {
        for delay in [0, 200, 800] {
            sleep(Duration::from_millis(delay)).await;
            let verify = async {
                for target in self
                    .targets
                    .iter()
                    .chain(self.picker.as_ref().map(|p| &p.collections))
                    .chain(self.allocation.as_ref().map(|a| &a.inventory))
                {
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
