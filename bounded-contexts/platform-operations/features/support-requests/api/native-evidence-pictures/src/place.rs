//! Where the pictures are kept and what draws them, as the environment of a host names both. Every context
//! that keeps evidence has the same ones: the bucket is that of the photos of a listing.

use crate::Pictures;
use chase_sets_object_storage::{Bucket, Settings};
use chase_sets_picture_maker::Maker;
use std::{collections::HashMap, path::PathBuf};

const KIND: &str = "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND";
const BUCKET: &str = "MARKETPLACE_LISTING_PHOTO_S3_BUCKET";
const REGION: &str = "MARKETPLACE_LISTING_PHOTO_S3_REGION";
const ENDPOINT: &str = "MARKETPLACE_LISTING_PHOTO_S3_ENDPOINT";
const KEY_ID: &str = "MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID";
const SECRET: &str = "MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY";
const PATH_STYLE: &str = "MARKETPLACE_LISTING_PHOTO_S3_FORCE_PATH_STYLE";

/// What `bucket` reads. None of it is needed: without a bucket, the TypeScript API answers.
pub const BUCKET_SETTINGS: [&str; 7] = [KIND, BUCKET, REGION, ENDPOINT, KEY_ID, SECRET, PATH_STYLE];

const MAKER: &str = "NATIVE_LISTING_PICTURE_MAKER";
const LIBRARY: &str = "NATIVE_LISTING_PICTURE_LIBRARY";

/// What `pictures` reads: the program that draws them, and the libvips it does so with.
pub const PICTURE_SETTINGS: [&str; 2] = [MAKER, LIBRARY];

/// The bucket, where the TypeScript API keeps pictures in one and this host can use it.
pub fn bucket<'a>(of: impl Fn(&str) -> Option<&'a str>) -> Option<Bucket> {
    let path_style = match of(PATH_STYLE).map(str::to_ascii_lowercase).as_deref() {
        None | Some("0" | "false" | "no" | "off") => false,
        Some("1" | "true" | "yes" | "on") => true,
        Some(_) => return None,
    };
    if of(KIND) != Some("s3") {
        return None;
    }
    Bucket::new(Settings {
        bucket: of(BUCKET)?,
        region: of(REGION)?,
        endpoint: of(ENDPOINT),
        access_key_id: of(KEY_ID)?,
        secret_access_key: of(SECRET)?,
        path_style,
    })
}

/// None without the program.
pub fn pictures<'a>(of: impl Fn(&str) -> Option<&'a str>) -> Option<Pictures> {
    let path = |name| of(name).map(PathBuf::from);
    Maker::new(path(MAKER)?, path(LIBRARY)?).map(Pictures::new)
}

/// What a host can do with pictures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Able {
    pub shows: bool,
    /// Whether it may take some. It still has to draw them as the TypeScript API does.
    pub draws: bool,
}

impl Able {
    /// A host with these settings.
    pub fn of(setting: impl Fn(&str) -> Option<String>) -> Self {
        let names = BUCKET_SETTINGS.into_iter().chain(PICTURE_SETTINGS);
        let set: HashMap<&str, String> = names
            .filter_map(|name| Some((name, setting(name)?)))
            .collect();
        let of = |name: &str| set.get(name).map(String::as_str);
        let shows = bucket(of).is_some();
        Self {
            shows,
            draws: shows && pictures(of).is_some(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_need_a_whole_bucket() {
        let whole = [
            (KIND, "s3"),
            (BUCKET, "pictures"),
            (REGION, "auto"),
            (KEY_ID, "id"),
            (SECRET, "secret"),
        ];
        let is_one = |settings: &[(&str, &'static str)]| {
            let of = |name: &str| {
                let mut settings = settings.iter();
                settings
                    .find(|(set, _)| *set == name)
                    .map(|(_, value)| *value)
            };
            bucket(of).is_some()
        };
        assert!(is_one(&whole));
        assert!(!is_one(&[]));
        for (without, _) in whole {
            let rest = whole.into_iter().filter(|(name, _)| *name != without);
            let rest: Vec<_> = rest.collect();
            assert!(!is_one(&rest), "{without}");
        }
        for (name, value, is_so) in [
            (KIND, "filesystem", false),
            (PATH_STYLE, "Yes", true),
            (PATH_STYLE, "maybe", false),
            (ENDPOINT, "http://127.0.0.1:9000", true),
            (ENDPOINT, "http://pictures.test", false),
        ] {
            let mut settings = whole.to_vec();
            settings.retain(|(set, _)| *set != name);
            settings.push((name, value));
            assert_eq!(is_one(&settings), is_so, "{name} {value}");
        }
    }

    #[test]
    fn a_host_without_a_bucket_does_nothing_with_pictures() {
        let here = std::env::temp_dir().to_str().unwrap().to_owned();
        let able = |without: &str| {
            Able::of(|name| {
                let value = match name {
                    _ if name == without => return None,
                    KIND => "s3",
                    ENDPOINT => "https://pictures.test",
                    PATH_STYLE => "true",
                    MAKER | LIBRARY => &here,
                    _ => "given",
                };
                Some(value.to_owned())
            })
        };
        let told = |shows, draws| Able { shows, draws };
        assert_eq!(able(""), told(true, true));
        assert_eq!(able(MAKER), told(true, false));
        assert_eq!(able(LIBRARY), told(true, false));
        assert_eq!(able(BUCKET), told(false, false));
    }

    #[test]
    fn a_program_needs_its_library() {
        let here = std::env::temp_dir();
        let here = here.to_str().unwrap();
        assert!(pictures(|_| Some(here)).is_some());
        for without in PICTURE_SETTINGS {
            assert!(pictures(|name| (name != without).then_some(here)).is_none());
        }
    }
}
