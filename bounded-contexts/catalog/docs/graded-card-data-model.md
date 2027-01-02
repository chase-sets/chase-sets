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

## Grading Companies And Their Grades

One company's words for a grade say something else on another company's slab, so each `Grade` Option applies only beside the companies that award it (`companiesAwarding` in `contracts/catalog-seed/ids.ts`, the Option's `appliesWhen` in Catalog). PSA, BGS, CGC, SGC, ACE and TAG share the worded grades. The companies below have plain numbers, and a name only for the higher of two 10s.

| Option | Company | Grades | Source |
| --- | --- | --- | --- |
| RCG | Revolution Card Grading | Crown Jewel 10, then 10 to 1 by halves | <https://revolutiongrading.com/grading-standards/> |
| BCCG | Beckett Collectors Club Grading | 10 to 1, whole numbers | <https://www.beckett.com/grading/faq>, as archived on 2019-11-14 |
| AGS | Automated Grading Systems | Legendary 10, then 10 to 1 by halves | <https://agscard.com/grading-standards> |
| FCG | Forensic Card Grading | 10 to 1 by halves | <https://fcggrading.com/> |

BCCG is Beckett's collector line. Beckett calls it completely separate from BGS: each of its levels covers a range of conditions, such as "Mint or better". Which number has which words, and the lowest number awarded, could not be confirmed from Beckett's own pages, so its Options say only the number.

eBay names RCG and BCCG as graders. It knows AGS and FCG only as "Other", so a listing becomes one of them here, or is matched to stock, only when its title names that company.

A price is kept per product, and the company and the grade are part of the product. A slab is therefore never priced from another company's sales. Without a current estimate of its own it has no market price to open at. Offers and asking prices for the very same product, and the seller's own rules, still count.

To add a company, add its Option with an `appliesWhen` on each grade it awards, and allow the new Options in every card Blueprint. Until `ids.ts` knows the Option, the eBay import and eBay listings leave its slabs out.

## Workbench Migration Note

Marketplace does not validate or rewrite the grading company or grade of graded stock, so a `Grading Company` or `Grade` Option added in Catalog can be listed without a code change. When a listing is created from stock with a certification number, Marketplace applies every [Certificate Number Format](../../marketplace/GLOSSARY.md#certificate-number-format) that the Listing Evidence Policy sets for the selected Options; where no rule sets one, any non-empty certification number is accepted. Stock without a number makes a draft that cannot be published until the seller sets one; a channel-only listing is refused without it. Existing listings are not checked again. Catalog and Inventory workbenches that create graded-card sellable stock must capture grading company and grade before enabling Marketplace listing creation, and should ask for the certification number then too. Stock with a number that breaks a format should remain in workbench review until corrected instead of being promoted into listing-ready supply.
