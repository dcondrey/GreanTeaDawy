// Speaker analysis of library samples: who speaks when (diarization), scripts/lyrics with speaker labels, and one
// isolated track per speaker. Models are optional downloads (see speech_status).
import { z, ok, projectIdArg, annotations as A } from '../util.js';
import { progressNotifier } from './mix.js';
import { PPQ } from '@greanteadawy/core';
import { DEFAULT_STEPS, MAX_PASSAGE, MAX_PADDING } from '../../voiceConvert.js';
import { planReplacement, planReplacementFor, planStemPlacement } from '../../replacePlan.js';
import { SEPARATION_LIMITS } from '../../speakerSplit.js';

// each passage is converted with this much extra audio on both sides: the crossfades at the edges of a replacement need it
const REPLACE_PADDING = 0.05;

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
  const head = `Diarization (who is active when; not source separation) of "${r.sample.name}" (${clock(r.duration)}): ${r.speakers.length} speaker${r.speakers.length === 1 ? '' : 's'} found by ${how}.`;
  const who = r.speakers.map((s) => `- ${s.speaker}: ${s.seconds.toFixed(1)} s in ${s.turns} turn${s.turns === 1 ? '' : 's'}`).join('\n');
  const lines = r.segments.slice(0, max).map((s) => `${clock(s.start)}–${clock(s.end)} ${s.speaker}`).join('\n');
  const more = r.segments.length > max ? `\n… ${r.segments.length - max} more turns (see the data below)` : '';
  const overlaps = r.overlaps.length ? `\nOverlapping speech (${r.overlaps.length}): ${r.overlaps.slice(0, 8).map((o) => `${clock(o.start)}–${clock(o.end)} ${o.speakers.join('+')}`).join(', ')}${r.overlaps.length > 8 ? ', …' : ''}. UNRESOLVED: these stretches are not separated; every involved speaker's track keeps all of it unless overlap=drop.` : '';
  const warn = r.warnings?.length ? `\nNote: ${r.warnings.join(' ')}` : '';
  const stems = r.stems.length ? `\n\nSaved ${r.stems.length} tracks${r.folder ? ` in the folder "${r.folder.name}"` : ''}, each the MIXED recording as long as the original, gated to where that person talks (silent elsewhere; music and other voices that overlap are still in it), so they line up when placed at the same position:\n${r.stems.map((s) => `- ${s.speaker}: ${s.name} [${s.sampleId}]`).join('\n')}` : '';
  return `${head}\n${who}\n\n${lines}${more}${overlaps}${warn}${stems}`;
}

export function registerSpeakerTools({ tool, backend, load }) {
  tool('speech_status', {
    title: 'Speaker analysis status',
    description: 'Whether the vocal tools can run on this server. Four different things, never to be confused: (1) diarization (diarize_sample, isolate_speakers: who is active when, tracks are the MIXED audio gated to each speaker\'s turns), (2) vocal/accompaniment separation (separate_vocals: a real model, two stems), (3) separating overlapping singers from each other (NOT available: no model here does it), (4) voice conversion (convert_voice: a GPU worker re-sings a vocal in another voice). Reports the engine, which optional model downloads are installed, and whether a GPU worker is set up. The models are installed by the admin (npm run speech:models, or the studio Samples menu).',
    inputSchema: {},
    annotations: A.readOnly
  }, async () => {
    const st = await backend.speechStatus();
    const lines = st.models.map((m) => `- ${m.installed ? '✔' : '✘'} ${m.label} (${m.license}, ${(m.bytes / 1e6).toFixed(0)} MB)`);
    const feats = `diarization (who is active when; tracks are gated mixes) ${st.features.diarize ? 'ready' : 'not ready'}, script alignment ${st.features.align ? 'ready' : 'not ready'}, vocal/accompaniment separation ${st.features.vocals ? 'ready' : 'not ready'}, overlapping-singer separation NOT AVAILABLE`;
    const engine = st.engine ? `Engine: sherpa-onnx, ${st.threads} threads per analysis.` : 'The optional sherpa-onnx-node package is not installed on this server, so speaker analysis is unavailable.';
    const voice = st.gpu ? `Voice conversion: ready (${st.gpu.mode === 'runpod' ? 'RunPod Serverless worker; live CUDA execution has not been verified by the project owner' : 'worker container on this server, CPU unless the container has a GPU'}).` : 'Voice conversion: unavailable (no GPU worker; see docs/gpu-worker.md).';
    return ok(`${engine}\n${feats}\n${voice}\n${lines.join('\n')}${st.features.diarize && st.features.align ? '' : '\nMissing models: run `npm run speech:models` on the server (an admin can also use Samples → Speaker models in the studio).'}`, st);
  });

  tool('diarize_sample', {
    title: 'Who speaks when',
    description: 'DIARIZATION only (who is active when; it does not separate audio). Find the speaker turns in a WAV sample (a conversation, interview, podcast, or a song with several singers) and name them. It was built for speech and can mislabel singing. Without help it clusters voices into "Speaker 1…n". If the user marks the changes ([{speaker, start}]) or supplies a script/lyrics with speaker labels (and optionally times), those names and times are used: marked times are snapped to the nearest pause, a script without times is aligned to the audio word by word, and ranges with gaps are completed by diarization. Returns the turns and any overlapping speech. Nothing is changed; use isolate_speakers to save each speaker as a track.',
    inputSchema: speakerInput,
    annotations: A.readOnly
  }, async (args) => {
    const r = await backend.analyzeSpeakers(args.sampleId, { ...args, isolate: false });
    return ok(summary(r), { operation: r.operation, mode: r.mode, limitations: r.limitations, speakers: r.speakers, segments: r.segments, overlaps: r.overlaps, unresolvedOverlaps: r.overlaps.length, warnings: r.warnings });
  });

  tool('isolate_speakers', {
    title: 'Isolate speakers',
    description: 'Diarization routing, NOT source separation: does what diarize_sample does, then saves one new sample per speaker (at most 32: those who talk most) in a folder of their own. Each is the full length of the original with only that person\'s turns (short fades at the cuts), so they stay in sync when placed at the same bar. Works on mono or stereo WAV samples; give a script or marked turns for the best names and boundaries. Each track is the MIXED recording gated to that person\'s turns: speech or singing that overlaps cannot be pulled apart and is reported as unresolved overlap (it stays in every involved speaker\'s track, or is dropped with overlap=drop). With vocals=true the music is removed first (see separate_vocals). Place the results with add_audio_clip.',
    inputSchema: { ...speakerInput, bitDepth: z.union([z.literal(16), z.literal(24)]).optional().describe('Default 24') },
    annotations: A.edit
  }, async (args) => {
    const r = await backend.analyzeSpeakers(args.sampleId, { ...args, isolate: true });
    return ok(summary(r), { operation: r.operation, mode: r.mode, limitations: r.limitations, speakers: r.speakers, segments: r.segments, overlaps: r.overlaps, unresolvedOverlaps: r.overlaps.length, stems: r.stems, warnings: r.warnings });
  });

  tool('separate_vocals', {
    title: 'Separate vocals from accompaniment',
    description: `VOCAL / ACCOMPANIMENT separation with a real model (Spleeter 2-stem, on this server, no GPU). Saves two new samples in a folder of their own: the vocals and the accompaniment, each the same length and start as the WAV source, so they line up when placed where the source plays. Limits, stated plainly: only these two stems; every voice, however many sing at once, stays together in the vocals stem (overlapping singers are NOT separated, this tool cannot do that); stems are estimates with some bleed. With clipId (an audio clip playing the sample) the stems are also placed on two new tracks at exactly that clip's position and the source clip is muted, in one undoable step (nothing is counted twice; unmute or undo to get the source back). Needs the vocal-separation model (speech_status).`,
    inputSchema: {
      sampleId: z.string().describe('The WAV sample to split'),
      projectId: projectIdArg,
      clipId: z.string().optional().describe('An audio clip of the project that plays this sample: the stems are placed where it plays and it is muted'),
      bitDepth: z.union([z.literal(16), z.literal(24)]).optional().describe('Default 24')
    },
    annotations: A.edit
  }, async (args, extra) => {
    if (args.clipId) {
      const p = await load(args.projectId);
      const clip = p.playlist.clips.find((c) => c.id === args.clipId);
      if (!clip) throw new Error(`Clip ${args.clipId} not found in the project`);
      if (clip.kind !== 'audio' || clip.refId !== args.sampleId) throw new Error('clipId must be an audio clip that plays this sample');
    }
    const r = await backend.separateVocals(args.sampleId, { bitDepth: args.bitDepth }, { signal: extra?.signal });
    let placed = '';
    let plan = null;
    if (args.clipId) {
      // the stems are saved: a placement that fails now (the song changed meanwhile) must not hide them
      try {
        const p = await load(args.projectId);
        plan = planStemPlacement({ project: p, clipId: args.clipId, jobId: r.jobId, sourceId: r.source.id, stems: { vocals: r.vocals.sampleId, accompaniment: r.accompaniment.sampleId } });
        if (plan.ops.length) await backend.applyOps(p.id, plan.ops);
        placed = `\n${plan.summary}`;
      } catch (e) {
        plan = null;
        placed = `\nPlacement failed: ${e.message} The stems are saved; place them with add_audio_clip at the source clip's position.`;
      }
    }
    return ok(`Vocal/accompaniment separation (${r.model}) of "${r.source.name}" (${clock(r.duration)}): vocals "${r.vocals.name}" [${r.vocals.sampleId}] and accompaniment "${r.accompaniment.name}" [${r.accompaniment.sampleId}]${r.folder ? ` in the folder "${r.folder.name}"` : ''}. Both start where the source starts and are as long as it, so place them at the source's position.${placed}\nLimits: ${SEPARATION_LIMITS.join(' ')}`, { ...r, ...(plan && { placement: { ops: plan.ops.length, clipIds: plan.clipIds } }) });
  });

  tool('convert_voice', {
    title: 'Convert voice',
    description: `Re-sing or re-speak a passage of a WAV sample in another person's voice (zero-shot voice conversion: Seed-VC on the GPU worker, no training). Melody, timing and words stay; the timbre becomes the voice sample's. Only the voiced stretches are converted (silence stays silent) and the result is a new sample exactly as long as the passage, so it lines up when placed at the passage's position with add_audio_clip. Typical use after isolate_speakers: a passage one singer sang, in another singer's voice. This is VOICE CONVERSION (it changes who the voice sounds like); it neither finds nor separates singers. With replace={clipId} the converted passage is also put into the song over that clip's own passage: the clip is split at the range, the converted audio is crossfaded in and out, and the original audio stays untouched in the library; one undoable step, and a job id that is applied at most once. Longer passages are cut in the breaths into parts of at most 30 s and stitched back; nothing is silently cut. At most ${MAX_PASSAGE / 60} minutes per call; needs the GPU worker (speech_status says whether there is one).`,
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
      bitDepth: z.union([z.literal(16), z.literal(24)]).optional().describe('Default 24'),
      replace: z.object({
        clipId: z.string().describe('An audio clip of the project that plays this sample (rate 1)'),
        projectId: projectIdArg
      }).optional().describe('Put the result into the song over the clip\'s passage instead of leaving it as a loose sample. start/end default to what the clip plays of the sample'),
    },
    annotations: A.edit
  }, async (args, extra) => {
    const { replace, ...body } = args;
    let project = null;
    if (replace) {
      // everything that can be checked is checked before the GPU is asked for anything
      project = await load(replace.projectId);
      const clip = project.playlist.clips.find((c) => c.id === replace.clipId);
      if (!clip) throw new Error(`Clip ${replace.clipId} not found in the project`);
      if (clip.kind !== 'audio' || clip.refId !== args.sampleId) throw new Error('replace.clipId must be an audio clip that plays this sample');
      const tps = (project.bpm / 60) * PPQ;
      body.start ??= clip.offset / tps;
      body.end ??= (clip.offset + clip.length) / tps;
      body.padding = Math.min(MAX_PADDING, REPLACE_PADDING);
      planReplacement({ project, clipId: clip.id, job: { jobId: 'check', sourceId: args.sampleId, sampleId: 'check', range: { start: body.start, end: body.end }, span: { start: Math.max(0, body.start - body.padding), end: body.end + body.padding } } });
    }
    const notify = progressNotifier(extra, 'Converting the voice on the GPU worker');
    const r = await backend.convertVoice(args.sampleId, body, { signal: extra?.signal, onProgress: notify && ((p) => notify(p.progress / p.total)) });
    const facts = `${r.voicedSeconds.toFixed(1)} s of voice in ${r.parts} GPU part${r.parts === 1 ? '' : 's'}, ${r.voiceSeconds.toFixed(1)} s of reference; ${r.model}, device ${r.device}`;
    if (!replace) {
      return ok(`Saved "${r.sample.name}" [${r.sample.id}]: ${clock(r.start)}–${clock(r.end)} of "${r.source.name}" in the voice of "${r.voice.name}" (${facts}). It is ${(r.end - r.start).toFixed(2)} s long and silent where the passage is: to line it up, place it where the passage begins (${r.start} s into "${r.source.name}") with add_audio_clip. Voice conversion changes the timbre only; it does not separate singers.`, r);
    }
    let plan;
    try {
      project = await load(replace.projectId); // the song may have changed while the GPU worked
      plan = planReplacementFor(project, replace.clipId, r);
      if (plan.ops.length) await backend.applyOps(project.id, plan.ops);
    } catch (e) {
      return ok(`Converted "${r.source.name}" ${clock(r.range.start)}–${clock(r.range.end)} [new sample ${r.sample.id}, job ${r.jobId}] (${facts}), but the replacement could not be applied: ${e.message} The converted sample is saved; place it with add_audio_clip at ${r.start} s into the source.`, r);
    }
    return ok(`Converted "${r.source.name}" ${clock(r.range.start)}–${clock(r.range.end)} to the voice of "${r.voice.name}" [new sample ${r.sample.id}, job ${r.jobId}] (${facts}). ${plan.summary}`, { ...r, replacement: { already: plan.already, clipIds: plan.clipIds } });
  });
}
