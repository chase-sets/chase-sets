//! Which of a seller's listings can become inventory, one item each
//! (`domain/listing-stock.ts`). A choice's key depends on the exact text of every fact, so
//! members stay in the incumbent's order.
use chase_sets_channels_ebay_listing_check_runner::{
    Refusal,
    census::{Graded, Item, Listing},
    condition,
    matching::Scope,
    sha256,
};
use chase_sets_channels_ebay_listing_label_runner::labels::{Skipped, skip};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    sync::LazyLock,
};

/// How often a seller's listings are read for this in a rolling day, apart from the checks
/// they ask for.
pub const READS_PER_DAY: i32 = 6;

const FORM: &str = "dim_seed_form";
const GRADED: &str = "chc_seed_form_graded";
const COMPANY: &str = "dim_seed_grading_company";
const GRADE: &str = "dim_seed_grade";

/// The words on the slab, as the catalog's own options have them.
pub(crate) const COMPANIES: [(&str, &str); 6] = [
    ("chc_seed_grading_company_psa", "PSA"),
    ("chc_seed_grading_company_bgs", "BGS"),
    ("chc_seed_grading_company_cgc", "CGC"),
    ("chc_seed_grading_company_sgc", "SGC"),
    ("chc_seed_grading_company_ace", "ACE"),
    ("chc_seed_grading_company_tag", "TAG"),
];
pub(crate) const GRADES: [(&str, &str); 13] = [
    ("chc_seed_grade_gem_mint_10", "Gem Mint 10"),
    ("chc_seed_grade_pristine_10", "Pristine 10"),
    ("chc_seed_grade_mint_95", "Mint 9.5"),
    ("chc_seed_grade_mint_9", "Mint 9"),
    ("chc_seed_grade_nm_mt_85", "NM-MT 8.5"),
    ("chc_seed_grade_nm_mt_8", "NM-MT 8"),
    ("chc_seed_grade_nm_7", "NM 7"),
    ("chc_seed_grade_ex_6", "EX 6"),
    ("chc_seed_grade_ex_5", "EX 5"),
    ("chc_seed_grade_vg_4", "VG 4"),
    ("chc_seed_grade_good_3", "Good 3"),
    ("chc_seed_grade_good_2", "Good 2"),
    ("chc_seed_grade_poor_1", "Poor 1"),
];

/// What the Catalog's own options say of a slab (`slabOptions`).
pub fn slab_options(company: &str, grade: &str) -> [Value; 3] {
    [(FORM, GRADED), (COMPANY, company), (GRADE, grade)]
        .map(|(dimension, option)| json!({ "dimensionId": dimension, "optionId": option }))
}

/// `SlabGrade`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grade {
    pub option_id: &'static str,
    pub label: &'static str,
}

/// Who graded a card, and what eBay's grade can mean: usually one, and two for a 10.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slab {
    pub company_id: &'static str,
    pub company: &'static str,
    pub grades: Vec<Grade>,
}

/// eBay's words for a slab, back to the company and grades they can mean.
static SLABS: LazyLock<HashMap<String, Slab>> = LazyLock::new(|| {
    let mut slabs: HashMap<String, Slab> = HashMap::new();
    for (company_id, company) in COMPANIES {
        for (option_id, label) in GRADES {
            let options = [(COMPANY, company_id), (GRADE, option_id)];
            let options = options.map(|(name, option)| (name.to_owned(), option.to_owned()));
            let Some(stated) = condition::of(&options, true) else {
                continue;
            };
            let key = condition::key(&stated.condition, &stated.descriptors);
            let slab = slabs.entry(key).or_insert_with(|| Slab {
                company_id,
                company,
                grades: Vec::new(),
            });
            slab.grades.push(Grade { option_id, label });
        }
    }
    slabs
});

/// A live listing of one graded card, which can become one inventory item (`StockChoice`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    /// Names exactly this listing as eBay showed it.
    pub key: String,
    pub listing_id: String,
    pub title: Option<String>,
    pub price_usd: String,
    pub certificate: String,
    #[serde(flatten)]
    pub slab: Slab,
}

/// What the seller chooses from (`StockList`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct List {
    pub proof: String,
    pub choices: Vec<Choice>,
    pub skipped: Vec<Skipped>,
}

fn digest(value: &impl Serialize) -> Result<String, Refusal> {
    let text = serde_json::to_string(value).map_err(|_| Refusal::Incomplete)?;
    Ok(sha256(&text))
}

/// What a listing says of a slab: its certificate, and the item it is on.
fn slab(listing: &Listing) -> Option<(&str, &Item)> {
    let item = listing.items.first()?;
    let certificate = condition::identifying(item.certificate.as_deref())?;
    (item.graded == Graded::Complete).then_some((certificate, item))
}

fn known(item: &Item) -> Option<&'static Slab> {
    SLABS.get(item.condition.as_deref().unwrap_or_default())
}

/// A price a draft listing can have.
fn sellable(price: &str) -> bool {
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let (whole, cents) = price.split_once('.').unwrap_or((price, "0"));
    (1..=10).contains(&whole.len())
        && (1..=2).contains(&cents.len())
        && digits(whole)
        && digits(cents)
        && price.bytes().any(|byte| matches!(byte, b'1'..=b'9'))
}

/// Sorts a seller's live listings into slabs that can become inventory and those that can't,
/// with the reason (`judgeStockListings`). `single` are those eBay says have no variations.
pub fn judge(
    scope: &Scope,
    listings: &[Listing],
    single: &BTreeSet<String>,
) -> Result<List, Refusal> {
    // Every listing of a certificate counts, also one that is left out.
    let identity = |certificate, item| (known(item).map(|slab| slab.company), certificate);
    let mut copies: HashMap<(Option<&str>, &str), usize> = HashMap::new();
    for (certificate, item) in listings.iter().filter_map(slab) {
        *copies.entry(identity(certificate, item)).or_default() += 1;
    }
    let alone = |certificate, item| copies.get(&identity(certificate, item)) == Some(&1);
    let mut choices = Vec::new();
    let mut skipped = Vec::new();
    for listing in listings {
        let judged = if listing.format.as_deref() != Some("FIXED_PRICE") {
            Err("format")
        } else if listing.marketplace.as_deref() != Some("EBAY_US") {
            Err("marketplace")
        } else if listing.on_hold {
            Err("on-hold")
        } else if listing.items.len() != 1 || !single.contains(&listing.listing_id) {
            Err("variations")
        } else if listing.lot_size.is_some_and(|size| size != 1) {
            Err("lot")
        } else {
            slab(listing)
                .ok_or("not-a-slab")
                .and_then(|(certificate, item)| {
                    let slab = known(item).ok_or("grading")?;
                    if item.quantity != Some(1) {
                        return Err("quantity");
                    }
                    let price = item.price_usd.as_deref().filter(|price| sellable(price));
                    let price = price.ok_or("price")?;
                    if !alone(certificate, item) {
                        return Err("duplicate");
                    }
                    Ok((certificate, slab, price))
                })
        };
        match judged {
            Err(reason) => skip(&mut skipped, reason, listing),
            Ok((certificate, slab, price)) => choices.push(Choice {
                key: digest(&(&scope.binding_id, scope.setup_generation, listing))?,
                listing_id: listing.listing_id.clone(),
                title: listing.title.clone(),
                price_usd: price.to_owned(),
                certificate: certificate.to_owned(),
                slab: slab.clone(),
            }),
        }
    }
    let keys: Vec<&str> = choices.iter().map(|choice| choice.key.as_str()).collect();
    Ok(List {
        proof: digest(&(&scope.binding_id, keys))?,
        choices,
        skipped,
    })
}
