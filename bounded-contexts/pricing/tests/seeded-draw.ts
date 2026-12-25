/** Mulberry32: one seed always draws the same values. */
export function drawFrom(seed: number) {
  let state = seed >>> 0;
  const bits = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return (mixed ^ (mixed >>> 14)) >>> 0;
  };
  /** Every bit of a double's fraction, so that roundings differ where they can. */
  const real = () => (bits() * 2 ** 21 + (bits() >>> 11)) / 2 ** 53;
  const between = (minimum: number, maximum: number) => minimum + real() * (maximum - minimum);
  const int = (minimum: number, maximum: number) => minimum + Math.floor(real() * (maximum - minimum + 1));
  const pick = <Item>(items: readonly Item[]): Item => items[int(0, items.length - 1)]!;
  return {
    chance: (probability: number) => real() < probability,
    between,
    int,
    /** Evenly over orders of magnitude. */
    spread: (minimum: number, maximum: number) => Math.exp(between(Math.log(minimum), Math.log(maximum))),
    pick,
    many: <Item>(count: number, make: (index: number) => Item): Item[] =>
      Array.from({ length: count }, (_, index) => make(index)),
    shuffled: <Item>(items: readonly Item[]): Item[] =>
      items
        .map((item) => ({ item, at: bits() }))
        .sort((left, right) => left.at - right.at)
        .map(({ item }) => item),
    /** A number at the precision a seller types, or at every digit a double has. */
    decimal: (value: number) =>
      pick([Math.round(value), Math.round(value * 10) / 10, Math.round(value * 100) / 100, value]),
  };
}
