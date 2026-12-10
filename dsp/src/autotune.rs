//! autotune.js's remaining loops: the silence gate and octave-slip fix of trackPitch, the running median of
//! findNotes, the mono mix and the crossfaded splice of a processed range. Note finding itself (cut placement,
//! vibrato and scoop rules over a few hundred frames per second) stays in JS: it is control logic, not signal work.
use crate::mem::{slice, slice_mut};
use crate::mix_mono;

/// The median of the non-zero (and non-NaN) values in orig[f + from ..= f + to], 0 when there are none
/// (fixOctaveJumps' `side`): the upper middle after an ascending sort.
fn side(orig: &[f32], f: usize, from: i64, to: i64, buf: &mut Vec<f32>) -> f64 {
    buf.clear();
    for k in from..=to {
        let j = f as i64 + k;
        if j >= 0 && (j as usize) < orig.len() {
            let v = orig[j as usize];
            if v != 0.0 && !v.is_nan() {
                buf.push(v);
            }
        }
    }
    if buf.is_empty() {
        return 0.0;
    }
    buf.sort_by(|a, b| a.total_cmp(b));
    buf[buf.len() >> 1] as f64
}

/// trackPitch after YIN: frames under `gate_db` below the loudest are unvoiced, then octave slips are folded back
/// where the frames on both sides agree on the other octave (judged on the original values). Returns the gate.
pub(crate) fn gate_and_fix(hz: &mut [f32], conf: &mut [f32], rms: &[f32], gate_db: f64) -> f64 {
    let mut top = 0f64;
    for &r in rms {
        top = top.max(r as f64);
    }
    let gate = top * 10f64.powf(gate_db / 20.0);
    for f in 0..hz.len() {
        if (rms[f] as f64) < gate {
            hz[f] = 0.0;
            conf[f] = 0.0;
        }
    }
    let orig = hz.to_vec();
    let mut buf = Vec::with_capacity(3);
    for f in 0..hz.len() {
        let o = orig[f];
        if o == 0.0 || o.is_nan() {
            continue;
        }
        let before = side(&orig, f, -3, -1, &mut buf);
        let after = side(&orig, f, 1, 3, &mut buf);
        if before == 0.0 && after == 0.0 {
            hz[f] = 0.0; // a lone blip
            continue;
        }
        if before == 0.0 || after == 0.0 {
            continue;
        }
        let cb = 1200.0 * (o as f64 / before).log2();
        let ca = 1200.0 * (o as f64 / after).log2();
        if (cb - 1200.0).abs() < 80.0 && (ca - 1200.0).abs() < 80.0 {
            hz[f] = (o as f64 / 2.0) as f32;
        } else if (cb + 1200.0).abs() < 80.0 && (ca + 1200.0).abs() < 80.0 {
            hz[f] = (o as f64 * 2.0) as f32;
        }
    }
    gate
}

/// runningMedian: the median over k frames (NaN frames skipped; a NaN centre stays NaN).
#[no_mangle]
pub extern "C" fn dsp_running_median(x: *const f32, n: usize, k: usize, out: *mut f32) {
    // SAFETY: separate allocations of n f32 each (shim).
    let (x, out) = unsafe { (slice(x, n), slice_mut(out, n)) };
    let h = k >> 1;
    let mut buf: Vec<f32> = Vec::with_capacity(k);
    for i in 0..n {
        if x[i].is_nan() {
            out[i] = f32::NAN;
            continue;
        }
        buf.clear();
        buf.extend(x[i.saturating_sub(h)..n.min(i + h + 1)].iter().copied().filter(|v| !v.is_nan()));
        buf.sort_by(|a, b| a.total_cmp(b));
        out[i] = buf[buf.len() >> 1];
    }
}

/// mixMono of nch > 1 planar channels.
#[no_mangle]
pub extern "C" fn dsp_mix_mono(input: *const f32, nch: usize, n: usize, out: *mut f32) {
    // SAFETY: input nch * n f32, out n f32 (shim).
    let (input, out) = unsafe { (slice(input, nch * n), slice_mut(out, n)) };
    let chans: Vec<&[f32]> = input.chunks(n.max(1)).take(nch).collect();
    out.copy_from_slice(&mix_mono(&chans));
}

/// splice's crossfade for one channel: out[i] = c[i] (1 - w) + p[i] w over the m overlapping samples, w rising over
/// `fade` samples from the start (when `fade_in`) and falling over the last `fade` of the part's n (when `fade_out`).
#[no_mangle]
pub extern "C" fn dsp_splice(c: *const f32, p: *const f32, m: usize, n: usize, fade: f64, fade_in: u32, fade_out: u32, out: *mut f32) {
    // SAFETY: c, p, out separate allocations of m f32 (shim); m <= n.
    let (c, p, out) = unsafe { (slice(c, m), slice(p, m), slice_mut(out, m)) };
    for i in 0..m {
        let fi = if fade_in != 0 { ((i as f64 + 0.5) / fade).min(1.0) } else { 1.0 };
        let fo = if fade_out != 0 { (((n - i) as f64 - 0.5) / fade).min(1.0) } else { 1.0 };
        let w = fi.min(fo);
        out[i] = (c[i] as f64 * (1.0 - w) + p[i] as f64 * w) as f32;
    }
}
