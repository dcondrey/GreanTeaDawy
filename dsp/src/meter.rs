//! Loudness-analysis kernels (analysis.js): a biquad over a whole signal and the 4x-oversampled true-peak scan.
use crate::mem::{slice, slice_mut};
use std::f64::consts::PI;

/// Direct form I biquad; the output is stored as f32, the state keeps full precision.
#[no_mangle]
pub extern "C" fn dsp_biquad(x: *const f32, n: usize, b0: f64, b1: f64, b2: f64, a1: f64, a2: f64, out: *mut f32) {
    // SAFETY: separate allocations of n f32 each (shim).
    let (x, out) = unsafe { (slice(x, n), slice_mut(out, n)) };
    let (mut x1, mut x2, mut y1, mut y2) = (0f64, 0f64, 0f64, 0f64);
    for i in 0..n {
        let xi = x[i] as f64;
        let v = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1;
        x1 = xi;
        y2 = y1;
        y1 = v;
        out[i] = v as f32;
    }
}

const TP_TAPS: usize = 8;

fn tp_phases() -> [[f64; 2 * TP_TAPS]; 3] {
    let mut out = [[0f64; 2 * TP_TAPS]; 3];
    for (p, f) in [0.25, 0.5, 0.75].into_iter().enumerate() {
        for k in -(TP_TAPS as i64) + 1..=TP_TAPS as i64 {
            let t = k as f64 - f;
            let sinc = (PI * t).sin() / (PI * t);
            out[p][(k + TP_TAPS as i64 - 1) as usize] = sinc * (0.5 + 0.5 * (PI * t / TP_TAPS as f64).cos());
        }
    }
    out
}

/// The true-peak scan of createTruePeakMeter over buf[from, to): returns the updated peak.
#[no_mangle]
pub extern "C" fn dsp_true_peak(buf: *const f64, len: usize, from: usize, to: usize, peak: f64) -> f64 {
    // SAFETY: buf holds len f64 (shim); from >= TP_TAPS - 1 and to <= len - TP_TAPS.
    let buf = unsafe { slice(buf, len) };
    true_peak_scan(buf, from, to, peak)
}

static mut PHASES: Option<[[f64; 2 * TP_TAPS]; 3]> = None;

/// The scan itself: buf[from - TP_TAPS + 1, to + TP_TAPS) must exist.
pub(crate) fn true_peak_scan(buf: &[f64], from: usize, to: usize, peak: f64) -> f64 {
    // SAFETY: single-threaded wasm; set once, read-only afterwards.
    let phases = unsafe { (*std::ptr::addr_of_mut!(PHASES)).get_or_insert_with(tp_phases) };
    let mut peak = peak;
    for n in from..to {
        let a = buf[n].abs();
        if a > peak {
            peak = a;
        }
        if a.max(buf[n + 1].abs()) < peak * 0.5 {
            continue;
        }
        let win = &buf[n + 1 - TP_TAPS..n + 1 + TP_TAPS];
        for w in phases.iter() {
            // four partial sums: independent add chains instead of one 16-deep chain (the order moves the last bits only)
            let mut s = [0f64; 4];
            for k in (0..2 * TP_TAPS).step_by(4) {
                for l in 0..4 {
                    s[l] += w[k + l] * win[k + l];
                }
            }
            let v = ((s[0] + s[1]) + (s[2] + s[3])).abs();
            if v > peak {
                peak = v;
            }
        }
    }
    peak
}

/// createTruePeakMeter fed `x` in one push and then read: the scan over x with TP_TAPS - 1 zeros before it and TP_TAPS
/// after, split as the meter splits it (the push scans up to len - 1, the flush the rest) so the running peak is
/// updated in the same order across channels. Works on f64 copies of chunks, never the whole signal at once.
pub(crate) fn true_peak_of(chans: &[&[f32]], peak: f64) -> f64 {
    const PRE: usize = TP_TAPS - 1;
    let scan = |x: &[f32], lo: usize, hi: usize, mut peak: f64| -> f64 {
        // global index g of the padded signal: g < PRE or g >= PRE + len are zeros
        let len = x.len();
        let get = |g: usize| -> f64 { if g >= PRE && g < PRE + len { x[g - PRE] as f64 } else { 0.0 } };
        const CHUNK: usize = 1 << 15;
        let mut buf = vec![0f64; CHUNK + 2 * TP_TAPS];
        let mut c0 = lo;
        while c0 < hi {
            let c1 = hi.min(c0 + CHUNK);
            // buf[j] = signal[c0 - PRE + j] for j in 0 .. c1 - c0 + 2 TAPS - 1
            let base = c0 - PRE;
            let need = c1 - c0 + 2 * TP_TAPS - 1;
            for j in 0..need {
                buf[j] = get(base + j);
            }
            peak = true_peak_scan(&buf[..need], PRE, PRE + c1 - c0, peak);
            c0 = c1;
        }
        peak
    };
    let mut peak = peak;
    for x in chans {
        let len = x.len();
        let main_to = if len >= 9 { len - 1 } else { PRE };
        peak = scan(x, PRE, main_to.max(PRE), peak);
    }
    for x in chans {
        let len = x.len();
        let from = if len >= 9 { len - 1 } else { PRE };
        peak = scan(x, from, PRE + len, peak);
    }
    peak
}
