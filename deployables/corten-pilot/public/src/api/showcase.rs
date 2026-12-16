//! The public Discovery read only. No listing evidence, compatibility URLs or card backs.
use super::{ApiError, Caller};
use serde::Deserialize;

#[derive(Deserialize)]
struct Page {
    items: Vec<Item>,
}

#[derive(Deserialize)]
struct Item {
    catalog_item_id: String,
    slug: String,
    title: String,
    subtitle: Option<String>,
    blueprint_name: Option<String>,
    #[serde(default)]
    product_asset_sets: Vec<AssetSet>,
}

#[derive(Deserialize)]
struct AssetSet {
    #[serde(rename = "sourcePolicy")]
    source_policy: Option<platform::catalog_art::SourcePolicy>,
    variants: Vec<Variant>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Variant {
    role: String,
    public_url: String,
    width: u32,
    height: u32,
}

#[derive(Clone)]
pub struct Print {
    pub title: String,
    pub subtitle: String,
    pub slug: String,
    pub src: String,
    pub srcset: String,
    pub width: u32,
    pub height: u32,
}

impl Page {
    fn prints(self, marketplace: &str) -> Vec<Print> {
        let mut seen = std::collections::HashSet::new();
        self.items
            .into_iter()
            .filter_map(|item| {
                let subtitle = item.subtitle?;
                let blueprint = item.blueprint_name?;
                let launch_product =
                    [" Card Single", " Card Print", " Sealed Product"].into_iter().any(|kind| blueprint.ends_with(kind));
                if !launch_product
                    || item.catalog_item_id.trim().is_empty()
                    || item.slug.trim().is_empty()
                    || item.title.trim().is_empty()
                    || subtitle.trim().is_empty()
                {
                    return None;
                }
                let mut images = item.product_asset_sets.into_iter().find_map(|set| {
                    if !set.source_policy.as_ref()?.approved() {
                        return None;
                    }
                    let variants: Vec<_> = set
                        .variants
                        .into_iter()
                        .filter(|v| {
                            v.role == "search-card"
                                && v.width > 0
                                && v.height > 0
                                && platform::catalog_art::promoted(marketplace, &v.public_url)
                        })
                        .collect();
                    (!variants.is_empty()).then_some(variants)
                })?;
                if !seen.insert(item.catalog_item_id) {
                    return None;
                }
                images.sort_by_key(|v| v.width);
                images.dedup_by_key(|v| v.width);
                let srcset = images.iter().map(|v| format!("{} {}w", v.public_url, v.width)).collect::<Vec<_>>().join(", ");
                let image = images.into_iter().next()?;
                Some(Print {
                    title: item.title,
                    subtitle,
                    slug: item.slug,
                    src: image.public_url,
                    srcset,
                    width: image.width,
                    height: image.height,
                })
            })
            .take(3)
            .collect()
    }
}

pub async fn prints(api: &Caller<'_>, marketplace: &str) -> Result<Vec<Print>, ApiError> {
    let page = api.read::<Page>("/api/marketplace/items?sort=newest&limit=24", "discovery").await?;
    Ok(page.prints(marketplace))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_exact_public_prints_from_a_single_asset_set_are_featured() {
        let base = "https://assets.chasesets.com/catalog/items/cat_001/product-image";
        let print = json!({
            "catalog_item_id": "cat_001", "slug": "bulbasaur", "title": "Bulbasaur",
            "subtitle": "Base Set 44/102", "blueprint_name": "Pokemon Card Single",
            "image_urls": ["https://example.org/compat.webp"],
            "product_asset_sets": [{"sourcePolicy":{"approval":"catalog-owned-rehost-approved"},"variants": [
                {"role":"search-card","publicUrl":format!("{base}/large.webp"),"width":320,"height":448},
                {"role":"search-card","publicUrl":format!("{base}/small.webp"),"width":160,"height":224},
                {"role":"source","publicUrl":format!("{base}/source.webp"),"width":960,"height":1344}
            ]}]
        });
        let mut wrong = print.clone();
        wrong["blueprint_name"] = json!("Pokemon Apparel");
        let mut back = print.clone();
        back["product_asset_sets"] = json!([]);
        back["image_fallback"] = json!({"usage":"permanent","url":format!("{base}/back.webp")});
        let mut unapproved = print.clone();
        unapproved["product_asset_sets"][0]["sourcePolicy"] = json!({"approval":"pending"});
        let mut unknown = print.clone();
        unknown["product_asset_sets"][0]["sourcePolicy"] = json!(null);
        let mut sealed = print.clone();
        sealed["blueprint_name"] = json!("Pokemon Sealed Product");
        sealed["catalog_item_id"] = json!("cat_box");
        sealed["title"] = json!("Surging Sparks Booster Box");
        sealed["subtitle"] = json!("Surging Sparks");
        sealed["slug"] = json!("surging-sparks-booster-box");
        let box_url = "https://assets.chasesets.com/catalog/items/cat_box/product-image/box.webp";
        sealed["product_asset_sets"][0]["variants"] = json!([
            {"role":"search-card","publicUrl":box_url,"width":448,"height":320}
        ]);
        let mut private_box = sealed.clone();
        private_box["product_asset_sets"][0]["sourcePolicy"] = json!({"approval":"pending"});
        let denied: Page = serde_json::from_value(json!({"items":[wrong,back,unapproved,unknown,private_box]})).unwrap();
        assert!(denied.prints("https://marketplace.chasesets.com").is_empty());
        let page: Page = serde_json::from_value(json!({"items":[print,print,sealed]})).unwrap();
        let prints = page.prints("https://marketplace.chasesets.com");
        assert_eq!(prints.len(), 2);
        assert_eq!(prints[1].slug, "surging-sparks-booster-box");
        assert_eq!(prints[1].src, box_url);
        assert_eq!((prints[1].width, prints[1].height), (448, 320));
        assert_eq!(prints[0].slug, "bulbasaur");
        assert_eq!(prints[0].srcset, format!("{base}/small.webp 160w, {base}/large.webp 320w"));
    }
}
