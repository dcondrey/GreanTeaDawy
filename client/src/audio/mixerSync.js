// Mixer graph sync for AudioEngine (inserts, effects, channel strips; mixed into its prototype by engine.js).
import { isSpatialObject } from '@greanteadawy/core';
import { pluginEntry } from './plugins.js';
import { createEffectNode } from './effects.js';
import { setParam } from './dsp.js';

export class MixerMethods {
  syncMixer(prev) {
    const mixer = this.project.mixer;
    // realtime monitoring follows the project: binaural (headphones) when the spatial mix is on and set to it
    if (!this.fixedSpatial) {
      const sp = this.project.spatial;
      if (this.rig.setMode(sp?.enabled && sp.monitor === 'binaural' ? 'binaural' : 'stereo')) {
        for (const ins of this.inserts) ins.routeKey = null;
        prev = null;
      }
    }
    while (this.inserts.length < mixer.length) this.inserts.push(this.createInsert(this.inserts.length));
    while (this.inserts.length > mixer.length) this.disposeInsert(this.inserts.pop());
    // audibility of an insert depends on every insert's solo flag and the routing graph
    const soloSig = mixer.map((m) => `${m.solo ? 1 : 0}${m.output}`).join(',');
    const soloChanged = soloSig !== this.soloSig;
    this.soloSig = soloSig;
    const anySolo = mixer.some((m, i) => i > 0 && m.solo);
    const spatialSig = `${this.project.spatial?.enabled ? 1 : 0}${this.rig.mode}`;
    const spatialChanged = spatialSig !== this.spatialSig;
    this.spatialSig = spatialSig;
    mixer.forEach((m, i) => {
      const ins = this.inserts[i];
      const pm = prev?.mixer[i];
      if (pm !== m || soloChanged || spatialChanged || ins.anySolo !== anySolo) {
        ins.anySolo = anySolo;
        const audible = !m.mute && (i === 0 || !anySolo || m.solo || this.feedsSolo(i));
        if (!this.automated.has(`mixer:${i}:volume`) && !(i === 0 && this.automated.has('master:volume'))) setParam(ins.fader.gain, m.volume, this.ctx);
        // a 3D object's stereo pan is its x (stereo monitoring); routed objects are panned in 3D instead
        const object = isSpatialObject(this.project, i);
        const pan = object ? (this.rig.routesObjects ? 0 : m.spatial.x) : m.pan;
        const panAutomated = this.automated.has(`mixer:${i}:pan`) || (object && this.automated.has(`mixer:${i}:spatialX`));
        if (!panAutomated && !(i === 0 && this.automated.has('master:pan'))) setParam(ins.panner.pan, pan, this.ctx);
        if (object && this.rig.routesObjects && !['X', 'Y', 'Z'].some((a) => this.automated.has(`mixer:${i}:spatial${a}`))) this.rig.place(i, m.spatial);
        setParam(ins.mute.gain, audible ? 1 : 0, this.ctx, 0.005);
        this.syncEffects(ins, m.effects);
      }
    });
    // routing (after all inserts exist)
    mixer.forEach((m, i) => {
      const ins = this.inserts[i];
      const object = i > 0 && this.routedObject(i);
      const key = i === 0 ? 'master' : `${m.output}|${(m.sends || []).map((s) => s.to).join(',')}|${object ? `3d:${this.rig.mode}` : ''}`;
      if (ins.routeKey === key) {
        // same connections: only glide the send levels (rebuilding would click while a knob moves)
        for (const s of m.sends || []) {
          const node = ins.sendNodes.find((x) => x.to === s.to);
          if (node) setParam(node.gain.gain, s.amount, this.ctx);
        }
        return;
      }
      ins.routeKey = key;
      try { ins.post.disconnect(); } catch { /* ignore */ }
      ins.post.connect(ins.meter);
      for (const s of ins.sendNodes) { try { s.gain.disconnect(); } catch { /* ignore */ } }
      ins.sendNodes = [];
      if (i === 0) {
        ins.post.connect(this.out);
        return;
      }
      if (object) {
        ins.post.connect(this.rig.attach(i, m.spatial).input);
      } else {
        this.rig.detach(i);
        const target = this.inserts[m.output] || this.inserts[0];
        ins.post.connect(target.input);
      }
      for (const s of m.sends || []) {
        const t = this.inserts[s.to];
        if (!t || s.to === i) continue;
        const g = this.ctx.createGain();
        g.gain.value = s.amount;
        ins.post.connect(g).connect(t.input);
        ins.sendNodes.push({ to: s.to, gain: g });
      }
    });
  }

  feedsSolo(i) {
    // an insert that routes into a soloed insert stays audible
    const mixer = this.project.mixer;
    const seen = new Set();
    let cur = i;
    while (cur > 0 && !seen.has(cur)) {
      seen.add(cur);
      if (mixer[cur].solo) return true;
      cur = mixer[cur].output || 0;
    }
    return false;
  }

  createInsert(index) {
    const ctx = this.ctx;
    const ins = {
      index,
      input: ctx.createGain(),
      fader: ctx.createGain(),
      panner: ctx.createStereoPanner(),
      mute: ctx.createGain(),
      post: ctx.createGain(),
      meter: ctx.createAnalyser(),
      fx: [],
      fxKey: '',
      sendNodes: [],
      routeKey: null,
      anySolo: null
    };
    ins.meter.fftSize = 256;
    ins.fader.connect(ins.panner).connect(ins.mute).connect(ins.post);
    ins.input.connect(ins.fader);
    return ins;
  }

  disposeInsert(ins) {
    this.rig.detach(ins.index);
    for (const fx of ins.fx) fx.node.dispose?.();
    for (const n of [ins.input, ins.post]) { try { n.disconnect(); } catch { /* ignore */ } }
  }

  syncEffects(ins, effects) {
    // plugin slots are rebuilt when their plugin is installed, updated, enabled or disabled (rev = package hash or none)
    const rev = (e) => (e.type === 'plugin' ? pluginEntry(e.plugin)?.sha256 || 'none' : '');
    const key = effects.map((e) => `${e.id}:${e.type}:${e.plugin || ''}:${rev(e)}:${e.enabled ? 1 : 0}`).join('|');
    if (key !== ins.fxKey) {
      ins.fxKey = key;
      const old = new Map(ins.fx.map((f) => [f.id, f]));
      const next = [];
      for (const e of effects) {
        let f = old.get(e.id);
        if (f && f.type === e.type && f.plugin === e.plugin && f.rev === rev(e)) old.delete(e.id);
        else f = { id: e.id, type: e.type, plugin: e.plugin, rev: rev(e), node: createEffectNode(this.ctx, e.type, this, e), params: null };
        f.enabled = e.enabled;
        next.push(f);
      }
      for (const f of old.values()) {
        f.node.dispose?.();
        try { f.node.output.disconnect(); } catch { /* ignore */ }
      }
      // rewire chain: input -> enabled fx... -> fader
      try { ins.input.disconnect(); } catch { /* ignore */ }
      for (const f of next) { try { f.node.output.disconnect(); } catch { /* ignore */ } }
      let node = ins.input;
      for (const f of next) {
        if (!f.enabled) continue;
        node.connect(f.node.input);
        node = f.node.output;
      }
      node.connect(ins.fader);
      ins.fx = next;
    }
    effects.forEach((e, i) => {
      const f = ins.fx[i];
      if (f.params !== e.params) {
        f.params = e.params;
        f.node.update(e.params);
        if (e.type === 'pump' && this.transport.playing) f.node.sync(this.transport.syncPoint());
      }
    });
  }

  syncChannels() {
    const ctx = this.ctx;
    const chans = this.project.channels;
    const anySolo = chans.some((c) => c.solo);
    const ids = new Set();
    for (const c of chans) {
      ids.add(c.id);
      let s = this.strips.get(c.id);
      if (!s) {
        s = { input: ctx.createGain(), filter: ctx.createBiquadFilter(), vol: ctx.createGain(), pan: ctx.createStereoPanner(), route: null, channel: null, anySolo: null };
        s.filter.type = 'lowpass';
        s.input.connect(s.filter).connect(s.vol).connect(s.pan);
        this.strips.set(c.id, s);
      }
      if (s.channel === c && s.anySolo === anySolo) continue;
      s.channel = c;
      s.anySolo = anySolo;
      s.audible = !c.mute && (!anySolo || c.solo);
      if (!this.automated.has(`channel:${c.id}:volume`)) setParam(s.vol.gain, s.audible ? c.volume : 0, ctx, 0.008);
      else if (!s.audible) setParam(s.vol.gain, 0, ctx, 0.008);
      if (!this.automated.has(`channel:${c.id}:pan`)) setParam(s.pan.pan, c.pan, ctx);
      if (!this.automated.has(`channel:${c.id}:filterCutoff`)) setParam(s.filter.frequency, Math.min(ctx.sampleRate / 2 - 100, c.filterCutoff), ctx);
      if (!this.automated.has(`channel:${c.id}:filterRes`)) setParam(s.filter.Q, c.filterRes, ctx);
      const route = Math.min(c.mixerTrack, this.inserts.length - 1);
      if (s.route !== route) {
        try { s.pan.disconnect(); } catch { /* ignore */ }
        s.pan.connect(this.inserts[route].input);
        s.route = route;
      }
    }
    for (const [id, s] of this.strips) {
      if (!ids.has(id)) {
        try { s.pan.disconnect(); } catch { /* ignore */ }
        this.strips.delete(id);
      }
    }
  }
}
