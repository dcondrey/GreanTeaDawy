// Audio analysis (Node + browser): loudness (EBU R128 / ITU-R BS.1770 LUFS), peak, RMS, spectral balance, stereo
// image, onsets, tempo, pitch, key and a rough "what is this sound" guess. Used for uploaded samples (so Claude can pick
// and tune them) and for mixdowns (render_mix). The measurements run in WebAssembly (dsp/src/analysis.rs); this file
// rounds them and builds the results.
import { noteName } from './music.js';
import { fftAnalysis, truePeakScan, analyzeKernel, meterPush, meterStats, METER_STATE, envelopeFrames } from './dsp/index.js';

const PC = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
/** Spectral bands used for "spectral balance" percentages (Hz; the ranges live in dsp/src/analysis.rs). */
const BANDS = ['sub', 'low', 'lowMid', 'mid', 'highMid', 'high'];
const toDb = (x) => (x > 1e-10 ? 20 * Math.log10(x) : -200);

/** In-place radix-2 FFT. re/im are Float64Array of length n (power of 2). */
export const fft = fftAnalysis;

/** Band percentages and centroid from [all, centroid numerator, band energies x6]. */
function spectrumOf(all, centroidNum, bandE) {
  const bands = {};
  BANDS.forEach((name, b) => { bands[name] = all > 0 ? Math.round((bandE[b] / all) * 1000) / 10 : 0; });
  return { bands, centroid: all > 0 ? centroidNum / all : 0 };
}

const lowPeakOf = (raw) => (Number.isNaN(raw) ? null : Math.round(raw * 10) / 10);

// 4× oversampling interpolator for true-peak metering: windowed sinc, 16 taps, phases 1/4, 2/4, 3/4 (dsp/src/meter.rs)
const TP_TAPS = 8;

/**
 * Streaming true-peak (inter-sample peak) meter in the spirit of ITU-R BS.1770: interpolates 4× around samples
 * within 6 dB of the running peak — the only places an "over" can hide. push(channels) per chunk, peak() at the end.
 */
export function createTruePeakMeter() {
  const hist = [];
  let peak = 0;
  const run = (x, c, flush) => {
    // history holds the last 2·TAPS samples of the previous chunk, so interpolation spans chunk borders
    const h = hist[c] || new Float64Array(TP_TAPS - 1); // leading zeros: the first samples get full context
    const buf = new Float64Array(h.length + x.length + (flush ? TP_TAPS : 0));
    buf.set(h);
    for (let i = 0; i < x.length; i++) buf[h.length + i] = Number.isFinite(x[i]) ? x[i] : 0;
    const last = buf.length - TP_TAPS; // pairs (n, n+1) need TAPS samples of look-ahead
    peak = truePeakScan(buf, Math.max(TP_TAPS - 1, h.length - TP_TAPS), last, peak);
    hist[c] = buf.slice(Math.max(0, buf.length - 2 * TP_TAPS));
  };
  return {
    push(channels) { channels.forEach((x, c) => run(x, c, false)); },
    peak() {
      // flush: evaluate the last samples with zero padding after them
      hist.forEach((_, c) => run(new Float64Array(0), c, true));
      return peak;
    }
  };
}

/**
 * "A1 +30c" for a frequency. Offsets under 20 cents are left out: an FFT peak is only accurate to about ±0.5 Hz, which
 * at 30–60 Hz is already 15–30 cents (use analyze_sound's pitch for exact tuning of one note).
 */
function hzToNote(hz) {
  if (!(hz > 0)) return null;
  const m = 69 + 12 * Math.log2(hz / 440);
  const r = Math.round(m);
  const cents = Math.round(((m - r) * 100) / 5) * 5;
  return `${PC[((r % 12) + 12) % 12]}${Math.floor(r / 12) - 1}${Math.abs(cents) >= 20 ? ` ${cents > 0 ? '+' : ''}${cents}c` : ''}`;
}

/**
 * Analyze audio.
 * @param {{ channels: Float32Array[], sampleRate: number }} audio
 * @param {{ segmentSeconds?: number, segmentLabel?: string, maxTempoSeconds?: number, lite?: boolean }} opts
 *   segmentSeconds: also report loudness per segment (e.g. 4 bars) — used for mixdowns
 *   lite: levels + spectrum + stereo only (skips onsets, tempo, pitch and key) — used for stems
 * NaN/±Infinity samples count as silence (and are reported as invalidSamples).
 */
export function analyzeAudio({ channels, sampleRate: fs }, opts = {}) {
  if (!channels?.length || !channels[0]?.length) throw new Error('No audio data');
  const n = channels[0].length;
  const nch = channels.length;
  const duration = n / fs;
  const maxT = opts.lite ? 0 : Math.min(n, Math.round(fs * (opts.maxTempoSeconds || 120)));
  const per = opts.segmentSeconds > 0 ? Math.max(1, Math.round(opts.segmentSeconds / 0.1)) : 0;
  const r = analyzeKernel(channels, fs, { lite: !!opts.lite, maxT, segmentPer: per });
  const [invalid, peak, sumSq, clipped, dc, first, last, integrated, momentaryMax, stMax, lra, truePeak] = r;
  const [lr, ll, rr, mid, side, lowMid, lowSide] = r.slice(12, 19);
  const [all, centroidNum, ...rest] = r.slice(19, 28);
  const bandE = rest.slice(0, 6);
  const lowHz = lowPeakOf(rest[6]);
  const [flatness, onsetCount, bpm, tempoConf, tau, cmnd, keyIdx, keyR, runnerIdx] = r.slice(28, 37);
  const shown = r[37];
  const onsetTimes = Array.from(r.subarray(38, 38 + shown));
  const nSeg = r[38 + shown];
  const segs = Array.from(r.subarray(39 + shown, 39 + shown + nSeg));
  const rms = Math.sqrt(sumSq / (n * nch));
  const silent = first >= n;

  const stereo = nch >= 2 ? {
    // one silent side: there is nothing to correlate (and no phase problem)
    correlation: ll && rr ? r2(lr / Math.sqrt(ll * rr)) : ll || rr ? 0 : 1,
    width: mid ? r2(Math.sqrt(side / mid)) : 0,
    lowWidth: lowMid > 1e-9 ? r2(Math.sqrt(lowSide / lowMid)) : 0,
    // + = louder left; capped at ±60 dB (a hard-panned signal)
    balanceDb: ll || rr ? r1(Math.max(-60, Math.min(60, 10 * Math.log10((ll + 1e-12) / (rr + 1e-12))))) : 0
  } : null;
  const { bands, centroid } = spectrumOf(all, centroidNum, bandE);
  const tempo = Number.isNaN(bpm) ? null : { bpm: r1(bpm), confidence: r2(tempoConf) };

  // --- classification
  const kind = silent ? 'silence' : duration < 1.2 || (duration < 2 && onsetCount <= 2) ? 'one-shot' : duration <= 30 ? 'loop' : 'long';
  let rawPitch = null;
  if (!Number.isNaN(tau)) {
    const hz = fs / tau;
    const midiF = 69 + 12 * Math.log2(hz / 440);
    const midi = Math.round(midiF);
    if (midi >= 0 && midi <= 127) rawPitch = { hz: r1(hz), midi, note: noteName(midi), cents: Math.round((midiF - midi) * 100), confidence: r2(1 - cmnd) };
  }
  // pitch only makes sense for monophonic material (one-shots, short tonal loops)
  const pitch = rawPitch && rawPitch.confidence >= 0.75 ? rawPitch : null;
  const keyName = (i) => `${PC[i >> 1]} ${i & 1 ? 'minor' : 'major'}`;
  const key = Number.isNaN(keyIdx) ? null
    : { key: PC[keyIdx >> 1], scale: keyIdx & 1 ? 'minor' : 'major', confidence: r2(keyR), runnerUp: keyName(runnerIdx) };
  const lowPct = bands.sub + bands.low;
  const highPct = bands.highMid + bands.high;
  let character;
  if (silent) character = 'silence';
  else if (kind === 'one-shot') {
    if (lowPct > 60 && centroid < 400) character = duration > 0.6 && pitch && pitch.confidence > 0.7 ? '808 / bass hit' : 'kick';
    else if (centroid > 5500 || highPct > 55) character = duration > 0.5 ? 'cymbal / open hat' : 'hi-hat / shaker';
    else if (flatness > 0.2) character = 'snare / clap / noisy percussion';
    else if (pitch && pitch.confidence > 0.7) character = `tonal one-shot (${pitch.note})`;
    else character = 'percussion';
  } else if (kind === 'loop') {
    if (key && key.confidence > 0.55 && flatness < 0.25) character = lowPct > 55 ? 'bass loop' : 'melodic loop';
    else if (onsetCount / duration >= 2) character = 'drum loop';
    else character = 'texture / fx';
  } else {
    character = lowPct > 15 && highPct > 5 ? 'full mix / song' : 'long recording';
  }
  let loop = null;
  if (tempo && tempo.confidence >= 0.35 && kind !== 'one-shot') {
    const beats = (duration * tempo.bpm) / 60;
    const bars = beats / 4;
    loop = { beats: r2(beats), bars: r2(bars), fitsWholeBars: Math.abs(bars - Math.round(bars)) < 0.06 };
  }

  const result = {
    duration: r3(duration),
    sampleRate: fs,
    channels: nch,
    peakDb: r1(toDb(peak)),
    truePeakDb: Number.isNaN(truePeak) ? null : r1(toDb(truePeak)),
    rmsDb: r1(toDb(rms)),
    lufs: r1(integrated),
    shortTermMaxLufs: r1(stMax),
    loudnessRangeLu: Number.isNaN(lra) ? null : r1(lra),
    momentaryMaxLufs: r1(momentaryMax),
    crestDb: r1(toDb(peak) - toDb(rms)),
    dcOffset: r3(dc),
    invalidSamples: invalid, // NaN/Infinity in the input (treated as silence) — a broken render or effect
    clipping: { samples: clipped, percent: r3((clipped / (n * nch)) * 100) },
    silence: { headMs: silent ? null : Math.round((first / fs) * 1000), tailMs: silent ? null : Math.round(((n - 1 - last) / fs) * 1000) },
    stereo,
    spectrum: {
      centroidHz: Math.round(centroid),
      lowPeakHz: lowHz,
      lowPeakNote: hzToNote(lowHz),
      brightness: centroid < 800 ? 'dark' : centroid < 2500 ? 'warm' : centroid < 5000 ? 'balanced' : 'bright',
      flatness: r2(flatness),
      tonality: flatness < 0.1 ? 'tonal' : flatness < 0.3 ? 'mixed' : 'noisy',
      bandsPercent: bands
    },
    onsets: { count: onsetCount, perSecond: r2(onsetCount / Math.max(0.001, Math.min(duration, maxT / fs))), firstTimes: onsetTimes.map(r3) },
    tempo,
    pitch,
    key,
    kind,
    character,
    loop
  };
  if (per) result.loudnessPerSegment = { segmentSeconds: r2(opts.segmentSeconds), label: opts.segmentLabel || '', lufs: segs.map(r1) };
  result.summary = describeAnalysis(result);
  return result;
}

/**
 * Streaming level meter for long signals that arrive in chunks (e.g. per-stem taps while a song renders).
 * push([left, right?]) any number of times, then result(). Feed chunks longer than the 4096-sample
 * spectrum frame (~0.1 s) so the spectral balance has data.
 * result(): { duration, lufs, loudnessRangeLu, peakDb, truePeakDb (with { truePeak: true }), rmsDb, crestDb, centroidHz,
 *   bandsPercent, stereoWidth, lowWidth (side/mid below 150 Hz), lowPeakHz/lowPeakNote (strongest 25–300 Hz frequency) }
 */
export function createLevelMeter(fs, { spectrumHopSeconds = 0.5, truePeak = false } = {}) {
  const tp = truePeak ? createTruePeakMeter() : null;
  const specHop = Math.max(4096, Math.round(fs * spectrumHopSeconds));
  // levels, filter states and the spectrum total, carried between pushes (layout in dsp/src/analysis.rs)
  const state = new Float64Array(METER_STATE);
  const energies = [];
  let nch = 1;
  let invalid = 0;
  return {
    push(channels) {
      const chans = channels.filter(Boolean).slice(0, 2);
      if (!chans.length || !chans[0].length) return;
      nch = chans.length;
      const r = meterPush(chans, fs, specHop, state);
      invalid += r[0];
      for (let i = 1; i < r.length; i++) energies.push(r[i]);
      tp?.push(chans);
    },
    result() {
      const [peak, sumSq, mid, side, lowMid, lowSide, blockSum, blockFill, samples] = state;
      const e = blockFill ? [...energies, blockSum / blockFill] : energies;
      const [integrated, , , lra, all, centroidNum, ...rest] = meterStats(Float64Array.from(e), state.subarray(34), fs / 4096);
      const { bands, centroid } = spectrumOf(all, centroidNum, rest.slice(0, 6));
      const lowHz = lowPeakOf(rest[6]);
      const rms = samples ? Math.sqrt(sumSq / (samples * nch)) : 0;
      return {
        duration: r3(samples / fs),
        lufs: r1(integrated),
        loudnessRangeLu: Number.isNaN(lra) ? null : r1(lra),
        peakDb: r1(toDb(peak)),
        ...(tp ? { truePeakDb: r1(toDb(Math.max(peak, tp.peak()))) } : {}),
        lowPeakHz: lowHz,
        lowPeakNote: hzToNote(lowHz),
        lowWidth: nch === 2 && lowMid > 1e-9 ? r2(Math.sqrt(lowSide / lowMid)) : null,
        rmsDb: r1(toDb(rms)),
        crestDb: r1(toDb(peak) - toDb(rms)),
        centroidHz: all > 0 ? Math.round(centroid) : 0,
        bandsPercent: bands,
        stereoWidth: nch === 2 && mid ? r2(Math.sqrt(side / mid)) : null,
        invalidSamples: invalid
      };
    }
  };
}

/**
 * Envelope of a single hit/note (mono sum, 5 ms RMS frames), timed from its onset: how fast it attacks and how
 * long it rings — e.g. whether an 808 tail runs into the next kick.
 * Returns { attackMs, decay20Ms, decay40Ms, decay60Ms } (null where the level never drops that far).
 */
export function envelopeTimes({ channels, sampleRate: fs }) {
  const hop = Math.max(1, Math.round(fs * 0.005));
  const frames = envelopeFrames(channels, hop);
  let pk = 0;
  for (let i = 1; i < frames.length; i++) if (frames[i] > frames[pk]) pk = i;
  if (!frames.length || frames[pk] <= 1e-6) return { attackMs: null, decay20Ms: null, decay40Ms: null, decay60Ms: null };
  const peakDb = toDb(frames[pk]);
  let onset = 0;
  while (onset < pk && toDb(frames[onset]) < peakDb - 40) onset++;
  const ms = (i) => Math.round((i - onset) * (hop / fs) * 1000);
  const after = (drop) => {
    for (let i = pk; i < frames.length; i++) if (toDb(frames[i]) < peakDb - drop) return ms(i);
    return null;
  };
  return { attackMs: ms(pk), decay20Ms: after(20), decay40Ms: after(40), decay60Ms: after(60) };
}

/** One-paragraph plain-English description. */
export function describeAnalysis(a) {
  if (a.kind === 'silence') return 'Silent audio.';
  const parts = [];
  parts.push(`${a.duration}s ${a.channels === 1 ? 'mono' : 'stereo'} ${a.kind}, likely ${a.character}.`);
  parts.push(`Loudness ${a.lufs} LUFS, peak ${a.peakDb} dBFS, crest ${a.crestDb} dB.`);
  const b = a.spectrum.bandsPercent;
  parts.push(`Spectrum ${a.spectrum.brightness} (centroid ${a.spectrum.centroidHz} Hz, ${a.spectrum.tonality}); energy sub ${b.sub}% / low ${b.low}% / low-mid ${b.lowMid}% / mid ${b.mid}% / high-mid ${b.highMid}% / high ${b.high}%.`);
  if (a.pitch && a.kind === 'one-shot') parts.push(`Pitch ≈ ${a.pitch.note} (${a.pitch.hz} Hz, ${a.pitch.cents > 0 ? '+' : ''}${a.pitch.cents} cents).`);
  if (a.tempo && a.tempo.confidence >= 0.35) parts.push(`Tempo ≈ ${a.tempo.bpm} BPM${a.loop ? ` (${a.loop.bars} bars)` : ''}.`);
  if (a.key && a.key.confidence > 0.5) parts.push(`Key ≈ ${a.key.key} ${a.key.scale}.`);
  if (a.invalidSamples) parts.push(`WARNING: ${a.invalidSamples} invalid (NaN/Infinity) samples — the audio is broken somewhere.`);
  if (a.clipping.samples > 0) parts.push(`Clipping: ${a.clipping.samples} samples.`);
  if (a.silence.headMs > 30) parts.push(`${a.silence.headMs} ms silence at the start.`);
  return parts.join(' ');
}
