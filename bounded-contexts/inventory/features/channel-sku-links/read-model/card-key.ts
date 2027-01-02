/**
 * SQL that says which Catalog cards a TCGplayer listing resembles. The key only picks which card's
 * TCGplayer product the seller's connector reads next; that product's own SKU list then proves or
 * refuses the link, so a loose key costs a read and never makes a match. Every function used is
 * immutable, so the same expression backs the links' generated column and the Catalog mirror's index.
 */

/** Lowercase words without accents or punctuation, so `Poké Ball` and `Poke Ball` read alike. */
export function cardWordsSql(value: string): string {
  return `btrim(regexp_replace(translate(lower(${value}), 'àáâãäåçèéêëìíîïñòóôõöùúûüý', 'aaaaaaceeeeiiiinooooouuuuy'), '[^a-z0-9]+', ' ', 'g'))`;
}

/**
 * A card is keyed by its name's first word and its number's last digits before any set total
 * (`Weedle (2)` numbered `2/181` and `Weedle 2` numbered `002` agree); a product without a number,
 * such as a sealed one, by its whole name. Null when the name has no usable words.
 */
export function cardKeySql(name: string, number: string): string {
  const words = cardWordsSql(name);
  const digits = `substring(split_part(${number}, '/', 1) from '([0-9]+)[^0-9]*$')`;
  return `(CASE WHEN ${digits} IS NULL
    THEN NULLIF(regexp_replace(${words}, ' sealed product$', ''), '')
    ELSE NULLIF(split_part(${words}, ' ', 1), '') || '|' || regexp_replace(${digits}, '^0+([0-9])', '\\1') END)`;
}

/** A TCGplayer set name's own words, without its series prefix (`SV08: Surging Sparks`, `SM - Team Up`). */
export function setWordsSql(setName: string): string {
  return cardWordsSql(`regexp_replace(${setName}, '^.*(: | - )', '')`);
}

/** A card number's last digits before any set total, without leading zeros: `103/108` and `103` agree. */
export function cardDigitsSql(number: string): string {
  return `regexp_replace(substring(split_part(${number}, '/', 1) from '([0-9]+)[^0-9]*$'), '^0+([0-9])', '\\1')`;
}
