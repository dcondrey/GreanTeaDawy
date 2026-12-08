// Speakers: who talks when in a recording, with each speaker's audio saved as its own sample. Works from nothing but the
// audio, from a pasted script/lyrics (with speaker labels and optional times), or from the speaker changes you mark.
import { useState, useEffect, useMemo, useRef } from 'react';
import { PPQ, requiredSpeechModels, parseTimestamp, secondsToTicks } from '@greanteadawy/core';
import { useStore } from '../state/store.js';
import { api } from '../state/api.js';
import { Window } from './ui/Window.jsx';
import { Icon } from './ui/Icon.jsx';
import { Select } from './ui/Controls.jsx';
import { getEngine } from '../audio/index.js';
import { openSampleEditor, placeAudioClip } from '../lib/actions.js';
import { freeTrackFor } from '../lib/recorder.js';
import { fmtTime } from './WaveEditor.jsx';

const COLORS = ['#f59f42', '#5ab0ff', '#9ad94f', '#e86ea0', '#b58cff', '#44d1c2', '#e8d34a', '#ff7a66'];
const EXAMPLE = '[Ana] 0:00 Welcome to the show.\n[Ben] 0:06.5 Thanks for having me.\n\n…or without times (aligned to the audio, English):\n[Ana] Welcome to the show.\n[Ben] Thanks for having me.';
const MODEL_GROUPS = [
  ['Who speaks when', ['segmentation', 'embedding']],
  ['Scripts without times', ['aligner']],
  ['Remove music first', ['vocals']]
];

const wavs = (samples) => samples.filter((s) => /\.wav$/i.test(s.file || ''));

/** Audio clips of the open project that play a sample, for choosing where a result goes. */
function clipsOf(project, sampleId) {
  if (!project || !sampleId) return [];
  return project.playlist.clips.filter((c) => c.kind === 'audio' && c.refId === sampleId);
}
const clipLabel = (project, c) => {
  const bar = c.start / (PPQ * 4) + 1; // 4/4 bars are enough to tell clips apart
  return `${project.playlist.tracks[c.track]?.name || `Track ${c.track + 1}`}, from bar ${bar.toFixed(1)}${c.mute ? ' (muted)' : ''}`;
};

/** Plays seconds [offset, offset + duration) of a sample (the compare buttons of a conversion). */
async function playRange(sampleId, offset, duration) {
  await useStore.getState().unlockAudio();
  const engine = getEngine();
  const buf = await engine?.loadSample(sampleId);
  if (buf) engine.playBuffer(buf, { offset: Math.max(0, offset), duration });
}

/** A job the server runs on: polled until it ends. `get(id)` reads it; `alive()` says whether this window still cares. */
async function follow(job, get, { onUpdate, alive }) {
  let j = job;
  while (j.state === 'running' && alive()) {
    onUpdate(j);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    j = await get(j.id);
  }
  return j;
}

function Timeline({ result }) {
  const { speakers, segments, overlaps, duration } = result;
  const pct = (t) => `${Math.min(100, Math.max(0, (t / duration) * 100)).toFixed(3)}%`;
  return (
    <div className="spk-timeline" role="img" aria-label={`Speaker timeline: ${speakers.map((s) => s.speaker).join(', ')}`}>
      {speakers.map((sp, i) => (
        <div key={sp.speaker} className="spk-lane">
          <span className="spk-name" title={sp.speaker}>{sp.speaker}</span>
          <div className="spk-track">
            {segments.filter((s) => s.speaker === sp.speaker).map((s, k) => (
              <i key={k} style={{ left: pct(s.start), width: pct(s.end - s.start), background: COLORS[i % COLORS.length] }} title={`${sp.speaker} ${fmtTime(s.start)} – ${fmtTime(s.end)}`} />
            ))}
          </div>
        </div>
      ))}
      {overlaps.length > 0 && (
        <div className="spk-lane">
          <span className="spk-name muted">Overlap</span>
          <div className="spk-track">
            {overlaps.map((o, k) => <i key={k} className="ov" style={{ left: pct(o.start), width: pct(o.end - o.start) }} title={`${o.speakers.join(' + ')} ${fmtTime(o.start)}`} />)}
          </div>
        </div>
      )}
      <div className="spk-axis"><span>0:00</span><span>{fmtTime(duration)}</span></div>
    </div>
  );
}

/** Seconds from "72.5", "1:12.5" or "12.5s"; undefined when blank; NaN when it isn't a time. */
function seconds(text) {
  const t = text.trim();
  if (!t) return undefined;
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  return parseTimestamp(t) ?? NaN;
}

const QUALITY = [{ value: '10', label: 'Draft (fast)' }, { value: '30', label: 'Standard' }, { value: '50', label: 'Best (slow)' }];

/** Vocals and accompaniment of the recording as two aligned stems (Spleeter, on the server): the one real separation here. */
function SeparateVocals({ sample, ready }) {
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [placed, setPlaced] = useState(new Set()); // job ids already placed: a second click does nothing
  const [clipId, setClipId] = useState('');
  const project = useStore((s) => s.project);
  const clips = useMemo(() => clipsOf(project, sample?.id), [project, sample?.id]);
  useEffect(() => { if (!clips.some((c) => c.id === clipId)) setClipId(clips[0]?.id || ''); }, [clips, clipId]);
  const watching = useRef(true);
  useEffect(() => {
    watching.current = true;
    return () => { watching.current = false; };
  }, []);
  useEffect(() => { setResult(null); setError(''); }, [sample?.id]);

  const run = async () => {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const j = await follow(await api.separateVocals(sample.id, {}), api.separationJob, { onUpdate: setJob, alive: () => watching.current });
      if (!watching.current) return;
      if (j.state !== 'done') throw new Error(j.error?.message || 'The separation stopped');
      await useStore.getState().refreshSamples();
      setResult(j.result);
    } catch (e) {
      if (watching.current) setError(e.message);
    } finally {
      if (watching.current) { setBusy(false); setJob(null); }
    }
  };
  const cancel = () => job && api.cancelSeparationJob(job.id).catch((e) => setError(e.message));
  const place = async () => {
    const st = useStore.getState();
    if (!result || placed.has(result.jobId) || !st.project) return;
    setPlaced((p) => new Set(p).add(result.jobId));
    try {
      const plan = await api.separationPlacement(result.jobId, { projectId: st.project.id, clipId });
      if (plan.already) return st.toast('These stems are already in the song', 'info');
      if (!st.dispatch(plan.ops)) throw new Error('The song changed: place them again');
      st.toast(plan.summary, 'success');
    } catch (e) {
      setPlaced((p) => { const n = new Set(p); n.delete(result.jobId); return n; });
      setError(e.message);
    }
  };

  return (
    <section className="spk-voice" aria-label="Vocals and accompaniment">
      <div className="br-cat">Vocals and accompaniment</div>
      <p className="muted spk-hint">Separates the recording into two stems with a music-separation model (Spleeter): the vocals and everything else. Both are as long as the recording and start where it starts. It does not tell singers apart: voices that sing together stay together in the vocals stem.</p>
      <div className="rec-row">
        <button className="btn" disabled={!sample || busy || !ready} onClick={run}>{busy ? 'Separating…' : 'Separate vocals from music'}</button>
        {job && <button className="btn" onClick={cancel}>Stop</button>}
        {!ready && <span className="muted spk-hint">Needs the “Remove music first” model (see Speaker models below).</span>}
      </div>
      {job && <span className="muted spk-hint" role="status">Separating… a native analysis cannot be interrupted: Stop discards its result.</span>}
      {error && <p className="rec-error" role="alert">{error}</p>}
      {result && (
        <div className="rec-takes">
          {['vocals', 'accompaniment'].map((k) => (
            <div key={k} className="br-item rec-take">
              <Icon name="wave" size={13} />
              <button className="br-name" title="Play" onClick={async () => { await useStore.getState().unlockAudio(); getEngine()?.previewSample(result[k].sampleId); }}>{result[k].name}</button>
              <button className="btn tiny" onClick={() => openSampleEditor(result[k].sampleId, { tab: 'wave' })}>Edit</button>
            </div>
          ))}
          <div className="rec-row">
            <Select value={clipId} onChange={setClipId} disabled={!clips.length} options={clips.length ? clips.map((c) => ({ value: c.id, label: clipLabel(project, c) })) : [{ value: '', label: 'No clip of this recording in the song' }]} />
            <button className="btn tiny" disabled={!clipId || placed.has(result.jobId)} onClick={place} title="Both stems go on new tracks exactly where the clip plays, and the clip is muted. One undo step.">{placed.has(result.jobId) ? 'Placed' : 'Place at the clip, mute the clip'}</button>
          </div>
          {result.limitations?.map((l) => <span key={l} className="muted spk-hint">{l}</span>)}
        </div>
      )}
    </section>
  );
}

/**
 * VOICE CONVERSION: a passage of the recording in another person's voice (Seed-VC on the GPU worker). It changes the
 * timbre; it neither finds nor separates singers. The result is a new sample, which can replace the passage in the song.
 */
function ChangeVoice({ sample, choices, gpu }) {
  const [voiceId, setVoiceId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [shift, setShift] = useState('0');
  const [steps, setSteps] = useState('30');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState([]);
  const [clipId, setClipId] = useState(''); // '' = save as a sample only
  const [handled, setHandled] = useState({}); // jobId -> 'accepted' | 'discarded' | 'working'
  const project = useStore((s) => s.project);
  const clips = useMemo(() => clipsOf(project, sample?.id), [project, sample?.id]);
  useEffect(() => { if (clipId && !clips.some((c) => c.id === clipId)) setClipId(''); }, [clips, clipId]);
  const voices = useMemo(() => choices.filter((s) => s.id !== sample?.id), [choices, sample?.id]);
  useEffect(() => { if (!voices.some((s) => s.id === voiceId)) setVoiceId(voices[0]?.id || ''); }, [voices, voiceId]);
  const focus = useStore((s) => s.speakersFocus);
  const section = useRef(null);
  const fromInput = useRef(null);
  useEffect(() => {
    if (focus !== 'voice') return;
    section.current?.scrollIntoView({ block: 'nearest' });
    fromInput.current?.focus();
    useStore.setState({ speakersFocus: null });
  }, [focus]);

  // the server runs the conversion as a job (minutes on a worker without a GPU): poll it while this window is open;
  // closed, the job still saves its sample
  const [job, setJob] = useState(null);
  const watching = useRef(true);
  useEffect(() => {
    watching.current = true;
    return () => { watching.current = false; };
  }, []);
  const convert = async () => {
    let [start, end] = [seconds(from), seconds(to)];
    if (Number.isNaN(start) || Number.isNaN(end)) return setError('Times look like 72.5 or 1:12.5');
    const clip = clips.find((c) => c.id === clipId);
    if (clip) { // a replacement defaults to what the clip plays of the recording
      const tps = (project.bpm / 60) * PPQ;
      start ??= clip.offset / tps;
      end ??= (clip.offset + clip.length) / tps;
    }
    setBusy(true);
    setError('');
    try {
      const body = { voiceSampleId: voiceId, start, end, pitchShift: Number(shift), steps: Number(steps), ...(clip && { padding: 0.05 }) };
      const j = await follow(await api.convertVoice(sample.id, body), api.voiceJob, { onUpdate: setJob, alive: () => watching.current });
      if (!watching.current) return;
      if (j.state !== 'done') throw new Error(j.error?.message || 'The conversion stopped');
      await useStore.getState().refreshSamples();
      setMade((m) => [{ ...j.result, clipId: clip?.id || '' }, ...m]);
    } catch (e) {
      if (watching.current) setError(e.message);
    } finally {
      if (watching.current) { setBusy(false); setJob(null); }
    }
  };
  const cancel = () => job && api.cancelVoiceJob(job.id).catch((e) => setError(e.message));

  // Accept: the server plans the edit (split at the range, converted audio crossfaded in); it is dispatched as ONE undo
  // step, keyed by the job id so a double click, another tab or a retry cannot insert it twice
  // Accept/Discard unmount the button that has the focus: give it to the take's name (still there in every state), so a
  // keyboard user stays in the list instead of being dropped to the page
  const keepFocusIn = (e) => {
    const row = e?.currentTarget?.closest('.rec-take');
    if (row) requestAnimationFrame(() => { if (!row.contains(document.activeElement)) row.querySelector('.br-name')?.focus(); });
  };
  const accept = async (r, e) => {
    const st = useStore.getState();
    if (handled[r.jobId] || !st.project || !r.clipId) return;
    keepFocusIn(e);
    setHandled((h) => ({ ...h, [r.jobId]: 'working' }));
    try {
      const plan = await api.voiceReplacement(r.jobId, { projectId: st.project.id, clipId: r.clipId });
      if (plan.already) st.toast('This conversion is already in the song', 'info');
      else if (!st.dispatch(plan.ops)) throw new Error('The song changed: convert again');
      else st.toast(plan.summary, 'success');
      setHandled((h) => ({ ...h, [r.jobId]: 'accepted' }));
    } catch (e) {
      setHandled((h) => { const n = { ...h }; delete n[r.jobId]; return n; });
      setError(e.message);
    }
  };
  const discard = async (r, e) => {
    if (handled[r.jobId]) return;
    keepFocusIn(e);
    setHandled((h) => ({ ...h, [r.jobId]: 'working' }));
    try {
      await api.deleteSample(r.sample.id);
      await useStore.getState().refreshSamples();
      setHandled((h) => ({ ...h, [r.jobId]: 'discarded' }));
    } catch (e) {
      setHandled((h) => { const n = { ...h }; delete n[r.jobId]; return n; });
      setError(e.message);
    }
  };

  // where the passage plays in the song: under the original's first clip if it has one, else from the song's start
  const addToSong = (r) => {
    const st = useStore.getState();
    const p = st.project;
    const s = st.samples.find((x) => x.id === r.sample.id);
    if (!p || !s) return;
    const clip = p.playlist.clips.find((c) => c.kind === 'audio' && c.refId === r.source.id);
    const at = Math.max(0, Math.round((clip ? clip.start - clip.offset : 0) + secondsToTicks(r.start, p.bpm)));
    const track = freeTrackFor(p, at, at + secondsToTicks(s.duration || 1, p.bpm));
    placeAudioClip(s, track, at);
    st.toast(`Added "${s.name}" on track ${track + 1}${clip ? ', lined up with the original' : ''}`, 'success');
  };

  return (
    <section ref={section} className="spk-voice" aria-label="Change a voice">
      <div className="br-cat">Change a voice</div>
      <p className="muted spk-hint">Voice conversion: the passage is re-sung or re-spoken in another person's voice. Words, melody and timing stay; it does not find or separate singers, so convert a recording of one voice (separate it first when several sing).</p>
      {!gpu && <p className="notice warn"><Icon name="warn" size={14} /> Voice conversion runs on a GPU worker, and this server has none. An admin can set one up (docs/gpu-worker.md).</p>}
      {gpu?.mode === 'runpod' && <p className="muted spk-hint">Worker: RunPod Serverless. Your audio is sent there to be converted; live CUDA execution has not been verified yet.</p>}
      {gpu?.mode === 'local' && <p className="muted spk-hint">Worker: a container on this server (CPU unless it was given a GPU): expect minutes per part.</p>}
      <div className="rec-row checks">
        <label className="rec-field">From
          <input ref={fromInput} value={from} placeholder="start" size={7} disabled={busy} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="rec-field">To
          <input value={to} placeholder="end" size={7} disabled={busy} onChange={(e) => setTo(e.target.value)} />
        </label>
        <label className="rec-field">In the voice of
          <Select value={voiceId} onChange={setVoiceId} disabled={busy || !voices.length} options={voices.map((s) => ({ value: s.id, label: `${s.name} (${fmtTime(s.duration)})` }))} />
        </label>
      </div>
      <div className="rec-row checks">
        <label className="rec-field" title="Semitones: -12 when a low voice takes over a high part">Pitch
          <input type="number" min="-24" max="24" step="1" value={shift} disabled={busy} onChange={(e) => setShift(e.target.value.replace(/[^\d-]/g, '').slice(0, 3) || '0')} />
        </label>
        <label className="rec-field">Quality
          <Select value={steps} onChange={setSteps} disabled={busy} options={QUALITY} />
        </label>
        <label className="rec-field" title="Replace this clip's passage in the song when you accept the result">Replace in
          <Select value={clipId} onChange={setClipId} disabled={busy || !clips.length} options={[{ value: '', label: clips.length ? 'Save as a sample only' : 'No clip of this recording in the song' }, ...clips.map((c) => ({ value: c.id, label: clipLabel(project, c) }))]} />
        </label>
        <button className="btn primary" disabled={!gpu || !sample || !voiceId || busy} onClick={convert}>{busy ? 'Converting…' : 'Convert'}</button>
        {job && <button className="btn" onClick={cancel}>Stop</button>}
      </div>
      {job && <span className="muted spk-hint" role="status">{job.progress?.message || 'Starting'}…</span>}
      <span className="muted spk-hint">Only the voiced parts are converted; the new sample is as long as the passage, so it lines up with the original. Passages over 30 s are cut in the breaths and stitched back. The voice comes from up to 15 s of the other sample where that person is singing or talking.</span>
      {error && <p className="rec-error" role="alert">{error}</p>}
      {made.length > 0 && (
        <div className="rec-takes">
          {made.map((r) => {
            const state = handled[r.jobId];
            return (
              <div key={r.sample.id} className="br-item rec-take">
                <Icon name="wave" size={13} />
                <button className="br-name" title="Play" onClick={async () => { await useStore.getState().unlockAudio(); getEngine()?.previewSample(r.sample.id); }}>{r.sample.name}</button>
                {state !== 'discarded' && <button className="btn tiny" title="The original passage" onClick={() => playRange(r.source.id, r.range.start, r.range.end - r.range.start)}>Original</button>}
                {state !== 'discarded' && <button className="btn tiny" title="The converted passage" onClick={() => playRange(r.sample.id, r.range.start - r.start, r.range.end - r.range.start)}>Converted</button>}
                {r.clipId && !state && <button className="btn tiny primary" title="Split the clip at the passage and put the converted audio in, crossfaded: one undo step" onClick={(e) => accept(r, e)}>Accept</button>}
                {!state && <button className="btn tiny" title="Delete the converted sample" onClick={(e) => discard(r, e)}>Discard</button>}
                <span className="muted" role="status">{state === 'accepted' ? 'In the song' : state === 'discarded' ? 'Discarded' : ''}</span>
                {state !== 'discarded' && <button className="btn tiny" onClick={() => openSampleEditor(r.sample.id, { tab: 'wave' })}>Edit</button>}
                {state !== 'discarded' && !r.clipId && <button className="btn tiny" onClick={() => addToSong(r)}>Add to the song</button>}
                <span className="muted spk-hint">{r.model.split(' (')[0]} · {r.device} · {r.parts} part{r.parts === 1 ? '' : 's'}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function Speakers() {
  const open = useStore((s) => !!s.windows.speakers?.open);
  const samples = useStore((s) => s.samples);
  const wanted = useStore((s) => s.speakersSampleId);
  const isAdmin = useStore((s) => s.auth.user?.role === 'admin');
  const choices = useMemo(() => wavs(samples), [samples]);
  const [sampleId, setSampleId] = useState('');
  const [script, setScript] = useState('');
  const [count, setCount] = useState('');
  const [vocals, setVocals] = useState(false);
  const [overlap, setOverlap] = useState('keep');
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const fileInput = useRef(null);
  const st = useStore.getState();

  const refreshStatus = () => api.speech().then(setStatus, (e) => setError(e.message));
  useEffect(() => { if (open) refreshStatus(); }, [open]);
  const known = choices.some((s) => s.id === wanted);
  useEffect(() => {
    if (wanted && known) { setSampleId(wanted); setResult(null); }
  }, [wanted, known]);
  useEffect(() => { if (!sampleId && choices.length) setSampleId(choices[0].id); }, [choices, sampleId]);

  const sample = choices.find((s) => s.id === sampleId);
  const ready = (ids) => !status || ids.every((id) => status.models.find((m) => m.id === id)?.installed);
  const needs = useMemo(() => { try { return requiredSpeechModels({ script: script.trim() || undefined, vocals }); } catch { return []; } }, [script, vocals]);
  const missing = status ? needs.filter((id) => !ready([id])) : [];

  const run = async (isolate) => {
    setBusy(isolate ? 'isolate' : 'find');
    setError('');
    try {
      const body = { script: script.trim() || undefined, numSpeakers: count ? Number(count) : undefined, vocals, isolate, overlap };
      const r = await api.analyzeSpeakers(sampleId, body);
      setResult(r);
      if (isolate) await st.refreshSamples();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy('');
    }
  };

  const install = async (id) => {
    setBusy(`install:${id}`);
    setError('');
    try {
      setStatus(await api.installSpeechModel(id));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy('');
    }
  };

  const addToSong = () => {
    const p = () => useStore.getState().project;
    for (const stem of result.stems) {
      const s = useStore.getState().samples.find((x) => x.id === stem.sampleId);
      if (!s || !p()) continue;
      const ticks = Math.round((s.duration || 1) * (p().bpm / 60) * PPQ);
      placeAudioClip(s, freeTrackFor(p(), 0, ticks), 0);
    }
    st.toast(`Added ${result.stems.length} tracks at the start of the song`, 'success');
  };

  const loadFile = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 1_000_000) return setError('That file is too large for a script (limit 1 MB)');
    setScript(await f.text());
  };

  return (
    <Window name="speakers" title="Separate speakers" icon="user" minW={380} minH={320}>
      <div className="spk-body">
        {!choices.length && <p className="br-empty">Upload or record a WAV sample first. Other formats: open them in the wave editor and save a WAV copy.</p>}
        <label className="rec-field">Recording
          <Select value={sampleId} onChange={(v) => { setSampleId(v); setResult(null); }} options={choices.map((s) => ({ value: s.id, label: `${s.name} (${fmtTime(s.duration)})` }))} disabled={!!busy} />
        </label>
        <label className="rec-field">Script or lyrics (optional)
          <textarea className="spk-script" value={script} maxLength={1_000_000} spellCheck={false} placeholder={EXAMPLE} disabled={!!busy} onChange={(e) => setScript(e.target.value)} />
        </label>
        <div className="rec-row">
          <button className="btn tiny" disabled={!!busy} onClick={() => fileInput.current?.click()}><Icon name="upload" size={12} /> Load script…</button>
          <input ref={fileInput} type="file" accept=".txt,.srt,.vtt,.lrc,text/plain" hidden onChange={loadFile} />
          <span className="muted spk-hint">Labels: [Ana] · Ana: · &lt;v Ana&gt;. Times: 0:12.5 · [0:12.5] · 0:12 --&gt; 0:15. Mark a speaker change on its own line: 1:12.5 [Ben]. With times, they are used (snapped to the nearest pause); without, the words are aligned to the audio.</span>
        </div>
        <div className="rec-row checks">
          <label className="rec-field">Speakers
            <input type="number" min="1" max="32" step="1" placeholder="auto" value={count} disabled={!!busy} onChange={(e) => setCount(e.target.value.replace(/\D/g, '').slice(0, 2))} />
          </label>
          <label title="For songs: take the vocals out of the music first"><input type="checkbox" checked={vocals} disabled={!!busy} onChange={(e) => setVocals(e.target.checked)} /> Remove music first</label>
          <label className="rec-field">Overlapping speech
            <Select value={overlap} onChange={setOverlap} disabled={!!busy} options={[{ value: 'keep', label: 'Keep in every speaker' }, { value: 'drop', label: 'Silence everywhere' }]} />
          </label>
        </div>
        {status && !status.engine && <p className="notice warn"><Icon name="warn" size={14} /> The speech engine (sherpa-onnx-node) is not installed on this server.</p>}
        {status?.engine && missing.length > 0 && (
          <div className="notice warn spk-models">
            <Icon name="warn" size={14} />
            <div>
              <div>This needs {missing.length > 1 ? 'models' : 'a model'} that {missing.length > 1 ? 'are' : 'is'} not installed yet.</div>
              {isAdmin
                ? missing.map((id) => {
                  const m = status.models.find((x) => x.id === id);
                  return <button key={id} className="btn tiny" disabled={!!busy} onClick={() => install(id)}>{busy === `install:${id}` ? 'Downloading…' : `Install ${m.label} (${(m.bytes / 1e6).toFixed(0)} MB, ${m.license})`}</button>;
                })
                : <div className="muted">Ask an admin to install them (Samples → this window, or <code>npm run speech:models</code>).</div>}
            </div>
          </div>
        )}
        <p className="muted spk-hint" role="note">Speaker analysis is <b>diarization</b>: it finds who is active when. “Separate into tracks” saves the <i>mixed</i> recording gated to each speaker's turns; it does not pull voices apart, so overlaps stay in every track. It was made for speech and can mislabel singing. Separating singers who sing at the same time is not available.</p>
        <div className="rec-row">
          <button className="btn" disabled={!sample || !!busy || !status?.engine || missing.length > 0} onClick={() => run(false)}>{busy === 'find' ? 'Analysing…' : 'Find speakers'}</button>
          <button className="btn primary" disabled={!sample || !!busy || !status?.engine || missing.length > 0} onClick={() => run(true)}>{busy === 'isolate' ? 'Separating…' : 'Separate into tracks'}</button>
        </div>
        {error && <p className="rec-error" role="alert">{error}</p>}
        {result && (
          <div className="spk-result">
            <Timeline result={result} />
            {result.warnings?.map((w) => <p key={w} className="notice warn"><Icon name="warn" size={14} /> {w}</p>)}
            <div className="spk-legend">
              {result.speakers.map((s, i) => <span key={s.speaker}><i style={{ background: COLORS[i % COLORS.length] }} /> {s.speaker} · {fmtTime(s.seconds)} · {s.turns} turn{s.turns === 1 ? '' : 's'}</span>)}
            </div>
            {result.overlaps.length > 0 && <p className="notice warn"><Icon name="warn" size={14} /> {result.overlaps.length} stretch{result.overlaps.length === 1 ? '' : 'es'} of overlapping voices are unresolved: they are not separated, and each involved speaker's track {overlap === 'drop' ? 'is silent there' : 'keeps all of it'}.</p>}
            {result.stems.length > 0 && (
              <div className="rec-takes">
                <div className="br-cat">Saved in Samples → {result.folder?.name || 'Unfiled'} (gated mixes, not separated voices)</div>
                {result.stems.map((t) => (
                  <div key={t.sampleId} className="br-item rec-take">
                    <Icon name="wave" size={13} />
                    <button className="br-name" title="Play" onClick={async () => { await st.unlockAudio(); getEngine()?.previewSample(t.sampleId); }}>{t.name}</button>
                    <button className="btn tiny" onClick={() => openSampleEditor(t.sampleId, { tab: 'wave' })}>Edit</button>
                  </div>
                ))}
                <div className="rec-row"><button className="btn tiny" onClick={addToSong}>Add all to the song</button></div>
              </div>
            )}
          </div>
        )}
        {status && <SeparateVocals sample={sample} ready={!!status.features?.vocals} />}
        {status && <ChangeVoice sample={sample} choices={choices} gpu={status.gpu} />}
        {status && (
          <details className="spk-status">
            <summary>Speaker models</summary>
            {MODEL_GROUPS.map(([label, ids]) => (
              <div key={label} className="muted">{label}: {ids.map((id) => status.models.find((m) => m.id === id)).map((m) => `${m.installed ? '✔' : '✘'} ${m.label}`).join(' · ')}</div>
            ))}
            <div className="muted">{status.threads} threads per analysis.</div>
          </details>
        )}
      </div>
    </Window>
  );
}
