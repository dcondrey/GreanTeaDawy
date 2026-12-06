// Speakers: who talks when in a recording, with each speaker's audio saved as its own sample. Works from nothing but the
// audio, from a pasted script/lyrics (with speaker labels and optional times), or from the speaker changes you mark.
import { useState, useEffect, useMemo, useRef } from 'react';
import { PPQ, requiredSpeechModels } from '@greanteadawy/core';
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
