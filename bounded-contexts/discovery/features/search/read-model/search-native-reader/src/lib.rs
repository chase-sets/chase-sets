//! Unwired Discovery item search. Only complete planner-authored search reads
//! can reach the session; bulk-cart schema and intermediate SQL cannot.
#[cfg(feature = "native-postgres")]
mod admission;
#[cfg(feature = "native-postgres")]
pub mod postgres;

use chase_sets_discovery_search_paging::lexical::StatementKind::{self, *};

pub const SEARCH_READS: [StatementKind; 14] = [
    LexicalPage,
    LexicalTotal,
    CategoryCounts,
    FacetSummary,
    FieldFacetValues,
    ReferenceFacetValues,
    DimensionFacetValues,
    MarketDimensionFacetValues,
    StructuredPoint,
    MarketSummary,
    CorrectionTerms,
    CatalogOptions,
    ServedSetCodes,
    SemanticCandidates,
];

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_read_has_a_distinct_receipt_bit() {
        let bits = SEARCH_READS
            .iter()
            .fold(0u16, |bits, kind| bits | (1 << *kind as usize));
        assert_eq!(bits.count_ones(), SEARCH_READS.len() as u32);
    }
}
