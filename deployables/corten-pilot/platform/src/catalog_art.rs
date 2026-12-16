//! Eligibility for a featured catalog image. The configured marketplace identifies the
//! environment; neither the request Host nor a returned URL gets to select the CDN.
/// Only catalog-approved rehosts may be featured outside the results list.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct SourcePolicy {
    approval: Option<String>,
}

impl SourcePolicy {
    pub fn approved(&self) -> bool {
        self.approval.as_deref() == Some("catalog-owned-rehost-approved")
    }
}

pub fn promoted(marketplace: &str, url: &str) -> bool {
    let Some(host) = marketplace.trim_end_matches('/').strip_prefix("https://marketplace.") else {
        return false;
    };
    if !matches!(host, "chasesets.com" | "staging.chasesets.com") {
        return false;
    }
    let Some(path) = url.strip_prefix(&format!("https://assets.{host}/catalog/")) else {
        return false;
    };
    // No credentials, signed URLs, traversal, or extra srcset candidates.
    path.ends_with(".webp")
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
        && path.bytes().all(|b| b.is_ascii_alphanumeric() || b"/_-.".contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_display_files_from_the_configured_environment() {
        let market = "https://marketplace.chasesets.com";
        let url = "https://assets.chasesets.com/catalog/items/cat_001/product-image/search-card-160w-1x.webp";
        assert!(promoted(market, url));
        for bad in [
            url.replace("assets.", "assets.staging."),
            url.replace("assets.", "user@assets."),
            url.replace("/catalog/", "/listing-photos/"),
            url.replace("/items/", "/../"),
            format!("{url}?signed=yes"),
            format!("{url},https://example.org/file.webp"),
        ] {
            assert!(!promoted(market, &bad));
        }
        assert!(!promoted("http://localhost", url));
        assert!(promoted("https://marketplace.staging.chasesets.com", &url.replace("assets.", "assets.staging.")));
    }
}
