//! Offline DSP kernels for GreanTeaDawy, built for `wasm32-unknown-unknown` and called from
//! `packages/core/src/dsp/index.js` through a plain C ABI (pointers into linear memory, no wasm-bindgen).
//!
//! The arithmetic deliberately mirrors the JavaScript these kernels replaced: every intermediate is f64 (a JS number),
//! values stored in a Float32Array are rounded to f32 at the same points, and rounding uses JavaScript's
//! `Math.round` (half towards +infinity). That keeps outputs within float noise of the recorded goldens.

mod analysis;
mod autotune;
mod clicks;
mod fft;
mod mem;
mod meter;
mod resample;
mod stft;
mod stretch;
mod yin;

/// JavaScript's `Math.round`: halves go towards +infinity.
#[inline]
pub(crate) fn js_round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 { f + 1.0 } else { f }
}

/// Raised-cosine edge: 1 inside [a, b], falling to 0 over `soft` outside it.
#[inline]
pub(crate) fn edge_mask(v: f64, a: f64, b: f64, soft: f64) -> f64 {
    if v >= a && v <= b {
        return 1.0;
    }
    let d = if v < a { a - v } else { v - b };
    if !(soft > 0.0) || d >= soft {
        return 0.0;
    }
    0.5 + 0.5 * (std::f64::consts::PI * d / soft).cos()
}

/// Mono mix as `mixMono` built it: a Float32Array accumulating each channel divided by the channel count.
pub(crate) fn mix_mono(channels: &[&[f32]]) -> Vec<f32> {
    if channels.len() == 1 {
        return channels[0].to_vec();
    }
    let n = channels[0].len();
    let k = channels.len() as f64;
    let mut m = vec![0f32; n];
    for c in channels {
        for i in 0..n {
            m[i] = (m[i] as f64 + c[i] as f64 / k) as f32;
        }
    }
    m
}

/// The largest |x| as JS's Math.max chain finds it: NaN if any sample is NaN. Eight lanes (f32 abs and max are exact,
/// so the lane order doesn't matter), and a NaN check folded in instead of a branch per sample.
pub(crate) fn peak_abs(x: &[f32]) -> f64 {
    let mut m = [0f32; 8];
    let mut nan = false;
    let chunks = x.chunks_exact(8);
    let rest = chunks.remainder();
    for c in chunks {
        for l in 0..8 {
            let a = c[l].abs();
            nan |= a != a;
            m[l] = if a > m[l] { a } else { m[l] };
        }
    }
    for &v in rest {
        let a = v.abs();
        nan |= a != a;
        m[0] = if a > m[0] { a } else { m[0] };
    }
    if nan { f64::NAN } else { m.iter().fold(0f32, |a, &b| a.max(b)) as f64 }
}
