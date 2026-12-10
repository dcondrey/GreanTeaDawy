//! Pitch and time: PSOLA pitch shifting along a pitch track and WSOLA time stretching (autotune.js psola/timeStretch).
//! Channels are planar: channel c occupies [c * len, (c + 1) * len).
use crate::mem::{slice, slice_mut};
use crate::{js_round, mix_mono, peak_abs};
use std::collections::HashMap;
use std::f64::consts::PI;

#[inline]
fn add_f32(slot: &mut f32, v: f64) {
    *slot = (*slot as f64 + v) as f32;
}

struct Mark {
    pos: i64,
    p: f64,
}

/// PSOLA (see psola in autotune.js). `hz` is the track (frames `track_hop` seconds apart), `shifts` semitones per frame
/// (non-finite = 0). Output: nch * len f32.
#[no_mangle]
pub extern "C" fn dsp_psola(
    input: *const f32, nch: usize, len: usize, sample_rate: f64, track_hop: f64, hz: *const f32, frames: usize,
    shifts: *const f64, nshifts: usize, out: *mut f32,
) {
    // SAFETY: separate allocations: input/out nch*len f32, hz frames f32, shifts nshifts f64 (shim).
    let (input, hz, shifts, out) = unsafe {
        (slice(input, nch * len), slice(hz, frames), slice(shifts, nshifts), slice_mut(out, nch * len))
    };
    let chans: Vec<&[f32]> = input.chunks(len.max(1)).take(nch).collect();
    let mono = mix_mono(&chans);
    let hop_s = track_hop * sample_rate;
    let last = frames as f64 - 1.0;
    let frame_at = |t: f64| -> usize { js_round(t / hop_s).min(last).max(0.0) as usize };
    let u = js_round(sample_rate * 0.005).max(16.0) as i64;
    let leni = len as i64;
    let mut marks: Vec<Mark> = Vec::new();
    let mut t = 0.0f64;
    let mut prev_voiced = false;
    while t < len as f64 {
        let h = hz[frame_at(t)] as f64;
        if h > 0.0 {
            let p = sample_rate / h;
            let w = js_round(p * if prev_voiced { 0.2 } else { 0.5 }).max(1.0) as i64;
            let rt = js_round(t) as i64;
            let mut best = rt;
            let mut bv = f64::NEG_INFINITY;
            let mut i = (rt - w).max(0);
            while i <= (leni - 1).min(rt + w) {
                if mono[i as usize] as f64 > bv {
                    bv = mono[i as usize] as f64;
                    best = i;
                }
                i += 1;
            }
            if let Some(m) = marks.last() {
                if best <= m.pos {
                    best = m.pos + 1;
                }
            }
            marks.push(Mark { pos: best, p });
            t = best as f64 + p;
            prev_voiced = true;
        } else {
            let rt = js_round(t);
            marks.push(Mark { pos: rt as i64, p: 0.0 });
            t = rt + u as f64;
            prev_voiced = false;
        }
    }
    let mut wsum = vec![0f32; len];
    // Grain windows by half-width: cos is the costliest step, and a voice's pitch revisits the same few widths.
    let mut grains: HashMap<i64, Vec<f64>> = HashMap::new();
    let mut mi = 0usize;
    let mut t_out = if marks.is_empty() { 0.0 } else { marks[0].pos as f64 };
    while t_out < len as f64 {
        while mi + 1 < marks.len() && (marks[mi + 1].pos as f64 - t_out).abs() <= (marks[mi].pos as f64 - t_out).abs() {
            mi += 1;
        }
        let m = &marks[mi];
        let f = frame_at(t_out);
        let voiced = m.p > 0.0 && hz[f] > 0.0;
        let sh = match shifts.get(f) { Some(v) if v.is_finite() => *v, _ => 0.0 };
        let pm = match marks.get(mi + 1) {
            Some(nx) if voiced && nx.p > 0.0 && (nx.pos - m.pos) as f64 > 0.7 * m.p && ((nx.pos - m.pos) as f64) < 1.4 * m.p => (nx.pos - m.pos) as f64,
            _ => m.p,
        };
        let step = if voiced { pm / 2f64.powf(sh / 12.0) } else { u as f64 };
        let half = if voiced { js_round(pm.min(step)).max(2.0) as i64 } else { u };
        let gain = if voiced { (step / pm).max(1.0).sqrt() } else { 1.0 };
        let c0 = js_round(t_out) as i64;
        let grain = grains
            .entry(half)
            .or_insert_with(|| (-half..=half).map(|k| 0.5 + 0.5 * (PI * k as f64 / half as f64).cos()).collect());
        for k in -half..=half {
            let i = m.pos + k;
            let o = c0 + k;
            if i < 0 || i >= leni || o < 0 || o >= leni {
                continue;
            }
            let w = grain[(k + half) as usize];
            for ch in 0..nch {
                let v = chans[ch][i as usize] as f64 * w * gain;
                add_f32(&mut out[ch * len + o as usize], v);
            }
            add_f32(&mut wsum[o as usize], w);
        }
        t_out += step.max(1.0);
    }
    for i in 0..len {
        let w = wsum[i] as f64;
        if w > 1.0 {
            for ch in 0..nch {
                let o = &mut out[ch * len + i];
                *o = (*o as f64 / w) as f32;
            }
        }
    }
    let pin = peak_abs(input);
    let pout = peak_abs(out);
    // JS Math.max: a NaN peak makes the ceiling NaN, and nothing is scaled
    let ceiling = if pin.is_nan() { f64::NAN } else { pin.max(0.977) };
    if pout > ceiling {
        let g = ceiling / pout;
        for o in out.iter_mut() {
            *o = (*o as f64 * g) as f32;
        }
    }
}

/// Output length of timeStretch.
#[no_mangle]
pub extern "C" fn dsp_stretch_len(len: usize, rate: f64) -> usize {
    js_round(len as f64 / rate).max(1.0) as usize
}

/// WSOLA time stretch (see timeStretch in autotune.js). Output: nch * dsp_stretch_len(len, rate) f32.
#[no_mangle]
pub extern "C" fn dsp_time_stretch(input: *const f32, nch: usize, len: usize, sample_rate: f64, rate: f64, out: *mut f32) {
    let out_len = dsp_stretch_len(len, rate);
    // SAFETY: separate allocations: input nch*len f32, out nch*out_len f32 (shim).
    let (input, out) = unsafe { (slice(input, nch * len), slice_mut(out, nch * out_len)) };
    let chans: Vec<&[f32]> = input.chunks(len.max(1)).take(nch).collect();
    let n = 2 * js_round(sample_rate * 0.02) as i64;
    let hs = n / 2;
    let tol = js_round(sample_rate * 0.008) as i64;
    let ds = js_round(sample_rate / 11025.0).max(1.0) as i64;
    let (cstep, jstep) = (2 * ds, 4 * ds);
    let mono = mix_mono(&chans);
    let leni = len as i64;
    let buf = out_len + n as usize;
    let mut acc = vec![0f32; nch * buf];
    let mut wsum = vec![0f32; buf];
    let win: Vec<f32> = (0..n).map(|k| (0.5 - 0.5 * (2.0 * PI * k as f64 / n as f64).cos()) as f32).collect();
    let corr = |nat: i64, p: i64| -> f64 {
        let mut a = 0.0;
        let mut j = 0;
        while j < n {
            a += mono[(nat + j) as usize] as f64 * mono[(p + j) as usize] as f64;
            j += jstep;
        }
        a
    };
    let mut prev = 0i64;
    let mut k = -1i64;
    while k * hs < out_len as i64 {
        let nominal = js_round((k * hs) as f64 * rate) as i64;
        let mut pos = if k < 0 { -hs } else { nominal.max(0).min((leni - n).max(0)) };
        if k > -1 {
            let nat = prev + hs;
            let mut best = pos;
            let mut bc = f64::NEG_INFINITY;
            let mut dlt = -tol;
            while dlt <= tol {
                let p = nominal + dlt;
                if !(p < 0 || p + n > leni || nat + n > leni) {
                    let a = corr(nat, p);
                    if a > bc {
                        bc = a;
                        best = p;
                    }
                }
                dlt += cstep;
            }
            if cstep > 1 && bc > f64::NEG_INFINITY {
                let c0 = best;
                for p in c0 - cstep + 1..c0 + cstep {
                    if p == c0 || p < 0 || p + n > leni {
                        continue;
                    }
                    let a = corr(nat, p);
                    if a > bc {
                        bc = a;
                        best = p;
                    }
                }
            }
            pos = best;
        }
        let o0 = k * hs;
        for j in 0..n {
            let i = pos + j;
            let o = o0 + j;
            if i >= leni {
                break;
            }
            if o < 0 || i < 0 {
                continue;
            }
            let wj = win[j as usize] as f64;
            for ch in 0..nch {
                add_f32(&mut acc[ch * buf + o as usize], chans[ch][i as usize] as f64 * wj);
            }
            add_f32(&mut wsum[o as usize], wj);
        }
        prev = pos;
        k += 1;
    }
    for ch in 0..nch {
        for i in 0..out_len {
            let v = acc[ch * buf + i];
            let w = wsum[i];
            out[ch * out_len + i] = if w as f64 > 1e-3 { (v as f64 / w as f64) as f32 } else { v };
        }
    }
}
