// Scripts, lyrics and speaker marks → turns. Understands bracketed speaker labels ([Ana] …, Ana: …, <v Ana> …), timestamps
// (mm:ss.xx, h:mm:ss, 12.5s, [mm:ss.xx] lyrics lines), SRT/VTT cues and bare speaker-change marks (`1:12.5 Ben`).

export const MAX_SCRIPT_CHARS = 1_000_000;
export const MAX_TURNS = 20_000;
const MAX_LABEL = 60;
const META_TAG = /^(ar|ti|al|au|by|re|ve|length|offset|la):/i;
const CLOCK = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,6}))?$/;
const SECONDS = /^(\d{1,6}(?:\.\d{1,6})?)s$/i;
// a leading timestamp: [mm:ss.xx] or a bare clock value / seconds; bare numbers need the `s` so "42 apples" stays text
const LEAD_TIME = /^\s*(?:\[\s*([^\]]{1,24}?)\s*\]|(\d{1,3}(?::\d{1,2}){1,2}(?:[.,]\d{1,6})?|\d{1,6}(?:\.\d{1,6})?s))(?=\s|$|-|–)/;
const RANGE_SEP = /^\s*(?:-->|--|–|-|to)\s*/;
const LEAD_BRACKET = /^\s*\[([^\]]{1,80})\]/;
const LEAD_VOICE = /^\s*<v(?:\.[\w.-]+)?\s+([^>]{1,80})>/i;
const LEAD_NAME = /^\s*([^\s:[\]<>0-9][^:[\]<>]{0,58}?):(?=\s|$)/;
const CLOSE_TAGS = /<\/?(?:v|c|i|b|u)(?:\.[\w.-]+)?>/gi;

/** Seconds from "1:02.5", "01:02:03,250" or "12.5s"; null when it isn't a time. */
export function parseTimestamp(s) {
  const t = String(s).trim();
  const sec = SECONDS.exec(t);
  if (sec) return Number(sec[1]);
  const m = CLOCK.exec(t);
  if (!m) return null;
  const secs = Number(m[3]);
  const mins = Number(m[2]);
  if (secs > 59 || (m[1] !== undefined && mins > 59)) return null;
  return Number(m[1] || 0) * 3600 + mins * 60 + secs + (m[4] ? Number(`0.${m[4]}`) : 0);
}

const cleanLabel = (s) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
// "Name:" is a speaker only when it looks like a name: up to three short words, no sentence punctuation
const looksLikeName = (s) => s.split(' ').length <= 3 && !/[.!?,;]/.test(s);

/**
 * Parse a script. Returns { turns: [{ speaker, start, end, text, line }], speakers, timed }:
 * - `speaker` is the last label seen (null before the first one); a line without a label continues that speaker.
 * - `start` / `end` are seconds or null. A turn with a start but no end runs to the next turn (or the end of the audio);
 *   `timed` is true when every turn has a start.
 * Put a time first ("0:12 Ana: …", "[0:12.5] …", "0:12 --> 0:15") or right after a [Label] ("[Ana] 0:12 …"); after a
 * "Name:" label a bare clock value is text ("Ana: 10:30 is late") unless it is bracketed or starts a range. A line holding only a label ("[Ana]") starts a turn that the following lines fill in;
 * a time and a bracketed label alone ("1:12.5 [Ben]") mark a speaker change and keep an empty text.
 */
export function parseScript(input) {
  const text = String(input ?? '');
  if (text.length > MAX_SCRIPT_CHARS) throw new Error(`Script is too long (over ${MAX_SCRIPT_CHARS} characters)`);
  const turns = [];
  let open = null; // the turn that following plain lines continue
  let pending = null; // a cue time seen on its own line (SRT/VTT), for the next text
  let speaker = null;
  let isVtt = false;
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);

  const timeAt = (rest) => {
    const m = LEAD_TIME.exec(rest);
    const v = m && parseTimestamp(m[1] ?? m[2]);
    return v === null || v === undefined ? null : { v, len: m[0].length, bracketed: m[1] !== undefined };
  };
  const push = (t) => {
    if (turns.length >= MAX_TURNS) throw new Error(`Script has too many turns (over ${MAX_TURNS})`);
    turns.push(t);
    return t;
  };

  for (let n = 0; n < lines.length; n++) {
    let rest = lines[n].replace(CLOSE_TAGS, (m) => (/^<v/i.test(m) ? m : ''));
    if (!rest.trim()) { open = null; pending = null; continue; }
    if (n === 0 && /^WEBVTT/.test(rest)) { isVtt = true; continue; }
    if (isVtt && /^\s*(NOTE|STYLE|REGION)\b/.test(rest)) { while (n + 1 < lines.length && lines[n + 1].trim()) n++; continue; }
    if (/^\d+\s*$/.test(rest) && /-->/.test(lines[n + 1] || '')) continue; // SRT cue number
    const meta = /^\s*\[([^\]]{1,40})\]\s*$/.exec(rest);
    if (meta && META_TAG.test(meta[1])) continue;

    let start = null;
    let end = null;
    let label = null;
    let named = false; // the label was a "Name:" (a clock time after it is more likely part of the sentence)
    const first = timeAt(rest);
    if (first) {
      start = first.v;
      rest = rest.slice(first.len);
      const sep = RANGE_SEP.exec(rest);
      const second = sep && timeAt(rest.slice(sep[0].length));
      if (second) { end = second.v; rest = rest.slice(sep[0].length + second.len); }
      // VTT cue settings; whitespace must separate them (a pattern that lets `\S+` run into the next setting backtracks
      // exponentially on a tail like "ab:ab:ab:… !")
      if (isVtt || end !== null) rest = rest.replace(/^\s*[a-z]+:\S+(?:\s+[a-z]+:\S+)*\s*$/i, '');
    }
    for (let guard = 0; guard < 3 && label === null; guard++) {
      const voice = LEAD_VOICE.exec(rest);
      const br = LEAD_BRACKET.exec(rest);
      const nm = LEAD_NAME.exec(rest);
      if (voice) { label = cleanLabel(voice[1]); rest = rest.slice(voice[0].length); }
      else if (br && parseTimestamp(br[1]) === null) { label = cleanLabel(br[1]); rest = rest.slice(br[0].length); }
      else if (nm && looksLikeName(cleanLabel(nm[1]))) { label = cleanLabel(nm[1]); named = true; rest = rest.slice(nm[0].length); }
      else break;
    }
    if (label !== null && start === null) {
      // after a "Name:" a time must be bracketed or open a range; after [Name] or <v Name> a clock time is a timestamp
      const after = timeAt(rest);
      const sep = after && RANGE_SEP.exec(rest.slice(after.len));
      const second = sep && timeAt(rest.slice(after.len + sep[0].length));
      if (after && (after.bracketed || second || !named)) {
        start = after.v;
        rest = rest.slice(after.len);
        if (second) { end = second.v; rest = rest.slice(sep[0].length + second.len); }
      }
    }
    const body = rest.trim();

    if (start === null && label === null) {
      if (open) open.text = open.text ? `${open.text} ${body}` : body;
      else open = push({ speaker, start: pending?.start ?? null, end: pending?.end ?? null, text: body, line: n + 1 });
      pending = null;
    } else if (!body && label === null && end !== null) {
      pending = { start, end }; // a cue header: the text is on the next lines
      open = null;
    } else {
      if (label !== null) speaker = label;
      if (start === null && pending) ({ start, end } = pending);
      open = push({ speaker, start, end, text: body, line: n + 1 });
      pending = null;
    }
  }

  const timed = turns.length > 0 && turns.every((t) => t.start !== null);
  if (timed && turns.some((t, i) => i && t.start < turns[i - 1].start)) throw new Error('Timestamps go backwards: list the turns in time order');
  for (const t of turns) if (t.end !== null && t.start !== null && t.end < t.start) throw new Error(`Line ${t.line}: the turn ends before it starts`);
  const kept = turns.filter((t) => t.text || t.start !== null);
  return { turns: kept, speakers: [...new Set(kept.map((t) => t.speaker).filter(Boolean))], timed: kept.length > 0 && kept.every((t) => t.start !== null) };
}

/**
 * Turns with times → non-overlapping-by-construction segments { speaker, start, end }. A turn without an end stops where the
 * next one starts (or at `duration`); times past the audio are clamped; empty or inverted turns are dropped.
 */
export function turnsToSegments(turns, duration = Infinity) {
  const out = [];
  turns.forEach((t, i) => {
    if (t.start === null || t.start === undefined || !t.speaker) return;
    const next = turns.slice(i + 1).find((u) => u.start !== null && u.start !== undefined);
    const start = Math.max(0, Math.min(t.start, duration));
    const end = Math.min(t.end ?? next?.start ?? duration, duration);
    if (end - start > 1e-3) out.push({ speaker: t.speaker, start, end });
  });
  return out;
}
