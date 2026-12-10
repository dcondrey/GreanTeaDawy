//! Band-limited resampling (resample.js): a Blackman windowed-sinc low-pass then Catmull-Rom interpolation when
//! shrinking, a tabulated windowed-sinc interpolator when stretching, then a smooth gain dip wherever band-limiting
//! pushed a peak past the input's (keepUnder). Channels are planar. Filter tables are f32 as in the JS
//! (Float32Array); sums are f64 in the JS order.
use crate::{js_round, peak_abs};
use crate::mem::{slice, slice_mut};
use std::f64::consts::PI;

/// Catmull-Rom at fractional position p; a missing or NaN neighbour counts as 0 (JS `c[i] || 0`).
#[inline]
fn cubic_at(c: &[f32], p: f64) -> f64 {
    let i = p.floor() as i64;
    let t = p - i as f64;
    let last = c.len() as i64 - 1;
    let at = |j: i64| -> f64 {
        if j < 0 || j > last {
            return 0.0;
        }
        let v = c[j as usize] as f64;
        if v.is_nan() {
            0.0
        } else {
            v
        }
    };
    let y0 = at((i - 1).max(0));
    let y1 = at(i);
    let y2 = at(last.min(i + 1));
    let y3 = at(last.min(i + 2));
    y1 + 0.5
        * t
        * (y2 - y0 + t * (2.0 * y0 - 5.0 * y1 + 4.0 * y2 - y3 + t * (3.0 * (y1 - y2) + y3 - y0)))
}

fn taps_for(ratio: f64) -> usize {
    (2.0 * js_round(16.0 / ratio) + 1.0).max(63.0).min(255.0) as usize
}

/// lowpassChannels for one channel: the Blackman windowed sinc at `cutoff`, the edge sample held past the ends.
fn lowpass(c: &[f32], h: &[f32], out: &mut [f32]) {
    let n = c.len();
    let taps = h.len();
    let mid = (taps - 1) / 2;
    let edge = |i: usize| -> f64 {
        let mut acc = 0.0;
        for k in 0..taps {
            let j = i as i64 + k as i64 - mid as i64;
            let j = if j < 0 {
                0
            } else if j >= n as i64 {
                n - 1
            } else {
                j as usize
            };
            acc += h[k] as f64 * c[j] as f64;
        }
        acc
    };
    let lo = mid.min(n);
    let hi = if n > mid { n - mid } else { 0 }.max(lo);
    for i in 0..lo {
        out[i] = edge(i) as f32;
    }
    // Interior: four outputs at a time, each summed over the taps in order (independent add chains, same values).
    let mut i = lo;
    while i + 4 <= hi {
        let mut s = [0f64; 4];
        let base = &c[i - mid..i - mid + taps + 3];
        for (k, &hk) in h.iter().enumerate() {
            let hk = hk as f64;
            let b = &base[k..k + 4];
            s[0] += hk * b[0] as f64;
            s[1] += hk * b[1] as f64;
            s[2] += hk * b[2] as f64;
            s[3] += hk * b[3] as f64;
        }
        for l in 0..4 {
            out[i + l] = s[l] as f32;
        }
        i += 4;
    }
    while i < hi {
        let mut acc = 0.0;
        for k in 0..taps {
            acc += h[k] as f64 * c[i + k - mid] as f64;
        }
        out[i] = acc as f32;
        i += 1;
    }
    for i in hi.max(lo)..n {
        out[i] = edge(i) as f32;
    }
}

fn lowpass_kernel(cutoff: f64, taps: usize) -> Vec<f32> {
    let mut h = vec![0f32; taps];
    let mid = (taps - 1) as f64 / 2.0;
    let mut sum = 0.0;
    for k in 0..taps {
        let x = k as f64 - mid;
        let sinc = if x == 0.0 {
            2.0 * cutoff
        } else {
            (2.0 * PI * cutoff * x).sin() / (PI * x)
        };
        let w = 0.42 - 0.5 * ((2.0 * PI * k as f64) / (taps - 1) as f64).cos()
            + 0.08 * ((4.0 * PI * k as f64) / (taps - 1) as f64).cos();
        h[k] = (sinc * w) as f32;
        sum += h[k] as f64;
    }
    for v in h.iter_mut() {
        *v = (*v as f64 / sum) as f32;
    }
    h
}

const K: usize = 16;
const PHASES: usize = 512;
static mut SINC: Vec<f32> = Vec::new();

/// The stretching interpolator: 2K taps at PHASES + 1 sub-sample phases (built once).
fn sinc_kernel() -> &'static [f32] {
    // SAFETY: single-threaded wasm; built once, never mutated afterwards.
    let k = unsafe { &mut *std::ptr::addr_of_mut!(SINC) };
    if k.is_empty() {
        k.resize((PHASES + 1) * 2 * K, 0.0);
        let fc = 0.92;
        for ph in 0..=PHASES {
            let frac = ph as f64 / PHASES as f64;
            let mut sum = 0.0;
            for kk in -(K as i64) + 1..=K as i64 {
                let t = kk as f64 - frac;
                let x = PI * fc * t;
                let sinc = if t == 0.0 { 1.0 } else { x.sin() / x };
                let w = 0.42
                    + 0.5 * ((PI * t) / K as f64).cos()
                    + 0.08 * ((2.0 * PI * t) / K as f64).cos();
                let v = if t.abs() >= K as f64 { 0.0 } else { sinc * w };
                k[ph * 2 * K + (kk + K as i64 - 1) as usize] = v as f32;
                sum += v;
            }
            for j in 0..2 * K {
                let e = &mut k[ph * 2 * K + j];
                *e = (*e as f64 / sum) as f32;
            }
        }
    }
    k
}

/// Dot product of two f32 slices of a multiple of 4 in f64: four lanes (two f64x2 accumulators fed by f32x4 loads
/// promoted to f64), added at the end. Only the last bits of the f64 differ from a running sum.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn dot(a: &[f32], b: &[f32]) -> f64 {
    use core::arch::wasm32::*;
    debug_assert!(a.len() == b.len() && a.len() % 4 == 0);
    let (mut lo, mut hi) = (f64x2_splat(0.0), f64x2_splat(0.0));
    for (x, y) in a.chunks_exact(4).zip(b.chunks_exact(4)) {
        // SAFETY: each chunk is 4 f32 = 16 bytes; v128_load has no alignment requirement.
        let (vx, vy) = unsafe { (v128_load(x.as_ptr() as *const v128), v128_load(y.as_ptr() as *const v128)) };
        let (xh, yh) = (i32x4_shuffle::<2, 3, 0, 1>(vx, vx), i32x4_shuffle::<2, 3, 0, 1>(vy, vy));
        lo = f64x2_add(lo, f64x2_mul(f64x2_promote_low_f32x4(vx), f64x2_promote_low_f32x4(vy)));
        hi = f64x2_add(hi, f64x2_mul(f64x2_promote_low_f32x4(xh), f64x2_promote_low_f32x4(yh)));
    }
    let s = f64x2_add(lo, hi);
    f64x2_extract_lane::<0>(s) + f64x2_extract_lane::<1>(s)
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline]
fn dot(a: &[f32], b: &[f32]) -> f64 {
    let mut s = [0f64; 4];
    for (x, y) in a.chunks_exact(4).zip(b.chunks_exact(4)) {
        for l in 0..4 {
            s[l] += x[l] as f64 * y[l] as f64;
        }
    }
    (s[0] + s[2]) + (s[1] + s[3])
}

fn sinc_resample(c: &[f32], step: f64, out: &mut [f32]) {
    let kern = sinc_kernel();
    let last = c.len() as i64 - 1;
    let taps = 2 * K;
    // (start of the 2K input samples, kernel row) of output o
    let place = |o: usize| -> (i64, usize) {
        let p = (last as f64).min(o as f64 * step);
        let i = p.floor();
        (i as i64 - K as i64 + 1, js_round((p - i) * PHASES as f64) as usize * taps)
    };
    let inside = |j0: i64| j0 >= 0 && j0 + taps as i64 - 1 <= last;
    let m = out.len();
    let mut o = 0;
    while o < m {
        let (j0, row) = place(o);
        if inside(j0) {
            out[o] = dot(&c[j0 as usize..j0 as usize + taps], &kern[row..row + taps]) as f32;
            o += 1;
            continue;
        }
        let kr = &kern[row..row + taps];
        let mut acc = 0.0;
        for k in 0..taps {
            let j = (j0 + k as i64).clamp(0, last) as usize;
            acc += c[j] as f64 * kr[k] as f64;
        }
        out[o] = acc as f32;
        o += 1;
    }
}

/// JS Math.max: NaN if either is NaN.
#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else { a.max(b) }
}

/// keepUnder: dips the gain around overshoots above max(input peak, 0.977).
fn keep_under(input: &[&[f32]], out: &mut [f32], m: usize) {
    let pin = input.iter().fold(0f64, |a, c| js_max(a, peak_abs(c)));
    let pout = peak_abs(out);
    let ceiling = js_max(pin, 0.977);
    if pout <= ceiling {
        return;
    }
    let mut need = vec![1f32; m];
    for c in out.chunks(m) {
        for i in 0..m {
            let a = (c[i] as f64).abs();
            if a > ceiling {
                need[i] = (need[i] as f64).min(ceiling / a) as f32;
            }
        }
    }
    const W: usize = 96;
    let mut low = vec![1f32; m];
    for i in 0..m {
        if need[i] >= 1.0 {
            continue;
        }
        for j in i.saturating_sub(W)..=(m - 1).min(i + W) {
            if need[i] < low[j] {
                low[j] = need[i];
            }
        }
    }
    let mut sum = 0.0;
    for i in 0..m.min(W) {
        sum += low[i] as f64;
    }
    for i in 0..m {
        if i + W < m {
            sum += low[i + W] as f64;
        }
        if i >= W + 1 {
            sum -= low[i - W - 1] as f64;
        }
        let g = (need[i] as f64).min(sum / (((m - 1).min(i + W) - i.saturating_sub(W) + 1) as f64));
        if g < 1.0 {
            for c in out.chunks_mut(m) {
                c[i] = (c[i] as f64 * g) as f32;
            }
        }
    }
}

/// resampleChannels: nch planar channels of n frames to m frames (m >= 1, m != n, n >= 1).
#[no_mangle]
pub extern "C" fn dsp_resample(input: *const f32, nch: usize, n: usize, m: usize, out: *mut f32) {
    // SAFETY: separate allocations: input nch*n f32, out nch*m f32 (shim).
    let (input, out) = unsafe { (slice(input, nch * n), slice_mut(out, nch * m)) };
    let chans: Vec<&[f32]> = input.chunks(n.max(1)).take(nch).collect();
    let ratio = m as f64 / n.max(1) as f64;
    if ratio >= 1.0 {
        let step = n as f64 / m as f64;
        for (c, o) in chans.iter().zip(out.chunks_mut(m)) {
            sinc_resample(c, step, o);
        }
    } else {
        let h = lowpass_kernel(0.42 * ratio, taps_for(ratio));
        let mut src = vec![0f32; n];
        for (c, o) in chans.iter().zip(out.chunks_mut(m)) {
            lowpass(c, &h, &mut src);
            for (i, d) in o.iter_mut().enumerate() {
                *d = cubic_at(&src, i as f64 / ratio) as f32;
            }
        }
    }
    keep_under(&chans, out, m);
}
