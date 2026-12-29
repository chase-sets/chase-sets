# Graded Card Data Model

Graded and raw cards share a catalog item when they are the same printed card. The catalog item owns identity facts such as card name, set, card number, rarity, language, artist, and release year.

Sellable card form is modeled as catalog product resolution:

- `Form = Raw` requires `Condition`.
- `Form = Graded` requires `Grading Company` and `Grade`.
- Sealed products do not use card condition or grading dimensions.

Inventory attaches [Graded Item Details](../../inventory/GLOSSARY.md#graded-item-details), the `gradedCard` snapshot, to graded stock; that glossary entry holds the rule for reading it. Catalog owns the `Grading Company` and `Grade` Options, and the snapshot's `gradingCompany` and `grade` are display copies of the selected Options' labels, written only by Inventory from the selection. Inventory owns the evidence about one graded copy, because certification number and population snapshots belong to a specific copy, not to the printed card:

- `certificationNumber`
- `population.populationAtGrade` when available
- `population.populationHigher` when available
- `population.source` and `population.asOf` when available
- `conditionDescriptors`

Marketplace listings project the inventory graded card details as nullable `graded_card` data. Raw cards and sealed products keep `graded_card = null`, so existing raw-card flows continue to work without duplicated catalog items.

## Workbench Migration Note

Marketplace does not validate or rewrite the grading company or grade of graded stock, so a `Grading Company` or `Grade` Option added in Catalog can be listed without a code change. When a listing is created from stock with a certification number, Marketplace applies every [Certificate Number Format](../../marketplace/GLOSSARY.md#certificate-number-format) that the Listing Evidence Policy sets for the selected Options; where no rule sets one, any non-empty certification number is accepted. Stock without a number makes a draft that cannot be published until the seller sets one; a channel-only listing is refused without it. Existing listings are not checked again. Catalog and Inventory workbenches that create graded-card sellable stock must capture grading company and grade before enabling Marketplace listing creation, and should ask for the certification number then too. Stock with a number that breaks a format should remain in workbench review until corrected instead of being promoted into listing-ready supply.
