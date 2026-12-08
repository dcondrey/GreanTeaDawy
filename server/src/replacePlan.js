// Voice replacement as playlist edits: one converted passage goes over the part of an audio clip it was made from, as a
// plain batch of existing ops (clip/update, clip/add, clip/remove), so it is ONE undo step and syncs like any edit.
//
//   before:  |------------------- clip C -------------------|
//   after:   |--- C (left) ---\\                 //--- tail --|      original audio outside the range, untouched
//                        \\__ converted V __//                       V crossfades in and out (the fades model: two clips
//                                                                    overlapping partly, both fades spanning the overlap)
//
// The original sample is never edited, and the replaced stretch is simply no longer in the playlist (undo brings it back).
// Every new clip id derives from the job id, so applying the same job twice is detected (and does nothing).
import { PPQ, fineTick, MAX_TRACKS } from '@greanteadawy/core';

const CROSSFADE_SECONDS = 0.02;
const idPart = (jobId) => String(jobId).replace(/[^\w-]/g, '').slice(0, 64);

/** Ids of the clips a job adds, so a project can be asked whether the job was already applied. */
export const replacementIds = (jobId) => ({ converted: `vr-${idPart(jobId)}-v`, tail: `vr-${idPart(jobId)}-t` });

function fail(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

/**
 * @param project   the project the clip is in
 * @param clipId    the audio clip whose sample the passage was converted from
 * @param job       { jobId, sourceId (sample the passage came from), sampleId (the converted sample),
 *                    range: { start, end } requested seconds in the source sample,
 *                    span: { start, end } seconds of the source that the converted sample covers (range plus handles) }
 * @returns { ops, already, clipIds, summary }  `already`: the job's clips are in the project, so ops is empty
 */
export function planReplacement({ project, clipId, job }) {
  const ids = replacementIds(job.jobId);
  const clips = project.playlist.clips;
  if (clips.some((c) => c.id === ids.converted)) return { ops: [], already: true, clipIds: ids, summary: 'This conversion is already in the song.' };
  const C = clips.find((c) => c.id === clipId);
  if (!C) fail(`Clip ${clipId} not found in the project`);
  if (C.kind !== 'audio') fail('Only audio clips can be replaced');
  if (C.refId !== job.sourceId) fail('That clip plays a different sample than the one the passage was converted from');
  if ((C.rate ?? 1) !== 1) fail('This clip is sped up or slowed down (rate is not 1): replace the voice before repitching the clip, or reset its rate');
  const tps = (project.bpm / 60) * PPQ;
  const at = (sec) => fineTick(C.start + sec * tps - C.offset); // timeline tick where sample second `sec` plays
  const [cEnd, A, B] = [C.start + C.length, at(job.range.start), at(job.range.end)];
  const eps = 0.5; // half a tick: a range edge this close to the clip's edge is the clip's edge
  if (A < C.start - eps || B > cEnd + eps) {
    fail(`The passage (${job.range.start.toFixed(2)}-${job.range.end.toFixed(2)} s) is not inside what this clip plays of its sample`);
  }
  const [convStart, convEnd] = [at(job.span.start), at(job.span.end)];
  const leftNeeded = A > C.start + eps;
  const rightNeeded = B < cEnd - eps;
  const x = Math.max(0, Math.min(CROSSFADE_SECONDS * tps, (B - A) / 3));
  // a crossfade of xl centred on a range edge needs xl/2 of converted audio beyond that edge
  const xl = leftNeeded ? Math.max(0, 2 * Math.min(x / 2, A - convStart)) : 0;
  const xr = rightNeeded ? Math.max(0, 2 * Math.min(x / 2, convEnd - B)) : 0;

  const vStart = leftNeeded ? A - xl / 2 : Math.max(C.start, convStart);
  const vEnd = rightNeeded ? B + xr / 2 : Math.min(cEnd, convEnd);
  const converted = {
    id: ids.converted, kind: 'audio', refId: job.sampleId, track: C.track, start: vStart, length: fineTick(vEnd - vStart),
    offset: fineTick(vStart - convStart), gain: C.gain, mute: C.mute,
    fadeIn: leftNeeded ? xl : C.fadeIn, fadeInShape: leftNeeded ? 'log' : C.fadeInShape,
    fadeOut: rightNeeded ? xr : C.fadeOut, fadeOutShape: rightNeeded ? 'log' : C.fadeOutShape
  };
  const ops = [];
  if (leftNeeded) {
    ops.push({ type: 'clip/update', clips: [{ id: C.id, length: fineTick(A + xl / 2 - C.start), fadeOut: xl, fadeOutShape: 'log', fadeIn: Math.max(0, Math.min(C.fadeIn, fineTick(A + xl / 2 - C.start - xl))) }] });
  } else {
    ops.push({ type: 'clip/remove', ids: [C.id] });
  }
  const add = [converted];
  if (rightNeeded) {
    const start = fineTick(B - xr / 2);
    add.push({
      id: ids.tail, kind: 'audio', refId: C.refId, track: C.track, start, length: fineTick(cEnd - start), offset: fineTick(C.offset + (start - C.start)),
      gain: C.gain, mute: C.mute, fadeIn: xr, fadeInShape: 'log', fadeOut: C.fadeOut, fadeOutShape: C.fadeOutShape
    });
  }
  ops.push({ type: 'clip/add', clips: add });
  const secs = (job.range.end - job.range.start).toFixed(2);
  return {
    ops, already: false, clipIds: { converted: converted.id, ...(rightNeeded && { tail: ids.tail }) },
    summary: `Replaced ${secs} s of track ${C.track + 1} with the converted voice (${leftNeeded ? 'crossfaded in' : 'from the start of the clip'}, ${rightNeeded ? 'crossfaded out' : 'to the end of the clip'}); the original audio is untouched and one undo restores it.`
  };
}

/**
 * Both stems of a vocal separation at the position of the clip they were made from, the original kept but muted (so
 * nothing is counted twice and undo brings back the original): one batch, one undo step. The stem clips copy the source
 * clip's start, offset, length, rate, gain and fades, so the stems play exactly where the source plays, on two new tracks.
 * @returns { ops, already, clipIds, summary }
 */
export function planStemPlacement({ project, clipId, jobId, stems, sourceId }) {
  const base = `vs-${idPart(jobId)}`;
  const ids = { vocals: `${base}-v`, accompaniment: `${base}-a` };
  const clips = project.playlist.clips;
  if (clips.some((c) => c.id === ids.vocals)) return { ops: [], already: true, clipIds: ids, summary: 'These stems are already in the song.' };
  const C = clips.find((c) => c.id === clipId);
  if (!C) fail(`Clip ${clipId} not found in the project`);
  if (C.kind !== 'audio') fail('Only audio clips can be split into stems');
  if (sourceId && C.refId !== sourceId) fail(`Clip ${clipId} doesn't play the separated recording`);
  // muting the source would silence master-track sections that play it (they read the source track, not the stems)
  const srcTrack = project.playlist.tracks[C.track]?.id;
  if (clips.some((s) => s.kind === 'section' && s.refId === srcTrack && s.offset < C.start + C.length && s.offset + s.length > C.start)) {
    fail('A master-track section plays this clip: muting it would silence the comp. Place the stems by hand, or re-comp from the stem tracks');
  }
  const n = project.playlist.tracks.length;
  if (n + 2 > MAX_TRACKS) fail(`The project has ${n} tracks: placing the stems needs 2 more (max ${MAX_TRACKS})`);
  const nameOf = (kind) => `${kind === 'vocals' ? 'Vocals' : 'Accompaniment'} ${project.playlist.tracks[C.track]?.name ? `(${project.playlist.tracks[C.track].name})` : ''}`.trim();
  const copy = (kind, track) => ({
    id: ids[kind], kind: 'audio', refId: stems[kind], track, start: C.start, length: C.length, offset: C.offset, rate: C.rate, gain: C.gain,
    mute: false, fadeIn: C.fadeIn, fadeInShape: C.fadeInShape, fadeOut: C.fadeOut, fadeOutShape: C.fadeOutShape
  });
  const ops = [
    { type: 'clip/update', clips: [{ id: C.id, mute: true }] },
    { type: 'clip/add', clips: [copy('vocals', n), copy('accompaniment', n + 1)] },
    { type: 'track/update', index: n, patch: { name: nameOf('vocals') } },
    { type: 'track/update', index: n + 1, patch: { name: nameOf('accompaniment') } }
  ];
  return {
    ops, already: false, clipIds: ids,
    summary: `Placed the vocals on track ${n + 1} and the accompaniment on track ${n + 2} exactly where the source clip plays, and muted the source clip (unmute it, or undo, to get it back).`
  };
}

/** planReplacement from the result of a finished conversion (voiceConvert.js). */
export const planReplacementFor = (project, clipId, r) => planReplacement({
  project, clipId, job: { jobId: r.jobId, sourceId: r.source.id, sampleId: r.sample.id, range: r.range, span: { start: r.start, end: r.end } }
});
