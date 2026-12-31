//! A row matched to the Catalog and to where its stock goes, and what its seller has
//! to correct before it is stocked (`validateRow` of api/runtime.ts).
use crate::{
    gate::{self, Gate, Hold, Link},
    selection::{self, Choice, Malformed, Product, SCHEMA, Schema},
    snapshot::{Intent, Reference, SourceRow},
    validation::{
        Import, Resolution, Terms, Validated, ambiguous, candidates, choices, clean, gtin, located,
        quantity, references, seller_sku, unknown, unmapped,
    },
};
use std::future::Future;

/// What Inventory's copy of a Catalog Item says of its Products.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub active: bool,
    pub schema: Option<Schema>,
}

/// A Catalog Item, and the options a reference names with it.
pub type Mapping = (String, Vec<Choice>);

/// Where a row is looked up: in its seller's own links, mappings and storage
/// locations, and in Inventory's copy of the Catalog.
pub trait Records {
    type Error;

    /// The seller's links of these TCGplayer SKUs, in any order.
    fn links(&mut self, skus: &[String]) -> impl Future<Output = Result<Vec<Link>, Self::Error>>;
    /// The item of a barcode of 14 digits.
    fn by_barcode(
        &mut self,
        gtin: &str,
    ) -> impl Future<Output = Result<Option<String>, Self::Error>>;
    /// What the seller mapped a SKU of their own to, the latest first.
    fn by_sku(&mut self, sku: &str) -> impl Future<Output = Result<Vec<Mapping>, Self::Error>>;
    fn by_product(
        &mut self,
        reference: &Reference,
    ) -> impl Future<Output = Result<Option<Mapping>, Self::Error>>;
    fn by_item(
        &mut self,
        reference: &Reference,
    ) -> impl Future<Output = Result<Option<String>, Self::Error>>;
    fn item(&mut self, id: &str) -> impl Future<Output = Result<Option<Item>, Self::Error>>;
    /// The id and name of each storage location the seller has not archived.
    fn locations(&mut self) -> impl Future<Output = Result<Vec<(String, String)>, Self::Error>>;
    /// Whether a storage location is archived. None for one that is not the seller's.
    fn archived(
        &mut self,
        location: &str,
    ) -> impl Future<Output = Result<Option<bool>, Self::Error>>;
}

/// What a row is matched to, and by which of its references.
struct Target {
    reference: Option<Reference>,
    item: Option<String>,
    choices: Vec<Choice>,
    resolution: Resolution,
}

impl Target {
    fn found(&mut self, item: String) {
        self.item = Some(item);
        self.resolution = Resolution::Resolved;
    }

    /// Tries the row's references in turn. Returns why none of them names an item.
    async fn find<R: Records>(
        &mut self,
        row: &SourceRow,
        references: &[Reference],
        records: &mut R,
    ) -> Result<Option<String>, R::Error> {
        let mut refusal = None;
        for reference in candidates(references) {
            let named = || Some(reference.clone());
            match reference.intent {
                Some(Intent::Gtin) => {
                    let Some(gtin) = gtin(&reference.key) else {
                        continue;
                    };
                    self.reference = named();
                    if let Some(item) = records.by_barcode(&gtin).await? {
                        self.found(item);
                        return Ok(None);
                    }
                }
                Some(Intent::AccountSku) => {
                    self.reference = named();
                    let Some(sku) = seller_sku(reference, row) else {
                        continue;
                    };
                    let mut mappings = records.by_sku(&sku).await?;
                    if mappings.len() > 1 {
                        return Ok(Some(ambiguous(&sku, &mappings)));
                    }
                    if let Some((item, choices)) = mappings.pop() {
                        self.choices = choices;
                        self.found(item);
                        return Ok(None);
                    }
                    refusal = Some(unmapped(&sku));
                }
                intent => {
                    if intent != Some(Intent::CatalogItem)
                        && let Some((item, choices)) = records.by_product(reference).await?
                    {
                        self.reference = named();
                        self.choices = choices;
                        self.found(item);
                        return Ok(None);
                    }
                    if intent != Some(Intent::Product)
                        && let Some(item) = records.by_item(reference).await?
                    {
                        self.reference = named();
                        self.found(item);
                        return Ok(None);
                    }
                }
            }
        }
        Ok(Some(refusal.unwrap_or_else(|| unknown(references))))
    }

    /// `validateImportProduct`: the Product its choices name, which has to be the one
    /// the source names if that names one.
    fn product(&self, item: Option<&Item>, source: Option<&str>) -> Result<Product, String> {
        let id = self.item.as_ref().ok_or("Catalog item id is required.")?;
        let item = item.ok_or("Catalog item was not found.")?;
        if !item.active {
            return Err("Catalog item must be active.".into());
        }
        let product = selection::product(id, item.schema.as_ref(), &self.choices)?;
        if source.is_some_and(|source| source != product.id) {
            let stale = "The source Product no longer matches the current Catalog selection.";
            return Err(stale.into());
        }
        Ok(product)
    }
}

/// What a row comes to, as its seller's records and the Catalog stand. `chosen` are the options its
/// seller picked for it: then they stand as they are, whatever its columns say.
pub async fn validate<R: Records>(
    row: &SourceRow,
    import: Import,
    chosen: Option<&[Choice]>,
    records: &mut R,
) -> Result<Validated, R::Error> {
    if let Some(skipped) = Validated::skipped(row) {
        return Ok(skipped);
    }
    let references = references(row);
    let mut errors = Vec::new();
    let quantity = quantity(row, import.mode, &mut errors);
    let item = clean(row, "catalogItemId").map(str::to_owned);
    let mut target = Target {
        reference: references.first().cloned(),
        resolution: match item {
            Some(_) => Resolution::Native,
            None => Resolution::Unresolved,
        },
        item,
        choices: chosen.map_or_else(|| choices(row), <[Choice]>::to_vec),
    };
    // The seller's own SKU links are exact, so they decide before any looser
    // reference, and a row may name no other product than theirs.
    let links = records.links(&gate::skus(&references)).await?;
    let gate = Gate::of(&references, &links);
    match &gate {
        Gate::Held { reference, .. } => target.reference = Some(reference.clone()),
        _ if target.item.is_some() || references.is_empty() => {}
        Gate::Linked {
            reference,
            item,
            choices,
            ..
        } => {
            target.reference = Some(reference.clone());
            target.choices.clone_from(choices);
            target.found(item.clone());
        }
        Gate::Unlinked => errors.extend(target.find(row, &references, records).await?),
    }

    let item = match &target.item {
        Some(id) => records.item(id).await?,
        None => None,
    };
    let active = item.as_ref().filter(|item| item.active && chosen.is_none());
    if let Some(schema) = active.and_then(|item| item.schema.as_ref()) {
        match schema.recognize(&target.choices, row) {
            Ok(choices) => target.choices = choices,
            Err(Malformed) => errors.push(SCHEMA.into()),
        }
    }
    let source = clean(row, "productId").filter(|_| chosen.is_none());
    let product = target.product(item.as_ref(), source);
    let named = product.as_ref().ok().map(|product| product.id.as_str());
    let hold = gate.refuses(target.item.as_deref(), named);
    // The reason of the seller's own link goes before what is said of any product.
    errors.extend(hold.map(|hold| hold.message().to_owned()));
    let (product, choices, resolution) = match product {
        Ok(Product { id, choices }) => (Some(id), choices, target.resolution),
        Err(refusal) => {
            errors.push(refusal);
            (None, target.choices, Resolution::Unresolved)
        }
    };

    let mut location = clean(row, "storageLocationId").map(str::to_owned);
    if location.is_none() {
        let found = match clean(row, "storageLocation") {
            Some(name) => located(name, &records.locations().await?),
            None => Err("storageLocationId or defaultStorageLocationId is required.".into()),
        };
        match found {
            Ok(id) => location = Some(id),
            Err(refusal) => errors.push(refusal),
        }
    }
    if let Some(id) = &location {
        match records.archived(id).await? {
            Some(false) => {}
            Some(true) => errors.push("Storage location is archived.".into()),
            None => errors.push("Storage location was not found.".into()),
        }
    }
    let terms = Terms::read(row, import, quantity.shown(), &mut errors);
    Ok(Validated {
        reference: target.reference,
        total: quantity.shown(),
        quantity,
        resolution,
        item: target.item,
        product,
        choices,
        location,
        terms,
        sku: clean(row, "sellerSku").map(str::to_owned),
        note: clean(row, "rowNote").map(str::to_owned),
        errors,
        held: hold.is_some_and(Hold::waits),
    })
}
