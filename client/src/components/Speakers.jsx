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

/** A passage of the recording in another person's voice (Seed-VC on the GPU worker), saved as a new sample. */
function ChangeVoice({ sample, choices, gpu }) {
  const [voiceId, setVoiceId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [shift, setShift] = useState('0');
  const [steps, setSteps] = useState('30');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState([]);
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
    const [start, end] = [seconds(from), seconds(to)];
    if (Number.isNaN(start) || Number.isNaN(end)) return setError('Times look like 72.5 or 1:12.5');
    setBusy(true);
    setError('');
    try {
      let j = await api.convertVoice(sample.id, { voiceSampleId: voiceId, start, end, pitchShift: Number(shift), steps: Number(steps) });
      while (j.state === 'running' && watching.current) {
        setJob(j);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        j = await api.voiceJob(j.id);
      }
      if (!watching.current) return;
      if (j.state !== 'done') throw new Error(j.error?.message || 'The conversion stopped');
      await useStore.getState().refreshSamples();
      setMade((m) => [j.result, ...m]);
    } catch (e) {
      if (watching.current) setError(e.message);
    } finally {
      if (watching.current) { setBusy(false); setJob(null); }
    }
  };
  const cancel = () => job && api.cancelVoiceJob(job.id).catch((e) => setError(e.message));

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
      {!gpu && <p className="notice warn"><Icon name="warn" size={14} /> Voice conversion runs on a GPU worker, and this server has none. An admin can set one up (docs/gpu-worker.md).</p>}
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
        <button className="btn primary" disabled={!gpu || !sample || !voiceId || busy} onClick={convert}>{busy ? 'Converting…' : 'Convert'}</button>
        {job && <button className="btn" onClick={cancel}>Stop</button>}
      </div>
      {job && <span className="muted spk-hint" role="status">{job.progress?.message || 'Starting'}…</span>}
      <span className="muted spk-hint">Only the voiced parts are converted; the new sample is as long as the passage, so it lines up with the original. The voice comes from up to 15 s of the other sample where that person is singing or talking.</span>
      {error && <p className="rec-error" role="alert">{error}</p>}
      {made.length > 0 && (
        <div className="rec-takes">
          {made.map((r) => (
            <div key={r.sample.id} className="br-item rec-take">
              <Icon name="wave" size={13} />
              <button className="br-name" title="Play" onClick={async () => { await useStore.getState().unlockAudio(); getEngine()?.previewSample(r.sample.id); }}>{r.sample.name}</button>
              <button className="btn tiny" onClick={() => openSampleEditor(r.sample.id, { tab: 'wave' })}>Edit</button>
              <button className="btn tiny" onClick={() => addToSong(r)}>Add to the song</button>
            </div>
          ))}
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
            {result.overlaps.length > 0 && <p className="muted">{result.overlaps.length} stretch{result.overlaps.length === 1 ? '' : 'es'} of overlapping speech: those cannot be pulled apart.</p>}
            {result.stems.length > 0 && (
              <div className="rec-takes">
                <div className="br-cat">Saved in Samples → {result.folder?.name || 'Unfiled'}</div>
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
