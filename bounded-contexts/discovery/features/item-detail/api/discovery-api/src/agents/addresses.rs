//! Which addresses an agent is given: `createPublicProductUrlPolicy` and `publicProductImages`.

use serde_json::Value;
use std::collections::HashSet;
use url::Url;

/// Where the pictures of catalog items and of listings are read from.
pub const PICTURES: [&str; 2] = [
    "CATALOG_ASSET_PUBLIC_BASE_URL",
    "MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL",
];

/// `absoluteHttpsUrl`
fn secure(address: &str, base: Option<&Url>) -> Option<Url> {
    if address.trim().is_empty() {
        return None;
    }
    let url = Url::options().base_url(base).parse(address).ok()?;
    let names_nobody = url.username().is_empty() && url.password().is_none_or(str::is_empty);
    (url.scheme() == "https" && names_nobody).then_some(url)
}

fn origin(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// The origins this business is found at.
#[derive(Clone, Debug)]
pub struct Addresses {
    /// The one the caller used. None for one that is not secure.
    own: Option<Url>,
    origins: Vec<String>,
}

impl Addresses {
    /// `pictures` are the settings of [`PICTURES`].
    pub fn new(own: &str, pictures: &[Option<String>]) -> Self {
        let own = secure(own, None).filter(|url| url.as_str() == format!("{}/", origin(url)));
        let pictures = pictures.iter().flatten();
        let pictures = pictures.filter_map(|address| secure(address, None));
        let origins = own.iter().map(origin);
        let mut told = Vec::new();
        for origin in origins.chain(pictures.map(|url| origin(&url))) {
            if !told.contains(&origin) {
                told.push(origin);
            }
        }
        Self { own, origins: told }
    }

    /// The origins, ours first.
    pub fn origins(self) -> Vec<String> {
        self.origins
    }

    /// The whole address of what is told as one of these origins' or, without an origin, as ours.
    pub fn of(&self, address: &str) -> Option<String> {
        let url = secure(address, self.own.as_ref())?;
        self.origins.contains(&origin(&url)).then(|| url.into())
    }

    /// The pictures of an item, each once.
    pub fn pictures(&self, item: &Value) -> Vec<String> {
        let list = |name: &str| item[name].as_array().into_iter().flatten();
        let assets = list("product_asset_sets").map(|asset| &asset["source"]["publicUrl"]);
        let told = list("image_urls").chain([&item["image_fallback"]["url"]]);
        let mut seen = HashSet::new();
        let found = told.chain(assets).filter_map(Value::as_str);
        let found = found.filter_map(|address| self.of(address));
        found.filter(|url| seen.insert(url.clone())).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn addresses(own: &str) -> Addresses {
        let pictures = ["https://pictures.example/cards", "http://plain.example"];
        Addresses::new(own, &pictures.map(|address| Some(address.to_owned())))
    }

    #[test]
    fn only_our_own_secure_addresses_are_told() {
        let ours = addresses("https://shop.example");
        for (address, expected) in [
            ("/items/a b", Some("https://shop.example/items/a%20b")),
            ("https://shop.example/x", Some("https://shop.example/x")),
            ("https://shop.example:443/x", Some("https://shop.example/x")),
            (
                "https://pictures.example/1.png",
                Some("https://pictures.example/1.png"),
            ),
            ("//pictures.example/1", Some("https://pictures.example/1")),
            ("https://pictures.example:444/1.png", None),
            ("http://shop.example/x", None),
            ("http://plain.example/x", None),
            ("https://plain.example/x", None),
            ("https://other.example/x", None),
            ("https://user@shop.example/x", None),
            ("https://:word@shop.example/x", None),
            ("data:image/png;base64,AAAA", None),
            (" ", None),
            ("", None),
        ] {
            assert_eq!(ours.of(address).as_deref(), expected, "{address}");
        }
        // Reached in plaintext, only whole addresses of the pictures are left.
        let local = addresses("http://localhost:6182");
        assert_eq!(local.of("/items/a"), None);
        assert_eq!(local.of("http://localhost:6182/items/a"), None);
        assert!(local.of("https://pictures.example/1.png").is_some());
    }

    #[test]
    fn a_picture_is_told_once_wherever_an_item_names_it() {
        let item = json!({
            "image_urls": ["https://pictures.example/2.png", "https://other.example/1.png", 7, "/1.png"],
            "image_fallback": { "url": "https://pictures.example/2.png" },
            "product_asset_sets": [
                null,
                { "source": { "publicUrl": "https://pictures.example/3.png" } },
                { "source": "https://pictures.example/4.png" },
            ],
        });
        assert_eq!(
            addresses("https://shop.example").pictures(&item),
            [
                "https://pictures.example/2.png",
                "https://shop.example/1.png",
                "https://pictures.example/3.png",
            ]
        );
        let bare = json!({ "image_urls": {}, "image_fallback": null });
        assert!(addresses("https://shop.example").pictures(&bare).is_empty());
    }
}
