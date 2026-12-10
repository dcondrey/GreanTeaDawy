//! Radix-2 complex FFTs: the restoration STFT's (forward e^-i, inverse scaled by 1/n) and the analysis one (the
//! spectrum/spectrogram FFT, whose twiddle table differs in sign convention and in its float rounding path).
use crate::mem::slice_mut;
use std::f64::consts::PI;

pub struct Fft {
    n: usize,
    rev: Vec<u32>,
    /// Per stage (len = 2, 4, ... n), the twiddles cos[k * n / len] and sin[k * n / len] for k < len / 2, laid out
    /// contiguously so the butterflies vectorise; the values are the table's, so results match the strided form.
    stage_cos: Vec<f64>,
    stage_sin: Vec<f64>,
    stage_sin_neg: Vec<f64>,
}

impl Fft {
    /// `negate_sin` builds the analysis table (sin[i] = -sin(2πi/n)); otherwise the restoration one.
    pub fn new(n: usize, negate_sin: bool) -> Fft {
        let h = n / 2;
        let mut cos = vec![0.0; h];
        let mut sin = vec![0.0; h];
        for i in 0..h {
            let a = 2.0 * PI * i as f64 / n as f64;
            cos[i] = a.cos();
            sin[i] = if negate_sin { -a.sin() } else { a.sin() };
        }
        let bits = n.trailing_zeros();
        let rev = (0..n as u32)
            .map(|i| if bits == 0 { 0 } else { i.reverse_bits() >> (32 - bits) })
            .collect();
        let (mut stage_cos, mut stage_sin) = (Vec::with_capacity(n), Vec::with_capacity(n));
        let mut len = 2;
        while len <= n {
            let step = n / len;
            for k in 0..len / 2 {
                stage_cos.push(cos[k * step]);
                stage_sin.push(sin[k * step]);
            }
            len <<= 1;
        }
        let stage_sin_neg = stage_sin.iter().map(|v: &f64| -v).collect();
        Fft { n, rev, stage_cos, stage_sin, stage_sin_neg }
    }

    /// Radix-2 butterflies with twiddle (wr, sgn * wi) per stage. The sign is folded into a negated copy of the sine
    /// table (negation is exact) so the inner loop is 4 mul + 6 add/sub on f64x2 lanes.
    fn butterflies(&self, re: &mut [f64], im: &mut [f64], sgn: f64) {
        let n = self.n;
        let sin = if sgn < 0.0 { &self.stage_sin_neg } else { &self.stage_sin };
        // len 2: the twiddle is cos 0 = 1, ±sin 0 = ±0, so tr = rb and ti = ib exactly
        for (rc, ic) in re.chunks_exact_mut(2).zip(im.chunks_exact_mut(2)) {
            let (tr, ti) = (rc[1], ic[1]);
            rc[1] = rc[0] - tr;
            ic[1] = ic[0] - ti;
            rc[0] += tr;
            ic[0] += ti;
        }
        // Then the stages two at a time (len L and 2L in one sweep): the same butterflies with the same twiddles in the
        // same order, so the values are identical, but each element is loaded and stored once per two stages. The data
        // fits in L1; the radix-2 loop was bound by loads/stores, not arithmetic.
        let mut len = 4;
        let mut off = 1;
        while 2 * len <= n {
            let (h, l) = (len >> 1, len);
            let (c1, s1) = (&self.stage_cos[off..off + h], &sin[off..off + h]);
            let (c2, s2) = (&self.stage_cos[off + h..off + h + l], &sin[off + h..off + h + l]);
            for (rc, ic) in re.chunks_exact_mut(2 * l).zip(im.chunks_exact_mut(2 * l)) {
                let (r01, r23) = rc.split_at_mut(l);
                let (i01, i23) = ic.split_at_mut(l);
                let (r0, r1) = r01.split_at_mut(h);
                let (r2, r3) = r23.split_at_mut(h);
                let (i0, i1) = i01.split_at_mut(h);
                let (i2, i3) = i23.split_at_mut(h);
                for k in 0..h {
                    let (wr, wi) = (c1[k], s1[k]);
                    let (tr, ti) = (r1[k] * wr - i1[k] * wi, r1[k] * wi + i1[k] * wr);
                    let (y1r, y1i) = (r0[k] - tr, i0[k] - ti);
                    let (y0r, y0i) = (r0[k] + tr, i0[k] + ti);
                    let (tr, ti) = (r3[k] * wr - i3[k] * wi, r3[k] * wi + i3[k] * wr);
                    let (y3r, y3i) = (r2[k] - tr, i2[k] - ti);
                    let (y2r, y2i) = (r2[k] + tr, i2[k] + ti);
                    let (wr, wi) = (c2[k], s2[k]);
                    let (tr, ti) = (y2r * wr - y2i * wi, y2r * wi + y2i * wr);
                    r0[k] = y0r + tr;
                    i0[k] = y0i + ti;
                    r2[k] = y0r - tr;
                    i2[k] = y0i - ti;
                    let (wr, wi) = (c2[k + h], s2[k + h]);
                    let (tr, ti) = (y3r * wr - y3i * wi, y3r * wi + y3i * wr);
                    r1[k] = y1r + tr;
                    i1[k] = y1i + ti;
                    r3[k] = y1r - tr;
                    i3[k] = y1i - ti;
                }
            }
            off += h + l;
            len <<= 2;
        }
        if len <= n {
            let half = len >> 1;
            let (wc, ws) = (&self.stage_cos[off..off + half], &sin[off..off + half]);
            for (rc, ic) in re.chunks_exact_mut(len).zip(im.chunks_exact_mut(len)) {
                let (ra, rb) = rc.split_at_mut(half);
                let (ia, ib) = ic.split_at_mut(half);
                for k in 0..half {
                    let (wr, wi) = (wc[k], ws[k]);
                    let tr = rb[k] * wr - ib[k] * wi;
                    let ti = rb[k] * wi + ib[k] * wr;
                    rb[k] = ra[k] - tr;
                    ib[k] = ia[k] - ti;
                    ra[k] += tr;
                    ia[k] += ti;
                }
            }
        }
    }

    fn permute(&self, re: &mut [f64], im: &mut [f64]) {
        for i in 0..self.n {
            let j = self.rev[i] as usize;
            if j > i {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
    }

    /// Restoration FFT (`restore.js` fft: forward -sin, inverse +sin and divided by n) of input already stored in
    /// bit-reversed order (index j at rev(j)), which a caller filling the buffers anyway can do for free: skips the
    /// permutation's scattered swaps.
    pub fn run_reversed(&self, re: &mut [f64], im: &mut [f64], inverse: bool) {
        debug_assert!(re.len() == self.n && im.len() == self.n);
        self.butterflies(re, im, if inverse { 1.0 } else { -1.0 });
        if inverse {
            // n is a power of two, so multiplying by 1/n is exactly dividing by n
            let inv = 1.0 / self.n as f64;
            for (r, i) in re.iter_mut().zip(im.iter_mut()) {
                *r *= inv;
                *i *= inv;
            }
        }
    }

    /// Analysis FFT (`analysis.js` fft): table already holds -sin.
    pub fn run_analysis(&self, re: &mut [f64], im: &mut [f64]) {
        self.permute(re, im);
        self.butterflies(re, im, 1.0);
    }
}

/// FFT of n real samples through one complex FFT of n/2 (even samples real, odd imaginary) and a split pass, the
/// restoration convention: half the work of a complex FFT of n. Bins 0..=n/2 are produced/consumed.
pub struct RealFft {
    m: usize,
    half: &'static Fft,
    /// W^k = e^{-2πik/n} for k in 0..=n/2: cos and sin(2πk/n).
    wc: Vec<f64>,
    ws: Vec<f64>,
    zr: Vec<f64>,
    zi: Vec<f64>,
}

impl RealFft {
    pub fn new(n: usize) -> RealFft {
        let m = n / 2;
        let a = |k: usize| 2.0 * PI * k as f64 / n as f64;
        RealFft {
            m,
            half: cached(m, false),
            wc: (0..=m).map(|k| a(k).cos()).collect(),
            ws: (0..=m).map(|k| a(k).sin()).collect(),
            zr: vec![0.0; m],
            zi: vec![0.0; m],
        }
    }

    /// Packs the frame: `get(i)` is real sample i (even samples go to zr, odd to zi).
    #[inline]
    pub fn load(&mut self, mut get: impl FnMut(usize) -> f64) {
        let rev = &self.half.rev;
        for j in 0..self.m {
            let r = rev[j] as usize;
            self.zr[r] = get(2 * j);
            self.zi[r] = get(2 * j + 1);
        }
    }

    /// Forward transform of the loaded frame into re/im[0..=n/2].
    pub fn forward(&mut self, re: &mut [f64], im: &mut [f64]) {
        let m = self.m;
        self.half.run_reversed(&mut self.zr, &mut self.zi, false);
        let (zr, zi) = (&self.zr, &self.zi);
        for k in 0..=m {
            // Z[m] wraps to Z[0]; a compare instead of `%` (an integer division per bin)
            let (a, b) = (if k == m { 0 } else { k }, if k == 0 { 0 } else { m - k });
            let (pr, pi, qr, qi) = (zr[a], zi[a], zr[b], -zi[b]);
            let (er, ei) = (0.5 * (pr + qr), 0.5 * (pi + qi));
            // Fo = -i (Z[k] - conj Z[m-k]) / 2
            let (or, oi) = (0.5 * (pi - qi), -0.5 * (pr - qr));
            let (c, s) = (self.wc[k], -self.ws[k]);
            re[k] = er + (or * c - oi * s);
            im[k] = ei + (or * s + oi * c);
        }
    }

    /// Inverse of the Hermitian spectrum re/im[0..=n/2] (the imaginary parts of bins 0 and n/2 are ignored); `put(i, v)`
    /// receives real sample i.
    pub fn inverse(&mut self, re: &[f64], im: &[f64], mut put: impl FnMut(usize, f64)) {
        let m = self.m;
        for k in 0..m {
            let (xr, xi) = (re[k], if k == 0 { 0.0 } else { im[k] });
            let (yr, yi) = (re[m - k], if k == 0 { 0.0 } else { -im[m - k] });
            let (er, ei) = (0.5 * (xr + yr), 0.5 * (xi + yi));
            let (gr, gi) = (0.5 * (xr - yr), 0.5 * (xi - yi));
            // Fo = G * W^-k, W^-k = c + i s
            let (c, s) = (self.wc[k], self.ws[k]);
            let (or, oi) = (gr * c - gi * s, gr * s + gi * c);
            let r = self.half.rev[k] as usize;
            self.zr[r] = er - oi;
            self.zi[r] = ei + or;
        }
        self.half.run_reversed(&mut self.zr, &mut self.zi, true);
        for j in 0..m {
            put(2 * j, self.zr[j]);
            put(2 * j + 1, self.zi[j]);
        }
    }
}

// Tables per (size, convention), built once: the analysis FFT is called per frame (spectrogram, meters).
static mut CACHE: Vec<(usize, bool, &'static Fft)> = Vec::new();

/// The cached FFT for n with this sign convention (see Fft::new).
pub fn cached(n: usize, negate_sin: bool) -> &'static Fft {
    // SAFETY: single-threaded wasm; entries are leaked boxes, never freed or mutated after insertion.
    let cache = unsafe { &mut *std::ptr::addr_of_mut!(CACHE) };
    if let Some(&(_, _, f)) = cache.iter().find(|(m, s, _)| *m == n && *s == negate_sin) {
        return f;
    }
    let f: &'static Fft = Box::leak(Box::new(Fft::new(n, negate_sin)));
    cache.push((n, negate_sin, f));
    f
}

/// In-place analysis FFT of n (a power of two ≥ 1) complex values.
#[no_mangle]
pub extern "C" fn dsp_fft_analysis(re: *mut f64, im: *mut f64, n: usize) {
    // SAFETY: the shim passes two separate allocations of n f64 each.
    let (re, im) = unsafe { (slice_mut(re, n), slice_mut(im, n)) };
    if n >= 2 {
        cached(n, true).run_analysis(re, im);
    }
}
