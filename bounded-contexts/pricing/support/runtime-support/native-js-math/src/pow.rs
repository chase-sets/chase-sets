//! JavaScript's `**`. V8 answers some special cases itself and leaves the rest to
//! the C library. The one in Node's images answers as Arm's `pow` does with its
//! multiply-adds fused, which is how a processor with FMA runs it, so this port
//! fuses them too.
//!
//! The special cases are those of V8's `src/numbers/ieee754.cc`: Copyright 2011
//! the V8 project authors. All rights reserved. The conditions and the disclaimer
//! in `exp.rs` apply.
//!
//! The rest is a port of `math/pow.c` of Arm's Optimized Routines:
//!
//! Copyright (c) 2018-2020, Arm Limited.
//!
//! Permission is hereby granted, free of charge, to any person obtaining a copy
//! of this software and associated documentation files (the "Software"), to deal
//! in the Software without restriction, including without limitation the rights
//! to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//! copies of the Software, and to permit persons to whom the Software is
//! furnished to do so, subject to the following conditions:
//!
//! The above copyright notice and this permission notice shall be included in
//! all copies or substantial portions of the Software.
//!
//! THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//! IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//! FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//! AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//! LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//! OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//! SOFTWARE.

use super::tables::{EXP, LOG};

/// The bits of the smallest `z` in `x = 2^k z`.
const OFF: u64 = 0x3fe6_9555_0000_0000;
const LN2_HI: f64 = f64::from_bits(0x3fe6_2e42_fefa_3800);
const LN2_LO: f64 = f64::from_bits(0x3d2e_f357_93c7_6730);
const A: [f64; 7] = [
    -0.5,
    f64::from_bits(0xbfe5_5555_5555_5560),
    f64::from_bits(0x3fe0_0000_0000_0006),
    f64::from_bits(0x3fe9_9999_9959_554e),
    f64::from_bits(0xbfe5_5555_5529_a47a),
    f64::from_bits(0xbff2_495b_9b48_45e9),
    f64::from_bits(0x3ff0_002b_8b26_3fc3),
];
const INV_LN2: f64 = f64::from_bits(0x4067_1547_652b_82fe);
const NEG_LN2_HI: f64 = f64::from_bits(0xbf76_2e42_fefa_0000);
const NEG_LN2_LO: f64 = f64::from_bits(0xbd0c_f79a_bc9e_3b3a);
const SHIFT: f64 = f64::from_bits(0x4338_0000_0000_0000);
const C2: f64 = f64::from_bits(0x3fdf_ffff_ffff_fdbd);
const C3: f64 = f64::from_bits(0x3fc5_5555_5555_543c);
const C4: f64 = f64::from_bits(0x3fa5_5555_cf17_2b91);
const C5: f64 = f64::from_bits(0x3f81_1111_67a4_d017);

/// `x ** y`.
pub fn pow(x: f64, y: f64) -> f64 {
    if y.is_nan() || (y.is_infinite() && x.abs() == 1.0) {
        return f64::NAN;
    }
    if y == 2.0 {
        return x * x;
    }
    if y == 0.5 {
        return if x.is_infinite() {
            f64::INFINITY
        } else {
            (x + 0.0).sqrt()
        };
    }
    if y == 0.0 || x == 0.0 || !x.is_finite() || y.is_infinite() {
        // Every library answers these exactly.
        return x.powf(y);
    }
    if x > 0.0 {
        positive(x, y)
    } else if y.fract() != 0.0 {
        f64::NAN
    } else if y % 2.0 == 0.0 {
        positive(-x, y)
    } else {
        -positive(-x, y)
    }
}

/// `x^y` of a positive finite `x` and a finite `y` that is not zero.
fn positive(x: f64, y: f64) -> f64 {
    // |y| below 2^-65 answers 1; from 2^63 the answer has left the doubles.
    let size = y.to_bits() >> 52 & 0x7ff;
    if x == 1.0 || size < 0x3be {
        return 1.0;
    }
    if size >= 0x43e {
        return if (x > 1.0) == (y > 0.0) {
            f64::INFINITY
        } else {
            0.0
        };
    }
    let bits = if x < f64::MIN_POSITIVE {
        (x * f64::from_bits(0x4330_0000_0000_0000))
            .to_bits()
            .wrapping_sub(52 << 52)
    } else {
        x.to_bits()
    };
    let (log, tail) = log(bits);
    let product = y * log;
    exp(product, y.mul_add(tail, y.mul_add(log, -product)))
}

/// `log(x)` and the part of it that a double drops.
fn log(bits: u64) -> (f64, f64) {
    // x = 2^k z, and c is near the centre of the interval z falls in.
    let offset = bits.wrapping_sub(OFF);
    let [inv_c, log_c, log_c_tail] = LOG[(offset >> 45) as usize % LOG.len()].map(f64::from_bits);
    let k = (offset as i64 >> 52) as f64;
    let z = f64::from_bits(bits.wrapping_sub(offset & (0xfff << 52)));
    let r = z.mul_add(inv_c, -1.0);
    let t1 = k.mul_add(LN2_HI, log_c);
    let t2 = t1 + r;
    let lo1 = k.mul_add(LN2_LO, log_c_tail);
    let lo2 = t1 - t2 + r;
    let ar = A[0] * r;
    let ar2 = r * ar;
    let ar3 = r * ar2;
    let hi = t2 + ar2;
    let lo3 = r.mul_add(ar, -ar2);
    let lo4 = t2 - hi + ar2;
    let p = ar2.mul_add(
        ar2.mul_add(r.mul_add(A[6], A[5]), r.mul_add(A[4], A[3])),
        r.mul_add(A[2], A[1]),
    );
    let lo = ar3.mul_add(p, lo1 + lo2 + lo3 + lo4);
    let log = hi + lo;
    (log, hi - log + lo)
}

/// `e^(x + tail)`.
fn exp(x: f64, tail: f64) -> f64 {
    let size = x.to_bits() >> 52 & 0x7ff;
    // |x| below 2^-54, and from 1,024.
    if size < 0x3c9 {
        return 1.0;
    }
    if size >= 0x409 {
        return if x < 0.0 { 0.0 } else { f64::INFINITY };
    }
    // x = k ln 2 / 128 + r.
    let shifted = x.mul_add(INV_LN2, SHIFT);
    let index = shifted.to_bits();
    let k = shifted - SHIFT;
    let r = tail + k.mul_add(NEG_LN2_LO, k.mul_add(NEG_LN2_HI, x));
    let r2 = r * r;
    let [scale_tail, scale] = EXP[index as usize % EXP.len()];
    let scale = scale.wrapping_add(index << 45);
    let tmp = (r2 * r2).mul_add(
        r.mul_add(C5, C4),
        r2.mul_add(r.mul_add(C3, C2), r + f64::from_bits(scale_tail)),
    );
    if size >= 0x408 {
        return beyond(tmp, scale, index);
    }
    let scale = f64::from_bits(scale);
    tmp.mul_add(scale, scale)
}

/// `scale + scale * tmp` where |x| is 512 or more, so that the scale's own
/// exponent may have left its bits.
fn beyond(tmp: f64, scale: u64, index: u64) -> f64 {
    if index & 0x8000_0000 == 0 {
        let scale = f64::from_bits(scale.wrapping_sub(1009 << 52));
        return f64::from_bits(0x7f00_0000_0000_0000) * tmp.mul_add(scale, scale);
    }
    let scale = f64::from_bits(scale.wrapping_add(1022 << 52));
    let mut y = scale + scale * tmp;
    if y < 1.0 {
        // Round once, at the precision a subnormal keeps.
        let lo = scale - y + scale * tmp;
        let hi = 1.0 + y;
        y = hi + (1.0 - hi + y + lo) - 1.0;
    }
    f64::MIN_POSITIVE * y
}
