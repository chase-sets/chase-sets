//! The scope registry's contract (`scope-registry/domain/contract.ts`), as far as
//! discovery reads it.
use crate::text;

/// The language a scope record stands for when it records none.
pub const UNQUALIFIED: &str = "en";

/// `CatalogScopeProductDomain`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Domain {
    Pokemon,
    Magic,
    Yugioh,
    OnePiece,
    Lorcana,
}

impl Domain {
    /// `normalizeCatalogScopeProductDomain`.
    pub fn named(name: &str) -> Option<Self> {
        Some(match text::key(name).as_str() {
            "pokemon" => Self::Pokemon,
            "magic" | "mtg" => Self::Magic,
            "yugioh" => Self::Yugioh,
            "one-piece" => Self::OnePiece,
            "lorcana" => Self::Lorcana,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pokemon => "pokemon",
            Self::Magic => "magic",
            Self::Yugioh => "yugioh",
            Self::OnePiece => "one-piece",
            Self::Lorcana => "lorcana",
        }
    }

    /// The kind of its narrowest scope records (`leafReferenceTypeKey`).
    pub fn leaf(self) -> Kind {
        match self {
            Self::Pokemon => Kind::Expansion,
            _ => Kind::Set,
        }
    }

    /// Whether it keeps one scope record for each language edition
    /// (`selectLeavesByLanguageEdition`).
    pub fn by_edition(self) -> bool {
        self == Self::Pokemon
    }

    /// The languages discovery asks for, `UNQUALIFIED` first
    /// (`discoveryLanguageCodes`).
    pub fn languages(self) -> &'static [&'static str] {
        match self {
            Self::Pokemon => &[UNQUALIFIED, "ja"],
            _ => &[UNQUALIFIED],
        }
    }
}

/// What an observation or a scope record is one of
/// (`ProviderScopeObservationKind`, `CatalogScopeRecordKind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Of observations only.
    Language,
    ProductLine,
    Series,
    Expansion,
    Set,
}

impl Kind {
    pub fn named(name: &str) -> Option<Self> {
        Some(match name {
            "language" => Self::Language,
            "product-line" => Self::ProductLine,
            "series" => Self::Series,
            "expansion" => Self::Expansion,
            "set" => Self::Set,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Language => "language",
            Self::ProductLine => "product-line",
            Self::Series => "series",
            Self::Expansion => "expansion",
            Self::Set => "set",
        }
    }
}
