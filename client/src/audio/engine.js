// The audio engine: channel strips -> mixer inserts (effects, routing, sends) -> master.
// The lookahead scheduler (Transport) is in transport.js and re-exported here.
// Works with both AudioContext (realtime) and OfflineAudioContext (WAV export).
import {
  PPQ, windowSpan, EFFECTS, getChannel, isSpatialObject, SPATIAL_PARAMS, spatialFromNorm, instrumentDefaults,
  envelopeGain, envelopePan, TRACK_ENVELOPE_PARAMS, clipFadeLengths, clipFadeGain, FADE_FRACTIONS
} from '@greanteadawy/core';
import { playNote, Voice } from './instruments.js';
import { prewarmModels, prewarmRange } from './modelPool.js';
import { modelOf, layerOf } from './models.js';
import { SpatialRig } from './spatial.js';
import { preparePlugins, pluginParamDefs, pluginEntry } from './plugins.js';
import { denormalize } from './dsp.js';
import { Transport } from './transport.js';
import { SampleMethods, sampleFileUrl, sampleRev, noteSampleRevs } from './samples.js';
import { MixerMethods } from './mixerSync.js';


// track pan envelopes: constant power with the centre at unity (Logic's "-3 dB compensated" law), θ: 0 left … π/2 right
const panTheta = (v) => ((envelopePan(v) + 1) * Math.PI) / 4;
const panGainL = (v) => Math.SQRT2 * Math.cos(panTheta(v));
const panGainR = (v) => Math.SQRT2 * Math.sin(panTheta(v));

// Audio clips cut from one recording and still touching (a split): { next: ids whose successor continues their source
// seamlessly, prev: ids that continue a predecessor }. Their join must not get the anti-click edge ramps (a 3 ms notch
// in the middle of a continuous recording); a cut that doesn't continue the source keeps them.
const JOINS = new WeakMap();
function clipJoins(project) {
  let j = JOINS.get(project);
  if (j) return j;
  j = { next: new Set(), prev: new Set() };
  const key = (c, start, offset) => `${c.track}|${c.refId}|${c.rate}|${c.gain}|${start}|${offset}`;
  const heads = new Map();
  for (const c of project.playlist.clips) if (c.kind === 'audio' && !c.mute) heads.set(key(c, c.start, c.offset), c);
  for (const c of project.playlist.clips) {
    if (c.kind !== 'audio' || c.mute) continue;
    const nxt = heads.get(key(c, c.start + c.length, c.offset + c.length));
    if (nxt && nxt !== c) { j.next.add(c.id); j.prev.add(nxt.id); }
  }
  JOINS.set(project, j);
  return j;
}

export class AudioEngine {
  /** spatial (offline renders): { mode: 'binaural' | 'speakers' | 'objects', layout, objectOrder } — see spatial.js */
  constructor(ctx, { realtime = true, spatial = null } = {}) {
    this.ctx = ctx;
    this.realtime = realtime;
    this.fixedSpatial = !!spatial;
    this.project = null;
    this.bpm = 130;
    this.inserts = [];
    this.strips = new Map();
    this.trackStrips = new Map(); // playlist track id -> { gain, pan, driven } (its envelopes), made when audio first plays on it
    this.voices = new Set();
    this.monoLast = new Map();
    this.samples = new Map();
    this.sampleLoads = new Map();
    this.sampleRevs = new Map(); // id -> the revision of the audio decoded (or loading) here
    this.automated = new Set();
    this.sampleFailed = new Set();
    this.metronome = false;

    this.out = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.6;
    this.out.connect(this.analyser);
    this.out.connect(ctx.destination);
    this.clickOut = ctx.createGain();
    this.clickOut.gain.value = 0.35;
    this.clickOut.connect(ctx.destination);
    this.transport = new Transport(this);
    this.meterBuf = new Float32Array(256);
    this.rig = new SpatialRig(this, spatial || { mode: 'stereo' });
  }

  /** Is insert i a 3D object that leaves the normal stereo routing (binaural/speaker/object rendering)? */
  routedObject(i) {
    return this.rig.routesObjects && isSpatialObject(this.project, i);
  }

  // ------------------------------------------------------------------ project sync

  setProject(project) {
    const prev = this.project;
    this.project = project;
    if (!prev || prev.bpm !== project.bpm) this.setBpm(project.bpm);
    this.syncMixer(prev);
    this.syncChannels();
    this.syncTracks();
    this.loadNeededSamples(project);
    preparePlugins(this.ctx, project);
    if (this.realtime) {
      // physical-model notes (piano, guitar, bass) render in background workers shortly after an edit settles
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = setTimeout(() => this.prewarmModels(), 150);
    }
  }

  /** The installed plugins changed: rebuild effect chains (plugin slots) and load what the project needs. */
  refreshPlugins() {
    for (const ins of this.inserts) ins.fxKey = '';
    const p = this.project;
    this.project = null;
    if (p) this.setProject(p);
  }

  /** Render every physical-model note the project plays that isn't cached yet (resolves when they are). */
  prewarmModels(project = this.project) {
    return project ? prewarmModels(project, this.ctx.sampleRate, { pin: this.realtime }).catch((e) => console.warn('model prewarm failed', e)) : Promise.resolve();
  }

  setBpm(bpm) {
    if (bpm === this.bpm) return;
    this.bpm = bpm;
    this.transport.onTempoChange();
    for (const ins of this.inserts) for (const fx of ins.fx) fx.node.onTempo?.();
  }







  /**
   * A track whose volume envelope is gone goes back to 0 dB, and its panner comes and goes with its pan envelope;
   * strips of tracks that are gone are dropped. (Tracks that keep their envelopes are set by the transport on play.)
   */
  syncTracks() {
    const ids = new Set();
    for (const t of this.project.playlist.tracks) {
      ids.add(t.id);
      const s = this.trackStrips.get(t.id);
      if (!s) continue;
      this.routeTrackStrip(s, t);
      if (!s.driven.has('volume') || t.envelopes?.volume?.length) continue;
      s.driven.delete('volume');
      this.automated.delete(`track:${t.id}:volume`);
      // after the transport's 12 ms stop fade, so a track the envelope had silenced doesn't blip back in
      s.gain.gain.cancelScheduledValues(this.ctx.currentTime);
      s.gain.gain.setValueAtTime(1, this.ctx.currentTime + 0.05);
    }
    for (const [id, s] of this.trackStrips) {
      if (ids.has(id)) continue;
      try { s.gain.disconnect(); } catch { /* ignore */ }
      this.trackStrips.delete(id);
    }
  }

  /**
   * A playlist track's strip: a GainNode into the clip bus, plus a pan stage only while the track has a pan envelope.
   * A plain gain keeps the channel layout (a mono clip stays mono until the master pans it), so a track without a pan
   * envelope at 0 dB sounds exactly as it did without strips.
   */
  trackStrip(id) {
    let s = this.trackStrips.get(id);
    if (!s) {
      s = { gain: this.ctx.createGain(), pan: null, driven: new Set() }; // driven: params an envelope has moved
      s.gain.connect(this.clipBus());
      this.trackStrips.set(id, s);
      this.routeTrackStrip(s, this.project?.playlist.tracks.find((t) => t.id === id));
    }
    return s;
  }

  routeTrackStrip(s, track) {
    const wantPan = !!track?.envelopes?.pan?.length;
    if (wantPan === !!s.pan) return;
    s.gain.disconnect();
    if (wantPan) {
      // mono becomes L = R (as the clip bus makes it in any stereo mix), then each side is scaled by √2·cos/sin θ:
      // a centred pan changes nothing, and a sweep keeps its power (a StereoPanner would drop mono 3 dB at centre)
      s.gain.channelCount = 2;
      s.gain.channelCountMode = 'explicit';
      const split = this.ctx.createChannelSplitter(2);
      const merge = this.ctx.createChannelMerger(2);
      const l = this.ctx.createGain();
      const r = this.ctx.createGain();
      s.gain.connect(split);
      split.connect(l, 0).connect(merge, 0, 0);
      split.connect(r, 1).connect(merge, 0, 1);
      merge.connect(this.clipBus());
      s.pan = { merge, l, r };
      return;
    }
    s.pan.merge.disconnect();
    s.pan = null;
    s.gain.channelCountMode = 'max';
    s.driven.delete('pan');
    this.automated.delete(`track:${track?.id}:pan`);
    s.gain.connect(this.clipBus());
  }

  // ------------------------------------------------------------------ samples





  // ------------------------------------------------------------------ notes

  /** Schedule a note on a channel. duration in seconds (null = held until noteOff). */
  triggerNote(channelId, key, velocity, time, duration, { pan = 0, force = false, pitch: autoPitch = 0 } = {}) {
    const ch = getChannel(this.project, channelId);
    const strip = this.strips.get(channelId);
    if (!ch || !strip) return null;
    // note-driven sidechains duck on every note of their source — even a muted "ghost" trigger channel
    this.forEachPump((node) => { if (node.source === channelId) node.trigger(time); });
    if (!force && !strip.audible) return null;
    const pitch = ch.pitch + autoPitch;
    const k = Math.max(0, Math.min(127, key + pitch));
    if (ch.chokeGroup) {
      for (const v of this.voices) if (v.chokeGroup === ch.chokeGroup && v.start < time + 0.0005 && !v.done) v.kill(time);
    }
    const p = ch.instrument.params;
    let glideFrom = null;
    if (p.mono) {
      const last = this.monoLast.get(channelId);
      if (last && !last.done && last.killedAt === null && last.start < time) {
        if (last.noteEnd === null || last.noteEnd > time - 0.001) glideFrom = last.freq || null;
        last.kill(time);
      }
    }
    // plugin instruments: at most `polyphony` voices per channel (each DSP voice is its own worklet processor) —
    // the oldest sounding one is cut, so dense parts or slow-to-finish plugins can't pile up CPU
    if (ch.instrument.kind === 'plugin') {
      const poly = pluginEntry(ch.instrument.plugin)?.manifest.polyphony || 16;
      const sounding = [...this.voices].filter((v) => v.channelId === channelId && !v.done && v.killedAt === null && v.start <= time + 0.0005 && v.end > time);
      // released notes (only their tail is left — and offline renders schedule ahead, so some already ended) go
      // first, oldest first; held notes only when that isn't enough
      const released = (v) => v.noteEnd !== null && v.noteEnd <= time;
      sounding.sort((a, b) => (released(b) - released(a)) || a.start - b.start);
      for (let i = 0; i <= sounding.length - poly; i++) sounding[i].kill(time);
    }
    let dest = strip.input;
    if (pan) {
      dest = this.ctx.createStereoPanner();
      dest.pan.value = pan;
      dest.connect(strip.input);
    }
    const buffer = ch.instrument.kind === 'sampler' ? this.samples.get(p.sampleId) : null;
    const v = playNote(this.ctx, dest, ch.instrument, { time, duration, key: k, velocity, glideFrom, buffer });
    if (!v) {
      if (dest !== strip.input) { try { dest.disconnect(); } catch { /* ignore */ } } // the note's panner, unused
      return null;
    }
    v.chokeGroup = ch.chokeGroup;
    v.channelId = channelId;
    v.noteEnd = duration == null ? null : time + duration;
    this.voices.add(v);
    v.onDone = () => {
      this.voices.delete(v);
      if (dest !== strip.input) { try { dest.disconnect(); } catch { /* ignore */ } }
    };
    if (p.mono) this.monoLast.set(channelId, v);
    return v;
  }

  /** Live note (computer keyboard / MIDI / piano roll click). Returns a handle for noteOff. */
  noteOn(channelId, key, velocity = 0.8) {
    this.prewarmChannel(channelId, key, velocity);
    return this.triggerNote(channelId, key, velocity, this.ctx.currentTime + 0.005, null, { force: true });
  }

  /**
   * Physical-model instruments (piano, guitar, bass, pizzicato): render the octave around a key the user is playing
   * live in the background workers, so the next notes play exact instead of a repitched neighbour (once per octave,
   * velocity layer and sound).
   */
  prewarmChannel(channelId, key = null, velocity = 0.8) {
    const ch = getChannel(this.project, channelId);
    if (!ch) return;
    let params;
    try { params = { ...instrumentDefaults(ch.instrument.kind), ...ch.instrument.params }; } catch { return; }
    const spec = modelOf(ch.instrument.kind, params);
    if (!spec) return;
    const k = Math.round((key ?? ch.rootKey) + (ch.pitch || 0));
    const layer = layerOf(velocity);
    const tag = `${spec.model}|${spec.id}|${layer}|${Math.floor(k / 12)}`;
    this.prewarmed ??= new Set();
    if (this.prewarmed.has(tag)) return;
    this.prewarmed.add(tag);
    prewarmRange(this.ctx.sampleRate, spec, k - 7, k + 7, layer);
  }

  noteOff(voice) {
    if (!voice) return;
    voice.noteEnd = this.ctx.currentTime;
    voice.release(this.ctx.currentTime);
  }

  preview(channelId, key, velocity = 0.8, duration = 0.3) {
    return this.triggerNote(channelId, key, velocity, this.ctx.currentTime + 0.005, duration, { force: true });
  }

  /** Audition a sample from the browser (one at a time; a new preview or Stop cuts the previous one). */
  previewSample(id) {
    this.stopPreview();
    this.loadSample(id).then((buf) => {
      this.stopPreview();
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const v = new Voice(this.ctx, this.inserts[0]?.input || this.out, this.ctx.currentTime);
      v.add(src);
      src.connect(v.out);
      src.start();
      v.end = this.ctx.currentTime + buf.duration;
      v.channelId = '__preview';
      this.voices.add(v);
      this.previewVoice = v;
      v.onDone = () => { this.voices.delete(v); if (this.previewVoice === v) this.previewVoice = null; };
    }).catch(() => {});
  }

  stopPreview() {
    if (this.previewVoice && !this.previewVoice.done) this.previewVoice.kill(this.ctx.currentTime);
    this.previewVoice = null;
  }

  /**
   * Play an AudioBuffer straight to the output (no master effects: the wave editor wants to hear the sample as it
   * is), from `offset` for `duration` seconds, optionally looping that range. One at a time. Returns a handle
   * { startedAt, offset, duration, loop, stop() } and calls handle.onEnded when it stops.
   */
  playBuffer(buffer, { offset = 0, duration = buffer.duration - offset, loop = false } = {}) {
    this.stopBuffer();
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    const gain = this.ctx.createGain();
    src.connect(gain);
    gain.connect(this.out);
    const t = this.ctx.currentTime + 0.01;
    const dur = Math.max(0.005, Math.min(duration, buffer.duration - offset));
    if (loop) {
      src.loop = true;
      src.loopStart = offset;
      src.loopEnd = offset + dur;
      src.start(t, offset);
    } else {
      src.start(t, offset, dur);
    }
    const handle = { startedAt: t, offset, duration: dur, loop, onEnded: null, stop: () => this.stopBuffer(handle) };
    handle.src = src;
    handle.gain = gain;
    src.onended = () => {
      try { gain.disconnect(); } catch { /* ignore */ }
      if (this.bufferPlay === handle) this.bufferPlay = null;
      handle.onEnded?.();
    };
    this.bufferPlay = handle;
    return handle;
  }

  /** Stop playBuffer (a short fade, no click). */
  stopBuffer(handle = this.bufferPlay) {
    if (!handle || handle.stopped) return;
    handle.stopped = true;
    const t = this.ctx.currentTime;
    handle.gain.gain.setValueAtTime(1, t);
    handle.gain.gain.linearRampToValueAtTime(0, t + 0.01);
    try { handle.src.stop(t + 0.015); } catch { /* ended */ }
  }

  /** Playlist audio clips play through this bus into the master insert (a tap point for render stems). */
  clipBus() {
    if (!this.clipBusNode) {
      this.clipBusNode = this.ctx.createGain();
      this.clipBusNode.connect(this.inserts[0].input);
    }
    return this.clipBusNode;
  }

  /**
   * Play (part of) an audio clip from `time`: `intoTicks` into the clip, stopping at `maxTicks` (loop end).
   * Applies the clip's gain, shaped fades (plus a few ms anti-click ramp at every edge) and playback rate (repitch).
   */
  /** Play a stretch of an audio clip (core `audioWindows`) from song tick `from`, stopping at song tick `end`. */
  playWindow(w, time, from, end) {
    const span = windowSpan(w, from, end);
    // a window starting where playback (or a loop pass) starts has no predecessor playing: it needs its ramp in
    const cold = w.start <= (this.segmentStart ?? -Infinity);
    // a loop end or stop at (or before) the window's end cuts it there: no join out
    const cut = end <= w.start + (w.until - w.into);
    if (span) this.playAudioClip(w.clip, time, span.into, span.until, w.section && { section: w.section, at: span.sectionAt }, cold, cut);
  }

  /**
   * Play an audio clip's ticks [intoTicks, maxTicks) from `time` through its track's strip, or, `via` a master track
   * section ({ section, at: the section-local tick at intoTicks }), through the master track with the section's own
   * gain and fades on top.
   */
  playAudioClip(clip, time, intoTicks = 0, maxTicks = Infinity, via = null, cold = false, cut = false) {
    const buf = this.samples.get(clip.refId);
    if (!buf) return;
    const ticksPerSec = (this.bpm / 60) * PPQ;
    const speed = clip.rate > 0 ? clip.rate : 1;
    const offset = ((clip.offset + intoTicks) / ticksPerSec) * speed; // position in the sample (s)
    const endTick = Math.min(clip.length, maxTicks);
    const dur = (endTick - intoTicks) / ticksPerSec; // timeline seconds
    if (offset >= buf.duration || dur <= 0) return;
    const playable = Math.min(dur, (buf.duration - offset) / speed);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = speed;
    // a clip routed to a mixer insert (an imported ADM object) plays through it; otherwise through its track strip
    const track = this.project?.playlist.tracks[via ? via.section.track : clip.track];
    const out = !via && clip.insert > 0 && this.inserts.length ? this.inserts[Math.min(clip.insert, this.inserts.length - 1)].input
      : track ? this.trackStrip(track.id).gain : this.clipBus();
    const v = new Voice(this.ctx, out, time);
    v.add(src);
    const g = this.ctx.createGain();
    src.connect(g).connect(v.out);
    // gain envelope (timeline seconds): fades clamped to the clip, plus 3 ms anti-click ramps at whatever edges
    // actually play (clip start/end, the loop end, the end of the sample, a start in the middle of the clip)
    const level = clip.gain ?? 1;
    const tps = ticksPerSec;
    const at = (tick) => time + (tick - intoTicks) / tps;
    const { fadeIn, fadeOut } = clipFadeLengths(clip);
    const sec = via?.section;
    const secAt = (tick) => time + (tick - via.at) / tps; // when the section reaches its own tick
    const secGain = sec ? (t) => (sec.gain ?? 1) * clipFadeGain(sec, via.at + (t - time) * tps) : () => 1;
    const valueAt = (t) => level * clipFadeGain(clip, intoTicks + (t - time) * tps) * secGain(t);
    const end = time + playable;
    const edge = Math.min(0.003, playable / 3);
    // a split's join continues the source exactly: no ramp there (only where this window really plays through to it)
    const joins = !via && this.project ? clipJoins(this.project) : null;
    const joinedIn = !!joins && !cold && intoTicks === 0 && joins.prev.has(clip.id);
    const joinedOut = !!joins && !cut && endTick >= clip.length && playable >= dur && joins.next.has(clip.id);
    const gain = g.gain;
    gain.setValueAtTime(joinedIn ? valueAt(time) : 0, time);
    // linear ramps through these points: exact for linear fades (piecewise linear), and a curved fade gets its samples
    const curve = (shape, from, len, map = at) => (shape && shape !== 'linear' && len > 0 ? FADE_FRACTIONS.map((f) => map(from + f * len)) : []);
    const secFades = sec ? clipFadeLengths(sec) : { fadeIn: 0, fadeOut: 0 };
    const secPoints = [
      ...(secFades.fadeIn ? [secAt(secFades.fadeIn), ...curve(sec.fadeInShape, 0, secFades.fadeIn, secAt)] : []),
      ...(secFades.fadeOut ? [secAt(sec.length - secFades.fadeOut), ...curve(sec.fadeOutShape, sec.length - secFades.fadeOut, secFades.fadeOut, secAt)] : [])
    ];
    const inEdge = joinedIn ? 0 : edge;
    const outEdge = joinedOut ? 0 : edge;
    const points = [time + inEdge, at(fadeIn), at(clip.length - fadeOut), end - outEdge,
      ...curve(clip.fadeInShape, 0, fadeIn), ...curve(clip.fadeOutShape, clip.length - fadeOut, fadeOut), ...secPoints]
      .filter((t) => t >= time + inEdge && t <= end - outEdge)
      .sort((a, b) => a - b);
    for (const t of points) gain.linearRampToValueAtTime(valueAt(t), t);
    gain.linearRampToValueAtTime(joinedOut ? valueAt(end) : 0, end);
    // start on a whole frame and read from the same position in the sample: a clip split off the timeline at a fine
    // tick between frames then plays the very samples the unsplit clip did, not values interpolated a fraction off
    const sr = this.ctx.sampleRate;
    const frame = Math.ceil(time * sr - 1e-6) / sr;
    src.start(frame, offset + Math.max(0, frame - time) * speed, playable * speed);
    v.end = time + playable;
    v.channelId = '__audio';
    this.voices.add(v);
    v.onDone = () => this.voices.delete(v);
  }

  /**
   * Disconnect voices that finished before `time`. Offline renders call this between chunks: there,
   * `onended` events arrive late, and finished-but-connected voices keep costing render time.
   */
  reapVoices(time) {
    for (const v of this.voices) if (!v.done && v.end < time - 0.05) v.cleanup();
  }

  killAll(time = this.ctx.currentTime) {
    for (const v of this.voices) v.kill(time);
    this.monoLast.clear();
  }

  click(time, accent) {
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.frequency.value = accent ? 1760 : 1100;
    g.gain.setValueAtTime(0.0001, time);
    g.gain.exponentialRampToValueAtTime(1, time + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0001, time + 0.05);
    o.connect(g).connect(this.clickOut);
    o.start(time);
    o.stop(time + 0.06);
    return o; // the recorder's count-in stops its clicks when the take is cancelled
  }

  // ------------------------------------------------------------------ automation

  /** Resolve an automation target to { params: AudioParam[], map(v) } or a special handler. */
  resolveTarget(target) {
    if (target.type === 'channel') {
      const s = this.strips.get(target.id);
      const c = getChannel(this.project, target.id);
      if (!s || !c) return null;
      const nyq = this.ctx.sampleRate / 2 - 100;
      // rest(): the value without automation (the channel's own setting)
      switch (target.param) {
        case 'volume': return { key: `channel:${target.id}:volume`, params: [s.vol.gain], map: (v) => (s.audible ? v * 1.25 : 0), rest: () => (s.audible ? c.volume : 0) };
        case 'pan': return { key: `channel:${target.id}:pan`, params: [s.pan.pan], map: (v) => v * 2 - 1, rest: () => c.pan };
        case 'filterCutoff': return { key: `channel:${target.id}:filterCutoff`, params: [s.filter.frequency], map: (v) => Math.min(nyq, 20 * Math.pow(1000, v)), rest: () => Math.min(nyq, c.filterCutoff) };
        case 'filterRes': return { key: `channel:${target.id}:filterRes`, params: [s.filter.Q], map: (v) => 0.1 * Math.pow(200, v), rest: () => c.filterRes };
        case 'pitch': return null; // applied per note in Transport.scheduleRange
        default: return null;
      }
    }
    if (target.type === 'mixer' || target.type === 'master') {
      const idx = target.type === 'master' ? 0 : target.index;
      const ins = this.inserts[idx];
      if (!ins) return null;
      const key = target.type === 'master' ? `master:${target.param}` : `mixer:${idx}:${target.param}`;
      const m = this.project.mixer[idx];
      if (target.param === 'volume') return { key, params: [ins.fader.gain], map: (v) => v * 1.25, rest: () => m.volume };
      if (target.param === 'pan') {
        // a 3D object ignores its pan knob (its x pans it in stereo; 3D rendering pans it in space)
        if (isSpatialObject(this.project, idx)) return null;
        return { key, params: [ins.panner.pan], map: (v) => v * 2 - 1, rest: () => m.pan };
      }
      const sp = SPATIAL_PARAMS[target.param];
      if (sp && idx > 0) {
        if (!isSpatialObject(this.project, idx)) return null;
        const map = (v) => spatialFromNorm(target.param, v);
        const rest = () => m.spatial[sp.axis];
        if (this.rig.routesObjects) return { key, params: this.rig.axisParams(idx, sp.axis), map, rest };
        // stereo monitoring: only left/right is audible, as the pan position
        return sp.axis === 'x' ? { key, params: [ins.panner.pan], map, rest } : null;
      }
      return null;
    }
    if (target.type === 'track') {
      if (!TRACK_ENVELOPE_PARAMS.includes(target.param) || !this.project?.playlist.tracks.some((t) => t.id === target.id)) return null;
      const s = this.trackStrip(target.id);
      if (target.param === 'pan') return s.pan ? { key: `track:${target.id}:pan`, params: [s.pan.l.gain, s.pan.r.gain], maps: [panGainL, panGainR], rest: () => 1 } : null;
      return { key: `track:${target.id}:volume`, params: [s.gain.gain], map: envelopeGain, rest: () => 1 };
    }
    if (target.type === 'effect') {
      const ins = this.inserts[target.index];
      const fx = ins?.fx.find((f) => f.id === target.effectId);
      if (!fx) return null;
      const ap = fx.node.automation?.[target.param];
      const def = (fx.type === 'plugin' ? pluginParamDefs(fx.plugin) : EFFECTS[fx.type].params).find((x) => x.key === target.param);
      if (!ap || !def) return null;
      const tf = fx.node.transform?.[target.param];
      const own = () => this.project.mixer[target.index]?.effects.find((e) => e.id === target.effectId)?.params[target.param] ?? def.default;
      return {
        key: `effect:${target.effectId}:${target.param}`, params: Array.isArray(ap) ? ap : [ap],
        map: (v) => { const raw = denormalize(v, def); return tf ? tf(raw) : raw; },
        rest: () => (tf ? tf(own()) : own())
      };
    }
    return null;
  }

  applyAutomation(target, value, time, first) {
    const r = this.resolveTarget(target);
    if (!r) return;
    this.automated.add(r.key);
    if (target.type === 'track') this.trackStrips.get(target.id).driven.add(target.param);
    const maps = r.maps ?? r.params.map(() => r.map); // maps: one per param (a track's pan drives its L and R gains)
    r.params.forEach((prm, i) => {
      const x = maps[i](value);
      if (first) {
        prm.cancelScheduledValues(time);
        prm.setValueAtTime(x, time);
      } else {
        prm.linearRampToValueAtTime(x, time);
      }
    });
  }

  /** Put an automated parameter back to its own (non-automated) value at `time`. */
  restoreStatic(target, time) {
    const r = this.resolveTarget(target);
    if (!r?.rest) return;
    const val = r.rest();
    for (const prm of r.params) {
      prm.cancelScheduledValues(time);
      prm.setValueAtTime(val, time);
    }
    this.automated.delete(r.key);
  }

  endAutomation() {
    if (!this.automated.size) return;
    this.automated.clear();
    // re-apply static values
    for (const s of this.strips.values()) s.channel = null;
    this.soloSig = null;
    for (const ins of this.inserts) {
      ins.anySolo = null;
      for (const f of ins.fx) f.params = null;
    }
    const p = this.project;
    this.project = null;
    this.setProject(p);
  }

  // ------------------------------------------------------------------ meters

  /** Peak level per mixer insert (0..~1.5). */
  getLevels() {
    const buf = this.meterBuf;
    return this.inserts.map((ins) => {
      ins.meter.getFloatTimeDomainData(buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) {
        const a = Math.abs(buf[i]);
        if (a > peak) peak = a;
      }
      return peak;
    });
  }

  forEachPump(fn) {
    for (const ins of this.inserts) for (const f of ins.fx) if (f.type === 'pump' && f.enabled) fn(f.node);
  }
}

// ====================================================================== Transport

export { Transport };

// Move a methods class's members onto AudioEngine (the class bodies live in their own files).
for (const Methods of [SampleMethods, MixerMethods]) {
  for (const name of Object.getOwnPropertyNames(Methods.prototype)) {
    if (name !== 'constructor') Object.defineProperty(AudioEngine.prototype, name, Object.getOwnPropertyDescriptor(Methods.prototype, name));
  }
}

export { sampleFileUrl, sampleRev, noteSampleRevs };
