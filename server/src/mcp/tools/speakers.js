// Speaker analysis of library samples: who speaks when (diarization), scripts/lyrics with speaker labels, and one
// isolated track per speaker. Models are optional downloads (see speech_status).
import { z, ok, annotations as A } from '../util.js';
import { progressNotifier } from './mix.js';
import { DEFAULT_STEPS, MAX_PASSAGE } from '../../voiceConvert.js';

const MAX_LINES = 80;
const clock = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

const speakerInput = {
  sampleId: z.string().describe('A WAV sample from the library (other formats: save a WAV copy in the wave editor first)'),
  script: z.string().max(1_000_000).optional().describe('The words spoken or sung, with speaker labels and optionally times. Formats: "[Ana] 0:01.5 --> 0:04 text", "0:12 Ana: text", "[0:12.5] lyric line", SRT/VTT cues with <v Name>, change marks "1:12.5 [Ben]". With times the turns are used as given (and snapped to the nearest pause); without times the script is aligned to the audio word by word (English).'),
  turns: z.array(z.object({
    speaker: z.string().min(1).max(60),
    start: z.number().min(0).describe('Seconds where this speaker starts'),
    end: z.number().positive().optional().describe('Seconds where it ends; omit to run until the next mark. Gaps between ranges are filled by diarization')
  })).max(20000).optional().describe("Speaker changes marked by the user instead of a script, e.g. [{speaker:'Ana',start:0},{speaker:'Ben',start:12.5}]"),
  numSpeakers: z.number().int().min(1).max(32).optional().describe('How many people talk (best accuracy when known; with labels it is their count)'),
  threshold: z.number().min(0.1).max(0.95).optional().describe('Clustering threshold when the speaker count is unknown (default 0.5; higher = fewer speakers)'),
  precise: z.boolean().optional().describe('Diarization: use the finer (slower, about 2x) segmentation window; the default is as accurate in tests'),
  vocals: z.boolean().optional().describe('Songs: separate the vocals from the music first (needs the vocal-separation model) and analyse/cut those'),
  overlap: z.enum(['keep', 'drop']).optional().describe('isolate: keep stretches where several people talk in every speaker\'s track (default) or silence them everywhere')
};

function summary(r, { max = MAX_LINES } = {}) {
  const how = { diarized: 'diarization', marked: 'your marked turns, snapped to pauses', 'marked+diarized': 'your marked turns, gaps filled by diarization', aligned: 'the script aligned to the audio' }[r.mode] || r.mode;
  const head = `"${r.sample.name}" (${clock(r.duration)}): ${r.speakers.length} speaker${r.speakers.length === 1 ? '' : 's'} found by ${how}.`;
  const who = r.speakers.map((s) => `- ${s.speaker}: ${s.seconds.toFixed(1)} s in ${s.turns} turn${s.turns === 1 ? '' : 's'}`).join('\n');
  const lines = r.segments.slice(0, max).map((s) => `${clock(s.start)}–${clock(s.end)} ${s.speaker}`).join('\n');
  const more = r.segments.length > max ? `\n… ${r.segments.length - max} more turns (see the data below)` : '';
  const overlaps = r.overlaps.length ? `\nOverlapping speech (${r.overlaps.length}): ${r.overlaps.slice(0, 8).map((o) => `${clock(o.start)}–${clock(o.end)} ${o.speakers.join('+')}`).join(', ')}${r.overlaps.length > 8 ? ', …' : ''}. These stretches cannot be separated; they stay in each speaker's track unless overlap=drop.` : '';
  const warn = r.warnings?.length ? `\nNote: ${r.warnings.join(' ')}` : '';
  const stems = r.stems.length ? `\n\nSaved ${r.stems.length} tracks${r.folder ? ` in the folder "${r.folder.name}"` : ''}, each as long as the original and silent where that person isn't talking, so they line up when placed at the same position:\n${r.stems.map((s) => `- ${s.speaker}: ${s.name} [${s.sampleId}]`).join('\n')}` : '';
  return `${head}\n${who}\n\n${lines}${more}${overlaps}${warn}${stems}`;
}

export function registerSpeakerTools({ tool, backend }) {
  tool('speech_status', {
    title: 'Speaker analysis status',
    description: 'Whether speaker analysis (diarization, script alignment, vocal separation) and voice conversion can run on this server: the engine, which optional model downloads are installed, which features work now, and whether a GPU worker is set up (convert_voice needs it). The models are installed by the admin (npm run speech:models, or the studio Samples menu).',
    inputSchema: {},
    annotations: A.readOnly
  }, async () => {
    const st = await backend.speechStatus();
    const lines = st.models.map((m) => `- ${m.installed ? '✔' : '✘'} ${m.label} (${m.license}, ${(m.bytes / 1e6).toFixed(0)} MB)`);
    const feats = `diarization ${st.features.diarize ? 'ready' : 'not ready'}, script alignment ${st.features.align ? 'ready' : 'not ready'}, vocal separation ${st.features.vocals ? 'ready' : 'not ready'}`;
    const engine = st.engine ? `Engine: sherpa-onnx, ${st.threads} threads per analysis.` : 'The optional sherpa-onnx-node package is not installed on this server, so speaker analysis is unavailable.';
    const voice = st.gpu ? `Voice conversion: ready (GPU worker: ${st.gpu.mode === 'runpod' ? 'RunPod Serverless' : 'a container on the server'}).` : 'Voice conversion: unavailable (no GPU worker; see docs/gpu-worker.md).';
    return ok(`${engine}\n${feats}\n${voice}\n${lines.join('\n')}${st.features.diarize && st.features.align ? '' : '\nMissing models: run `npm run speech:models` on the server (an admin can also use Samples → Speaker models in the studio).'}`, st);
  });

  tool('diarize_sample', {
    title: 'Who speaks when',
    description: 'Find the speaker turns in a WAV sample (a conversation, interview, podcast, or a song with several singers) and name them. Without help it clusters voices into "Speaker 1…n". If the user marks the changes ([{speaker, start}]) or supplies a script/lyrics with speaker labels (and optionally times), those names and times are used: marked times are snapped to the nearest pause, a script without times is aligned to the audio word by word, and ranges with gaps are completed by diarization. Returns the turns and any overlapping speech. Nothing is changed; use isolate_speakers to save each speaker as a track.',
    inputSchema: speakerInput,
    annotations: A.readOnly
  }, async (args) => {
    const r = await backend.analyzeSpeakers(args.sampleId, { ...args, isolate: false });
    return ok(summary(r), { mode: r.mode, speakers: r.speakers, segments: r.segments, overlaps: r.overlaps, warnings: r.warnings });
  });

  tool('isolate_speakers', {
    title: 'Isolate speakers',
    description: 'Voice separation by speaker: does what diarize_sample does, then saves one new sample per speaker (at most 32: those who talk most) in a folder of their own. Each is the full length of the original with only that person\'s turns (short fades at the cuts), so they stay in sync when placed at the same bar. Works on mono or stereo WAV samples; give a script or marked turns for the best names and boundaries. Speech that overlaps cannot be pulled apart: it stays in every involved speaker\'s track (or is dropped with overlap=drop). With vocals=true the music is removed first. Place the results with add_audio_clip.',
    inputSchema: { ...speakerInput, bitDepth: z.union([z.literal(16), z.literal(24)]).optional().describe('Default 24') },
    annotations: A.edit
  }, async (args) => {
    const r = await backend.analyzeSpeakers(args.sampleId, { ...args, isolate: true });
    return ok(summary(r), { mode: r.mode, speakers: r.speakers, segments: r.segments, overlaps: r.overlaps, stems: r.stems, warnings: r.warnings });
  });

  tool('convert_voice', {
    title: 'Convert voice',
    description: `Re-sing or re-speak a passage of a WAV sample in another person's voice (zero-shot voice conversion: Seed-VC on the GPU worker, no training). Melody, timing and words stay; the timbre becomes the voice sample's. Only the voiced stretches are converted (silence stays silent) and the result is a new sample exactly as long as the passage, so it lines up when placed at the passage's position with add_audio_clip. Typical use after isolate_speakers: a passage one singer sang, in another singer's voice. At most ${MAX_PASSAGE / 60} minutes per call; needs the GPU worker (speech_status says whether there is one).`,
    inputSchema: {
      sampleId: z.string().describe("The WAV sample to convert, e.g. one speaker's track from isolate_speakers"),
      voiceSampleId: z.string().describe('A WAV sample of the voice to use: seconds of that person singing or talking (only its voiced parts are used)'),
      start: z.number().min(0).optional().describe('Seconds into the sample where the passage starts (default 0)'),
      end: z.number().positive().optional().describe('Seconds where the passage ends (default: the end of the sample)'),
      voiceStart: z.number().min(0).optional().describe('Seconds into the voice sample where to start looking for the voice (default 0)'),
      voiceEnd: z.number().positive().optional().describe('…and where to stop looking (default: 10 minutes later)'),
      voiceSeconds: z.number().min(3).max(25).optional().describe('Seconds of the voice used as the reference (default 15; more is more faithful, but slower)'),
      pitchShift: z.number().int().min(-24).max(24).optional().describe('Semitones to move the melody, e.g. -12 when a low voice takes over a high part (default 0)'),
      autoPitch: z.boolean().optional().describe("Move the melody into the new voice's usual range automatically: for speech. Songs keep their key (default false)"),
      steps: z.number().int().min(4).max(100).optional().describe(`Diffusion steps: more is cleaner and slower (default ${DEFAULT_STEPS}; 10 for a quick try)`),
      name: z.string().max(200).optional().describe('Name of the new sample (default "<sample> (as <voice>)")'),
      bitDepth: z.union([z.literal(16), z.literal(24)]).optional().describe('Default 24')
    },
    annotations: A.edit
  }, async (args, extra) => {
    const notify = progressNotifier(extra, 'Converting the voice on the GPU worker');
    const r = await backend.convertVoice(args.sampleId, args, { signal: extra?.signal, onProgress: notify && ((p) => notify(p.progress / p.total)) });
    return ok(`Saved "${r.sample.name}" [${r.sample.id}]: ${clock(r.start)}–${clock(r.end)} of "${r.source.name}" in the voice of "${r.voice.name}" (${r.voicedSeconds.toFixed(1)} s of voice in ${r.parts} GPU part${r.parts === 1 ? '' : 's'}, ${r.voiceSeconds.toFixed(1)} s of reference). It is ${(r.end - r.start).toFixed(2)} s long and silent where the passage is: to line it up, place it where the passage begins (${r.start} s into "${r.source.name}") with add_audio_clip.`, r);
  });
}
