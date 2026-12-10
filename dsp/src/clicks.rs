//! Click repair: impulsive outliers in a local autoregressive model's residual, replaced by least-squares AR
//! interpolation (Janssen / Godsill & Rayner). Mirrors restore.js repairClicks.
use crate::mem::{set_result, slice, slice_mut};
use std::collections::HashMap;
use std::f64::consts::PI;

/// AR coefficients a[0..=order] (a[0] = 1) of y by the autocorrelation method on a Hann-windowed block (Levinson-Durbin).
fn ar_coefficients(y: &[f64], order: usize, windows: &mut HashMap<usize, Vec<f64>>) -> Vec<f64> {
    let n = y.len();
    let w = windows.entry(n).or_insert_with(|| (0..n).map(|i| 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos()).collect());
    let yw: Vec<f64> = y.iter().zip(w.iter()).map(|(a, b)| a * b).collect();
    let mut r = vec![0f64; order + 1];
    autocorrelation(&yw, &mut r);
    r[0] = r[0] * (1.0 + 1e-9) + 1e-12;
    let mut a = vec![0f64; order + 1];
    a[0] = 1.0;
    let mut err = r[0];
    let mut tmp = vec![0f64; order + 1];
    for m in 1..=order {
        let mut acc = r[m];
        for i in 1..m {
            acc += a[i] * r[m - i];
        }
        let k = -acc / err;
        tmp.copy_from_slice(&a);
        for i in 1..m {
            a[i] = tmp[i] + k * tmp[m - i];
        }
        a[m] = k;
        err *= 1.0 - k * k;
        if !(err > 0.0) {
            break;
        }
    }
    a
}

/// r[k] = sum over i in k..n of y[i] y[i - k], each lag summed in ascending i like a single loop. Four lags run
/// together: four independent dependency chains (an f64 add has several cycles of latency) and one load of y[i] for
/// four products, with every lag's own summation order unchanged, so the sums are bit-identical.
fn autocorrelation(y: &[f64], r: &mut [f64]) {
    let n = y.len();
    let lags = r.len();
    let mut k = 0;
    while k + 4 <= lags {
        let mut s = [0f64; 4];
        for i in k..(k + 3).min(n) {
            for j in 0..=(i - k) {
                s[j] += y[i] * y[i - k - j];
            }
        }
        for i in k + 3..n {
            let v = y[i];
            let b = &y[i - k - 3..=i - k];
            s[0] += v * b[3];
            s[1] += v * b[2];
            s[2] += v * b[1];
            s[3] += v * b[0];
        }
        r[k..k + 4].copy_from_slice(&s);
        k += 4;
    }
    for k in k..lags {
        let mut s = 0.0;
        for i in k..n {
            s += y[i] * y[i - k];
        }
        r[k] = s;
    }
}

/// Residual e[t] = sum over kk in 0..=min(order, t) of a[kk] x[t - kk] for t in from..to, four outputs at a time
/// (independent chains; each output's terms are added in the same kk order, so values are unchanged).
fn residual(a: &[f64], x: &[f64], from: usize, to: usize) -> Vec<f64> {
    let order = a.len() - 1;
    let mut e = Vec::with_capacity(to.saturating_sub(from));
    let mut t = from;
    while t < to && t < order {
        let mut s = 0.0;
        for kk in 0..=t {
            s += a[kk] * x[t - kk];
        }
        e.push(s);
        t += 1;
    }
    while t + 4 <= to {
        let mut s = [0f64; 4];
        for (kk, &ak) in a.iter().enumerate() {
            let b = &x[t - kk..t - kk + 4];
            s[0] += ak * b[0];
            s[1] += ak * b[1];
            s[2] += ak * b[2];
            s[3] += ak * b[3];
        }
        e.extend_from_slice(&s);
        t += 4;
    }
    while t < to {
        let mut s = 0.0;
        for kk in 0..=order {
            s += a[kk] * x[t - kk];
        }
        e.push(s);
        t += 1;
    }
    e
}

/// Cholesky solve of the SPD system M v = b in place; false when singular.
fn cholesky_solve(mm: &mut [f64], b: &mut [f64], m: usize) -> bool {
    for i in 0..m {
        for j in 0..=i {
            let mut s = mm[i * m + j];
            for k in 0..j {
                s -= mm[i * m + k] * mm[j * m + k];
            }
            if i == j {
                if !(s > 0.0) {
                    return false;
                }
                mm[i * m + i] = s.sqrt();
            } else {
                mm[i * m + j] = s / mm[j * m + j];
            }
        }
    }
    for i in 0..m {
        let mut s = b[i];
        for k in 0..i {
            s -= mm[i * m + k] * b[k];
        }
        b[i] = s / mm[i * m + i];
    }
    for i in (0..m).rev() {
        let mut s = b[i];
        for k in i + 1..m {
            s -= mm[k * m + i] * b[k];
        }
        b[i] = s / mm[i * m + i];
    }
    true
}

/// Least-squares AR interpolation of y[s, s + m); writes into y; false when it could not be solved.
fn lsar_interpolate(y: &mut [f64], a: &[f64], s: usize, m: usize) -> bool {
    let p = a.len() - 1;
    let n = y.len() as i64;
    let mut mm = vec![0f64; m * m];
    let mut rhs = vec![0f64; m];
    let (si, mi, pi) = (s as i64, m as i64, p as i64);
    let n_lo = pi.max(si);
    let n_hi = (n - 1).min(si + mi - 1 + pi);
    for q in n_lo..=n_hi {
        let mut known = 0.0;
        for k in 0..=pi {
            let j = q - k;
            if j < si || j >= si + mi {
                known += a[k as usize] * y[j as usize];
            }
        }
        let j_lo = si.max(q - pi);
        let j_hi = (si + mi - 1).min(q);
        for i in j_lo..=j_hi {
            let ci = a[(q - i) as usize];
            rhs[(i - si) as usize] -= ci * known;
            for j in j_lo..=j_hi {
                mm[((i - si) * mi + (j - si)) as usize] += ci * a[(q - j) as usize];
            }
        }
    }
    let mut trace = 0.0;
    for i in 0..m {
        trace += mm[i * m + i];
    }
    for i in 0..m {
        mm[i * m + i] += 1e-9 * trace + 1e-18;
    }
    if !cholesky_solve(&mut mm, &mut rhs, m) {
        return false;
    }
    if rhs.iter().any(|v| !v.is_finite()) {
        return false;
    }
    y[s..s + m].copy_from_slice(&rhs);
    true
}

/// repairClicks over x[a0, a1) with threshold multiple `k` and longest repair `max_len`. Writes the repaired samples
/// to `out` and leaves [skipped, start0, len0, start1, len1, ...] in the result slot.
#[no_mangle]
pub extern "C" fn dsp_repair_clicks(x: *const f32, n: usize, a0: usize, a1: usize, k: f64, max_len: usize, order: usize, out: *mut f32) {
    // SAFETY: separate allocations of n f32 each (shim).
    let (xs, out) = unsafe { (slice(x, n), slice_mut(out, n)) };
    let x: Vec<f64> = xs.iter().map(|&v| v as f64).collect();
    let mut y = x.clone();
    let mut windows = HashMap::new();
    let block = 1024;
    let mut flagged: Vec<usize> = Vec::new();
    let mut c0 = a0;
    while c0 < a1 {
        let c1 = a1.min(c0 + block);
        let w0 = c0.saturating_sub(512);
        let w1 = n.min(c1 + 512);
        if w1 - w0 >= order * 4 {
            let a = ar_coefficients(&x[w0..w1], order, &mut windows);
            let from = c0.max(order);
            if from < c1 {
                let mut e = residual(&a, &x, from, c1);
                let mut abs: Vec<f64> = e.iter().map(|v| v.abs()).collect();
                let mid = abs.len() >> 1;
                let sigma = 1.4826 * *abs.select_nth_unstable_by(mid, |p, q| p.total_cmp(q)).1;
                let th = (k * sigma).max(3e-4);
                for (i, v) in e.drain(..).enumerate() {
                    if v.abs() > th {
                        flagged.push(from + i);
                    }
                }
            }
        }
        c0 += block;
    }
    let mut bursts: Vec<(usize, usize)> = Vec::new();
    for i in flagged {
        match bursts.last_mut() {
            Some(last) if i - last.1 <= 16 => last.1 = i,
            _ => bursts.push((i, i)),
        }
    }
    let mut skipped = 0usize;
    let mut repaired: Vec<(usize, usize)> = Vec::new();
    for (bs, be) in bursts {
        let s = order.max(bs.saturating_sub(1));
        let m = (n - s).min(be + 2 - s);
        if m > max_len {
            skipped += 1;
            continue;
        }
        let w0 = s.saturating_sub(1024);
        let w1 = n.min(s + m + 1024);
        let mut ctx = y[w0..w1].to_vec();
        let lo = y[s - 1];
        let hi = y[(n - 1).min(s + m)];
        for i in 0..m {
            ctx[s - w0 + i] = lo + ((hi - lo) * (i + 1) as f64) / (m + 1) as f64;
        }
        let a = ar_coefficients(&ctx, order, &mut windows);
        if lsar_interpolate(&mut y, &a, s, m) {
            repaired.push((s, m));
        }
    }
    out.copy_from_slice(xs);
    let mut res = vec![skipped as f64];
    for &(s, m) in &repaired {
        for i in 0..m {
            out[s + i] = y[s + i] as f32;
        }
        res.push(s as f64);
        res.push(m as f64);
    }
    set_result(res);
}
