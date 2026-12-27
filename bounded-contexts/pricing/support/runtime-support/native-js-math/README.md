# Pricing JavaScript maths

`exp`, `log` and `pow` answer what `Math.exp`, `Math.log` and `**` answer in Node
24 on x86-64 Linux, to the last bit. Pricing's native crates use them because the C
libraries Rust links give another last bit for some arguments, and one bit can move
a price by a cent and change every id that hashes one.

- `exp` and `log` are V8's own, which it takes from fdlibm. They answer the same on
  every machine.
- V8 leaves `**` to the C library. `pow` is a port of `pow.c` of Arm's Optimized
  Routines, with the tables of `pow_log_data.c` and `exp_data.c`, and fuses the
  multiply-adds that the library of Node's images fuses on a processor with FMA. On
  Windows, and on a processor without FMA, Node itself answers a few `**` in 10,000
  with another last bit.

`src/exp.rs` and `src/log.rs` carry the notices of fdlibm and V8 (BSD, three
clauses), and `src/pow.rs` and `src/tables.rs` that of Arm (MIT). `src/pow.rs` also
names V8 for the special cases it takes from there.

`cargo test` pins recorded answers. The Vitest file beside this crate compares a
million calls of each with the Node that runs it:

```sh
cargo build --release --locked --example pricing_js_math_parity
PRICING_JS_MATH_PARITY_BINARY=<absolute path of the example> \
  pnpm vitest run support/runtime-support/js-math-native-parity.test.ts
```
