// The wave editor's Spectrum tab: a spectrogram of what is on screen (time across, frequency up) where a dragged
// rectangle selects a time x frequency region. The rectangle's time range is also the editor's selection (so Play
// auditions it). From here: attenuate the rectangle, learn a noise profile from a selection and reduce noise, repair
// clicks; each can be previewed (the processed audio around the selection, nothing is committed) and applied as one
// undo step. The processing itself is in core restore.js (see its header for what each method is and is not).
import { useState, useRef, useEffect, useCallback } from 'react';
import { fft, clipLength, sliceClip } from '@greanteadawy/core';
import { useStore } from '../state/store.js';
import { Select } from './ui/Controls.jsx';
import { capturePointer, useElementSize } from '../lib/hooks.js';
import { editClip } from '../lib/audioEdit.js';

const SIZE = 2048;
const FLOOR_DB = -96;
const TOPS = [{ value: '4000', label: 'to 4 kHz' }, { value: '8000', label: 'to 8 kHz' }, { value: '12000', label: 'to 12 kHz' }, { value: '24000', label: 'to 24 kHz' }];
const PREVIEW_CONTEXT = 0.5; // seconds of audio around a previewed selection (the processing needs surroundings)
const PREVIEW_MAX = 8; // seconds previewed at most

// magma-like colour map, 256 steps (dark -> orange -> pale)
const LUT = (() => {
  const stops = [[0, 6, 6, 18], [0.25, 60, 20, 100], [0.5, 150, 40, 100], [0.75, 235, 110, 50], [1, 252, 245, 190]];
  const out = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [a, b] = [stops[k], stops[k + 1]];
    const u = (t - a[0]) / (b[0] - a[0]);
    for (let c = 0; c < 3; c++) out[i * 3 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * u;
  }
  return out;
})();

/** Magnitude (dB re full-scale sine) columns for the frames [start, end): an array of Uint8 (0..255) per column, bins 0..binTop. */
async function computeColumns(clip, start, end, cols, binTop, isLive) {
  const win = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE));
  const re = new Float64Array(SIZE);
  const im = new Float64Array(SIZE);
  const out = new Uint8Array(cols * (binTop + 1));
  const chans = clip.channels;
  const n = clipLength(clip);
  for (let x = 0; x < cols; x++) {
    const centre = Math.round(start + ((x + 0.5) / cols) * (end - start));
    for (let i = 0; i < SIZE; i++) {
      const p = centre - SIZE / 2 + i;
      let v = 0;
      if (p >= 0 && p < n) { for (const c of chans) v += c[p]; v /= chans.length; }
      re[i] = v * win[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k <= binTop; k++) {
      const db = 20 * Math.log10(Math.max(1e-9, (Math.hypot(re[k], im[k]) * 4) / SIZE));
      out[x * (binTop + 1) + k] = Math.max(0, Math.min(255, Math.round(((db - FLOOR_DB) / -FLOOR_DB) * 255)));
    }
    if (x % 48 === 47) { await new Promise((r) => setTimeout(r)); if (!isLive()) return null; }
  }
  return out;
}

function draw(canvas, spec, { view, sr, fTop, sel, rect, profile }) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth;
  const H = canvas.clientHeight;
  if (!W || !H) return;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#0a0c10';
  g.fillRect(0, 0, W, H);
  if (spec && spec.cols > 0) {
    const img = g.createImageData(spec.cols, H);
    const binHz = sr / SIZE;
    for (let y = 0; y < H; y++) {
      const bin = Math.min(spec.binTop, Math.round(((1 - (y + 0.5) / H) * fTop) / binHz));
      for (let x = 0; x < spec.cols; x++) {
        const v = spec.data[x * (spec.binTop + 1) + bin];
        const o = (y * spec.cols + x) * 4;
        img.data[o] = LUT[v * 3]; img.data[o + 1] = LUT[v * 3 + 1]; img.data[o + 2] = LUT[v * 3 + 2]; img.data[o + 3] = 255;
      }
    }
    const tmp = document.createElement('canvas');
    tmp.width = spec.cols; tmp.height = H;
    tmp.getContext('2d').putImageData(img, 0, 0);
    g.imageSmoothingEnabled = false;
    g.drawImage(tmp, 0, 0, W, H);
  }
  const xAt = (f) => ((f - view.start) / (view.end - view.start)) * W;
  const yAt = (hz) => H - (hz / fTop) * H;
  // frequency grid
  g.font = '10px ui-monospace, monospace';
  g.textBaseline = 'bottom';
  const step = fTop <= 5000 ? 500 : fTop <= 9000 ? 1000 : 2000;
  for (let f = step; f < fTop; f += step) {
    const y = Math.round(yAt(f)) + 0.5;
    g.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
    g.fillStyle = 'rgba(255, 255, 255, 0.55)';
    g.fillText(f >= 1000 ? `${f / 1000}k` : String(f), 3, y - 1);
  }
  if (profile) {
    g.fillStyle = 'rgba(90, 184, 240, 0.18)';
    g.fillRect(xAt(profile.start), 0, Math.max(2, xAt(profile.end) - xAt(profile.start)), H);
    g.fillStyle = 'rgba(90, 184, 240, 0.9)';
    g.fillText('noise', xAt(profile.start) + 3, H - 3);
  }
  if (sel.end > sel.start && !rect) {
    g.fillStyle = 'rgba(245, 159, 66, 0.15)';
    g.fillRect(xAt(sel.start), 0, xAt(sel.end) - xAt(sel.start), H);
  }
  if (rect) {
    const x0 = xAt(rect.start);
    const x1 = xAt(rect.end);
    const y0 = yAt(rect.fHigh);
    const y1 = yAt(rect.fLow);
    g.fillStyle = 'rgba(245, 159, 66, 0.18)';
    g.fillRect(x0, y0, x1 - x0, y1 - y0);
    g.strokeStyle = '#f59f42';
    g.lineWidth = 1.5;
    g.strokeRect(x0, y0, x1 - x0, y1 - y0);
    g.lineWidth = 1;
  }
  if (sel.end === sel.start) { g.fillStyle = '#f59f42'; g.fillRect(Math.round(xAt(sel.start)), 0, 1, H); }
}

/**
 * memory: a ref the wave editor keeps ({ profile: { start, end } frames of the learned noise, settings }) so the noise
 * profile survives a switch of tab. runOp(op, label, after, detail): the editor's own edit runner (busy state, toasts,
 * history step).
 */
export function Spectrogram({ memory, clip, view, sel, setSel, onWheel, busy, runOp, playClip, stopPlay, playing, playheadRef }) {
  const st = useStore.getState();
  const sr = clip.sampleRate;
  const len = clipLength(clip);
  const [fTopStr, setFTop] = useState(memory.current?.fTop || '8000');
  const [rect, setRect] = useState(null); // { start, end (frames), fLow, fHigh (Hz) }
  const [attDb, setAttDb] = useState(memory.current?.attDb ?? 24);
  const [strength, setStrength] = useState(memory.current?.strength ?? 0.6);
  const [sens, setSens] = useState(memory.current?.sens ?? 0.5);
  const [profile, setProfile] = useState(memory.current?.profile || null); // { start, end (frames when learned), noise: clip }
  const [spec, setSpec] = useState(null);
  const canvasRef = useRef(null);
  const drag = useRef(null);
  const size = useElementSize(canvasRef);
  const fTop = Math.min(sr / 2, Number(fTopStr));
  const hasSel = sel.end > sel.start;
  const validProfile = profile; // the learned noise audio itself is kept, so later edits don't invalidate it
  useEffect(() => { memory.current = { fTop: fTopStr, attDb, strength, sens, profile }; }, [memory, fTopStr, attDb, strength, sens, profile]);

  // the spectrogram of the visible span (recomputed when the audio, the view or the size changes)
  useEffect(() => {
    const W = canvasRef.current?.clientWidth;
    if (!W) return undefined;
    let live = true;
    const cols = Math.max(1, Math.min(Math.round(W), 1600));
    const binTop = Math.min(SIZE / 2, Math.ceil((fTop / sr) * SIZE));
    computeColumns(clip, view.start, view.end, cols, binTop, () => live).then((data) => { if (live && data) setSpec({ data, cols, binTop, clip, view }); });
    return () => { live = false; };
  }, [clip, view, fTop, sr, size.width]);

  useEffect(() => {
    if (!canvasRef.current) return;
    // the picture stays where it was computed until the new one is ready (it is drawn against its own view)
    draw(canvasRef.current, spec && spec.view === view ? spec : null, { view, sr, fTop, sel, rect, profile: validProfile });
  }, [spec, view, sr, fTop, sel, rect, validProfile, size.width, size.height]);

  const point = (e) => {
    const r = canvasRef.current.getBoundingClientRect();
    const frame = Math.max(0, Math.min(len, Math.round(view.start + ((e.clientX - r.left) / r.width) * (view.end - view.start))));
    const hz = Math.max(0, Math.min(fTop, (1 - (e.clientY - r.top) / r.height) * fTop));
    return { frame, hz };
  };
  const onDown = (e) => {
    if (e.button !== 0) return;
    capturePointer(e);
    const p = point(e);
    drag.current = { a: p, moved: false };
    setRect(null);
    setSel({ start: p.frame, end: p.frame });
  };
  const onMove = (e) => {
    const d = drag.current;
    if (!d) return;
    const p = point(e);
    const r = canvasRef.current.getBoundingClientRect();
    if (!d.moved && Math.hypot(p.frame - d.a.frame, 0) / (view.end - view.start) * r.width < 3 && Math.abs(p.hz - d.a.hz) / fTop * r.height < 3) return;
    d.moved = true;
    const next = { start: Math.min(d.a.frame, p.frame), end: Math.max(d.a.frame, p.frame), fLow: Math.min(d.a.hz, p.hz), fHigh: Math.max(d.a.hz, p.hz) };
    setRect(next);
    setSel({ start: next.start, end: next.end });
  };
  const onUp = () => { drag.current = null; };

  // ---- what each action runs, in the editor's op vocabulary (seconds)
  const sec = (f) => f / sr;
  const attOp = () => (rect && rect.fHigh - rect.fLow > 20 && rect.end > rect.start
    ? { op: 'spectral_attenuate', start: sec(rect.start), end: sec(rect.end), fLow: Math.round(rect.fLow), fHigh: Math.round(rect.fHigh), db: attDb } : null);
  const noiseOp = () => ({ op: 'denoise', strength, ...(validProfile ? { noise: validProfile.noise } : {}) });
  const clickOp = () => ({ op: 'declick', sensitivity: sens });
  const rangeLabel = () => (hasSel ? `${sec(sel.start).toFixed(3)}–${sec(sel.end).toFixed(3)} s` : 'whole sample');

  const learn = () => {
    if (!hasSel) return st.toast('Select a part of the recording that holds only the noise (about 0.3 s or more), then learn it', 'warn', 3000);
    if ((sel.end - sel.start) / sr < 0.1) return st.toast('The noise selection is too short: select at least 0.1 s (0.3 s or more is better)', 'warn', 3000);
    setProfile({ start: sel.start, end: sel.end, noise: sliceClip(clip, sel.start, Math.min(sel.end, sel.start + Math.round(4 * sr))) });
    st.toast(`Noise profile learned from ${sec(sel.start).toFixed(2)}–${sec(sel.end).toFixed(2)} s`, 'success', 1800);
  };

  /**
   * Hear an op's result without committing it: process a copy of the selection (or the next few seconds) with its
   * surroundings, play that, and drop it. A noise profile outside the copy is attached in front of it.
   */
  const preview = useCallback(async (build) => {
    if (playing) { stopPlay(); return; }
    const op = build();
    if (!op) return st.toast('Drag a rectangle on the spectrogram first (a frequency band over a time range)', 'warn', 2500);
    let s0; let e0;
    if (op.op === 'spectral_attenuate') { s0 = Math.round(op.start * sr); e0 = Math.round(op.end * sr); } else if (hasSel) { s0 = sel.start; e0 = sel.end; } else { s0 = Math.round(view.start); e0 = Math.min(len, s0 + Math.round(PREVIEW_MAX * sr)); }
    e0 = Math.min(e0, s0 + Math.round(PREVIEW_MAX * sr));
    const ctx = Math.round(PREVIEW_CONTEXT * sr);
    const a = Math.max(0, s0 - ctx);
    const b = Math.min(len, e0 + ctx);
    const piece = sliceClip(clip, a, b);
    const local = { ...op, start: (s0 - a) / sr, end: (e0 - a) / sr };
    try {
      const r = await editClip(piece, local);
      await playClip(r.clip, { range: { start: s0 - a, end: e0 - a } });
    } catch (err) {
      st.toast(err.message, 'error');
    }
  }, [playing, clip, hasSel, sel, view, len, sr, playClip, stopPlay, st]);

  const apply = (op, label, detail) => {
    if (!op) return st.toast('Drag a rectangle on the spectrogram first (a frequency band over a time range)', 'warn', 2500);
    return runOp(op, label, undefined, detail);
  };
  const attLabel = rect ? `${Math.round(rect.fLow)}–${Math.round(rect.fHigh)} Hz, ${sec(rect.start).toFixed(3)}–${sec(rect.end).toFixed(3)} s` : '';

  return (
    <div className="pv" data-testid="spectrogram">
      <div className="pv-controls" role="group" aria-label="Spectral attenuation">
        <label className="pv-field" title="The frequency range of the picture">View
          <Select value={fTopStr} options={TOPS} onChange={setFTop} title="Frequency range" />
        </label>
        <span className="pv-field" title="Drag on the picture to select a time x frequency rectangle">Rectangle: <span className="pv-val" data-testid="spec-rect">{rect ? `${Math.round(rect.fLow)}–${Math.round(rect.fHigh)} Hz` : 'none'}</span></span>
        <label className="pv-field" title="How much quieter the rectangle becomes (soft edges, nothing else changes)">Reduce by
          <input type="range" min="3" max="60" value={attDb} onChange={(e) => setAttDb(Number(e.target.value))} />
          <span className="pv-val">{attDb} dB</span>
        </label>
        <button className="btn tiny" disabled={!rect || !!busy} onClick={() => preview(attOp)} title="Hear the audio around the rectangle with the attenuation applied (nothing is changed)">{playing ? 'Stop' : 'Preview'}</button>
        <button className="btn tiny primary" disabled={!rect || !!busy} data-testid="spec-attenuate" onClick={() => apply(attOp(), `Attenuate ${Math.round(rect.fLow)}–${Math.round(rect.fHigh)} Hz by ${attDb} dB`, attLabel)}>Attenuate</button>
      </div>
      <div className="pv-controls" role="group" aria-label="Noise reduction and click repair">
        <button className="btn tiny" disabled={!hasSel || !!busy} onClick={learn} title="Select a stretch that holds only the noise (0.3 s or more), then learn it as the noise profile">Learn noise from selection</button>
        <span className="pv-field" data-testid="spec-profile">{validProfile ? `Noise: ${sec(validProfile.start).toFixed(2)}–${sec(validProfile.end).toFixed(2)} s` : 'Noise: the quietest tenth (no profile learned)'}</span>
        <label className="pv-field" title="0 changes nothing; 1 removes as much as the method allows (more strength can leave a watery 'musical noise')">Strength
          <input type="range" min="0" max="100" value={Math.round(strength * 100)} onChange={(e) => setStrength(Number(e.target.value) / 100)} />
          <span className="pv-val">{Math.round(strength * 100)}%</span>
        </label>
        <button className="btn tiny" disabled={!!busy} onClick={() => preview(noiseOp)} title="Hear the selection (or the next few seconds) with the noise reduced (nothing is changed)">{playing ? 'Stop' : 'Preview'}</button>
        <button className="btn tiny primary" disabled={!!busy} data-testid="spec-denoise" onClick={() => apply(noiseOp(), `Reduce noise ${Math.round(strength * 100)}%`, rangeLabel())}>Reduce noise</button>
        <span className="pv-field" style={{ marginLeft: 12 }} />
        <label className="pv-field" title="Higher finds fainter clicks (and risks touching real transients); lower repairs only obvious ones">Click sensitivity
          <input type="range" min="0" max="100" value={Math.round(sens * 100)} onChange={(e) => setSens(Number(e.target.value) / 100)} />
          <span className="pv-val">{Math.round(sens * 100)}%</span>
        </label>
        <button className="btn tiny" disabled={!!busy} onClick={() => preview(clickOp)} title="Hear the selection (or the next few seconds) with clicks repaired (nothing is changed)">{playing ? 'Stop' : 'Preview'}</button>
        <button className="btn tiny primary" disabled={!!busy} data-testid="spec-declick" onClick={() => apply(clickOp(), 'Repair clicks', rangeLabel())}>Repair clicks</button>
      </div>
      <div className="pv-area we-canvas" onWheel={onWheel}>
        <canvas ref={canvasRef} className="pv-canvas" data-testid="spec-canvas" style={{ cursor: 'crosshair' }} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}
          onDoubleClick={() => { setRect(null); setSel({ start: 0, end: 0 }); }} />
        <div ref={playheadRef} className="we-playhead" />
      </div>
      <div className="pv-status">Drag for a time x frequency rectangle · Space plays the time range · Preview never changes the audio · Edge softness {SIZE} samples ({Math.round((SIZE / sr) * 1000)} ms window)</div>
    </div>
  );
}
