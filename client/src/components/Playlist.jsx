import { memo, useMemo, useRef, useState } from 'react';
import {
  ticksPerBar, patternLength, songLength, uid, STEP, PPQ, TRACK_ENVELOPE_PARAMS, ENVELOPE_DEFAULTS, ENVELOPE_DB_MIN, ENVELOPE_DB_MAX,
  envelopeValueAt, formatEnvelopeValue, dbToEnvelope, envelopeDb, panToEnvelope, envelopePan,
  FADE_SHAPES, FADE_SHAPE_LABELS, FADE_FRACTIONS, fadeGain, clipFadeLengths, resolveOverlaps, crossfadesOf,
  compTrackIndex, compOps, newMasterTrackOps, sectionSource, MAX_TRACKS, crossfadeAcross, trimAcross, centredCrossfade,
  envelopesWithClips, MAX_ENVELOPE_POINTS, fineTick, rippleDelete, rollEdit, slipClip, adjacentAudio, envelopeEdgePoints,
  copyClipSettings, pasteClipSettings, audioRoomTicks, formatTimecode, ticksToSamples
} from '@greanteadawy/core';
import { useStore } from '../state/store.js';
import { Window } from './ui/Window.jsx';
import { Icon } from './ui/Icon.jsx';
import { Select, Led } from './ui/Controls.jsx';
import { usePlayheadLine, capturePointer, getPlayheadTick } from '../lib/hooks.js';
import { openSampleEditor, SNAP_OPTIONS, snapTicks, audioClipFor, clonePattern, newPattern, gesture } from '../lib/actions.js';
import { getEngine } from '../audio/index.js';
import { AutomationCreateMenu } from './AutomationEditor.jsx';
import { DND_SAMPLE } from '../lib/dnd.js';

const HEADW = 132;

/** Playback speed that brings a loop at `from` BPM to `to` BPM, using the tempo octave nearest the target. */
function fitRate(from, to) {
  let src = from;
  while (src * 1.5 < to) src *= 2;
  while (src / 1.5 > to) src /= 2;
  return Math.max(0.25, Math.min(4, Math.round((to / src) * 10000) / 10000));
}
const RULER = 24;
// Envelope rows, as in Soundtrack Pro: shown under a track from the triangle in its header, one row per envelope.
const LANE_H = 36;
const ENV_PAD = 5; // px between a row's edges and its envelope's extremes
const ENV_HIT = 7; // px around a point, or the line, that grabs it
const REST_SNAP = 4; // px around 0 dB / centre that snap there, so a point dragged back lands exactly on it (Alt: off)
const LANE_LABEL = { volume: 'Volume', pan: 'Pan' };
const LANE_EDGES = { volume: ['+6', '−∞'], pan: ['L', 'R'] };
const LANE_TIP = 'Click the line to add a point, drag points (Alt: off the grid), Shift/Ctrl+click or drag across the row to select ' +
  'several, arrows nudge and Delete removes them, double-click a point to type its value, right-click for more. Shapes the audio ' +
  'clips on this track across the whole song.';
// Clip fades, as in Soundtrack Pro: a handle at each top corner of an audio clip (at the fade's end once there is one)
const FADE_BAND = 15; // px from a clip's top (its title row) where the fade handles are
const FADE_HIT = 7; // px around a fade handle that grab it
const NEW_FADE_SHAPE = 'log'; // a new fade's shape: Soundtrack Pro's default "+3 dB" (equal-power) fade
const XF_EDGE = 6; // px inside a crossfade's left/right edge that grab that edge
const OVERLAP_OPTIONS = [
  { value: 'crossfade', label: 'Crossfade' }, { value: 'truncate', label: 'Truncate' }, { value: 'mix', label: 'Mix' }
];
const OVERLAP_TIP = 'What an audio clip you drag, resize or drop does to the audio clips it lands on (same track). Crossfade: ' +
  'they crossfade over the overlap (drag its edges, or its lower half to move it; double-click it for the shapes). ' +
  'Truncate: the overlapped part is cut. Mix: both play. In Crossfade and Truncate a clip dropped inside another, or over ' +
  'all of it, replaces that part.';
// Comping onto the master track (Soundtrack Pro's Multitake Editor, across playlist tracks): the Timeslice tool selects
// a stretch of time on some tracks, and a take's part of it goes onto the master track
const COMP_XF_MS = 20; // a comp's crossfades, as comp_takes makes them: short enough to sit in a gap between words
const SLICE_TIP = 'Timeslice (W): drag across tracks to select a stretch of time (Alt: off the grid). Then click a take inside it, ' +
  'or drag it onto the master track, to play that take there (comping). F crossfades the audio clips that meet inside it, Alt+Z ' +
  'trims the audio clips to it; right-click it for more.';
const ENV_WITH_CLIPS_TIP = 'Move envelope points with clips (Alt+E): when on, an audio clip you move or duplicate takes the ' +
  'volume and pan points under it along, so its curve stays exactly as it was, and the rest of each envelope stays put. ' +
  'Off: clips move on their own.';
const TIMEBASE_TIP = {
  time: 'Audio timebase: time. A tempo change keeps recordings where they are in seconds (clips, sections and envelopes are re-timed). Click to switch to beats.',
  beats: 'Audio timebase: beats. A tempo change keeps audio on its bars, so recordings drift in seconds. Click to switch to time (recordings keep their seconds).'
};

const FINE_TIP = 'Fine time: positions, trims and fades land on any 1/1024 tick instead of the Snap grid, you can zoom in much further, ' +
  'and a readout shows the selected clip as min:sec.ms and sample frames. Turn it off for the musical grid again.';
const COMP_ONLY = 'The master track plays stretches of other tracks: select one with the Timeslice tool (W) and drag it here';
/** A take's colour on the master track when its own track has none: neighbouring tracks get distinct hues. */
const takeColor = (i) => `hsl(${(i * 67) % 360} 45% 58%)`;

/** Where a value sits in its row, 0 = top: volume reads louder upward, pan reads left at the top. Its own inverse. */
const laneFrac = (param, v) => (param === 'pan' ? v : 1 - v);

/** Move the selected points by dt ticks and dv, kept between their unselected neighbours (so the order never changes) and in 0..1. */
function shiftPoints(pts, idx, dt, dv) {
  let lo = 0;
  let dtMin = -Infinity;
  let dvMin = -Infinity;
  let dvMax = Infinity;
  for (let k = 0; k < pts.length; k++) {
    if (!idx.has(k)) { lo = pts[k].t; continue; }
    dtMin = Math.max(dtMin, lo - pts[k].t);
    dvMin = Math.max(dvMin, -pts[k].v);
    dvMax = Math.min(dvMax, 1 - pts[k].v);
  }
  let hi = Infinity;
  let dtMax = Infinity;
  for (let k = pts.length - 1; k >= 0; k--) {
    if (!idx.has(k)) { hi = pts[k].t; continue; }
    dtMax = Math.min(dtMax, hi - pts[k].t);
  }
  const t = Math.min(Math.max(dt, dtMin), dtMax);
  const v = Math.min(Math.max(dv, dvMin), dvMax);
  return pts.map((q, k) => (idx.has(k) ? { t: q.t + t, v: Math.round((q.v + v) * 1e4) / 1e4 } : q));
}

/** Insert a point in time order (after any at the same tick): [points, its index]. */
function insertPoint(pts, pt) {
  const at = pts.findIndex((q) => q.t > pt.t);
  const k = at < 0 ? pts.length : at;
  return [[...pts.slice(0, k), pt, ...pts.slice(k)], k];
}

const PatternPreview = memo(function PatternPreview({ pattern, project, clip, id }) {
  const len = patternLength(project, pattern);
  let lo = 127;
  let hi = 0;
  const all = [];
  for (const list of Object.values(pattern.notes)) for (const n of list) { all.push(n); lo = Math.min(lo, n.key); hi = Math.max(hi, n.key); }
  if (!all.length) return null;
  const range = Math.max(8, hi - lo + 3);
  const reps = [];
  const first = -Math.floor(clip.offset / len);
  for (let k = first; (k * len) - (clip.offset % len) < clip.length; k++) reps.push(k * len - (clip.offset % len));
  return (
    <svg className="clip-notes" viewBox={`0 0 ${clip.length} ${range}`} preserveAspectRatio="none">
      <defs>
        <g id={id}>
          {all.map((n) => <rect key={n.id} x={n.start} y={hi + 1 - n.key} width={Math.max(4, n.length - 3)} height={0.85} />)}
        </g>
      </defs>
      {reps.map((x) => <use key={x} href={`#${id}`} x={x} />)}
      {reps.slice(1).map((x) => <line key={`l${x}`} x1={x} x2={x} y1={0} y2={range} className="clip-loop-line" />)}
    </svg>
  );
});

/** A fade's gain curve as SVG points over [x0, x0 + w] (y 0 = full, 100 = silent); a fade-out runs its shape backwards. */
const fadeCurve = (shape, x0, w, out) => FADE_FRACTIONS.map((f) => `${x0 + f * w},${100 - 100 * fadeGain(shape, out ? 1 - f : f)}`);

/** The fade-in/out curves drawn over an audio clip, shaded above the curve (what the fade takes away). */
function FadeOverlay({ clip, ppt }) {
  const { fadeIn, fadeOut } = clipFadeLengths(clip);
  if (!fadeIn && !fadeOut) return null;
  const w = clip.length * ppt;
  const fin = fadeIn > 0 && fadeCurve(clip.fadeInShape, 0, fadeIn * ppt, false);
  const fout = fadeOut > 0 && fadeCurve(clip.fadeOutShape, w - fadeOut * ppt, fadeOut * ppt, true);
  return (
    <svg className="clip-fades" viewBox={`0 0 ${w} 100`} preserveAspectRatio="none" aria-hidden="true">
      {fin && <polygon points={`0,0 ${fadeIn * ppt},0 ${[...fin].reverse().join(' ')}`} />}
      {fin && <polyline points={fin.join(' ')} />}
      {fout && <polygon points={`${w},0 ${w - fadeOut * ppt},0 ${fout.join(' ')}`} />}
      {fout && <polyline points={fout.join(' ')} />}
    </svg>
  );
}

/** A fade shape as the Fade Selector shows it: its curve (a fade-in, or the fade-out it makes) and its name. */
function FadeShapeLabel({ shape, out }) {
  return (
    <span className="fade-shape">
      <svg viewBox="0 0 24 100" preserveAspectRatio="none" aria-hidden="true"><polyline points={fadeCurve(shape, 0, 24, out).join(' ')} /></svg>
      {FADE_SHAPE_LABELS[shape]}
    </span>
  );
}

/** An audio clip's two fade handles (its top corners, or the ends of its fades); `hot` is the side being pointed at. */
function FadeHandles({ clip, ppt, hot, hide }) {
  const { fadeIn, fadeOut } = clipFadeLengths(clip);
  const w = clip.length * ppt;
  const at = (x) => Math.max(4, Math.min(w - 4, x)); // kept inside the clip
  return (
    <>
      {!hide.in && <span className={`fade-handle ${hot === 'in' ? 'hot' : ''}`} style={{ left: at(fadeIn * ppt) }} />}
      {!hide.out && <span className={`fade-handle ${hot === 'out' ? 'hot' : ''}`} style={{ left: at(w - fadeOut * ppt) }} />}
    </>
  );
}

/** Peak levels of an audio clip's ticks [from, to) (counted from its start, trim offset included), in n blocks. */
function clipPeaks(buf, clip, from, to, bpm, n) {
  const d = buf.getChannelData(0);
  const perTick = (buf.sampleRate * (60 / bpm) / PPQ) * (clip.rate || 1);
  const startS = (clip.offset + from) * perTick;
  const endS = Math.min(d.length, (clip.offset + to) * perTick);
  const block = Math.max(1, Math.floor((endS - startS) / n));
  const out = [];
  for (let i = 0; i < n; i++) {
    let m = 0;
    const s0 = Math.floor(startS + i * block);
    for (let j = s0; j < s0 + block && j < endS; j += 4) m = Math.max(m, Math.abs(d[j]));
    out.push(m);
  }
  return out;
}

/** A waveform outline over [x0, x0 + w] (y 50 = silence). */
function wavePoints(peaks, x0, w) {
  const x = (i) => x0 + (i * w) / (peaks.length - 1);
  return [...peaks.map((p, i) => `${x(i)},${50 - p * 48}`), ...peaks.map((_, i) => peaks.length - 1 - i).map((i) => `${x(i)},${50 + peaks[i] * 48}`)].join(' ');
}

function AudioPreview({ clip, bpm }) {
  useStore((s) => s.sampleBuffersRev); // re-render when the engine finishes decoding a sample
  const buf = getEngine()?.samples.get(clip.refId);
  const peaks = useMemo(() => buf && clipPeaks(buf, clip, 0, clip.length, bpm, 200), [buf, clip, bpm]);
  if (!peaks) return <div className="clip-loading">audio</div>;
  return (
    <svg className="clip-wave" viewBox={`0 0 ${peaks.length - 1} 100`} preserveAspectRatio="none">
      <polygon points={wavePoints(peaks, 0, peaks.length - 1)} />
    </svg>
  );
}

/** A master track section's waveform: the parts of its take's audio clips that it plays. */
function SectionPreview({ section, project }) {
  const rev = useStore((s) => s.sampleBuffersRev);
  const { clips } = project.playlist;
  const src = sectionSource(project, section);
  const parts = useMemo(() => {
    const engine = getEngine();
    const out = [];
    for (const c of clips) {
      if (c.kind !== 'audio' || c.track !== src || c.mute) continue;
      const a = Math.max(c.start, section.offset);
      const b = Math.min(c.start + c.length, section.offset + section.length);
      const buf = b > a && engine?.samples.get(c.refId);
      if (buf) out.push({ id: c.id, x: a - section.offset, w: b - a, peaks: clipPeaks(buf, c, a - c.start, b - c.start, project.bpm, Math.max(2, Math.min(200, Math.round((b - a) / 4)))) });
    }
    return out;
  }, [clips, src, section, project.bpm, rev]); // eslint-disable-line react-hooks/exhaustive-deps -- rev: buffers decoded since
  if (!parts.length) return null;
  return (
    <svg className="clip-wave" viewBox={`0 0 ${section.length} 100`} preserveAspectRatio="none">
      {parts.map((q) => <polygon key={q.id} points={wavePoints(q.peaks, q.x, q.w)} />)}
    </svg>
  );
}

function AutomationPreview({ automation, clip }) {
  const reps = [];
  for (let x = -clip.offset % automation.length; x < clip.length; x += automation.length) reps.push(x);
  return (
    <svg className="clip-auto" viewBox={`0 0 ${clip.length} 100`} preserveAspectRatio="none">
      {reps.map((x) => (
        <polyline key={x} points={automation.points.map((p) => `${x + p.t},${100 - p.v * 92 - 4}`).join(' ')} />
      ))}
    </svg>
  );
}

export function Playlist() {
  const project = useStore((s) => s.project);
  const selectedPatternId = useStore((s) => s.selectedPatternId);
  const snap = useStore((s) => s.snap);
  const songStart = useStore((s) => s.songStart);
  const loopRegion = useStore((s) => s.loopRegion);
  const overlapMode = useStore((s) => s.overlapMode);
  const envWithClips = useStore((s) => s.envWithClips);
  const fine = useStore((s) => s.fineTime === true); // fine time: free positioning at 1/1024 tick, with a precise readout
  const clipSettings = useStore((s) => s.clipSettings); // what Copy clip settings took
  const st = useStore.getState();
  const [tool, setTool] = useState('draw');
  const scrollRef = useRef(null);
  const [ppt, setPpt] = useState(0.18); // px per tick
  const [trackH, setTrackH] = useState(40);
  const [selected, setSelected] = useState(() => new Set());
  const [preview, setPreview] = useState(null);
  const [box, setBox] = useState(null);
  const [envDrag, setEnvDrag] = useState(null); // { track, param, points, grab } while envelope points are dragged
  const [envSel, setEnvSel] = useState(null); // { track, param, idx: Set, anchor } the selected envelope points
  const [envPreview, setEnvPreview] = useState(null); // Map track index -> envelopes, while clips dragged with their points
  const [open, setOpen] = useState(() => new Set()); // ids of the tracks showing their envelope rows
  const [fadeDrag, setFadeDrag] = useState(null); // { id, side } while a clip's fade handle is dragged
  const [hoverFade, setHoverFade] = useState(null); // `${clipId}:${side}` of the fade handle under the pointer, or `xf:${part}`
  const [xfDrag, setXfDrag] = useState(null); // the part of a crossfade being dragged: 'left' | 'right' | 'move'
  const [slice, setSlice] = useState(null); // the Timeslice selection: ticks [t0, t1) on tracks r0..r1
  const [sliceDrop, setSliceDrop] = useState(null); // { track, ok } where a take's part of the selection is being dragged
  const justAdded = useRef(0); // when a click last added a point (that click's double-click mustn't open the value prompt)
  const drag = useRef(null);
  const gridRef = useRef(null);
  const playRef = useRef(null);

  const bar = ticksPerBar(project);
  const sLen = songLength(project);
  const gridTicks = Math.max(sLen + bar * 16, bar * 48);
  const gridW = gridTicks * ppt;
  const tracks = project.playlist.tracks;
  const comp = compTrackIndex(project);
  // row tops, then the total: a track is trackH tall, plus LANE_H per envelope while its envelope rows are shown
  const rowTop = useMemo(() => {
    const top = [];
    let y = 0;
    for (const t of tracks) {
      top.push(y);
      y += trackH + (open.has(t.id) ? TRACK_ENVELOPE_PARAMS.length * LANE_H : 0);
    }
    top.push(y);
    return top;
  }, [tracks, trackH, open]);
  const gridH = rowTop[tracks.length];
  const snapT = fine ? 1 : Math.max(snapTicks(snap, project), STEP);
  const maxZoom = fine ? 8 : 2;
  const clips = preview ? project.playlist.clips.map((c) => preview.get(c.id) || c).concat([...preview.values()].filter((c) => c.__new)) : project.playlist.clips;
  const xfades = crossfadesOf(clips);

  usePlayheadLine(playRef, (tick) => (useStore.getState().mode === 'song' ? HEADW + tick * ppt : null), [ppt]);

  const trackAt = (y) => {
    let lo = 0;
    let hi = tracks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (rowTop[mid] <= y) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(0, lo);
  };
  /** Grid position: tick, track, and the envelope row (lane) under the pointer, if any. */
  const pos = (e) => {
    const r = gridRef.current.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const track = trackAt(y);
    const k = Math.floor((y - rowTop[track] - trackH) / LANE_H);
    const lane = k >= 0 && open.has(tracks[track]?.id) ? TRACK_ENVELOPE_PARAMS[Math.min(k, TRACK_ENVELOPE_PARAMS.length - 1)] : null;
    return { x, y, tick: Math.max(0, x / ppt), track, lane };
  };
  const snapDown = (t) => (fine ? fineTick(t) : Math.floor(t / snapT) * snapT);
  const snapRound = (t) => (fine ? fineTick(t) : Math.round(t / snapT) * snapT);
  /** An off-grid time (Alt held): whole ticks, or fine ticks in fine mode, so audio never loses its sub-tick position. */
  const free = (t) => (fine ? fineTick(t) : Math.round(t));
  const hitClip = (p) => {
    for (let i = clips.length - 1; i >= 0; i--) {
      const c = clips[i];
      if (c.track === p.track && p.tick >= c.start && p.tick < c.start + c.length) return c;
    }
    return null;
  };
  const clipLabel = (c) => {
    if (c.kind === 'pattern') return project.patterns.find((p) => p.id === c.refId)?.name || '?';
    if (c.kind === 'automation') return project.automations.find((a) => a.id === c.refId)?.name || 'Automation';
    if (c.kind === 'section') return tracks.find((t) => t.id === c.refId)?.name || 'Section';
    return useStore.getState().samples.find((s) => s.id === c.refId)?.name || 'Audio';
  };
  /** A take's colour: its track's, or a hue of its own (the master track shows which take plays where). */
  const trackColor = (i) => tracks[i]?.color || takeColor(i);
  const clipColor = (c) => {
    if (c.kind === 'pattern') return project.patterns.find((p) => p.id === c.refId)?.color || '#888';
    if (c.kind === 'automation') return project.automations.find((a) => a.id === c.refId)?.color || '#7fd1b9';
    if (c.kind === 'section') return trackColor(sectionSource(project, c));
    return '#6b8fb3';
  };
  /** Clips with a gain and fades of their own: audio clips and master track sections. */
  const hasFades = (c) => c.kind === 'audio' || c.kind === 'section';
  /** How far a clip's audio goes on past its end, in ticks (a section's take goes on as far as the song). */
  const audioRoom = (c) => {
    if (c.kind !== 'audio') return Infinity;
    const secs = useStore.getState().samples.find((x) => x.id === c.refId)?.duration;
    return secs ? audioRoomTicks(c, secs, project.bpm) : 0;
  };
  // Soundtrack Pro's transition points: sections on the master track meeting at a hard cut (one ends where the next starts)
  const points = [];
  if (comp >= 0) {
    const list = clips.filter((c) => c.kind === 'section' && c.track === comp).sort((a, b) => a.start - b.start);
    for (let i = 0; i + 1 < list.length; i++) if (list[i].start + list[i].length === list[i + 1].start) points.push({ a: list[i], b: list[i + 1] });
  }

  const removeClips = (ids) => ids.length && st.dispatch([{ type: 'clip/remove', ids }]);
  /** Ripple delete: remove the clips and close the gap (their tracks, or every track), envelope points included; one undo. */
  const rippleClips = (ids, allTracks = false) => {
    let r;
    try { r = rippleDelete(project, ids, { allTracks }); } catch (e) { st.toast(e.message, 'error'); return; }
    if (!r.ops.length) return;
    st.dispatch(r.ops);
    setSelected(new Set());
    st.toast(`Ripple deleted ${r.removed} clip${r.removed === 1 ? '' : 's'}: ${r.shifted} later clip${r.shifted === 1 ? '' : 's'} moved left${allTracks ? ' on every track' : ''}`, 'info');
  };
  const dbOf = (c) => Math.round(20 * Math.log10(Math.max(1e-4, c.gain ?? 1)) * 10) / 10;
  const gainOf = (db) => Math.pow(10, Math.max(-60, Math.min(12, db)) / 20);
  /** Clip gain of the clips (dB: absolute, or `by` added to each one's own). */
  const setGain = (list, db, by = false) => {
    const patches = list.filter(hasFades).map((c) => ({ id: c.id, gain: gainOf(by ? 20 * Math.log10(Math.max(1e-4, c.gain ?? 1)) + db : db) }));
    if (patches.length) st.dispatch([{ type: 'clip/update', clips: patches }], { coalesce: 'clip-gain' });
  };
  /** Shift+E: envelope points at the edges of the selected clips (or the Timeslice selection), on the curve as it is. */
  const edgePoints = () => {
    const spans = slice
      ? Array.from({ length: slice.r1 - slice.r0 + 1 }, (_, k) => ({ track: slice.r0 + k, from: slice.t0, to: slice.t1 }))
      : project.playlist.clips.filter((c) => selected.has(c.id) && hasFades(c)).map((c) => ({ track: c.track, from: c.start, to: c.start + c.length }));
    if (!spans.length) { st.toast('Select an audio clip (or a Timeslice selection) first: Shift+E adds envelope points at its edges', 'info'); return; }
    const shown = (s) => open.has(tracks[s.track]?.id);
    try {
      const a = envelopeEdgePoints(tracks, spans.filter(shown), ['volume', 'pan']);
      const b = envelopeEdgePoints(tracks, spans.filter((s) => !shown(s)), ['volume']);
      const ops = [...a.ops, ...b.ops];
      if (!ops.length) { st.toast('Those edges already have envelope points', 'info'); return; }
      st.dispatch(ops);
      const lanes = new Set(spans.map((s) => tracks[s.track]?.id).filter(Boolean));
      setOpen((cur) => new Set([...cur, ...lanes]));
      const first = [...a.edges, ...b.edges].find((x) => x.param === 'volume');
      if (first) {
        const idx = new Set(first.points.map((q, k) => (first.ts.includes(q.t) ? k : -1)).filter((k) => k >= 0));
        setEnvSel({ track: first.track, param: 'volume', idx, anchor: Math.min(...idx) });
      }
      st.toast('Envelope points added at the edges: drag the two inner ones to raise or lower the phrase', 'info');
    } catch (err) {
      st.toast(err.message, 'error');
    }
  };
  const copySettings = (c) => {
    const settings = copyClipSettings(c);
    if (settings) { useStore.setState({ clipSettings: settings }); st.toast('Clip settings copied (gain, fades, shapes)', 'info'); }
  };
  const pasteSettings = (list) => {
    const patches = pasteClipSettings(clipSettings, list, { locked: xfSides });
    if (patches.length) st.dispatch([{ type: 'clip/update', clips: patches }]);
  };
  // ---- envelope rows
  const laneTop = (track, param) => rowTop[track] + trackH + TRACK_ENVELOPE_PARAMS.indexOf(param) * LANE_H;
  const envY = (track, param, v) => laneTop(track, param) + ENV_PAD + laneFrac(param, v) * (LANE_H - 2 * ENV_PAD);
  /** Value under a y in a row; near the resting value (0 dB, centre) it snaps there unless Alt is held. */
  const envValue = (e, track, param, y) => {
    const rest = ENVELOPE_DEFAULTS[param];
    if (!e.altKey && Math.abs(y - envY(track, param, rest)) <= REST_SNAP) return rest;
    const f = Math.min(1, Math.max(0, (y - laneTop(track, param) - ENV_PAD) / (LANE_H - 2 * ENV_PAD)));
    return Math.round(laneFrac(param, f) * 1e4) / 1e4;
  };
  const envPoints = (track, param) => {
    if (envDrag?.track === track && envDrag.param === param) return envDrag.points;
    const moved = envPreview?.get(track);
    return (moved && param in moved ? moved[param] : tracks[track]?.envelopes?.[param]) || [];
  };
  /** In the "move envelope points with clips" mode: the patches carrying the points under `group`'s audio clips along (null: full). */
  const carriedEnvelopes = (group, shift, dTrack, copy) => (!envWithClips ? [] : envelopesWithClips(tracks,
    group.filter(hasFades).map((c) => ({ track: c.track, start: c.start, end: c.start + c.length })), shift, dTrack, { copy }));
  const envelopeOps = (patches) => {
    if (!patches) {
      st.toast(`The envelope points stayed where they were: an envelope holds at most ${MAX_ENVELOPE_POINTS} points`, 'info');
      return [];
    }
    return patches.map(({ index, envelopes }) => ({ type: 'track/update', index, patch: { envelopes } }));
  };
  // the points that go along when the selected clips move, shown as such
  const withClip = new Map();
  if (envWithClips && !envPreview) for (const c of clips) if (selected.has(c.id) && hasFades(c)) withClip.set(c.track, [...(withClip.get(c.track) || []), [c.start, c.start + c.length]]);
  const goesWithClip = (track, t) => withClip.get(track)?.some(([s, e]) => t >= s && t <= e);
  const setEnvelope = (track, param, points) => st.dispatch([{ type: 'track/update', index: track, patch: { envelopes: { [param]: points } } }]);
  const envTick = (e, tick) => Math.max(0, free(e.altKey ? tick : snapRound(tick)));
  /** The point nearest the pointer within ENV_HIT px, or -1. */
  const envHit = (track, param, p) => {
    let best = -1;
    let bestD = ENV_HIT;
    envPoints(track, param).forEach((q, k) => {
      const d = Math.hypot(q.t * ppt - p.x, envY(track, param, q.v) - p.y);
      if (d <= bestD) { best = k; bestD = d; }
    });
    return best;
  };
  const selOf = (track, param) => (envSel?.track === track && envSel.param === param ? envSel.idx : null);
  const toggleLanes = (ids) => setOpen((cur) => {
    const show = ids.some((id) => !cur.has(id));
    const next = new Set(cur);
    for (const id of ids) { if (show) next.add(id); else next.delete(id); }
    return next;
  });
  const addPoint = (track, param, pt) => {
    const [next, k] = insertPoint(envPoints(track, param), pt);
    setEnvelope(track, param, next);
    setEnvSel({ track, param, idx: new Set([k]), anchor: k });
  };
  const deletePoints = (track, param, idx) => {
    setEnvelope(track, param, envPoints(track, param).filter((_, k) => !idx.has(k)));
    setEnvSel(null);
  };
  const promptValue = async (track, param, idx) => {
    const pts = envPoints(track, param);
    const first = pts[[...idx][0]];
    if (!first) return;
    const pan = param === 'pan';
    const cur = pan ? Math.round(envelopePan(first.v) * 100) : Math.max(ENVELOPE_DB_MIN - 6, Math.round(envelopeDb(first.v) * 10) / 10);
    const v = await st.prompt({
      title: idx.size > 1 ? `Set ${idx.size} points` : 'Set value',
      label: pan ? 'Pan from -100 (left) to 100 (right), 0 = centre' : `Level in dB: 0 = as recorded, ${ENVELOPE_DB_MIN} or lower = silent, at most +${ENVELOPE_DB_MAX}`,
      value: String(cur)
    });
    const n = Number(v);
    if (v === null || String(v).trim() === '' || !Number.isFinite(n)) return;
    const value = pan ? panToEnvelope(n / 100) : dbToEnvelope(n);
    setEnvelope(track, param, pts.map((q, k) => (idx.has(k) ? { ...q, v: value } : q)));
  };
  const promptPosition = async (track, param, k) => {
    const pts = envPoints(track, param);
    const v = await st.prompt({ title: 'Set position', label: 'Position in bars (1 = the song start; fractions allowed, e.g. 5.5)', value: String(Math.round((pts[k].t / bar + 1) * 1000) / 1000) });
    const n = Number(v);
    if (v === null || String(v).trim() === '' || !Number.isFinite(n) || n < 1) return;
    const [next] = insertPoint(pts.filter((_, j) => j !== k), { ...pts[k], t: Math.round((n - 1) * bar) });
    setEnvelope(track, param, next);
    setEnvSel(null);
  };
  const envMenu = (e, p, hit) => {
    const { track, lane: param } = p;
    const pts = envPoints(track, param);
    const sel = selOf(track, param);
    const group = hit < 0 ? null : sel?.has(hit) && sel.size > 1 ? sel : new Set([hit]);
    const added = { t: envTick(e, p.tick), v: envValue(e, track, param, p.y) };
    st.showContextMenu(e, [
      group && { header: `${formatEnvelopeValue(param, pts[hit].v)} @ bar ${Math.round((pts[hit].t / bar) * 100) / 100 + 1}` },
      group && { label: group.size > 1 ? `Set value of ${group.size} points…` : 'Set value…', onClick: () => promptValue(track, param, group) },
      group?.size === 1 && { label: 'Set position…', onClick: () => promptPosition(track, param, hit) },
      group && { label: group.size > 1 ? `Delete ${group.size} points` : 'Delete point', danger: true, onClick: () => deletePoints(track, param, group) },
      !group && { label: `Add point here (${formatEnvelopeValue(param, added.v)})`, onClick: () => addPoint(track, param, added) },
      pts.length > 1 && { label: 'Select all points', onClick: () => setEnvSel({ track, param, idx: new Set(pts.map((_, k) => k)), anchor: 0 }) },
      pts.length > 0 && { label: `Clear ${param} envelope`, danger: true, onClick: () => { setEnvelope(track, param, []); setEnvSel(null); } }
    ].filter(Boolean));
  };
  /** Pointer down in an envelope row: points select and drag, the line takes a new point, empty space selects across. */
  const envPointerDown = (e, p) => {
    const { track, lane: param } = p;
    const pts = envPoints(track, param);
    const hit = envHit(track, param, p);
    setSelected(new Set()); // Delete and the arrows now work on points, not clips
    if (e.button === 2) {
      e.preventDefault();
      envMenu(e, p, hit);
      return;
    }
    capturePointer(e);
    const sel = selOf(track, param);
    if (hit >= 0) {
      if (e.ctrlKey || e.metaKey) {
        const idx = new Set(sel || []);
        if (idx.has(hit)) idx.delete(hit);
        else idx.add(hit);
        setEnvSel(idx.size ? { track, param, idx, anchor: hit } : null);
        return;
      }
      let idx = sel?.has(hit) ? sel : new Set([hit]);
      let anchor = hit;
      if (e.shiftKey && sel && envSel.anchor != null) {
        anchor = envSel.anchor;
        idx = new Set();
        for (let k = Math.min(anchor, hit); k <= Math.max(anchor, hit); k++) idx.add(k);
      }
      setEnvSel({ track, param, idx, anchor });
      drag.current = { mode: 'env', track, param, base: pts, idx, grab: hit, x0: p.x, y0: p.y, moved: false };
      return;
    }
    const rest = ENVELOPE_DEFAULTS[param];
    if (Math.abs(envY(track, param, envelopeValueAt(pts, p.tick, rest)) - p.y) <= ENV_HIT) {
      // on the line: a new point there at the line's own value (the shape changes only once it is dragged)
      const t = envTick(e, p.tick);
      const [next, k] = insertPoint(pts, { t, v: Math.round(envelopeValueAt(pts, t, rest) * 1e4) / 1e4 });
      const idx = new Set([k]);
      justAdded.current = performance.now();
      setEnvSel({ track, param, idx, anchor: k });
      drag.current = { mode: 'env', track, param, base: next, points: next, idx, grab: k, x0: p.x, y0: p.y, moved: true };
      setEnvDrag({ track, param, points: next, grab: k });
      return;
    }
    // empty space: drag across the row to select the points in that stretch of time
    setEnvSel(null);
    const top = laneTop(track, param);
    drag.current = { mode: 'envBox', track, param, box: { x0: p.x, x1: p.x, y0: top, y1: top + LANE_H } };
  };
  const gainLabel = (c) => { const db = Math.round(20 * Math.log10(Math.max(1e-4, c.gain ?? 1)) * 10) / 10; return `${db > 0 ? '+' : ''}${db} dB`; };
  // detected loop tempo of a sample (null for one-shots / unknown)
  const tempoOf = (sampleId) => {
    const t = useStore.getState().samples.find((x) => x.id === sampleId)?.analysis?.tempo;
    return t && t.confidence >= 0.2 ? t.bpm : null;
  };

  const fadeSecs = (ticks) => `${((ticks / PPQ) * (60 / project.bpm)).toFixed(2)} s`;
  /** The fade handle of an audio clip under the pointer ('in' | 'out'), only in the clip's top band. */
  const fadeHit = (c, p) => {
    if (!hasFades(c) || p.y - ((rowTop[c.track] ?? 0) + 1) > FADE_BAND) return null;
    const { fadeIn, fadeOut } = clipFadeLengths(c);
    const x0 = c.start * ppt;
    const x1 = (c.start + c.length) * ppt;
    const xs = xfSides(c); // a crossfade's fades are edited on the crossfade itself
    const dIn = xs.in ? Infinity : Math.abs(p.x - (x0 + fadeIn * ppt));
    const dOut = xs.out ? Infinity : Math.abs(p.x - (x1 - fadeOut * ppt));
    if (Math.min(dIn, dOut) > FADE_HIT) return null;
    return dIn < dOut || (dIn === dOut && p.x < (x0 + x1) / 2) ? 'in' : 'out';
  };
  /** The ends of a clip that are in a crossfade. */
  const xfSides = (c) => ({
    in: xfades.some((x) => x.right.id === c.id) || points.some((q) => q.b.id === c.id),
    out: xfades.some((x) => x.left.id === c.id) || points.some((q) => q.a.id === c.id)
  });
  /** The transition point whose handle (at the top of the master track, on the cut) is under the pointer. */
  const transitionAt = (p) => (p.lane || p.track !== comp || p.y - rowTop[comp] > FADE_BAND ? null
    : points.find((q) => Math.abs(q.b.start * ppt - p.x) <= XF_EDGE) || null);
  /** The crossfade under the pointer, and the part: its 'left' / 'right' edge, its lower half ('move') or null (its upper half). */
  const xfadeAt = (p) => {
    if (p.lane) return null;
    const x = xfades.find((f) => f.left.track === p.track && p.tick >= f.start && p.tick <= f.end);
    if (!x) return null;
    const part = p.x - x.start * ppt <= XF_EDGE ? 'left' : x.end * ppt - p.x <= XF_EDGE ? 'right' : p.y - rowTop[p.track] > trackH / 2 ? 'move' : null;
    return { x, part };
  };
  /** Crossfade x's two clips with its edges at l and r (ticks): the left clip ends at r, the right one starts at l, both fade over it. */
  const xfadeClips = (x, l, r) => {
    const len = r - l;
    const a = { ...x.left, length: r - x.left.start, fadeOut: len };
    const b = { ...x.right, start: l, offset: x.right.offset + (l - x.right.start), length: x.right.start + x.right.length - l, fadeIn: len };
    if (a.fadeIn > a.length - len) a.fadeIn = a.length - len;
    if (b.fadeOut > b.length - len) b.fadeOut = b.length - len;
    return [a, b];
  };
  /** The Fade Selector of a crossfade: the left clip's fade-out and the right clip's fade-in (Soundtrack Pro's two columns). */
  const xfadeMenu = (e, x) => {
    const set = (clips) => st.dispatch([{ type: 'clip/update', clips }]);
    const shapes = (c, out) => FADE_SHAPES.map((s) => ({
      label: <FadeShapeLabel shape={s} out={out} />, checked: (c[out ? 'fadeOutShape' : 'fadeInShape'] || 'linear') === s,
      onClick: () => set([{ id: c.id, [out ? 'fadeOutShape' : 'fadeInShape']: s }])
    }));
    st.showContextMenu(e, [
      { header: `Crossfade ${fadeSecs(x.end - x.start)} · ${clipLabel(x.left)} out` },
      ...shapes(x.left, true),
      { header: `${clipLabel(x.right)} in` },
      ...shapes(x.right, false),
      '-',
      { label: 'Both Logarithmic (equal power: different recordings)', onClick: () => set([{ id: x.left.id, fadeOutShape: 'log' }, { id: x.right.id, fadeInShape: 'log' }]) },
      { label: 'Both Linear (equal gain: parts of one recording)', onClick: () => set([{ id: x.left.id, fadeOutShape: 'linear' }, { id: x.right.id, fadeInShape: 'linear' }]) }
    ]);
  };
  /**
   * The ops for an edit of clips (`after`: the edited clips as they will be; `fresh`: new ones), with what the edit does
   * to the audio clips it lands on (the overlap mode), all in one dispatch: one undo puts everything back.
   */
  const withOverlaps = (after, fresh = []) => {
    const r = resolveOverlaps(project.playlist.clips, [...after, ...fresh], overlapMode, { newId: () => uid('clip'), shape: NEW_FADE_SHAPE });
    const mine = new Set([...after, ...fresh].map((c) => c.id));
    const updates = [
      ...after.map((c) => ({ id: c.id, start: c.start, length: c.length, offset: c.offset, track: c.track, ...r.update.get(c.id) })),
      ...[...r.update].filter(([id]) => !mine.has(id)).map(([id, patch]) => ({ id, ...patch }))
    ];
    const ops = [];
    if (fresh.length || r.add.length) ops.push({ type: 'clip/add', clips: [...fresh.map((c) => ({ ...c, ...r.update.get(c.id) })), ...r.add] });
    if (updates.length) ops.push({ type: 'clip/update', clips: updates });
    if (r.remove.length) ops.push({ type: 'clip/remove', ids: r.remove });
    return ops;
  };
  /** The fade (or the fade handle) of an audio clip under the pointer. */
  const fadeAt = (c, p) => {
    const hit = fadeHit(c, p);
    if (hit) return hit;
    const { fadeIn, fadeOut } = clipFadeLengths(c);
    const t = p.tick - c.start;
    if (fadeIn && t <= fadeIn) return 'in';
    if (fadeOut && t >= c.length - fadeOut) return 'out';
    return null;
  };
  /** A new fade on `side` of the clips, given their fade lengths: [{ id, fadeIn|fadeOut, shape when the fade is new }]. */
  const fadePatches = (list, side, lengthOf) => list.map((c) => {
    const key = side === 'in' ? 'fadeIn' : 'fadeOut';
    const now = clipFadeLengths(c);
    const len = Math.max(0, Math.min(c.length - now[side === 'in' ? 'fadeOut' : 'fadeIn'], free(lengthOf(c))));
    return { id: c.id, [key]: len, ...(!now[key] && len > 0 && { [`${key}Shape`]: NEW_FADE_SHAPE }) };
  });
  /** The Fade Selector's choices for one fade of a clip: its four shapes, its length, removing it. */
  const fadeItems = (c, side) => {
    const key = side === 'in' ? 'fadeIn' : 'fadeOut';
    const len = clipFadeLengths(c)[key];
    const shape = c[`${key}Shape`] || 'linear';
    return [
      ...FADE_SHAPES.map((s) => ({
        label: <FadeShapeLabel shape={s} out={side === 'out'} />, checked: s === shape,
        onClick: () => st.dispatch([{ type: 'clip/update', id: c.id, patch: { [`${key}Shape`]: s } }])
      })),
      '-',
      { label: `Length… (${fadeSecs(len)})`, onClick: async () => {
        const v = await st.prompt({ title: side === 'in' ? 'Fade-in length' : 'Fade-out length', label: 'Seconds', value: String(Math.round((len / PPQ) * (60 / project.bpm) * 1000) / 1000) });
        const secs = Number(v);
        if (v === null || !Number.isFinite(secs)) return;
        st.dispatch([{ type: 'clip/update', clips: fadePatches([c], side, () => Math.max(0, secs) * (project.bpm / 60) * PPQ) }]);
      } },
      len > 0 && { label: side === 'in' ? 'Remove the fade-in' : 'Remove the fade-out', onClick: () => st.dispatch([{ type: 'clip/update', id: c.id, patch: { [key]: 0 } }]) }
    ].filter(Boolean);
  };

  const clipMenu = (e, c) => st.showContextMenu(e, [
    { header: clipLabel(c) },
    c.kind === 'audio' && { label: 'Edit in wave editor', onClick: () => openSampleEditor(c.refId, { tab: 'wave', clipId: c.id }) },
    c.kind === 'pattern' && { label: 'Edit pattern', onClick: () => { st.selectPattern(c.refId); st.openWindow('channelRack'); } },
    c.kind === 'pattern' && { label: 'Make unique', onClick: () => {
      const id = clonePattern(c.refId);
      if (id) st.dispatch([{ type: 'clip/update', id: c.id, patch: { refId: id } }]);
    } },
    c.kind === 'automation' && { label: 'Edit automation', onClick: () => { useStore.setState({ selectedAutomationId: c.refId }); st.openWindow('automation'); } },
    hasFades(c) && { label: `Clip gain… (${gainLabel(c)})`, onClick: async () => {
      const group = selected.has(c.id) ? project.playlist.clips.filter((x) => selected.has(x.id)) : [c];
      const v = await st.prompt({ title: group.length > 1 ? `Clip gain of ${group.length} clips` : 'Clip gain', label: 'Gain in dB (0 = as recorded; Alt+Up/Down nudges the selection)', value: String(dbOf(c)) });
      const db = Number(v);
      if (v !== null && v.trim() !== '' && Number.isFinite(db)) setGain(group, db);
    } },
    hasFades(c) && { label: 'Copy clip settings', onClick: () => copySettings(c) },
    hasFades(c) && clipSettings && { label: 'Paste clip settings', onClick: () => pasteSettings(selected.has(c.id) ? project.playlist.clips.filter((x) => selected.has(x.id)) : [c]) },
    hasFades(c) && { label: 'Fade in', submenu: fadeItems(c, 'in') },
    hasFades(c) && { label: 'Fade out', submenu: fadeItems(c, 'out') },
    c.kind === 'audio' && ((c.rate ?? 1) !== 1 || tempoOf(c.refId)) && { label: (c.rate ?? 1) === 1 ? `Fit to ${project.bpm} BPM (repitch from ${tempoOf(c.refId)})` : 'Original speed', onClick: () => {
      const old = c.rate || 1;
      const rate = old === 1 ? fitRate(tempoOf(c.refId), project.bpm) : 1;
      // keep the same audio under the clip: its length and trim offset scale with the speed
      st.dispatch([{ type: 'clip/update', id: c.id, patch: { rate, length: Math.max(1, Math.round((c.length * old) / rate)), offset: Math.round((c.offset * old) / rate) } }]);
    } },
    { label: c.mute ? 'Unmute clip' : 'Mute clip', onClick: () => st.dispatch([{ type: 'clip/update', id: c.id, patch: { mute: !c.mute } }]) },
    c.kind !== 'section' && { label: 'Duplicate after', onClick: () => st.dispatch([
      { type: 'clip/add', clips: [{ ...c, id: uid('clip'), start: c.start + c.length }] }, ...envelopeOps(carriedEnvelopes([c], c.length, 0, true))
    ]) },
    { label: 'Delete', danger: true, onClick: () => removeClips(selected.has(c.id) ? [...selected] : [c.id]) },
    { label: 'Ripple delete (close the gap, Shift+Del)', danger: true, onClick: () => rippleClips(selected.has(c.id) ? [...selected] : [c.id]) },
    { label: 'Ripple delete on all tracks (Ctrl+Shift+Del)', danger: true, onClick: () => rippleClips(selected.has(c.id) ? [...selected] : [c.id], true) }
  ].filter(Boolean));

  // ---- comping: the Timeslice selection onto the master track
  const barAt = (t) => `bar ${Math.round((t / bar + 1) * 100) / 100}`;
  const inSlice = (p) => !!slice && p.tick >= slice.t0 && p.tick < slice.t1 && p.track >= slice.r0 && p.track <= slice.r1;
  const hasClips = (i) => project.playlist.clips.some((c) => c.track === i);
  /** Where track `src`'s part of the selection can be dropped: the master track, or with none yet an empty track. */
  const compTarget = (src, to) => to !== src && (comp >= 0 ? to === comp : !hasClips(to));
  /**
   * Comp the selected stretch of track `src` onto the master track, crossfading where it meets what plays there
   * (`to`: the track it was dropped on; none for a click or the menu). With no master track yet, the empty track it
   * was dropped on becomes one, or a new one is added; either way one undo takes the whole comp back.
   */
  const compSlice = (src, to = null) => {
    if (!slice || src === comp || !tracks[src]) return;
    const ops = [];
    let index = comp;
    if (to !== null && !compTarget(src, to)) {
      st.toast(comp >= 0 ? `Drop it on the master track (track ${comp + 1})` : 'Drop it on an empty track: that track becomes the master track', 'info');
      return;
    }
    if (index < 0 && to !== null) {
      ops.push({ type: 'track/update', index: to, patch: { comp: true } });
      index = to;
    } else if (index < 0) {
      if (tracks.length >= MAX_TRACKS) { st.toast(`No room for a master track (max ${MAX_TRACKS} tracks)`, 'error'); return; }
      ops.push(...newMasterTrackOps(project, uid('trk')));
      index = tracks.length;
    }
    const xf = Math.round((COMP_XF_MS / 1000) * (project.bpm / 60) * PPQ);
    const edit = compOps(project, index, [{ refId: tracks[src].id, start: slice.t0 }], slice.t1, { xf, shape: NEW_FADE_SHAPE, newId: () => uid('clip') });
    if (st.dispatch([...ops, ...edit.ops])) setSelected(new Set(edit.ids));
  };
  const sliceTracks = () => new Set(Array.from({ length: slice.r1 - slice.r0 + 1 }, (_, k) => slice.r0 + k));
  /** Soundtrack Pro's F: the clips that meet inside the selection crossfade over exactly it. */
  const sliceCrossfade = () => {
    const clips = crossfadeAcross(project.playlist.clips, sliceTracks(), slice.t0, slice.t1, { shape: NEW_FADE_SHAPE, room: audioRoom });
    if (clips.length) st.dispatch([{ type: 'clip/update', clips }]);
    else st.toast('Nothing to crossfade: two audio clips must meet inside the selection, each reaching past it on its side', 'info');
  };
  /** Soundtrack Pro's Option-Z: the clips reaching into the selection keep only that part. */
  const sliceTrim = () => {
    const clips = trimAcross(project.playlist.clips, sliceTracks(), slice.t0, slice.t1);
    if (clips.length) st.dispatch([{ type: 'clip/update', clips }]);
    else st.toast('Nothing to trim: no audio clip or section on these tracks reaches past the selection', 'info');
  };
  const sliceMenu = (e) => {
    const takes = [];
    for (let i = slice.r0; i <= slice.r1; i++) if (i !== comp && tracks[i]) takes.push(i);
    st.showContextMenu(e, [
      { header: `Timeslice ${barAt(slice.t0)} – ${barAt(slice.t1)}` },
      ...takes.map((i) => ({ label: `Comp “${tracks[i].name}” onto the master track`, onClick: () => compSlice(i) })),
      takes.length > 0 && '-',
      { label: 'Crossfade across the selection (F)', onClick: sliceCrossfade },
      { label: 'Trim clips to the selection (Alt+Z)', onClick: sliceTrim },
      { label: 'Clear the selection', onClick: () => setSlice(null) }
    ].filter(Boolean));
  };

  const onPointerDown = (e) => {
    if (e.button === 1) return;
    gridRef.current.focus({ preventScroll: true });
    const p = pos(e);
    if (p.lane) {
      envPointerDown(e, p);
      return;
    }
    if (envSel) setEnvSel(null);
    const c = hitClip(p);
    const xf = tool === 'erase' || tool === 'slice' ? null : xfadeAt(p);
    if (e.button === 2) {
      e.preventDefault();
      if (inSlice(p)) sliceMenu(e);
      else if (xf) xfadeMenu(e, xf.x);
      else if (c) clipMenu(e, c);
      return;
    }
    capturePointer(e);
    if (tool === 'slice') {
      // inside the selection: a take's part of it, to click or drag onto the master track; elsewhere a new selection
      if (inSlice(p)) drag.current = { mode: 'sliceTake', start: p, from: p.track, moved: false };
      else {
        setSlice(null);
        drag.current = { mode: 'slice', start: p, t: e.altKey ? free(p.tick) : snapRound(p.tick), moved: false };
      }
      return;
    }
    if (tool === 'erase') {
      if (c) removeClips([c.id]);
      drag.current = { mode: 'erase' };
      return;
    }
    const tp = transitionAt(p);
    if (tp && !(e.ctrlKey || e.metaKey)) {
      // a transition point's handle, dragged sideways, crossfades the two takes around it (Soundtrack Pro's Multitake Editor)
      drag.current = { mode: 'grow', tp, start: p, moved: false };
      return;
    }
    if (xf?.part && !(e.ctrlKey || e.metaKey)) {
      // a crossfade's edges move one clip's boundary, its lower half moves both (Soundtrack Pro)
      drag.current = { mode: 'xfade', part: xf.part, x: xf.x, start: p, moved: false };
      setXfDrag(xf.part);
      return;
    }
    if (c) {
      const fade = fadeHit(c, p);
      if (fade && !(e.ctrlKey || e.metaKey)) {
        if (!selected.has(c.id)) setSelected(new Set([c.id]));
        drag.current = { mode: 'fade', side: fade, anchor: c, start: p, moved: false };
        setFadeDrag({ id: c.id, side: fade });
        return;
      }
      const x0 = c.start * ppt;
      const x1 = (c.start + c.length) * ppt;
      const edge = Math.min(8, (x1 - x0) / 3);
      const mode = p.x > x1 - edge ? 'resize' : p.x < x0 + edge && c.kind !== 'automation' ? 'trim' : 'move';
      if (c.kind === 'audio' && !(e.ctrlKey || e.metaKey)) {
        // Alt+drag in a clip: slip its audio under it. Shift+drag on an edge it shares with another audio clip: roll that edge
        if (e.altKey && mode === 'move') {
          setSelected(new Set([c.id]));
          drag.current = { mode: 'slip', start: p, anchor: c, moved: false };
          return;
        }
        const next = e.shiftKey && mode !== 'move' ? adjacentAudio(project.playlist.clips, c, mode === 'resize' ? 'end' : 'start') : null;
        if (next) {
          setSelected(new Set([c.id, next.id]));
          drag.current = { mode: 'roll', left: mode === 'resize' ? c : next, right: mode === 'resize' ? next : c, start: p, moved: false };
          return;
        }
      }
      let sel = selected;
      if (e.ctrlKey || e.metaKey) {
        sel = new Set(selected);
        if (sel.has(c.id)) sel.delete(c.id); else sel.add(c.id);
        setSelected(sel);
        return;
      }
      if (!selected.has(c.id)) { sel = new Set([c.id]); setSelected(sel); }
      if (c.kind === 'pattern') st.selectPattern(c.refId);
      const group = project.playlist.clips.filter((x) => sel.has(x.id));
      drag.current = { mode, start: p, anchor: c, group, moved: false, duplicate: e.shiftKey && mode === 'move' && !group.some((x) => x.kind === 'section') };
      return;
    }
    if (tool === 'select' || e.ctrlKey || e.metaKey) {
      drag.current = { mode: 'box', box: { x0: p.x, y0: p.y, x1: p.x, y1: p.y } };
      setBox(drag.current.box);
      setSelected(new Set());
      return;
    }
    if (e.pointerType === 'touch') {
      // touch screens: one finger drags the view, a tap paints (so scrolling never paints clips)
      const el = scrollRef.current;
      drag.current = { mode: 'touch', start: p, cx: e.clientX, cy: e.clientY, sl: el.scrollLeft, st: el.scrollTop, moved: false };
      return;
    }
    const key = gesture('pl-draw');
    const clip = paintAt(p, key);
    if (clip) drag.current = { mode: 'move', start: p, anchor: clip, group: [clip], moved: false, fresh: true, key };
  };

  /** Paint the selected pattern as a new clip at a grid position. */
  const paintAt = (p, key = gesture('pl-draw')) => {
    if (p.track === comp) { st.toast(COMP_ONLY, 'info'); return null; }
    const pat = project.patterns.find((x) => x.id === selectedPatternId);
    if (!pat) return null;
    const clip = { id: uid('clip'), kind: 'pattern', refId: pat.id, track: p.track, start: fine ? Math.floor(p.tick) : snapDown(p.tick), length: patternLength(project, pat), offset: 0, mute: false };
    st.dispatch([{ type: 'clip/add', clips: [clip] }], { coalesce: key });
    setSelected(new Set([clip.id]));
    return clip;
  };

  const onPointerMove = (e) => {
    const d = drag.current;
    if (!d) {
      if (tool === 'slice') return;
      // the fade handle under the pointer gets the fade pointer and lights up
      const p = pos(e);
      const tp = transitionAt(p);
      const xf = tp ? null : xfadeAt(p);
      const c = tp || p.lane || xf?.part ? null : hitClip(p);
      const side = c ? fadeHit(c, p) : null;
      const key = tp ? `tp:${tp.b.id}` : xf?.part ? `xf:${xf.part}` : side ? `${c.id}:${side}` : null;
      if (key !== hoverFade) setHoverFade(key);
      return;
    }
    if (d.mode === 'touch') {
      const dx = e.clientX - d.cx;
      const dy = e.clientY - d.cy;
      if (!d.moved && Math.hypot(dx, dy) < 8) return;
      d.moved = true;
      scrollRef.current.scrollLeft = d.sl - dx;
      scrollRef.current.scrollTop = d.st - dy;
      return;
    }
    const p = pos(e);
    if (d.mode === 'slice') {
      if (!d.moved && Math.abs(p.x - d.start.x) < 3) return;
      d.moved = true;
      const t = Math.max(0, e.altKey ? free(p.tick) : snapRound(p.tick));
      setSlice(t === d.t ? null : { t0: Math.min(d.t, t), t1: Math.max(d.t, t), r0: Math.min(d.start.track, p.track), r1: Math.max(d.start.track, p.track) });
      return;
    }
    if (d.mode === 'sliceTake') {
      if (!d.moved && Math.hypot(p.x - d.start.x, p.y - d.start.y) < 4) return;
      d.moved = true;
      d.to = p.track;
      setSliceDrop(p.track === d.from ? null : { track: p.track, ok: compTarget(d.from, p.track) });
      return;
    }
    if (d.mode === 'grow') {
      if (!d.moved && Math.abs(p.x - d.start.x) < 2) return;
      d.moved = true;
      const { a, b } = d.tp;
      d.patches = centredCrossfade(a, b, 2 * free(Math.abs(p.tick - b.start)), { shape: NEW_FADE_SHAPE, room: audioRoom });
      setPreview(new Map(d.patches.map(({ id, ...q }) => [id, { ...(id === a.id ? a : b), ...q }])));
      return;
    }
    if (d.mode === 'fade') {
      if (!d.moved && Math.abs(p.x - d.start.x) < 2) return;
      d.moved = true;
      const t = e.altKey ? p.tick : snapRound(p.tick); // the fade's end snaps to the grid (Alt: free)
      const c = d.anchor;
      [d.patch] = fadePatches([c], d.side, (x) => (d.side === 'in' ? t - x.start : x.start + x.length - t));
      setPreview(new Map([[c.id, { ...c, ...d.patch }]]));
      return;
    }
    if (d.mode === 'xfade') {
      if (!d.moved && Math.abs(p.x - d.start.x) < 2) return;
      d.moved = true;
      const { x } = d;
      const t = e.altKey ? free(p.tick) : snapRound(p.tick);
      // the right clip can start no earlier than its audio (start - offset), nor before the left clip; the left one must end before the right one
      const lMin = Math.max(x.right.start - x.right.offset, x.left.start + 1);
      const rMax = x.right.start + x.right.length - 1;
      let l = x.start;
      let r = x.end;
      if (d.part === 'left') l = Math.max(lMin, Math.min(x.end - 1, t));
      else if (d.part === 'right') r = Math.max(x.start + 1, Math.min(rMax, t));
      else {
        const dt = e.altKey ? free(p.tick - d.start.tick) : snapRound(x.start + p.tick - d.start.tick) - x.start;
        const k = Math.max(lMin - x.start, Math.min(rMax - x.end, dt));
        l += k;
        r += k;
      }
      d.result = xfadeClips(x, l, r);
      setPreview(new Map(d.result.map((c) => [c.id, c])));
      return;
    }
    if (d.mode === 'roll') {
      if (!d.moved && Math.abs(p.x - d.start.x) < 2) return;
      d.moved = true;
      const r = rollEdit(d.left, d.right, snapRound(p.tick), { room: audioRoom });
      d.patches = r.patches;
      setPreview(new Map(r.patches.map(({ id, ...q }) => [id, { ...(id === d.left.id ? d.left : d.right), ...q }])));
      return;
    }
    if (d.mode === 'slip') {
      if (!d.moved && Math.abs(p.x - d.start.x) < 2) return;
      d.moved = true;
      // dragging the audio right plays the source earlier: the offset goes down
      const s = slipClip(d.anchor, -free(p.tick - d.start.tick), { room: audioRoom });
      d.patches = [{ id: s.id, offset: s.offset }];
      setPreview(new Map([[s.id, { ...d.anchor, offset: s.offset }]]));
      return;
    }
    if (d.mode === 'env') {
      const dx = p.x - d.x0;
      const dy = p.y - d.y0;
      if (!d.moved && Math.hypot(dx, dy) < 3) return;
      d.moved = true;
      // the grabbed point follows the pointer (snapped); the rest of the selection moves by as much
      const a = d.base[d.grab];
      const dt = envTick(e, a.t + dx / ppt) - a.t;
      const dv = envValue(e, d.track, d.param, envY(d.track, d.param, a.v) + dy) - a.v;
      d.points = shiftPoints(d.base, d.idx, dt, dv);
      setEnvDrag({ track: d.track, param: d.param, points: d.points, grab: d.grab });
      return;
    }
    if (d.mode === 'envBox') {
      d.box = { ...d.box, x1: p.x };
      setBox(d.box);
      return;
    }
    if (d.mode === 'erase') {
      const c = hitClip(p);
      if (c) removeClips([c.id]);
      return;
    }
    if (d.mode === 'box') {
      d.box = { ...d.box, x1: p.x, y1: p.y };
      setBox(d.box);
      return;
    }
    const dt = p.tick - d.start.tick;
    const dTrack = p.track - d.start.track;
    if (!d.moved && Math.abs(dt * ppt) < 3 && dTrack === 0) return;
    d.moved = true;
    const map = new Map();
    if (d.mode === 'move') {
      // a section stays on the master track and in time with its take (its source time moves with it); nothing else goes there
      const sections = d.group.some((c) => c.kind === 'section');
      const shift = Math.max(-Math.min(...d.group.map((c) => (c.kind === 'section' ? Math.min(c.start, c.offset) : c.start))), snapRound(d.anchor.start + dt) - d.anchor.start);
      let tshift = Math.max(-Math.min(...d.group.map((c) => c.track)), Math.min(tracks.length - 1 - Math.max(...d.group.map((c) => c.track)), dTrack));
      if (sections) tshift = 0;
      else if (d.group.some((c) => c.track + tshift === comp)) tshift = d.tshift ?? 0;
      d.tshift = tshift;
      d.shift = shift;
      const key = `${shift},${tshift}`;
      if (envWithClips && d.envKey !== key) {
        // the envelope rows show where the points will go
        d.envKey = key;
        const env = carriedEnvelopes(d.group, shift, tshift, !!d.duplicate);
        setEnvPreview(env?.length ? new Map(env.map((x) => [x.index, x.envelopes])) : null);
      }
      for (const c of d.group) {
        const m = { ...c, start: c.start + shift, track: c.track + tshift, ...(c.kind === 'section' && { offset: c.offset + shift }) };
        if (d.duplicate) { m.id = `dup_${c.id}`; m.__new = true; }
        map.set(m.id, m);
      }
    } else if (d.mode === 'resize') {
      const end = snapRound(d.anchor.start + d.anchor.length + dt);
      const delta = Math.max(snapT, end - d.anchor.start) - d.anchor.length;
      for (const c of d.group) map.set(c.id, { ...c, length: Math.max(snapT, c.length + delta) });
    } else if (d.mode === 'trim') {
      const ns = Math.max(0, Math.min(d.anchor.start + d.anchor.length - snapT, snapRound(d.anchor.start + dt)));
      const delta = ns - d.anchor.start;
      for (const c of d.group) {
        let dd = Math.max(0, c.start + delta) - c.start;
        let offset;
        if (c.kind === 'pattern') {
          // patterns loop, so extending a clip to the left just starts earlier in the loop
          const plen = patternLength(project, project.patterns.find((x) => x.id === c.refId));
          offset = (((c.offset + dd) % plen) + plen) % plen;
        } else {
          dd = Math.max(dd, -c.offset); // audio/automation can't start before their own beginning
          offset = c.offset + dd;
        }
        map.set(c.id, { ...c, start: c.start + dd, length: Math.max(snapT, c.length - dd), offset });
      }
    }
    setPreview(map);
  };

  const onPointerUp = (e) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.mode === 'slice') return; // a click outside the selection has cleared it
    if (d.mode === 'grow') {
      if (d.moved && d.patches?.length && e?.type !== 'pointercancel') st.dispatch([{ type: 'clip/update', clips: d.patches }]);
      setPreview(null);
      return;
    }
    if (d.mode === 'sliceTake') {
      setSliceDrop(null);
      if (e?.type === 'pointercancel') return;
      // a click on a take inside the selection comps it; a drag puts it where it is dropped
      if (!d.moved) compSlice(d.from);
      else if (d.to !== d.from) compSlice(d.from, d.to);
      return;
    }
    if (d.mode === 'fade') {
      if (d.moved && d.patch && e?.type !== 'pointercancel') st.dispatch([{ type: 'clip/update', clips: [d.patch] }]);
      setPreview(null);
      setFadeDrag(null);
      return;
    }
    if (d.mode === 'xfade') {
      if (d.moved && d.result && e?.type !== 'pointercancel') {
        st.dispatch([{ type: 'clip/update', clips: d.result.map((c) => ({ id: c.id, start: c.start, length: c.length, offset: c.offset, fadeIn: c.fadeIn, fadeOut: c.fadeOut })) }]);
      }
      setPreview(null);
      setXfDrag(null);
      return;
    }
    if (d.mode === 'roll' || d.mode === 'slip') {
      if (d.moved && d.patches?.length && e?.type !== 'pointercancel') st.dispatch([{ type: 'clip/update', clips: d.patches }]);
      setPreview(null);
      return;
    }
    if (d.mode === 'env') {
      if (d.moved && e?.type !== 'pointercancel') setEnvelope(d.track, d.param, d.points);
      setEnvDrag(null);
      return;
    }
    if (d.mode === 'envBox') {
      const [x0, x1] = [Math.min(d.box.x0, d.box.x1), Math.max(d.box.x0, d.box.x1)];
      const idx = new Set();
      if (x1 - x0 >= 3) envPoints(d.track, d.param).forEach((q, k) => { if (q.t * ppt >= x0 && q.t * ppt <= x1) idx.add(k); });
      setEnvSel(idx.size ? { track: d.track, param: d.param, idx, anchor: Math.min(...idx) } : null);
      setBox(null);
      return;
    }
    if (d.mode === 'touch') {
      if (!d.moved && e?.type !== 'pointercancel') paintAt(d.start);
      return;
    }
    if (d.mode === 'box') {
      const b = d.box;
      const t0 = Math.min(b.x0, b.x1) / ppt;
      const t1 = Math.max(b.x0, b.x1) / ppt;
      const r0 = trackAt(Math.min(b.y0, b.y1));
      const r1 = trackAt(Math.max(b.y0, b.y1));
      setSelected(new Set(project.playlist.clips.filter((c) => c.track >= r0 && c.track <= r1 && c.start < t1 && c.start + c.length > t0).map((c) => c.id)));
      setBox(null);
      return;
    }
    if (d.moved && preview) {
      const list = [...preview.values()];
      const env = d.mode === 'move' ? envelopeOps(carriedEnvelopes(d.group, d.shift ?? 0, d.tshift ?? 0, !!d.duplicate)) : [];
      if (d.duplicate) {
        const created = list.map(({ __new, ...c }) => ({ ...c, id: uid('clip') }));
        st.dispatch([...withOverlaps([], created), ...env]);
        setSelected(new Set(created.map((c) => c.id)));
      } else {
        st.dispatch([...withOverlaps(list), ...env], { coalesce: d.fresh ? d.key : null });
      }
    }
    setPreview(null);
    setEnvPreview(null);
  };

  const onDoubleClick = (e) => {
    const p = pos(e);
    if (p.lane) {
      const hit = envHit(p.track, p.lane, p);
      // a point: type its value; elsewhere in the row: a new point there (as in Soundtrack Pro)
      if (hit < 0) addPoint(p.track, p.lane, { t: envTick(e, p.tick), v: envValue(e, p.track, p.lane, p.y) });
      else if (performance.now() - justAdded.current > 600) promptValue(p.track, p.lane, new Set([hit]));
      return;
    }
    const xf = xfadeAt(p);
    if (xf) {
      xfadeMenu(e, xf.x); // the crossfade's Fade Selector
      return;
    }
    const c = hitClip(p);
    if (!c) return;
    if (hasFades(c)) {
      // the Fade Selector, as in Soundtrack Pro: double-click a fade (or a fade handle) to pick its shape
      const side = fadeAt(c, p);
      if (side) st.showContextMenu(e, [{ header: `${side === 'in' ? 'Fade in' : 'Fade out'} · ${clipLabel(c)}` }, ...fadeItems(c, side)]);
    }
    if (c.kind === 'pattern') { st.selectPattern(c.refId); st.openWindow('channelRack'); }
    if (c.kind === 'automation') { useStore.setState({ selectedAutomationId: c.refId }); st.openWindow('automation'); }
  };

  /** Keys for selected envelope points: Delete, Escape, up/down 1 dB or 5 % (Shift: 0.1 dB / 1 %), left/right a grid step (Shift: a tick). */
  const envKey = (e) => {
    const { track, param } = envSel;
    const pts = envPoints(track, param);
    const idx = new Set([...envSel.idx].filter((k) => k < pts.length));
    if (!idx.size) { setEnvSel(null); return false; }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deletePoints(track, param, idx); return true; }
    if (e.key === 'Escape') { setEnvSel(null); return true; }
    const dir = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
    if (!dir) return false;
    e.preventDefault();
    const fine = e.shiftKey;
    const step = param === 'pan' ? (fine ? 0.005 : 0.025) : (fine ? 0.1 : 1) / (ENVELOPE_DB_MAX - ENVELOPE_DB_MIN);
    // dir[1] is screen-down; a value moves the way its point moves on screen
    const dv = (laneFrac(param, 1) - laneFrac(param, 0)) * dir[1] * step;
    setEnvelope(track, param, shiftPoints(pts, idx, dir[0] * (fine ? 1 : snapT), dv));
    return true;
  };

  const onKeyDown = (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (e.code === 'KeyE' && e.altKey && !mod && !e.shiftKey) {
      // Soundtrack Pro's Option-E: envelope points move with clips, or stay put (e.code: on a Mac Option-E is a dead key)
      e.preventDefault();
      st.setPref('envWithClips', !envWithClips);
      st.toast(envWithClips ? 'Envelope points now stay put when clips move' : 'Envelope points now move with clips', 'info');
      return;
    }
    if (envSel && envKey(e)) return;
    if (e.code === 'KeyW' && !mod && !e.altKey && !e.shiftKey) {
      // Soundtrack Pro's W: the Timeslice tool (and back to Draw)
      e.preventDefault();
      setTool((t) => (t === 'slice' ? 'draw' : 'slice'));
      return;
    }
    if (e.key === 'Escape' && slice) { setSlice(null); return; }
    if (slice && e.code === 'KeyF' && !mod && !e.altKey && !e.shiftKey) { e.preventDefault(); sliceCrossfade(); return; }
    if (slice && e.code === 'KeyZ' && e.altKey && !mod) { e.preventDefault(); sliceTrim(); return; }
    if (e.altKey && !mod && (e.code === 'KeyD' || e.code === 'KeyG')) {
      // Fade In to Playhead / Fade Out from Playhead (Soundtrack Pro's Option-D / Option-G): the selected audio clips
      // under the playhead (the song position while playing, else the start marker), or every one there if none is selected
      e.preventDefault();
      const at = free((useStore.getState().mode === 'song' ? getPlayheadTick() : null) ?? songStart);
      const under = project.playlist.clips.filter((c) => hasFades(c) && c.start < at && at < c.start + c.length && (!selected.size || selected.has(c.id)));
      const side = e.code === 'KeyD' ? 'in' : 'out';
      const list = fadePatches(under, side, (c) => (side === 'in' ? at - c.start : c.start + c.length - at));
      if (list.length) st.dispatch([{ type: 'clip/update', clips: list }]);
      return;
    }
    if (e.code === 'KeyE' && e.shiftKey && !mod && !e.altKey) { e.preventDefault(); edgePoints(); return; }
    if (e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && selected.size) {
      // Alt+Up/Down: clip gain of the selected audio clips, 1 dB at a time (Shift: 0.1 dB)
      e.preventDefault();
      setGain(project.playlist.clips.filter((c) => selected.has(c.id)), (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 0.1 : 1), true);
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      // Shift+Delete closes the gap (ripple); Ctrl/Cmd+Shift+Delete on every track; plain Delete leaves it
      if (e.shiftKey) rippleClips([...selected], mod);
      else removeClips([...selected]);
      setSelected(new Set());
    }
    if (mod && e.code === 'KeyA') { e.preventDefault(); setSelected(new Set(project.playlist.clips.map((c) => c.id))); }
    if (mod && e.code === 'KeyD') {
      e.preventDefault();
      const sel = project.playlist.clips.filter((c) => selected.has(c.id) && c.kind !== 'section'); // sections stay in time
      if (!sel.length) return;
      const span = Math.max(...sel.map((c) => c.start + c.length)) - Math.min(...sel.map((c) => c.start));
      const shift = Math.ceil(span / bar) * bar;
      const created = sel.map((c) => ({ ...c, id: uid('clip'), start: c.start + shift }));
      st.dispatch([{ type: 'clip/add', clips: created }, ...envelopeOps(carriedEnvelopes(sel, shift, 0, true))]);
      setSelected(new Set(created.map((c) => c.id)));
    }
  };

  const onDrop = (e) => {
    const smp = e.dataTransfer.getData(DND_SAMPLE);
    if (!smp) return;
    e.preventDefault();
    const p = pos(e);
    if (p.track === comp) { st.toast(COMP_ONLY, 'info'); return; }
    st.dispatch(withOverlaps([], [audioClipFor(JSON.parse(smp), p.track, snapDown(p.tick))]));
  };

  // ruler: click = song start position, drag = loop region, right-click = clear loop
  const rulerDrag = useRef(null);
  const rulerTick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.round((e.clientX - r.left - HEADW) / ppt / bar) * bar);
  };
  const onRulerDown = (e) => {
    if (e.button === 2) {
      e.preventDefault();
      const at = rulerTick(e);
      st.showContextMenu(e, [
        { label: `Add marker at bar ${Math.round(at / bar) + 1}…`, onClick: async () => {
          const name = await st.prompt({ title: 'Add marker', label: 'Section name (e.g. Verse, Hook, Drop)', value: '' });
          if (name) st.dispatch([{ type: 'marker/add', markers: [{ id: uid('mk'), tick: at, name: name.slice(0, 64) }] }]);
        } },
        loopRegion && { label: 'Clear loop region', onClick: () => st.setLoopRegion(null) }
      ].filter(Boolean));
      return;
    }
    capturePointer(e);
    rulerDrag.current = { t0: rulerTick(e), moved: false };
  };
  const onRulerMove = (e) => {
    const d = rulerDrag.current;
    if (!d) return;
    const t = rulerTick(e);
    if (t !== d.t0) {
      d.moved = true;
      st.setLoopRegion({ start: Math.min(d.t0, t), end: Math.max(d.t0, t) });
    }
  };
  const onRulerUp = (e) => {
    const d = rulerDrag.current;
    rulerDrag.current = null;
    if (d && !d.moved) {
      const r = e.currentTarget.getBoundingClientRect();
      const t = Math.max(0, Math.floor((e.clientX - r.left - HEADW) / ppt / PPQ) * PPQ);
      st.setSongStart(t);
      if (useStore.getState().mode !== 'song') st.setMode('song'); // read fresh: this component doesn't subscribe to mode
    }
  };

  // fine mode's readout: the first selected clip (as it is while dragged) or the Timeslice selection, as min:sec.ms and sample frames
  const rc = fine ? clips.find((c) => selected.has(c.id)) : null;
  const at48 = (t) => ticksToSamples(t, project.bpm, 48000);
  const readout = !fine ? null : rc
    ? `start ${formatTimecode(rc.start, project.bpm)} (${at48(rc.start)} smp) · len ${formatTimecode(rc.length, project.bpm)} (${at48(rc.length)}) · src ${formatTimecode(rc.offset, project.bpm)}`
    : slice ? `selection ${formatTimecode(slice.t0, project.bpm)} - ${formatTimecode(slice.t1, project.bpm)} (${formatTimecode(slice.t1 - slice.t0, project.bpm)})` : null;

  const toolBtn = (t, icon, title) => (
    <button className={`tbtn small ${tool === t ? 'active' : ''}`} title={title} onClick={() => setTool(t)}><Icon name={icon} size={14} /></button>
  );
  const toolbar = (
    <>
      {toolBtn('draw', 'draw', 'Draw: click to place the selected pattern, drag clips to move, edges to resize/trim, an audio clip\'s top corners to fade it (double-click a fade for its shape)')}
      {toolBtn('select', 'select', 'Select (box). Ctrl+drag also selects. Shift+drag duplicates')}
      {toolBtn('slice', 'timeslice', SLICE_TIP)}
      {toolBtn('erase', 'erase', 'Erase (or right-click a clip for options)')}
      <button className={`tbtn small text ${tracks.some((t) => open.has(t.id)) ? 'active' : ''}`} aria-pressed={tracks.some((t) => open.has(t.id))}
        title="Show or hide the envelope rows (volume and pan keyframes across the song) under every track; a track's triangle opens its own"
        onClick={() => toggleLanes(tracks.map((t) => t.id))}>Envelopes</button>
      <button className={`tbtn small ${envWithClips ? 'active' : ''}`} aria-pressed={envWithClips} aria-label="Move envelope points with clips"
        title={ENV_WITH_CLIPS_TIP} onClick={() => st.setPref('envWithClips', !envWithClips)}><Icon name="link" size={13} /></button>
      <span className="sep" />
      <span className="label">Paint</span>
      <Select value={selectedPatternId} onChange={(id) => st.selectPattern(id)} title="Pattern to paint"
        options={project.patterns.map((p) => ({ value: p.id, label: p.name }))} />
      <button className="tbtn small" title="New pattern" onClick={() => newPattern()}><Icon name="plus" size={13} /></button>
      <span className="sep" />
      <Icon name="magnet" size={13} />
      <Select value={snap} onChange={(v) => st.setPref('snap', v)} title={fine ? 'Snap (off while Fine is on)' : 'Snap'} className={fine ? 'dim' : ''}
        options={SNAP_OPTIONS.filter((o) => o.ticks >= STEP).map((o) => ({ value: o.value, label: o.label }))} />
      <button className={`tbtn small text ${fine ? 'active' : ''}`} aria-pressed={fine} aria-label="Fine time" title={FINE_TIP}
        onClick={() => st.setPref('fineTime', !fine)}>Fine</button>
      <button className="tbtn small text" aria-label={`Audio timebase: ${project.audioTimebase === 'time' ? 'time' : 'beats'}`} title={TIMEBASE_TIP[project.audioTimebase] || TIMEBASE_TIP.beats}
        onClick={() => st.dispatch([{ type: 'project/update', patch: { audioTimebase: project.audioTimebase === 'time' ? 'beats' : 'time' } }])}>
        {project.audioTimebase === 'time' ? 'Audio: time' : 'Audio: beats'}
      </button>
      {fine && readout && <span className="pl-readout" data-testid="pl-readout" title="Start, length and source position of the selected clip (hh:mm:ss.mmm; samples at 48 kHz)">{readout}</span>}
      <span className="sep" />
      <span className="label" title={OVERLAP_TIP}>Overlap</span>
      <Select value={overlapMode} onChange={(v) => st.setPref('overlapMode', v)} title={OVERLAP_TIP} options={OVERLAP_OPTIONS} />
      <span className="sep" />
      <AutomationCreateMenu />
      <button className="tbtn small" title="Add 4 tracks" onClick={() => st.dispatch([{ type: 'track/add', count: 4 }])}><Icon name="plus" size={13} /></button>
      <button className="tbtn small" title="Zoom out" onClick={() => setPpt((z) => Math.max(0.03, z / 1.4))}><Icon name="zoomOut" size={14} /></button>
      <button className="tbtn small" title="Zoom in" onClick={() => setPpt((z) => Math.min(maxZoom, z * 1.4))}><Icon name="zoomIn" size={14} /></button>
      <button className="tbtn small text" title="Track height" onClick={() => setTrackH((h) => (h >= 72 ? 28 : h + 14))}>↕</button>
      <button className="tbtn small text" title="Add a marker (section name) at the song start position" onClick={async () => {
        const at = Math.round(songStart / bar) * bar;
        const name = await st.prompt({ title: `Add marker at bar ${at / bar + 1}`, label: 'Section name (e.g. Verse, Hook, Drop)', value: '' });
        if (name) st.dispatch([{ type: 'marker/add', markers: [{ id: uid('mk'), tick: at, name: name.slice(0, 64) }] }]);
      }}>+ Marker</button>
      {loopRegion && <button className="tbtn small text active" title="Clear loop region" onClick={() => st.setLoopRegion(null)}>Loop ✕</button>}
    </>
  );

  const bars = [];
  const labelEvery = ppt * bar < 30 ? 4 : 1;
  for (let b = 0; b * bar < gridTicks; b++) bars.push(b);

  return (
    <Window name="playlist" title={`Playlist — ${project.name}`} icon="playlist" toolbar={toolbar} minW={480} minH={200} className="playlist">
      <div className="pl-scroll" ref={scrollRef} onWheel={(e) => {
        if (e.ctrlKey) { e.preventDefault(); setPpt((z) => Math.max(0.03, Math.min(maxZoom, z * (e.deltaY < 0 ? 1.15 : 1 / 1.15)))); }
      }}>
        <div className="pl-inner" style={{ width: HEADW + gridW, height: RULER + gridH }}>
          <div className="pl-ruler" style={{ width: HEADW + gridW }} onPointerDown={onRulerDown} onPointerMove={onRulerMove} onPointerUp={onRulerUp} onContextMenu={(e) => e.preventDefault()}
            title="Click: set start position · drag: loop region · right-click: add marker / clear loop">
            <div className="pl-corner">{project.bpm} BPM · {Math.ceil(sLen / bar)} bars</div>
            {loopRegion && <div className="pl-loop" style={{ left: HEADW + loopRegion.start * ppt, width: (loopRegion.end - loopRegion.start) * ppt }} />}
            {bars.filter((b) => b % labelEvery === 0).map((b) => <span key={b} className="pl-bar" style={{ left: HEADW + b * bar * ppt }}>{b + 1}</span>)}
            <div className="pl-start" style={{ left: HEADW + songStart * ppt }} />
            {(project.markers || []).map((m) => (
              <button key={m.id} className="pl-marker" style={{ left: HEADW + m.tick * ppt }} title={`${m.name} — click: start the song here · right-click: rename/delete`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => { st.setSongStart(m.tick); if (useStore.getState().mode !== 'song') st.setMode('song'); }}
                onContextMenu={(e) => st.showContextMenu(e, [
                  { header: m.name },
                  { label: 'Rename…', onClick: async () => { const name = await st.prompt({ title: 'Rename marker', value: m.name }); if (name) st.dispatch([{ type: 'marker/update', id: m.id, patch: { name } }]); } },
                  { label: 'Delete marker', danger: true, onClick: () => st.dispatch([{ type: 'marker/remove', ids: [m.id] }]) }
                ])}>{m.name}</button>
            ))}
          </div>
          <div className="pl-body">
            <div className="pl-headers">
              {tracks.map((t, i) => {
                const shown = open.has(t.id);
                return (
                  <div key={t.id} className="pl-track-block">
                    <div className={`pl-track-head ${t.mute ? 'muted' : ''} ${t.comp ? 'comp' : ''}`} style={{ height: trackH }}
                      onContextMenu={(e) => st.showContextMenu(e, [
                        { label: 'Rename track…', onClick: async () => { const name = await st.prompt({ title: 'Rename track', value: t.name }); if (name) st.dispatch([{ type: 'track/update', index: i, patch: { name } }]); } },
                        { label: t.mute ? 'Unmute' : 'Mute', onClick: () => st.dispatch([{ type: 'track/update', index: i, patch: { mute: !t.mute } }]) },
                        { label: shown ? 'Hide envelopes' : 'Show envelopes', onClick: () => toggleLanes([t.id]) },
                        ...TRACK_ENVELOPE_PARAMS.filter((param) => t.envelopes?.[param]).map((param) => ({ label: `Clear ${param} envelope`, onClick: () => setEnvelope(i, param, []) })),
                        comp < 0 && { label: 'Make master track (for comping)', disabled: hasClips(i), onClick: () => st.dispatch([{ type: 'track/update', index: i, patch: { comp: true } }]) },
                        t.comp && { label: 'Stop being the master track (removes its sections)', danger: true, onClick: () => st.dispatch([{ type: 'track/update', index: i, patch: { comp: false } }]) },
                        { label: 'Clear track', danger: true, onClick: () => removeClips(project.playlist.clips.filter((c) => c.track === i).map((c) => c.id)) }
                      ].filter(Boolean))}
                      title={t.comp ? 'Master track: plays the stretches of other tracks dragged onto it (comping), and silences them there' : undefined}>
                      <button type="button" className={`pl-env-toggle ${t.envelopes ? 'has' : ''}`} aria-expanded={shown}
                        aria-label={`${shown ? 'Hide' : 'Show'} envelopes of ${t.name}`}
                        title={`${shown ? 'Hide' : 'Show'} the volume and pan envelopes${t.envelopes ? ' (this track has some)' : ''}`}
                        onClick={() => toggleLanes([t.id])}><Icon name={shown ? 'chevronDown' : 'chevronRight'} size={12} /></button>
                      <Led on={!t.mute} label={`${t.name} on`} onClick={() => st.dispatch([{ type: 'track/update', index: i, patch: { mute: !t.mute } }])} title={t.mute ? 'Unmute track' : 'Mute track'} />
                      <span className="pl-track-name">{t.name}</span>
                      {t.comp && <span className="pl-comp-tag">Master</span>}
                    </div>
                    {shown && TRACK_ENVELOPE_PARAMS.map((param) => (
                      <div key={param} className="pl-lane-head" style={{ height: LANE_H }}>
                        <span className="pl-lane-name">{LANE_LABEL[param]}</span>
                        {t.envelopes?.[param] && (
                          <button type="button" className="pl-lane-clear" aria-label={`Clear the ${param} envelope of ${t.name}`} title={`Clear the ${param} envelope`}
                            onClick={() => { setEnvelope(i, param, []); setEnvSel(null); }}><Icon name="close" size={10} /></button>
                        )}
                        <span className="pl-lane-edges" aria-hidden="true"><span>{LANE_EDGES[param][0]}</span><span>{LANE_EDGES[param][1]}</span></span>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
            <div className={`pl-grid playlist-grid ${tool === 'slice' ? 'slice-tool' : xfDrag === 'move' || hoverFade === 'xf:move' ? 'xfade-move' : hoverFade || fadeDrag || xfDrag ? 'fade-pointer' : ''}`} ref={gridRef} tabIndex={0}
              style={{
                width: gridW, height: gridH,
                backgroundImage: 'linear-gradient(to right, var(--grid-bar) 1px, transparent 1px), linear-gradient(to right, var(--grid-beat) 1px, transparent 1px)',
                backgroundSize: `${bar * ppt}px 100%, ${ppt * PPQ >= 6 ? PPQ * ppt : bar * ppt}px 100%`
              }}
              onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
              onDoubleClick={onDoubleClick} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}
              onDragOver={(e) => { if (e.dataTransfer.types.includes(DND_SAMPLE)) e.preventDefault(); }} onDrop={onDrop}>
              {tracks.map((t, i) => (
                <div key={t.id} className={`pl-row ${t.comp ? 'comp' : ''}`} style={{ top: rowTop[i], height: rowTop[i + 1] - rowTop[i] }}>
                  {open.has(t.id) && TRACK_ENVELOPE_PARAMS.map((param, k) => (
                    <div key={param} className="pl-lane" data-track={i} data-lane={param} title={LANE_TIP} style={{ top: trackH + k * LANE_H, height: LANE_H }} />
                  ))}
                </div>
              ))}
              {loopRegion && <div className="pl-loop-band" style={{ left: loopRegion.start * ppt, width: (loopRegion.end - loopRegion.start) * ppt }} />}
              {clips.map((c) => {
                // where a section takes its audio from: that stretch of the take is silent on its own track
                const src = c.kind === 'section' ? sectionSource(project, c) : -1;
                return src >= 0 && (
                  <div key={`taken-${c.id}`} className="pl-taken" data-taken={c.id} title={`Plays on the master track: silent here`}
                    style={{ left: c.offset * ppt, top: (rowTop[src] ?? 0) + 1, width: Math.max(1, c.length * ppt - 1), height: trackH - 2, '--clip-color': trackColor(src) }} />
                );
              })}
              {clips.map((c) => {
                const pattern = c.kind === 'pattern' ? project.patterns.find((p) => p.id === c.refId) : null;
                const automation = c.kind === 'automation' ? project.automations.find((a) => a.id === c.refId) : null;
                return (
                  <div key={c.id} data-clip={c.id} className={`clip ${c.kind} ${selected.has(c.id) ? 'sel' : ''} ${c.mute || tracks[c.track]?.mute ? 'muted' : ''}`}
                    style={{ left: c.start * ppt, top: (rowTop[c.track] ?? 0) + 1, width: Math.max(4, c.length * ppt - 1), height: trackH - 2, '--clip-color': clipColor(c) }}>
                    <div className="clip-title">{clipLabel(c)}</div>
                    {hasFades(c) && Math.abs(dbOf(c)) >= 0.1 && <div className="clip-gain" data-gain={c.id} title="Clip gain (right-click for a value, Alt+Up/Down nudges)">{gainLabel(c)}</div>}
                    {hasFades(c) && <FadeHandles clip={c} ppt={ppt} hot={fadeDrag?.id === c.id ? fadeDrag.side : hoverFade?.startsWith(`${c.id}:`) ? hoverFade.slice(c.id.length + 1) : null} hide={xfSides(c)} />}
                    <div className="clip-body">
                      {pattern && <PatternPreview pattern={pattern} project={project} clip={c} id={`pp_${c.id}`} />}
                      {c.kind === 'audio' && <AudioPreview clip={c} bpm={project.bpm} />}
                      {c.kind === 'section' && <SectionPreview section={c} project={project} />}
                      {hasFades(c) && <FadeOverlay clip={c} ppt={ppt} />}
                      {automation && <AutomationPreview automation={automation} clip={c} />}
                    </div>
                  </div>
                );
              })}
              {xfades.map((x) => {
                const w = Math.max(1, (x.end - x.start) * ppt);
                return (
                  <div key={`${x.left.id}|${x.right.id}`} className="pl-xfade" data-xfade={`${x.left.id}|${x.right.id}`}
                    style={{ left: x.start * ppt, top: (rowTop[x.left.track] ?? 0) + 1, width: w, height: trackH - 2 }}>
                    <svg viewBox={`0 0 ${w} 100`} preserveAspectRatio="none" aria-hidden="true">
                      <polyline points={fadeCurve(x.left.fadeOutShape, 0, w, true).join(' ')} />
                      <polyline points={fadeCurve(x.right.fadeInShape, 0, w, false).join(' ')} />
                    </svg>
                  </div>
                );
              })}
              {points.map(({ a, b }) => (
                <div key={`tp-${b.id}`} className={`pl-tpoint ${hoverFade === `tp:${b.id}` || (drag.current?.mode === 'grow' && drag.current.tp.b.id === b.id) ? 'hot' : ''}`}
                  data-transition={`${a.id}|${b.id}`} style={{ left: b.start * ppt, top: rowTop[comp] + 1 }} />
              ))}
              <svg className="pl-env" width={gridW} height={gridH} aria-hidden="true">
                {tracks.map((t, i) => {
                  const line = (pts, y) => [`0,${y(pts[0].v)}`, ...pts.map((q) => `${q.t * ppt},${y(q.v)}`), `${gridW},${y(pts[pts.length - 1].v)}`].join(' ');
                  const vol = envPoints(i, 'volume');
                  return (
                    <g key={t.id}>
                      {/* the volume curve over the clips too, so a duck reads against the waveform with the rows hidden */}
                      {vol.length > 0 && <polyline className="env-over" points={line(vol, (v) => rowTop[i] + 3 + (1 - v) * (trackH - 6))} />}
                      {open.has(t.id) && TRACK_ENVELOPE_PARAMS.map((param) => {
                        const pts = envPoints(i, param);
                        const y = (v) => envY(i, param, v);
                        const rest = y(ENVELOPE_DEFAULTS[param]);
                        const sel = selOf(i, param);
                        const grabbed = envDrag?.track === i && envDrag.param === param ? pts[envDrag.grab] : null;
                        return (
                          <g key={param} className={`env ${param}`} data-track={i} data-lane={param}>
                            <line className={pts.length ? 'env-rest' : 'env-rest only'} x1={0} x2={gridW} y1={rest} y2={rest} />
                            {pts.length > 0 && <polyline points={line(pts, y)} />}
                            {pts.map((q, k) => <circle key={k} cx={q.t * ppt} cy={y(q.v)} r={4} className={sel?.has(k) ? 'sel' : goesWithClip(i, q.t) ? 'with-clip' : ''} />)}
                            {grabbed && <text x={grabbed.t * ppt + 9} y={Math.max(laneTop(i, param) + 11, y(grabbed.v) - 5)}>{formatEnvelopeValue(param, grabbed.v)}</text>}
                          </g>
                        );
                      })}
                    </g>
                  );
                })}
              </svg>
              {fadeDrag && (() => {
                const c = clips.find((x) => x.id === fadeDrag.id);
                if (!c) return null;
                const f = clipFadeLengths(c);
                const x = fadeDrag.side === 'in' ? (c.start + f.fadeIn) * ppt + 8 : (c.start + c.length - f.fadeOut) * ppt - 8;
                return (
                  <div className={`pl-fade-readout ${fadeDrag.side}`} style={{ left: x, top: (rowTop[c.track] ?? 0) + 2 }}>
                    {fadeDrag.side === 'in' ? 'Fade in' : 'Fade out'} {fadeSecs(fadeDrag.side === 'in' ? f.fadeIn : f.fadeOut)}
                  </div>
                );
              })()}
              {slice && tracks[slice.r0] && (
                <div className="pl-slice" style={{ left: slice.t0 * ppt, top: rowTop[slice.r0], width: (slice.t1 - slice.t0) * ppt, height: rowTop[Math.min(slice.r1, tracks.length - 1) + 1] - rowTop[slice.r0] }} />
              )}
              {slice && sliceDrop && (
                <div className={`pl-slice-drop ${sliceDrop.ok ? 'ok' : 'no'}`} style={{ left: slice.t0 * ppt, top: rowTop[sliceDrop.track] + 1, width: (slice.t1 - slice.t0) * ppt, height: trackH - 2 }} />
              )}
              {box && <div className="pr-box" style={{ left: Math.min(box.x0, box.x1), top: Math.min(box.y0, box.y1), width: Math.abs(box.x1 - box.x0), height: Math.abs(box.y1 - box.y0) }} />}
              {!project.playlist.clips.length && (
                <div className="pl-empty" style={{ left: 16, top: 12 }}>Click to paint “{project.patterns.find((p) => p.id === selectedPatternId)?.name}” here, then press SONG and play.</div>
              )}
            </div>
          </div>
          <div ref={playRef} className="pl-playhead" style={{ height: RULER + gridH }} />
        </div>
      </div>
    </Window>
  );
}
