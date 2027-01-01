//! The pictures of a stack that keeps them in folders of one machine and not in a bucket:
//! `mountLocalCatalogAssetRoute` and `mountLocalListingPhotoRoute` of the TypeScript API.

use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, File, Hosted, Mount, Refusals, Rule,
    Setting, Waits,
};
use chase_sets_event_store::room;
use corten::http::{HeaderValue, Method, StatusCode, header};
use std::{
    io::{self, ErrorKind},
    path::{Path, PathBuf},
    sync::Arc,
};

/// The mount. It is no bounded context and has no database.
pub const NAME: &str = "local-files";

const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";
const CACHED: &str = "public, max-age=31536000, immutable";

/// A folder whose files anyone may read.
struct Folder {
    path: &'static str,
    /// The setting that says whether the files are in a folder at all.
    kind: &'static str,
    /// The setting that says which, and where it is without that.
    root: &'static str,
    usual: &'static str,
}

const FOLDERS: [Folder; 2] = [
    Folder {
        path: "/catalog-assets/{*key}",
        kind: "CATALOG_ASSET_STORAGE_KIND",
        root: "CATALOG_ASSET_LOCAL_ROOT",
        usual: "artifacts/catalog-assets",
    },
    Folder {
        path: "/marketplace-listing-photos/{*key}",
        kind: "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND",
        root: "MARKETPLACE_LISTING_PHOTO_LOCAL_ROOT",
        usual: "artifacts/marketplace-listing-photos",
    },
];

const fn open(path: &'static str) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

const fn setting(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[open(FOLDERS[0].path), open(FOLDERS[1].path)],
        relayed: &[],
        projections: &[],
    },
    reads: &[],
    settings: &[
        setting(ENVIRONMENT),
        setting(FOLDERS[0].kind),
        setting(FOLDERS[0].root),
        setting(FOLDERS[1].kind),
        setting(FOLDERS[1].root),
    ],
    answers: |hosted: &Hosted| Arc::new(LocalFiles::new(|name| hosted.setting(name))),
};

struct LocalFiles {
    /// As [`FOLDERS`]. None where the files are elsewhere.
    roots: [Option<PathBuf>; 2],
}

impl LocalFiles {
    fn new<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Self {
        let is_production = setting(ENVIRONMENT) == Some("production");
        Self {
            roots: FOLDERS.map(|folder| {
                let in_files = setting(folder.kind).is_none_or(|kind| kind == "filesystem");
                let root = setting(folder.root).unwrap_or(folder.usual);
                (in_files && !is_production).then(|| root.into())
            }),
        }
    }

    async fn told(&self, path: &str, key: &str) -> Result<Answer, Failed> {
        let at = FOLDERS.iter().position(|folder| folder.path == path);
        let root = at.and_then(|at| self.roots[at].as_deref());
        let Some(file) = root.and_then(|root| within(root, key)) else {
            return Ok(Answer::relayed());
        };
        let Some(bytes) = read(file).await? else {
            return Ok(Answer::text(StatusCode::NOT_FOUND, "404 Not Found"));
        };
        let mut answer = Answer::file(File::shown(media_of(key), bytes));
        let cached = HeaderValue::from_static(CACHED);
        answer.headers.push((header::CACHE_CONTROL, cached));
        Ok(answer)
    }
}

impl Answers for LocalFiles {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.told(rule.path, call.params.get("key")).await })
    }
}

/// Where a key's file is. None for a key that could name anything outside of the folder, or that means
/// something else to another system.
fn within(root: &Path, key: &str) -> Option<PathBuf> {
    let is_plain = |part: &str| {
        let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte);
        !part.is_empty() && !part.starts_with('.') && part.bytes().all(is_known)
    };
    key.split('/').all(is_plain).then(|| root.join(key))
}

/// None where there is no such file.
async fn read(file: PathBuf) -> Result<Option<Vec<u8>>, Failed> {
    let failed = |kind: ErrorKind| Failed(format!("a file of this machine: {kind}"));
    let of = file.clone();
    let length = blocking(move || {
        let of = std::fs::metadata(of)?;
        let is_file = of.is_file().then_some(of.len());
        is_file.ok_or_else(|| ErrorKind::IsADirectory.into())
    });
    let length = match length.await {
        Ok(length) => usize::try_from(length).unwrap_or(usize::MAX),
        Err(ErrorKind::NotFound) => return Ok(None),
        Err(kind) => return Err(failed(kind)),
    };
    room::makes(length).await?;
    match blocking(move || std::fs::read(file)).await {
        Ok(bytes) => Ok(Some(bytes)),
        Err(ErrorKind::NotFound) => Ok(None),
        Err(kind) => Err(failed(kind)),
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, ErrorKind> {
    let done = tokio::task::spawn_blocking(work).await;
    done.map_err(|_| ErrorKind::Other)?
        .map_err(|error| error.kind())
}

/// `contentTypeFromKey`
fn media_of(key: &str) -> &'static str {
    match key.rsplit_once('.') {
        Some((_, "webp")) => "image/webp",
        Some((_, "png")) => "image/png",
        Some((_, "jpg" | "jpeg")) => "image/jpeg",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    /// A folder that goes when the test ends.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let next = NEXT.fetch_add(1, Ordering::Relaxed);
            let name = format!("chase-sets-local-files-{}-{next}", std::process::id());
            let path = std::env::temp_dir().join(name);
            std::fs::create_dir_all(path.join("one/two")).unwrap();
            Self(path)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn a_picture_is_told_with_its_kind_and_kept_for_long() {
        let scratch = Scratch::new();
        std::fs::write(scratch.0.join("one/two/a.webp"), b"picture").unwrap();
        let root = scratch.0.to_str().unwrap();
        let files = LocalFiles::new(|name| (name == FOLDERS[1].root).then_some(root));
        let told = files.told(FOLDERS[1].path, "one/two/a.webp").await.unwrap();
        assert_eq!(told.status, StatusCode::OK);
        let cached = HeaderValue::from_static(CACHED);
        assert_eq!(told.headers, [(header::CACHE_CONTROL, cached)]);
        let file = told.take_file().unwrap();
        assert_eq!((file.media, &*file.first), ("image/webp", &b"picture"[..]));
        assert_eq!(file.name, None);

        let mut missing = files.told(FOLDERS[1].path, "one/b.webp").await.unwrap();
        assert_eq!(missing.status, StatusCode::NOT_FOUND);
        assert_eq!(missing.take_plain().as_deref(), Some("404 Not Found"));
        // A folder is a failure to the TypeScript API too.
        assert!(files.told(FOLDERS[1].path, "one/two").await.is_err());
    }

    #[tokio::test]
    async fn what_is_kept_elsewhere_is_left_to_the_typescript_api() {
        let is_served = async |of: &[(&str, &str)], folder: &Folder| {
            let named = |name: &str| of.iter().find(|one| one.0 == name).map(|one| one.1);
            let files = LocalFiles::new(named);
            !files.told(folder.path, "a").await.unwrap().is_relayed()
        };
        for folder in &FOLDERS {
            assert!(is_served(&[], folder).await);
            assert!(is_served(&[(folder.kind, "filesystem")], folder).await);
            assert!(!is_served(&[(folder.kind, "s3")], folder).await);
            let production = [(ENVIRONMENT, "production"), (folder.kind, "filesystem")];
            assert!(!is_served(&production, folder).await);
        }
    }

    #[test]
    fn a_key_stays_in_its_folder() {
        let root = Path::new("root");
        assert_eq!(
            within(root, "a/b-1_c.webp"),
            Some(root.join("a/b-1_c.webp"))
        );
        for outside in [
            "", "/a", "a/", "a//b", ".a", "..", "../a", "a/../b", "a/..", "a\\b", "C:/a", "a\0",
            "a b",
        ] {
            assert_eq!(within(root, outside), None, "{outside:?}");
        }
    }
}
