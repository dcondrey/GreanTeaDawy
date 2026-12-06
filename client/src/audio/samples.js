// Sample revisions and loading for AudioEngine (mixed into its prototype by engine.js).
// Each sample's revision (it goes up when the wave editor replaces the audio). Sample files are cached as immutable,
// so the revision is part of the URL; shared by the realtime engine and offline renders.
const SAMPLE_REVS = new Map();

/** The URL of a sample's audio at its current revision. */
export function sampleFileUrl(id) {
  return `/api/samples/${encodeURIComponent(id)}/file?v=${sampleRev(id)}`;
}

/** The revision of a sample's audio this tab knows about (1 = as uploaded). */
export function sampleRev(id) {
  return SAMPLE_REVS.get(id) || 1;
}

/**
 * Note the revisions of the sample library (called on every library refresh, whether or not the audio engine exists
 * yet — browser jobs fetch sample files in tabs nobody has clicked in). Returns the ids whose audio changed.
 */
export function noteSampleRevs(list) {
  const changed = [];
  for (const s of list || []) {
    const rev = s.rev || 1;
    const known = SAMPLE_REVS.get(s.id);
    SAMPLE_REVS.set(s.id, rev);
    if (known !== undefined && known !== rev) changed.push(s.id);
  }
  return changed;
}

export class SampleMethods {
  loadNeededSamples(project) {
    const ids = new Set();
    for (const c of project.channels) if (c.instrument.kind === 'sampler' && c.instrument.params.sampleId) ids.add(c.instrument.params.sampleId);
    for (const clip of project.playlist.clips) if (clip.kind === 'audio') ids.add(clip.refId);
    return Promise.all([...ids].map((id) => this.loadSample(id).catch(() => null)));
  }

  loadSample(id) {
    if (this.samples.has(id)) return Promise.resolve(this.samples.get(id));
    if (this.sampleLoads.has(id)) return this.sampleLoads.get(id);
    if (this.sampleFailed.has(id)) return Promise.reject(new Error(`sample ${id} unavailable`));
    const rev = sampleRev(id);
    this.sampleRevs.set(id, rev);
    const p = fetch(this.sampleUrl(id))
      .then((r) => { if (!r.ok) throw new Error(`sample ${id}: ${r.status}`); return r.arrayBuffer(); })
      .then((ab) => this.ctx.decodeAudioData(ab))
      .then((buf) => {
        // replaced while loading: this is the old audio, load again
        if (sampleRev(id) !== rev) {
          if (this.sampleLoads.get(id) === p) this.sampleLoads.delete(id);
          return this.loadSample(id);
        }
        this.samples.set(id, buf);
        this.sampleRevs.set(id, rev);
        if (this.sampleLoads.get(id) === p) this.sampleLoads.delete(id);
        this.onSampleLoaded?.(id);
        return buf;
      })
      .catch((e) => { if (this.sampleLoads.get(id) === p) this.sampleLoads.delete(id); this.sampleFailed.add(id); throw e; });
    this.sampleLoads.set(id, p);
    return p;
  }

  /** Forget failed sample loads (call when the sample library changes). */
  retryFailedSamples() {
    this.sampleFailed.clear();
    if (this.project) this.loadNeededSamples(this.project);
  }

  /**
   * The sample library changed: note each sample's revision, drop decoded audio whose sample was replaced (the
   * wave editor's "Replace original"), and load what the project needs again.
   */
  syncSampleLibrary(list) {
    noteSampleRevs(list);
    // decoded audio of an older revision than the library's
    for (const id of [...this.samples.keys(), ...this.sampleLoads.keys()]) {
      if (this.sampleRevs.has(id) && this.sampleRevs.get(id) !== sampleRev(id)) {
        this.samples.delete(id);
        this.sampleLoads.delete(id);
        this.sampleRevs.delete(id);
      }
    }
    this.retryFailedSamples();
  }
}
