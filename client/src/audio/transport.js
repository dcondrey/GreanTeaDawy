// The lookahead scheduler that plays patterns / the playlist on an AudioEngine (realtime or offline).
import {
  PPQ, ticksPerBar, patternLength, songLength, patternNotesInRange, songNotesInRange,
  audioWindowsInRange, audioWindowsCovering, songAutomationInRange, automationValueAt, swingTicks,
  envelopeValueAt, envelopeTicks, TRACK_ENVELOPE_PARAMS
} from '@greanteadawy/core';

const LOOKAHEAD = 0.12; // seconds
const INTERVAL = 25; // ms
const AUTOMATION_STEP = 12; // ticks between automation points (1/32 note)

export class Transport {
  constructor(engine) {
    this.engine = engine;
    this.playing = false;
    this.mode = 'pattern';
    this.patternId = null;
    this.loopRegion = null; // { start, end } ticks (song mode)
    this.anchor = null;
    this.segments = [];
    this.cursorTick = 0;
    this.cursorTime = 0;
    this.timer = null;
    this.onLoop = null;
    this.autoFirst = true;
    this.endTime = null; // offline renders: stop (don't wrap) when reaching this time
    this.stopTick = null; // offline range renders: audio clips are cut at this song tick
    this.finished = false;
  }

  get ctx() { return this.engine.ctx; }
  get project() { return this.engine.project; }
  rate() { return (this.engine.bpm / 60) * PPQ; }

  loopRange() {
    const p = this.project;
    if (this.mode === 'pattern') {
      const pat = p.patterns.find((x) => x.id === this.patternId) || p.patterns[0];
      return { start: 0, end: patternLength(p, pat) };
    }
    if (this.loopRegion && this.loopRegion.end > this.loopRegion.start) return this.loopRegion;
    return { start: 0, end: Math.max(songLength(p), ticksPerBar(p)) };
  }

  timeAt(tick) {
    return this.anchor.time + (tick - this.anchor.tick) / this.anchor.rate;
  }

  syncPoint() {
    const time = this.ctx.currentTime + 0.01;
    return { time, tick: this.positionAt(time), bpm: this.engine.bpm };
  }

  /** at: context time to start at (later than now: the recorder's count-in), default as soon as possible. */
  play({ mode = 'pattern', patternId = null, position = 0, at = 0 } = {}) {
    if (this.playing) this.stop();
    this.mode = mode;
    this.patternId = patternId;
    const t0 = Math.max(this.ctx.currentTime + 0.06, at);
    const { start, end } = this.loopRange();
    const pos = position >= end || position < start ? start : position;
    this.anchor = { time: t0, tick: pos, rate: this.rate() };
    this.segments = [this.anchor];
    this.cursorTick = pos;
    this.cursorTime = t0;
    this.playing = true;
    this.autoFirst = true;
    this.endTime = null;
    this.stopTick = null;
    this.finished = false;
    if (mode === 'song') {
      const loopEnd = this.loopRange().end;
      this.engine.segmentStart = pos;
      for (const w of audioWindowsCovering(this.project, pos)) this.engine.playWindow(w, t0, pos, loopEnd);
    }
    this.engine.forEachPump((n) => n.sync({ time: t0, tick: pos, bpm: this.engine.bpm }));
    this.schedule();
    if (this.engine.realtime) {
      // background tabs throttle timers to ~1s, so look further ahead while hidden
      this.timer = setInterval(() => this.schedule(this.ctx.currentTime + (globalThis.document?.hidden ? 1.5 : LOOKAHEAD)), INTERVAL);
    }
  }

  stop() {
    if (!this.playing) return;
    this.playing = false;
    clearInterval(this.timer);
    this.timer = null;
    this.engine.killAll();
    this.engine.forEachPump((n) => n.stopSync());
    this.engine.endAutomation();
  }

  onTempoChange() {
    if (!this.playing) return;
    // re-anchor at the scheduling cursor so already-queued events stay valid
    this.anchor = { time: this.cursorTime, tick: this.cursorTick, rate: this.rate() };
    this.segments.push(this.anchor);
    const sp = { time: this.cursorTime, tick: this.cursorTick, bpm: this.engine.bpm };
    this.engine.forEachPump((n) => n.sync(sp));
  }

  /** Current song/pattern position in ticks for the UI. */
  positionAt(time = this.ctx.currentTime) {
    if (!this.playing || !this.segments.length) return null;
    let seg = this.segments[0];
    for (let i = this.segments.length - 1; i >= 0; i--) {
      if (this.segments[i].time <= time) { seg = this.segments[i]; break; }
    }
    // drop segments that are long past
    while (this.segments.length > 2 && this.segments[1].time < time - 1) this.segments.shift();
    return Math.max(seg.tick, seg.tick + (time - seg.time) * seg.rate);
  }

  schedule(horizon = this.ctx.currentTime + LOOKAHEAD) {
    if (!this.playing || !this.project || this.finished) return;
    for (let guard = 0; guard < 256; guard++) {
      const { start, end } = this.loopRange();
      if (this.cursorTick >= end || this.cursorTick < start) {
        // pattern got shorter (or loop moved) under the cursor: wrap now
        this.wrap(start, this.cursorTime);
        continue;
      }
      const horizonTick = this.anchor.tick + (horizon - this.anchor.time) * this.anchor.rate;
      const toTick = Math.min(horizonTick, end);
      if (toTick > this.cursorTick) this.scheduleRange(this.cursorTick, toTick);
      if (horizonTick >= end) {
        const wrapTime = this.timeAt(end);
        if (this.endTime !== null && wrapTime >= this.endTime - 1e-4) {
          // offline render reached its end: don't loop back (would retrigger audio clips in the tail)
          this.cursorTick = end;
          this.cursorTime = wrapTime;
          this.finished = true;
          return;
        }
        this.wrap(start, wrapTime);
      } else {
        // never move the cursor backwards (e.g. when the lookahead shrinks after a hidden tab becomes visible)
        if (toTick > this.cursorTick) {
          this.cursorTick = toTick;
          this.cursorTime = horizon;
        }
        return;
      }
    }
  }

  wrap(startTick, time) {
    // audio clips that run past the loop end must stop at the wrap point
    for (const v of this.engine.voices) if (v.channelId === '__audio') v.kill(time);
    this.anchor = { time, tick: startTick, rate: this.rate() };
    this.segments.push(this.anchor);
    this.cursorTick = startTick;
    this.cursorTime = time;
    this.autoFirst = true;
    this.engine.forEachPump((n) => n.sync({ time, tick: startTick, bpm: this.engine.bpm }));
    if (this.mode === 'song') {
      const loopEnd = this.loopRange().end;
      this.engine.segmentStart = startTick;
      for (const w of audioWindowsCovering(this.project, startTick)) this.engine.playWindow(w, time, startTick, loopEnd);
    }
    this.onLoop?.(time);
  }

  scheduleRange(from, to) {
    const p = this.project;
    const eng = this.engine;
    const now = this.ctx.currentTime;
    const swing = p.swing;
    let notes;
    if (this.mode === 'pattern') {
      const pat = p.patterns.find((x) => x.id === this.patternId) || p.patterns[0];
      notes = pat ? patternNotesInRange(pat, from, to) : [];
    } else {
      notes = songNotesInRange(p, from, to);
    }
    notes.sort((a, b) => a.start - b.start);
    // automation first so notes see the right volume/filter
    const pitchAutos = [];
    if (this.mode === 'song' && this.autoFirst) this.chaseAutomation(from, now);
    if (this.mode === 'song') {
      for (const { clip, automation } of songAutomationInRange(p, from, to)) {
        if (automation.target.type === 'channel' && automation.target.param === 'pitch') {
          pitchAutos.push({ clip, automation });
          continue;
        }
        const a0 = Math.max(from, clip.start);
        const a1 = Math.min(to, clip.start + clip.length);
        // a clip that begins inside this range starts fresh (jump to its first value, don't ramp into it)
        let first = this.autoFirst || from <= clip.start;
        // sample the curve on a fixed 1/32 grid inside the clip (end exclusive: the value at the end
        // of a looping clip would wrap back to its first point)
        let t = clip.start + Math.ceil((a0 - clip.start) / AUTOMATION_STEP) * AUTOMATION_STEP;
        if (first || t > a0) {
          eng.applyAutomation(automation.target, automationValueAt(automation, a0 - clip.start + clip.offset), Math.max(now, this.timeAt(a0)), first);
          first = false;
        }
        for (; t < a1; t += AUTOMATION_STEP) {
          eng.applyAutomation(automation.target, automationValueAt(automation, t - clip.start + clip.offset), Math.max(now, this.timeAt(t)), first);
          first = false;
        }
      }
      // track envelopes run for the whole song: set at the start of every range (a fresh value on play and loop,
      // a ramp otherwise), on a 1/32 grid and at every point
      for (const tr of p.playlist.tracks) {
        if (!tr.envelopes) continue;
        for (const param of TRACK_ENVELOPE_PARAMS) {
          const pts = tr.envelopes[param];
          if (!pts?.length) continue;
          const target = { type: 'track', id: tr.id, param };
          const ticks = envelopeTicks(pts, from, to, AUTOMATION_STEP);
          if (ticks[0] !== from) ticks.unshift(from);
          let first = this.autoFirst;
          for (const t of ticks) {
            eng.applyAutomation(target, envelopeValueAt(pts, t), Math.max(now, this.timeAt(t)), first);
            first = false;
          }
        }
      }
      this.autoFirst = false;
      const loopEnd = Math.min(this.loopRange().end, this.stopTick ?? Infinity);
      for (const w of audioWindowsInRange(p, from, to)) {
        // scheduled late (a throttled timer): join in from the middle rather than play from the start, late
        const due = this.timeAt(w.start);
        eng.playWindow(w, Math.max(now, due), w.start + Math.max(0, now - due) * this.anchor.rate, loopEnd);
      }
    }
    const chans = new Map(p.channels.map((c) => [c.id, c]));
    for (const n of notes) {
      const ch = chans.get(n.channelId);
      // groove: the channel's share of the project swing, then its nudge (ms early/late)
      const swung = this.timeAt(n.start + swingTicks(n.local ?? n.start, swing * (ch?.swingMix ?? 1)));
      const time = swung + (ch?.nudge || 0) / 1000;
      if (time < now - 0.005 - Math.max(0, -(ch?.nudge || 0)) / 1000) continue;
      let pitch = 0;
      for (const { clip, automation } of pitchAutos) {
        if (automation.target.id === n.channelId && n.start >= clip.start && n.start < clip.start + clip.length) {
          pitch = Math.round(automationValueAt(automation, n.start - clip.start + clip.offset) * 48 - 24);
        }
      }
      eng.triggerNote(n.channelId, n.key, n.velocity, Math.max(time, now), n.length / this.anchor.rate, { pan: n.pan, pitch });
    }
    if (eng.metronome && this.engine.realtime) {
      const firstBeat = Math.ceil(from / PPQ) * PPQ;
      const bar = ticksPerBar(p);
      for (let b = firstBeat; b < to; b += PPQ) {
        const time = this.timeAt(b);
        if (time >= now) eng.click(time, b % bar === 0);
      }
    }
  }

  /**
   * On play/loop: every automated parameter not covered by a clip at `from` takes the value the most recent clip
   * left it at — or its own setting when no clip came before — so what you hear doesn't depend on where you started.
   */
  chaseAutomation(from, now) {
    const p = this.project;
    const byTarget = new Map();
    for (const clip of p.playlist.clips) {
      if (clip.kind !== 'automation' || clip.mute || p.playlist.tracks[clip.track]?.mute) continue;
      const a = p.automations.find((x) => x.id === clip.refId);
      if (!a || (a.target.type === 'channel' && a.target.param === 'pitch')) continue;
      const key = JSON.stringify(a.target);
      if (!byTarget.has(key)) byTarget.set(key, []);
      byTarget.get(key).push({ clip, a });
    }
    const time = Math.max(now, this.timeAt(from));
    for (const list of byTarget.values()) {
      if (list.some(({ clip }) => clip.start <= from && clip.start + clip.length > from)) continue; // scheduled below
      let last = null;
      for (const x of list) if (x.clip.start + x.clip.length <= from && (!last || x.clip.start + x.clip.length > last.clip.start + last.clip.length)) last = x;
      if (last) this.engine.applyAutomation(last.a.target, automationValueAt(last.a, last.clip.length - 1 + last.clip.offset), time, true);
      else this.engine.restoreStatic(list[0].a.target, time);
    }
  }

  /**
   * Offline: prepare to render playback from tick `fromTick` (default 0) up to `totalTicks` (with looping). Starting
   * mid-song takes the same path as a seek: clips sounding at `fromTick` join from their middle. Returns the end time.
   */
  startOffline(mode, patternId, totalTicks, startTime = 0.02, fromTick = 0) {
    this.mode = mode;
    this.patternId = patternId;
    this.playing = true;
    this.finished = false;
    this.anchor = { time: startTime, tick: fromTick, rate: this.rate() };
    this.segments = [this.anchor];
    this.cursorTick = fromTick;
    this.cursorTime = startTime;
    this.autoFirst = true;
    this.engine.forEachPump((n) => n.sync({ time: startTime, tick: fromTick, bpm: this.engine.bpm }));
    this.endTime = startTime + (totalTicks - fromTick) / this.anchor.rate;
    this.stopTick = totalTicks < this.loopRange().end ? totalTicks : null;
    this.engine.segmentStart = fromTick;
    if (mode === 'song' && fromTick > 0) {
      const stop = Math.min(this.loopRange().end, this.stopTick ?? Infinity);
      for (const w of audioWindowsCovering(this.project, fromTick)) this.engine.playWindow(w, startTime, fromTick, stop);
    }
    return this.endTime;
  }

  /** Offline: schedule everything up front (fallback when OfflineAudioContext.suspend is unavailable). */
  scheduleAll(mode, patternId, totalTicks, startTime = 0.02, fromTick = 0) {
    const endTime = this.startOffline(mode, patternId, totalTicks, startTime, fromTick);
    for (let h = startTime; h < endTime + 1; h += 1) this.schedule(Math.min(h + 1, endTime));
    this.playing = false;
    return endTime;
  }
}
