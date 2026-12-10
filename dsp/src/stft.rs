//! Hann STFT at 75 % overlap with weighted overlap-add (restore.js stftProcess) and the restoration processes built on
//! it: spectral attenuation of a time x frequency rectangle, noise-profile statistics and Wiener-style noise reduction.
use crate::edge_mask;
use crate::fft::RealFft;
use crate::mem::{slice, slice_mut};
use std::f64::consts::PI;

struct Stft {
    size: usize,
    hop: usize,
    w: Vec<f64>,
    fft: RealFft,
    /// Bins 0..=size/2 of the current frame.
    re: Vec<f64>,
    im: Vec<f64>,
}

impl Stft {
    fn new(size: usize) -> Stft {
        let w = (0..size).map(|i| 0.5 - 0.5 * (2.0 * PI * i as f64 / size as f64).cos()).collect();
        let bins = size / 2 + 1;
        Stft { size, hop: size / 4, w, fft: RealFft::new(size), re: vec![0.0; bins], im: vec![0.0; bins] }
    }

    /// Frame starts: -size + hop, then every hop while below n.
    fn starts(&self, n: usize) -> impl Iterator<Item = i64> {
        let (hop, first, n) = (self.hop as i64, self.hop as i64 - self.size as i64, n as i64);
        (0..).map(move |k| first + k * hop).take_while(move |&s| s < n)
    }

    fn analyse(&mut self, x: &[f32], s: i64) {
        let n = x.len() as i64;
        let w = &self.w;
        if s >= 0 && s + self.size as i64 <= n {
            let frame = &x[s as usize..s as usize + self.size];
            self.fft.load(|i| frame[i] as f64 * w[i]);
        } else {
            self.fft.load(|i| {
                let p = s + i as i64;
                if p >= 0 && p < n { x[p as usize] as f64 * w[i] } else { 0.0 }
            });
        }
        self.fft.forward(&mut self.re, &mut self.im);
    }

    /// stftProcess: `f(re, im, center)` edits bins 0..=size/2 in place (None = identity).
    fn process(&mut self, x: &[f32], out: &mut [f32], mut f: Option<&mut dyn FnMut(&mut [f64], &mut [f64], i64)>) {
        let n = x.len();
        let (size, hop, half) = (self.size, self.hop, self.size / 2);
        let mut norm = 0.0;
        for k in 0..4 {
            norm += self.w[k * hop] * self.w[k * hop];
        }
        let mut acc = vec![0f64; n];
        let starts: Vec<i64> = self.starts(n).collect();
        for s in starts {
            self.analyse(x, s);
            if let Some(f) = f.as_deref_mut() {
                f(&mut self.re, &mut self.im, s + half as i64);
            }
            let w = &self.w;
            if s >= 0 && s as usize + size <= n {
                let dst = &mut acc[s as usize..s as usize + size];
                self.fft.inverse(&self.re, &self.im, |i, v| dst[i] += v * w[i]);
            } else {
                self.fft.inverse(&self.re, &self.im, |i, v| {
                    let p = s + i as i64;
                    if p >= 0 && (p as usize) < n {
                        acc[p as usize] += v * w[i];
                    }
                });
            }
        }
        for i in 0..n {
            out[i] = (acc[i] / norm) as f32;
        }
    }

    fn frame_power(&self, bins: usize) -> f64 {
        let mut e = 0.0;
        for k in 0..bins {
            e += self.re[k] * self.re[k] + self.im[k] * self.im[k];
        }
        e
    }
}

/// Number of STFT frames for n samples at this size.
#[no_mangle]
pub extern "C" fn dsp_stft_frames(n: usize, size: usize) -> usize {
    // starts are -size + hop + k * hop < n
    let hop = size / 4;
    (n + size - hop).div_ceil(hop)
}

/// stftProcess(x, size) without a frame function: the analysis/synthesis round trip.
#[no_mangle]
pub extern "C" fn dsp_stft_identity(x: *const f32, n: usize, size: usize, out: *mut f32) {
    // SAFETY: separate allocations of n f32 each (shim).
    let (x, out) = unsafe { (slice(x, n), slice_mut(out, n)) };
    Stft::new(size).process(x, out, None);
}

/// spectralAttenuate on one piece (`origin` = its first sample's index in the whole signal).
#[no_mangle]
pub extern "C" fn dsp_spectral_attenuate(
    x: *const f32, n: usize, size: usize, origin: f64, start: f64, end: f64, t_soft: f64,
    bin_hz: f64, f_low: f64, f_high: f64, f_soft: f64, lin: f64, out: *mut f32,
) {
    // SAFETY: separate allocations of n f32 each (shim).
    let (x, out) = unsafe { (slice(x, n), slice_mut(out, n)) };
    let bins = size / 2 + 1;
    let mut f = |re: &mut [f64], im: &mut [f64], center: i64| {
        let tm = edge_mask(center as f64 + origin, start, end, t_soft);
        if tm == 0.0 {
            return;
        }
        for k in 0..bins {
            let fm = edge_mask(k as f64 * bin_hz, f_low, f_high, f_soft);
            if fm == 0.0 {
                continue;
            }
            let g = 1.0 - (1.0 - lin) * tm * fm;
            re[k] *= g;
            im[k] *= g;
        }
    };
    Stft::new(size).process(x, out, Some(&mut f));
}

/// Power (sum over bins 0..size/2 of |X|²) of every frame.
#[no_mangle]
pub extern "C" fn dsp_stft_frame_energies(x: *const f32, n: usize, size: usize, out: *mut f64) {
    let mut st = Stft::new(size);
    let frames = dsp_stft_frames(n, size);
    // SAFETY: x holds n f32, out holds dsp_stft_frames(n, size) f64 (shim).
    let (x, out) = unsafe { (slice(x, n), slice_mut(out, frames)) };
    let starts: Vec<i64> = st.starts(n).collect();
    for (i, s) in starts.into_iter().enumerate() {
        st.analyse(x, s);
        out[i] = st.frame_power(size / 2 + 1);
    }
}

/// Summed power spectrum (bins 0..size/2) of the frames kept by `keep(index, center, energy)`; returns their count.
fn mean_power(x: &[f32], size: usize, out: &mut [f64], keep: &dyn Fn(i64, f64) -> bool) -> usize {
    let mut st = Stft::new(size);
    let bins = size / 2 + 1;
    let half = (size / 2) as i64;
    let mut count = 0;
    let starts: Vec<i64> = st.starts(x.len()).collect();
    for s in starts {
        st.analyse(x, s);
        if !keep(s + half, st.frame_power(bins)) {
            continue;
        }
        for k in 0..bins {
            out[k] += st.re[k] * st.re[k] + st.im[k] * st.im[k];
        }
        count += 1;
    }
    count
}

/// Summed power of the frames whose centre is in [lo, hi].
#[no_mangle]
pub extern "C" fn dsp_stft_power_centered(x: *const f32, n: usize, size: usize, lo: f64, hi: f64, out: *mut f64) -> usize {
    // SAFETY: x holds n f32, out size/2 + 1 zeroed f64 (shim).
    let (x, out) = unsafe { (slice(x, n), slice_mut(out, size / 2 + 1)) };
    mean_power(x, size, out, &|c, _| c as f64 >= lo && c as f64 <= hi)
}

/// Summed power of the frames whose energy is at most `cut`.
#[no_mangle]
pub extern "C" fn dsp_stft_power_below(x: *const f32, n: usize, size: usize, cut: f64, out: *mut f64) -> usize {
    // SAFETY: as dsp_stft_power_centered.
    let (x, out) = unsafe { (slice(x, n), slice_mut(out, size / 2 + 1)) };
    mean_power(x, size, out, &|_, e| e <= cut)
}

/// reduceNoise on one piece: `noise` is the over-subtracted noise power per bin (size/2 + 1 values).
#[no_mangle]
pub extern "C" fn dsp_reduce_noise(
    x: *const f32, n: usize, size: usize, origin: f64, start: f64, end: f64, t_soft: f64,
    noise: *const f64, strength: f64, floor: f64, out: *mut f32,
) {
    let bins = size / 2 + 1;
    // SAFETY: separate allocations: x, out n f32; noise bins f64 (shim).
    let (x, out, noise) = unsafe { (slice(x, n), slice_mut(out, n), slice(noise, bins)) };
    let alpha = 0.92;
    let mut prev_clean = vec![0f64; bins];
    let mut gw = vec![0f64; bins];
    let mut f = |re: &mut [f64], im: &mut [f64], center: i64| {
        let tm = edge_mask(center as f64 + origin, start, end, t_soft);
        for k in 0..bins {
            let pw = re[k] * re[k] + im[k] * im[k];
            let post = pw / noise[k];
            let xi = alpha * (prev_clean[k] / noise[k]) + (1.0 - alpha) * (post - 1.0).max(0.0);
            gw[k] = floor.max(xi / (1.0 + xi));
            prev_clean[k] = gw[k] * gw[k] * pw;
        }
        if tm == 0.0 {
            return;
        }
        let s = strength * tm;
        for k in 0..bins {
            let sm = (gw[k.saturating_sub(1)] + 2.0 * gw[k] + gw[(k + 1).min(bins - 1)]) / 4.0;
            let g = 1.0 - s * (1.0 - sm);
            re[k] *= g;
            im[k] *= g;
        }
    };
    Stft::new(size).process(x, out, Some(&mut f));
}
