//! analysis.js's signal processing: analyzeAudio's measurements (levels, BS.1770 loudness, true peak, stereo image,
//! spectrum, onsets, tempo, pitch, key), the streaming level meter's per-sample work and envelopeTimes' frames. The JS
//! keeps only rounding, names and the result objects. Arithmetic follows the JS: f64 math, f32 where it stored a
//! Float32Array (the Hann table, the mono mix, the K-weighted signal between and after its two biquads).
use crate::fft::RealFft;
use crate::js_round;
use crate::mem::{set_result, slice, slice_mut};
use crate::meter::true_peak_of;
use std::f64::consts::PI;

const BANDS: [(f64, f64); 6] = [
    (20.0, 60.0),
    (60.0, 250.0),
    (250.0, 500.0),
    (500.0, 2000.0),
    (2000.0, 6000.0),
    (6000.0, 20000.0),
];

#[inline]
fn lufs_of(z: f64) -> f64 {
    if z > 0.0 {
        -0.691 + 10.0 * z.log10()
    } else {
        -200.0
    }
}

/// BS.1770 K-weighting as two biquads [b0, b1, b2, a1, a2]: the high shelf and the RLB high-pass.
fn k_weight_coeffs(fs: f64) -> [[f64; 5]; 2] {
    let mut f0 = 1681.974450955533;
    let g = 3.999843853973347;
    let mut q = 0.7071752369554196;
    let mut k = (PI * f0 / fs).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let mut a0 = 1.0 + k / q + k * k;
    let shelf = [
        (vh + (vb * k) / q + k * k) / a0,
        (2.0 * (k * k - vh)) / a0,
        (vh - (vb * k) / q + k * k) / a0,
        (2.0 * (k * k - 1.0)) / a0,
        (1.0 - k / q + k * k) / a0,
    ];
    f0 = 38.13547087602444;
    q = 0.5003270373238773;
    k = (PI * f0 / fs).tan();
    a0 = 1.0 + k / q + k * k;
    let hp = [
        1.0,
        -2.0,
        1.0,
        (2.0 * (k * k - 1.0)) / a0,
        (1.0 - k / q + k * k) / a0,
    ];
    [shelf, hp]
}

/// 2nd-order Butterworth low-pass (RBJ cookbook).
fn lowpass_coeffs(fs: f64, f0: f64) -> [f64; 5] {
    let w = (2.0 * PI * f0) / fs;
    let alpha = w.sin() / (2.0 * std::f64::consts::FRAC_1_SQRT_2);
    let cos = w.cos();
    let a0 = 1.0 + alpha;
    [
        ((1.0 - cos) / 2.0) / a0,
        (1.0 - cos) / a0,
        ((1.0 - cos) / 2.0) / a0,
        (-2.0 * cos) / a0,
        (1.0 - alpha) / a0,
    ]
}

/// 100 ms sub-block energies of the first two channels, K-weighted (subBlockEnergies). Both biquads run in one pass;
/// their outputs are rounded to f32 where biquadF32 stored them.
fn sub_block_energies(chans: &[&[f32]], fs: f64) -> Vec<f64> {
    let hop = js_round(fs * 0.1).max(1.0) as usize;
    let n = chans[0].len();
    let count = n.div_ceil(hop).max(1);
    let mut e = vec![0f64; count];
    let [s, h] = k_weight_coeffs(fs);
    for ch in chans.iter().take(2) {
        let (mut x1, mut x2, mut y1, mut y2) = (0f64, 0f64, 0f64, 0f64);
        let (mut u1, mut u2, mut v1, mut v2) = (0f64, 0f64, 0f64, 0f64);
        for b in 0..count {
            let end = n.min((b + 1) * hop);
            let mut acc = 0.0;
            for &xi in &ch[b * hop..end] {
                let xi = xi as f64;
                let v = s[0] * xi + s[1] * x1 + s[2] * x2 - s[3] * y1 - s[4] * y2;
                x2 = x1;
                x1 = xi;
                y2 = y1;
                y1 = v;
                let u = v as f32 as f64;
                let w = h[0] * u + h[1] * u1 + h[2] * u2 - h[3] * v1 - h[4] * v2;
                u2 = u1;
                u1 = u;
                v2 = v1;
                v1 = w;
                let y = w as f32 as f64;
                acc += y * y;
            }
            e[b] += acc / (end - (b * hop).min(end)).max(1) as f64;
        }
    }
    e
}

/// integratedLoudness: (integrated LUFS, momentary max LUFS).
fn integrated_loudness(e: &[f64]) -> (f64, f64) {
    let blocks: Vec<f64> = if e.len() < 4 {
        let mut s = 0.0;
        for v in e {
            s += v;
        }
        vec![s / e.len().max(1) as f64]
    } else {
        (0..=e.len() - 4)
            .map(|i| (e[i] + e[i + 1] + e[i + 2] + e[i + 3]) / 4.0)
            .collect()
    };
    let mut max_block = 0.0;
    for &z in &blocks {
        if z > max_block {
            max_block = z;
        }
    }
    let abs: Vec<f64> = blocks.into_iter().filter(|&z| lufs_of(z) > -70.0).collect();
    if abs.is_empty() {
        return (-200.0, lufs_of(max_block));
    }
    let mean_abs = abs.iter().fold(0.0, |a, b| a + b) / abs.len() as f64;
    let rel = lufs_of(mean_abs) - 10.0;
    let gated: Vec<f64> = abs.into_iter().filter(|&z| lufs_of(z) > rel).collect();
    let mean = gated.iter().fold(0.0, |a, b| a + b) / gated.len().max(1) as f64;
    (lufs_of(mean), lufs_of(max_block))
}

fn short_term_max(e: &[f64]) -> f64 {
    if e.len() < 30 {
        return f64::NAN;
    }
    let mut s = 0.0;
    for v in &e[..30] {
        s += v;
    }
    let mut max = s;
    for i in 30..e.len() {
        s += e[i] - e[i - 30];
        if s > max {
            max = s;
        }
    }
    lufs_of(max / 30.0)
}

/// EBU R128 loudness range (NaN = null).
fn loudness_range(e: &[f64]) -> f64 {
    if e.len() < 30 {
        return f64::NAN;
    }
    let mut st = Vec::with_capacity(e.len());
    let mut s = 0.0;
    for i in 0..e.len() {
        s += e[i];
        if i >= 30 {
            s -= e[i - 30];
        }
        if i >= 29 {
            st.push(s / 30.0);
        }
    }
    let abs: Vec<f64> = st.into_iter().filter(|&z| lufs_of(z) > -70.0).collect();
    if abs.len() < 2 {
        return f64::NAN;
    }
    let rel = lufs_of(abs.iter().fold(0.0, |a, b| a + b) / abs.len() as f64) - 20.0;
    let mut gated: Vec<f64> = abs
        .iter()
        .map(|&z| lufs_of(z))
        .filter(|&l| l > rel)
        .collect();
    if gated.len() < 2 {
        return 0.0;
    }
    gated.sort_by(|a, b| a.total_cmp(b));
    let at = |q: f64| {
        gated[(js_round(q * (gated.len() - 1) as f64).max(0.0) as usize).min(gated.len() - 1)]
    };
    at(0.95) - at(0.1)
}

/// The loudness numbers from sub-block energies: [integrated, momentary max, short-term max, range] (NaN = null).
fn loudness_stats(e: &[f64]) -> [f64; 4] {
    let (integrated, momentary) = integrated_loudness(e);
    [integrated, momentary, short_term_max(e), loudness_range(e)]
}

/// Spectrum summary of a power spectrum (bins 0..=N/2): [all, centroid numerator, band energies x6, low peak Hz raw].
fn spectrum_stats(total: &[f64], bin_hz: f64) -> [f64; 9] {
    let mut out = [0f64; 9];
    for k in 1..total.len() {
        let hz = k as f64 * bin_hz;
        if hz < 20.0 || hz > 20000.0 {
            continue;
        }
        out[0] += total[k];
        out[1] += hz * total[k];
        for (b, &(lo, hi)) in BANDS.iter().enumerate() {
            if hz >= lo && hz < hi {
                out[2 + b] += total[k];
            }
        }
    }
    out[8] = low_peak_hz(total, bin_hz);
    out
}

/// Strongest frequency between 25 and 300 Hz (parabolic interpolation in log power), before rounding; NaN = none.
fn low_peak_hz(total: &[f64], bin_hz: f64) -> f64 {
    let mut best: i64 = -1;
    let lo = (25.0 / bin_hz).ceil().max(1.0) as i64;
    let hi = ((total.len() as i64) - 2).min((300.0 / bin_hz).floor() as i64);
    let mut k = lo;
    while k <= hi {
        if best < 0 || total[k as usize] > total[best as usize] {
            best = k;
        }
        k += 1;
    }
    if best < 1 || !(total[best as usize] > 0.0) {
        return f64::NAN;
    }
    let b = best as usize;
    let (a, m, c) = (
        (total[b - 1] + 1e-30).ln(),
        (total[b] + 1e-30).ln(),
        (total[b + 1] + 1e-30).ln(),
    );
    let den = a - 2.0 * m + c;
    let shift = if den < 0.0 {
        ((0.5 * (a - c)) / den).min(0.5).max(-0.5)
    } else {
        0.0
    };
    (best as f64 + shift) * bin_hz
}

/// Hann table of powerSpectrum (n - 1 in the denominator), stored as f32 like the JS Float32Array.
fn hann_f32(n: usize) -> Vec<f64> {
    (0..n)
        .map(|i| (0.5 - 0.5 * ((2.0 * PI * i as f64) / (n - 1) as f64).cos()) as f32 as f64)
        .collect()
}

/// Power spectra of Hann-windowed frames of a signal (zero beyond its ends), through the half-size real FFT.
struct Spectra {
    n: usize,
    hann: Vec<f64>,
    fft: RealFft,
    re: Vec<f64>,
    im: Vec<f64>,
}

impl Spectra {
    fn new(n: usize) -> Spectra {
        Spectra {
            n,
            hann: hann_f32(n),
            fft: RealFft::new(n),
            re: vec![0.0; n / 2 + 1],
            im: vec![0.0; n / 2 + 1],
        }
    }

    /// Fills p[0..=n/2] with |X|² of x[start, start + n).
    fn power(&mut self, x: &[f32], start: i64, p: &mut [f64]) {
        let (n, len) = (self.n, x.len() as i64);
        let w = &self.hann;
        if start >= 0 && start + n as i64 <= len {
            let f = &x[start as usize..start as usize + n];
            self.fft.load(|i| f[i] as f64 * w[i]);
        } else {
            self.fft.load(|i| {
                let s = start + i as i64;
                if s >= 0 && s < len {
                    x[s as usize] as f64 * w[i]
                } else {
                    0.0
                }
            });
        }
        self.fft.forward(&mut self.re, &mut self.im);
        for k in 0..=n / 2 {
            p[k] = self.re[k] * self.re[k] + self.im[k] * self.im[k];
        }
    }
}

/// Sum of (a[j] - b[j])² in eight partial sums (vectorises; all terms are squares, so regrouping moves last bits only).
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

/// detectPitch's YIN on one window: (tau, cmnd at the chosen lag) or None.
fn detect_pitch(x: &[f32], fs: f64, start: usize) -> Option<(f64, f64)> {
    let w = js_round(fs * 0.06).max(1024.0).min(4096.0) as usize;
    let len = x.len();
    let start = if start + w * 2 > len {
        len.saturating_sub(w * 2)
    } else {
        start
    };
    if len < w + 64 {
        return None;
    }
    let tau_min = ((fs / 2000.0).floor() as usize).max(2);
    let tau_max = (w - 1).min((fs / 30.0).floor() as usize);
    // the window and tau_max samples after it, zero past the end (JS `x[...] || 0`)
    let win: Vec<f64> = (0..w + tau_max)
        .map(|i| x.get(start + i).map_or(0.0, |&v| v as f64))
        .collect();
    let mut d = vec![0f64; tau_max + 1];
    for tau in 1..=tau_max {
        d[tau] = diff_energy(&win[..w], &win[tau..tau + w]);
    }
    let mut cmnd = vec![0f64; tau_max + 1];
    cmnd[0] = 1.0;
    let mut running = 0.0;
    for tau in 1..=tau_max {
        running += d[tau];
        cmnd[tau] = if running > 0.0 {
            (d[tau] * tau as f64) / running
        } else {
            1.0
        };
    }
    let mut best: i64 = -1;
    let mut tau = tau_min;
    while tau <= tau_max {
        if cmnd[tau] < 0.15 {
            while tau + 1 <= tau_max && cmnd[tau + 1] < cmnd[tau] {
                tau += 1;
            }
            best = tau as i64;
            break;
        }
        tau += 1;
    }
    if best < 0 {
        let mut min = f64::INFINITY;
        for t in tau_min..=tau_max {
            if cmnd[t] < min {
                min = cmnd[t];
                best = t as i64;
            }
        }
        if min > 0.35 || best < 0 {
            return None;
        }
    }
    let b = best as usize;
    let mut t = b as f64;
    if b > 1 && b < tau_max {
        let (a, m, c) = (cmnd[b - 1], cmnd[b], cmnd[b + 1]);
        let den = a - 2.0 * m + c;
        if den != 0.0 {
            t = b as f64 + (0.5 * (a - c)) / den;
        }
    }
    Some((t, cmnd[b]))
}

const MAJOR: [f64; 12] = [
    6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
const MINOR: [f64; 12] = [
    6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];

fn correlate(a: &[f64; 12], b: &[f64; 12]) -> f64 {
    let ma = a.iter().fold(0.0, |s, v| s + v) / 12.0;
    let mb = b.iter().fold(0.0, |s, v| s + v) / 12.0;
    let (mut num, mut da, mut db) = (0.0, 0.0, 0.0);
    for i in 0..12 {
        num += (a[i] - ma) * (b[i] - mb);
        da += (a[i] - ma) * (a[i] - ma);
        db += (b[i] - mb) * (b[i] - mb);
    }
    if da != 0.0 && db != 0.0 {
        num / (da * db).sqrt()
    } else {
        0.0
    }
}

/// detectKey (Krumhansl-Kessler): (best index = 2 key + minor, its r, runner-up index); a stable sort as in the JS.
fn detect_key(chroma: &[f64; 12]) -> (usize, f64, usize) {
    let mut results: Vec<(usize, f64)> = Vec::with_capacity(24);
    for k in 0..12 {
        for (s, prof) in [MAJOR, MINOR].iter().enumerate() {
            let rot: [f64; 12] = std::array::from_fn(|i| prof[(i + 12 - k) % 12]);
            results.push((2 * k + s, correlate(chroma, &rot)));
        }
    }
    results.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    (results[0].0, results[0].1, results[1].0)
}

/// Replaces non-finite samples with 0; returns how many there were.
fn clean(x: &mut [f32]) -> usize {
    let mut bad = 0;
    for v in x.iter_mut() {
        if !v.is_finite() {
            *v = 0.0;
            bad += 1;
        }
    }
    bad
}

/// analyzeAudio's measurements over nch planar channels of n >= 1 samples (cleaned in place). `max_t` = samples
/// scanned for onsets (0 = none), `segment_per` = sub-blocks per loudness segment (0 = none). The result slot gets
/// the fields listed in dsp/index.js analyzeKernel.
#[no_mangle]
pub extern "C" fn dsp_analyze(
    input: *mut f32,
    nch: usize,
    n: usize,
    fs: f64,
    lite: u32,
    max_t: usize,
    segment_per: usize,
) {
    // SAFETY: input holds nch * n f32 (shim).
    let input = unsafe { slice_mut(input, nch * n) };
    let invalid = clean(input);
    let chans: Vec<&[f32]> = input.chunks(n).take(nch).collect();
    let lite = lite != 0;
    let duration = n as f64 / fs;

    // levels
    let (mut peak, mut clipped) = (0f64, 0usize);
    let mut sq = [0f64; 4];
    let mut mono = vec![0f32; n];
    let k = nch as f64;
    for ch in &chans {
        for (i, &v) in ch.iter().enumerate() {
            let v = v as f64;
            let a = v.abs();
            if a > peak {
                peak = a;
            }
            if a >= 0.999 {
                clipped += 1;
            }
            sq[i & 3] += v * v;
            mono[i] = (mono[i] as f64 + v / k) as f32;
        }
    }
    let sum_sq = (sq[0] + sq[1]) + (sq[2] + sq[3]);
    let mut dc = 0.0;
    for &v in &mono {
        dc += v as f64;
    }
    dc /= n as f64;
    let thr = 0.001;
    let mut first = 0;
    while first < n && (mono[first] as f64).abs() < thr {
        first += 1;
    }
    let mut last = n - 1;
    while last > first && (mono[last] as f64).abs() < thr {
        last -= 1;
    }
    let silent = first >= n;

    // loudness
    let e = sub_block_energies(&chans, fs);
    let loud = loudness_stats(&e);
    let true_peak = if lite {
        f64::NAN
    } else {
        peak.max(true_peak_of(&chans[..nch.min(2)], 0.0))
    };

    // stereo
    let mut st = [0f64; 7];
    if nch >= 2 {
        let (l, r) = (chans[0], chans[1]);
        let [b0, b1, b2, a1, a2] = lowpass_coeffs(fs, 150.0);
        let (mut x1, mut x2, mut y1, mut y2, mut u1, mut u2, mut v1, mut v2) =
            (0f64, 0f64, 0f64, 0f64, 0f64, 0f64, 0f64, 0f64);
        let (mut lr, mut ll, mut rr, mut mid, mut side, mut low_mid, mut low_side) =
            (0f64, 0f64, 0f64, 0f64, 0f64, 0f64, 0f64);
        for i in 0..n {
            let (li, ri) = (l[i] as f64, r[i] as f64);
            lr += li * ri;
            ll += li * li;
            rr += ri * ri;
            let m = (li + ri) / 2.0;
            let s = (li - ri) / 2.0;
            mid += m * m;
            side += s * s;
            let ym = b0 * m + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            x2 = x1;
            x1 = m;
            y2 = y1;
            y1 = ym;
            let ys = b0 * s + b1 * u1 + b2 * u2 - a1 * v1 - a2 * v2;
            u2 = u1;
            u1 = s;
            v2 = v1;
            v1 = ys;
            low_mid += ym * ym;
            low_side += ys * ys;
        }
        st = [lr, ll, rr, mid, side, low_mid, low_side];
    }

    // spectrum, flatness, chroma
    const N: usize = 4096;
    let bin_hz = fs / N as f64;
    let mut total = vec![0f64; N / 2 + 1];
    let mut chroma = [0f64; 12];
    let (mut flat_sum, mut flat_frames) = (0.0, 0usize);
    let region_start = if silent { 0 } else { first };
    let region_len = if silent { n } else { (last - first + 1).max(1) };
    let frames = region_len.div_ceil(N).min(300).max(1);
    let stride = if frames > 1 {
        (region_len as f64 - N as f64) / (frames - 1) as f64
    } else {
        0.0
    };
    let f_lo = ((100.0 / bin_hz).floor() as usize).max(1);
    let f_hi = (N / 2).min((10000.0 / bin_hz).floor() as usize);
    // pitch class per bin (constant across frames): -1 outside 55 Hz .. 5 kHz
    let pc: Vec<i32> = (0..=N / 2)
        .map(|k| {
            let hz = k as f64 * bin_hz;
            if (55.0..=5000.0).contains(&hz) {
                ((js_round(69.0 + 12.0 * (hz / 440.0).log2()) as i64 % 12 + 12) % 12) as i32
            } else {
                -1
            }
        })
        .collect();
    let mut spec = Spectra::new(N);
    let mut p = vec![0f64; N / 2 + 1];
    for f in 0..frames {
        let start = js_round(region_start as f64 + stride.max(0.0) * f as f64) as i64;
        spec.power(&mono, start, &mut p);
        let (mut log_sum, mut lin_sum, mut cnt) = (0.0, 0.0, 0usize);
        for k in 1..p.len() {
            total[k] += p[k];
            if k >= f_lo && k <= f_hi {
                log_sum += (p[k] + 1e-20).ln();
                lin_sum += p[k];
                cnt += 1;
            }
            if pc[k] >= 0 {
                chroma[pc[k] as usize] += p[k].sqrt();
            }
        }
        if cnt > 0 && lin_sum > 1e-12 {
            flat_sum += (log_sum / cnt as f64).exp() / (lin_sum / cnt as f64);
            flat_frames += 1;
        }
    }
    let spectrum = spectrum_stats(&total, bin_hz);
    let flatness = if flat_frames > 0 {
        flat_sum / flat_frames as f64
    } else {
        1.0
    };

    // onsets (spectral flux) and tempo
    const H: usize = 512;
    const NF: usize = 1024;
    let max_t = if lite { 0 } else { max_t.min(n) };
    let mut env: Vec<f64> = Vec::new();
    {
        let mut spec = Spectra::new(NF);
        let mut p = vec![0f64; NF / 2 + 1];
        let mut mag = vec![0f64; NF / 2 + 1];
        let mut prev = vec![0f64; NF / 2 + 1];
        let mut s = 0;
        while s + NF <= max_t {
            spec.power(&mono, s as i64, &mut p);
            for k in 0..p.len() {
                mag[k] = (1000.0 * p[k].sqrt()).ln_1p();
            }
            let mut flux = 0.0;
            if s > 0 {
                for k in 1..mag.len() {
                    let d = mag[k] - prev[k];
                    if d > 0.0 {
                        flux += d;
                    }
                }
            }
            env.push(flux);
            std::mem::swap(&mut prev, &mut mag);
            s += H;
        }
    }
    let fps = fs / H as f64;
    let mut onset_times: Vec<f64> = Vec::new();
    let mut strong = 0;
    if env.len() > 3 {
        let mx = env.iter().fold(f64::NEG_INFINITY, |a, &b| a.max(b));
        let mx = if mx == 0.0 { 1.0 } else { mx };
        let norm: Vec<f64> = env.iter().map(|v| v / mx).collect();
        let min_gap = js_round(fps * 0.05);
        let mut last_onset = f64::NEG_INFINITY;
        for i in 1..norm.len() - 1 {
            if norm[i] < norm[i - 1] || norm[i] < norm[i + 1] {
                continue;
            }
            let (lo, hi) = (i.saturating_sub(16), norm.len().min(i + 16));
            let mut local = 0.0;
            for v in &norm[lo..hi] {
                local += v;
            }
            if norm[i] > local / (hi - lo) as f64 + 0.08
                && norm[i] > 0.12
                && i as f64 - last_onset >= min_gap
            {
                onset_times.push(i as f64 / fps);
                if norm[i] > 0.3 {
                    strong += 1;
                }
                last_onset = i as f64;
            }
        }
    }
    let (mut bpm, mut tempo_conf) = (f64::NAN, f64::NAN);
    if duration >= 3.0 && strong >= 4 && env.len() as f64 > fps * 2.0 {
        let m = env.iter().fold(0.0, |a, b| a + b) / env.len() as f64;
        let x: Vec<f64> = env.iter().map(|v| (v - m).max(0.0)).collect();
        let lag_min = ((60.0 * fps) / 200.0).floor() as usize;
        let lag_max = (x.len() - 1).min(((60.0 * fps) / 60.0).ceil() as usize);
        let mut r0 = 0.0;
        for v in &x {
            r0 += v * v;
        }
        let mut acf = vec![0f64; lag_max + 2];
        let mut l = lag_min;
        while l <= lag_max + 1 && l < x.len() {
            // four products per step in four chains would change the order; one chain per lag keeps it
            let mut s = 0.0;
            for i in 0..x.len() - l {
                s += x[i] * x[i + l];
            }
            acf[l] = s / (x.len() - l) as f64;
            l += 1;
        }
        let (mut best, mut best_score) = (-1i64, f64::NEG_INFINITY);
        for l in lag_min..=lag_max {
            let b = (60.0 * fps) / l as f64;
            let w = (-0.5 * ((b / 120.0).log2() / 0.9).powi(2)).exp();
            let score = acf[l] * w;
            if score > best_score {
                best_score = score;
                best = l as i64;
            }
        }
        if best > lag_min as i64 && best < lag_max as i64 && r0 > 0.0 {
            let b = best as usize;
            let mut lag = b as f64;
            let (a, m2, c) = (acf[b - 1], acf[b], acf[b + 1]);
            let den = a - 2.0 * m2 + c;
            if den != 0.0 {
                lag = b as f64 + (0.5 * (a - c)) / den;
            }
            let mut mean = 0.0;
            for l in lag_min..=lag_max {
                mean += acf[l];
            }
            mean /= (lag_max - lag_min + 1) as f64;
            tempo_conf = if mean > 0.0 {
                ((acf[b] / mean - 1.0) / 3.0).min(1.0).max(0.0)
            } else {
                0.0
            };
            bpm = (60.0 * fps) / lag;
        }
    }

    // pitch (monophonic material only) and key
    let one_shot = !silent && (duration < 1.2 || (duration < 2.0 && onset_times.len() <= 2));
    let pitch = if !lite && !silent && flatness < 0.35 && (one_shot || duration <= 8.0) {
        detect_pitch(&mono, fs, (n - 1).min(first + js_round(fs * 0.03) as usize))
    } else {
        None
    };
    let chroma_sum = chroma.iter().fold(0.0, |a, b| a + b);
    let key = if !lite && !silent && duration >= 2.0 && chroma_sum > 0.0 && flatness < 0.5 {
        Some(detect_key(&chroma))
    } else {
        None
    };

    let mut out = vec![
        invalid as f64,
        peak,
        sum_sq,
        clipped as f64,
        dc,
        first as f64,
        last as f64,
        loud[0],
        loud[1],
        loud[2],
        loud[3],
        true_peak,
    ];
    out.extend_from_slice(&st);
    out.extend_from_slice(&spectrum);
    out.extend_from_slice(&[flatness, onset_times.len() as f64, bpm, tempo_conf]);
    match pitch {
        Some((t, c)) => out.extend_from_slice(&[t, c]),
        None => out.extend_from_slice(&[f64::NAN, f64::NAN]),
    }
    match key {
        Some((a, r, b)) => out.extend_from_slice(&[a as f64, r, b as f64]),
        None => out.extend_from_slice(&[f64::NAN, f64::NAN, f64::NAN]),
    }
    let shown = onset_times.len().min(16);
    out.push(shown as f64);
    out.extend_from_slice(&onset_times[..shown]);
    if segment_per > 0 {
        let mut s = 0;
        let mut segs = Vec::new();
        while s < e.len() {
            let (mut z, mut c) = (0.0, 0usize);
            for v in &e[s..e.len().min(s + segment_per)] {
                z += v;
                c += 1;
            }
            segs.push(lufs_of(z / c as f64));
            s += segment_per;
        }
        out.push(segs.len() as f64);
        out.extend(segs);
    } else {
        out.push(0.0);
    }
    set_result(out);
}

/// Size of the level meter's state (see dsp_meter_push).
pub const METER_STATE: usize = 34 + 4096 / 2 + 1;

/// createLevelMeter's push on nch (1 or 2) planar channels of n samples (cleaned in place). `state` (METER_STATE f64,
/// carried by the JS between pushes): [peak, sumSq, mid, side, lowMid, lowSide, blockSum, blockFill, samples, nextSpec,
/// low-pass states x8, K-weighting states 2 x 8, spectrum total (N/2 + 1)]. The result slot gets [invalid, new
/// sub-block energies...].
#[no_mangle]
pub extern "C" fn dsp_meter_push(
    input: *mut f32,
    nch: usize,
    n: usize,
    fs: f64,
    spec_hop: usize,
    state: *mut f64,
) {
    // SAFETY: input holds nch * n f32, state METER_STATE f64 (shim).
    let (input, st) = unsafe { (slice_mut(input, nch * n), slice_mut(state, METER_STATE)) };
    let invalid = clean(input);
    let chans: Vec<&[f32]> = input.chunks(n.max(1)).take(nch).collect();
    let [[s0, s1, s2, sa1, sa2], [h0, h1, h2, ha1, ha2]] = k_weight_coeffs(fs);
    let mut scratch = vec![0f64; n];
    let (mut peak, mut sum_sq) = (st[0], st[1]);
    for (c, x) in chans.iter().enumerate() {
        let f = &mut st[18 + 8 * c..26 + 8 * c];
        let (mut sx1, mut sx2, mut sy1, mut sy2, mut hx1, mut hx2, mut hy1, mut hy2) =
            (f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7]);
        for (i, &v) in x.iter().enumerate() {
            let v = v as f64;
            let a = v.abs();
            if a > peak {
                peak = a;
            }
            sum_sq += v * v;
            let u = s0 * v + s1 * sx1 + s2 * sx2 - sa1 * sy1 - sa2 * sy2;
            sx2 = sx1;
            sx1 = v;
            sy2 = sy1;
            sy1 = u;
            let y = h0 * u + h1 * hx1 + h2 * hx2 - ha1 * hy1 - ha2 * hy2;
            hx2 = hx1;
            hx1 = u;
            hy2 = hy1;
            hy1 = y;
            scratch[i] += y * y;
        }
        f.copy_from_slice(&[sx1, sx2, sy1, sy2, hx1, hx2, hy1, hy2]);
    }
    st[0] = peak;
    st[1] = sum_sq;
    if nch == 2 {
        let [lb0, lb1, lb2, la1, la2] = lowpass_coeffs(fs, 150.0);
        let (l, r) = (chans[0], chans[1]);
        let [mut x1, mut x2, mut y1, mut y2, mut u1, mut u2, mut v1, mut v2] =
            <[f64; 8]>::try_from(&st[10..18]).unwrap();
        let (mut mid, mut side, mut low_mid, mut low_side) = (st[2], st[3], st[4], st[5]);
        for i in 0..n {
            let (li, ri) = (l[i] as f64, r[i] as f64);
            let m = li + ri;
            let d = li - ri;
            mid += m * m;
            side += d * d;
            let ym = lb0 * m + lb1 * x1 + lb2 * x2 - la1 * y1 - la2 * y2;
            x2 = x1;
            x1 = m;
            y2 = y1;
            y1 = ym;
            let ys = lb0 * d + lb1 * u1 + lb2 * u2 - la1 * v1 - la2 * v2;
            u2 = u1;
            u1 = d;
            v2 = v1;
            v1 = ys;
            low_mid += ym * ym;
            low_side += ys * ys;
        }
        st[2..6].copy_from_slice(&[mid, side, low_mid, low_side]);
        st[10..18].copy_from_slice(&[x1, x2, y1, y2, u1, u2, v1, v2]);
    }
    let hop = js_round(fs * 0.1).max(1.0);
    let mut out = vec![invalid as f64];
    let (mut block_sum, mut block_fill) = (st[6], st[7]);
    for &v in &scratch {
        block_sum += v;
        block_fill += 1.0;
        if block_fill == hop {
            out.push(block_sum / hop);
            block_sum = 0.0;
            block_fill = 0.0;
        }
    }
    st[6] = block_sum;
    st[7] = block_fill;
    // spectrum: one frame (mono mix) every spec_hop samples; one that would straddle two pushes starts the next one
    const N: usize = 4096;
    let samples = st[8] as i64;
    let mut at = (st[9] as i64 - samples).max(0) as usize;
    if at + N <= n {
        let hann = hann_f32(N);
        let mut fft = RealFft::new(N);
        let (mut re, mut im) = (vec![0f64; N / 2 + 1], vec![0f64; N / 2 + 1]);
        let k = nch as f64;
        while at + N <= n {
            fft.load(|i| {
                let mut v = 0.0;
                for c in &chans {
                    v += c[at + i] as f64;
                }
                (v / k) * hann[i]
            });
            fft.forward(&mut re, &mut im);
            let total = &mut st[34..];
            for b in 1..=N / 2 {
                total[b] += re[b] * re[b] + im[b] * im[b];
            }
            at += spec_hop;
        }
    }
    st[9] = (samples + at as i64) as f64;
    st[8] = (samples + n as i64) as f64;
    set_result(out);
}

/// [integrated, momentary max, short-term max, range, all, centroid numerator, band energies x6, low peak Hz] of the
/// level meter's energies and spectrum total (NaN = null).
#[no_mangle]
pub extern "C" fn dsp_meter_stats(e: *const f64, ne: usize, total: *const f64, bin_hz: f64) {
    // SAFETY: e holds ne f64, total N/2 + 1 (shim).
    let (e, total) = unsafe { (slice(e, ne), slice(total, 4096 / 2 + 1)) };
    let mut out = if e.is_empty() {
        vec![-200.0, f64::NAN, f64::NAN, f64::NAN]
    } else {
        loudness_stats(e).to_vec()
    };
    out.extend_from_slice(&spectrum_stats(total, bin_hz));
    set_result(out);
}

/// envelopeTimes' frames: RMS over all channels of hop-long frames.
#[no_mangle]
pub extern "C" fn dsp_envelope_frames(
    input: *const f32,
    nch: usize,
    n: usize,
    hop: usize,
    out: *mut f64,
) {
    let frames = n.div_ceil(hop);
    // SAFETY: input nch * n f32, out frames f64 (shim).
    let (input, out) = unsafe { (slice(input, nch * n), slice_mut(out, frames)) };
    for (f, o) in out.iter_mut().enumerate() {
        let (s, e) = (f * hop, n.min(f * hop + hop));
        let mut z = 0.0;
        for ch in input.chunks(n).take(nch) {
            for &v in &ch[s..e] {
                z += v as f64 * v as f64;
            }
        }
        *o = (z / (nch * (e - s)).max(1) as f64).sqrt();
    }
}
