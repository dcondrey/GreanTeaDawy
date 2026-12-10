//! YIN pitch tracking per frame (autotune.js trackPitch): decimation to ~16 kHz, then the cumulative mean normalised
//! difference per frame with parabolic refinement, then the silence gate and octave-slip fix (autotune.rs).
use crate::js_round;
use crate::mem::{set_result, slice, slice_mut};
use std::collections::VecDeque;
use std::f64::consts::PI;

/// Low-pass (Hamming-windowed sinc) and keep every d-th sample.
fn decimate(x: &[f32], d: usize) -> Vec<f32> {
    let taps = 8 * d + 1;
    let mid = ((taps - 1) / 2) as i64;
    let cut = 0.45 / d as f64;
    let mut h = vec![0f32; taps];
    let mut sum = 0.0;
    for k in 0..taps {
        let t = (k as i64 - mid) as f64;
        let s = if t == 0.0 { 2.0 * cut } else { (2.0 * PI * cut * t).sin() / (PI * t) };
        h[k] = (s * (0.54 - 0.46 * (2.0 * PI * k as f64 / (taps - 1) as f64).cos())) as f32;
        sum += h[k] as f64;
    }
    let n = x.len() / d;
    let len = x.len() as i64;
    (0..n)
        .map(|i| {
            let c = (i * d) as i64;
            let mut acc = 0.0;
            for k in 0..taps {
                let j = c + k as i64 - mid;
                if j >= 0 && j < len {
                    acc += h[k] as f64 * x[j as usize] as f64;
                }
            }
            (acc / sum) as f32
        })
        .collect()
}

/// Sum of (a[j] - b[j])² in eight interleaved partial sums, so the loop vectorises (simd128). The order differs from a
/// single running sum only at the last bits of an f64, far below the f32 the result is stored in.
#[inline]
fn diff_energy(a: &[f64], b: &[f64]) -> f64 {
    let mut acc = [0f64; 8];
    let (ca, cb) = (a.chunks_exact(8), b.chunks_exact(8));
    let (ra, rb) = (ca.remainder(), cb.remainder());
    for (x, y) in ca.zip(cb) {
        for l in 0..8 {
            let v = x[l] - y[l];
            acc[l] += v * v;
        }
    }
    let mut tail = 0.0;
    for (x, y) in ra.iter().zip(rb) {
        let v = x - y;
        tail += v * v;
    }
    ((acc[0] + acc[4]) + (acc[1] + acc[5])) + ((acc[2] + acc[6]) + (acc[3] + acc[7])) + tail
}

/// Frames for x at this rate/hop (the size of hz/conf/rms).
#[no_mangle]
pub extern "C" fn dsp_yin_frames(n: usize, sample_rate: f64, hop_sec: f64) -> usize {
    let d = js_round(sample_rate / 16000.0).max(1.0) as usize;
    let len = if d > 1 { n / d } else { n };
    let fs = sample_rate / d as f64;
    let hop = js_round(fs * hop_sec).max(1.0) as usize;
    len.div_ceil(hop).max(1)
}

/// trackPitch: the frame loop, then the silence gate and octave fix. Fills hz, conf, rms (dsp_yin_frames values each);
/// result slot = [hop (s), fs, lead, tail, gate].
#[no_mangle]
pub extern "C" fn dsp_yin(
    x: *const f32, n: usize, sample_rate: f64, min_hz: f64, max_hz: f64, hop_sec: f64, threshold: f64, gate_db: f64,
    hz: *mut f32, conf: *mut f32, rms: *mut f32,
) {
    let frames = dsp_yin_frames(n, sample_rate, hop_sec);
    // SAFETY: x holds n f32; hz, conf, rms are separate zeroed allocations of `frames` f32 (shim).
    let (x, hz, conf, rms) = unsafe { (slice(x, n), slice_mut(hz, frames), slice_mut(conf, frames), slice_mut(rms, frames)) };
    let d = js_round(sample_rate / 16000.0).max(1.0) as usize;
    let dec;
    let y: &[f32] = if d > 1 { dec = decimate(x, d); &dec } else { x };
    let fs = sample_rate / d as f64;
    let tau_min = ((fs / max_hz).floor() as usize).max(2);
    let tau_max = (fs / min_hz).ceil() as usize;
    let w = (js_round(fs * 0.025) as usize).max(tau_max + 1);
    let hop = js_round(fs * hop_sec).max(1.0) as usize;
    let mut dd = vec![0f32; tau_max + 2];
    let mut dp = vec![0f32; tau_max + 2];
    let span = (w + tau_max) as i64;
    let mut win = vec![0f64; w + tau_max];
    let ylen = y.len() as i64;
    let (mut lead, mut tail) = (0usize, 0usize);
    // Frames hop apart overlap about w / hop times: the difference function is kept per hop-long block (all lags) and
    // each frame on the regular grid sums kb blocks instead of recomputing w samples.
    let base = -(span >> 1);
    let kb = w / hop;
    let mut blocks: VecDeque<(usize, Vec<f64>)> = VecDeque::new();
    let mut spare: Vec<Vec<f64>> = Vec::new();
    let mut scratch = vec![0f64; hop + tau_max];
    for f in 0..frames {
        let fh = (f * hop) as i64;
        let s = 0i64.max((ylen - span).min(fh - (span >> 1)));
        if s < 0 || ylen < span {
            continue;
        }
        if (s + (span >> 1) - fh).abs() > hop as i64 {
            if 2 * f < frames {
                lead = f + 1;
            } else if tail == 0 {
                tail = frames - f;
            }
            continue;
        }
        let s = s as usize;
        let mut e = 0.0;
        for j in 0..w {
            e += y[s + j] as f64 * y[s + j] as f64;
        }
        rms[f] = (e / w as f64).sqrt() as f32;
        if (rms[f] as f64) < 1e-5 {
            continue;
        }
        if s as i64 == base + fh && kb > 0 {
            // On the grid: the window is blocks f..f+kb plus a short tail. Every term is a square, so regrouping the
            // sum moves it by a few ulps of an f64 only.
            while blocks.front().is_some_and(|(q, _)| *q < f) {
                let (_, v) = blocks.pop_front().unwrap();
                spare.push(v);
            }
            for q in f..f + kb {
                if blocks.back().map_or(true, |(b, _)| *b < q) {
                    let mut v = spare.pop().unwrap_or_else(|| vec![0f64; tau_max + 1]);
                    let start = s + (q - f) * hop;
                    for (dst, &x) in scratch.iter_mut().zip(&y[start..start + hop + tau_max]) {
                        *dst = x as f64;
                    }
                    for tau in 1..=tau_max {
                        v[tau] = diff_energy(&scratch[..hop], &scratch[tau..tau + hop]);
                    }
                    blocks.push_back((q, v));
                }
            }
            let t0 = s + kb * hop;
            for (dst, &x) in win.iter_mut().zip(&y[t0..s + w + tau_max]) {
                *dst = x as f64;
            }
            let tl = w - kb * hop;
            for tau in 1..=tau_max {
                let mut e = 0.0;
                for (_, v) in blocks.iter().take(kb) {
                    e += v[tau];
                }
                dd[tau] = (e + diff_energy(&win[..tl], &win[tau..tau + tl])) as f32;
            }
        } else {
            for (dst, &v) in win.iter_mut().zip(&y[s..s + w + tau_max]) {
                *dst = v as f64;
            }
            for tau in 1..=tau_max {
                dd[tau] = diff_energy(&win[..w], &win[tau..tau + w]) as f32;
            }
        }
        dp[0] = 1.0;
        let mut run = 0.0;
        for tau in 1..=tau_max {
            run += dd[tau] as f64;
            dp[tau] = if run > 0.0 { (dd[tau] as f64 * tau as f64 / run) as f32 } else { 1.0 };
        }
        let mut tau: i64 = -1;
        let mut t = tau_min;
        while t <= tau_max {
            if (dp[t] as f64) < threshold {
                while t + 1 <= tau_max && dp[t + 1] < dp[t] {
                    t += 1;
                }
                tau = t as i64;
                break;
            }
            t += 1;
        }
        if tau < 0 {
            let mut best = tau_min;
            for t in tau_min + 1..=tau_max {
                if dp[t] < dp[best] {
                    best = t;
                }
            }
            if (dp[best] as f64) < 0.35 {
                tau = best as i64;
            }
        }
        if tau < 0 {
            continue;
        }
        let tau = tau as usize;
        let mut rf = tau as f64;
        if tau > 1 && tau < tau_max {
            let (a, b, c) = (dp[tau - 1] as f64, dp[tau] as f64, dp[tau + 1] as f64);
            let den = a - 2.0 * b + c;
            if den > 0.0 {
                rf = tau as f64 + (0.5 * (a - c)) / den;
            }
        }
        hz[f] = (fs / rf) as f32;
        conf[f] = (1.0 - dp[tau] as f64).max(0.0) as f32;
    }
    let gate = crate::autotune::gate_and_fix(hz, conf, rms, gate_db);
    set_result(vec![hop as f64 / fs, fs, lead as f64, tail as f64, gate]);
}
