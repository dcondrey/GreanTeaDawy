// ADM (ITU-R BS.2076) import: reads the `chna` + `axml` chunks of a BW64/ADM file into per-track object positions and
// turns them into project ops. The writing side is in spatial.js (buildAdmXml / admChna).
import { uid } from './ids.js';
import { PPQ, STEP, MAX_INSERTS, MAX_TRACKS, ticksPerBar } from './constants.js';
import { normalizeInsertSpatial, spatialToNorm, spatialObjects, MAX_SPATIAL_OBJECTS } from './spatial.js';

const MAX_ELEMENTS = 200000;
const MAX_DEPTH = 64;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => (s.includes('&') ? s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return Object.hasOwn(ENTITIES, e) ? ENTITIES[e] : m;
  const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
}) : s);

/**
 * Minimal XML reader (elements, attributes, text; no DTDs or custom entities): { name, attrs, kids, text } with namespace
 * prefixes dropped. Markup is scanned with indexOf and a sticky regex, so every position is looked at once: input made of
 * unterminated comments or tags fails at the first one instead of rescanning the rest of the file for each.
 */
function parseXml(xml) {
  const root = { name: '', attrs: {}, kids: [], text: '' };
  const stack = [root];
  const tag = /<(\/?)(?:[\w.-]+:)?([\w.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
  const attr = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const skipTo = (from, end) => {
    const at = xml.indexOf(end, from);
    if (at < 0) throw new Error('Malformed ADM XML');
    return at;
  };
  let count = 0;
  for (let i = 0; i < xml.length;) {
    const top = stack[stack.length - 1];
    const lt = xml.indexOf('<', i);
    if (lt !== i) {
      top.text += unescapeXml(xml.slice(i, lt < 0 ? xml.length : lt));
      if (lt < 0) break;
      i = lt;
    }
    if (xml.startsWith('<!--', i)) i = skipTo(i + 4, '-->') + 3;
    else if (xml.startsWith('<?', i)) i = skipTo(i + 2, '?>') + 2;
    else if (xml.startsWith('<![CDATA[', i)) {
      const end = skipTo(i + 9, ']]>');
      top.text += xml.slice(i + 9, end);
      i = end + 3;
    } else if (xml.startsWith('<!', i)) i = skipTo(i + 2, '>') + 1;
    else {
      tag.lastIndex = i;
      const m = tag.exec(xml);
      if (!m) throw new Error('Malformed ADM XML');
      i = tag.lastIndex;
      if (m[1]) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      if (++count > MAX_ELEMENTS || stack.length > MAX_DEPTH) throw new Error('ADM metadata is too large or too deeply nested');
      const el = { name: m[2], attrs: {}, kids: [], text: '' };
      for (let at; (at = attr.exec(m[3]));) el.attrs[at[1].replace(/^.*:/, '')] = unescapeXml(at[2] ?? at[3]);
      top.kids.push(el);
      if (!m[4]) stack.push(el);
    }
  }
  return root;
}

const kids = (el, name) => el.kids.filter((k) => k.name === name);
const kid = (el, name) => el.kids.find((k) => k.name === name);
const txt = (el) => (el ? el.text.trim() : '');
/** ADM times: hh:mm:ss.fff, or hh:mm:ss.N`S`D (N/D seconds after the whole seconds, BS.2076-2). */
export const admSeconds = (t) => {
  const m = /^(-?)(\d+):(\d+):(\d+)(?:\.(\d+)(?:S(\d+))?)?/.exec(t || '');
  if (!m) return 0;
  const frac = m[5] === undefined ? 0 : m[6] ? Number(m[5]) / (Number(m[6]) || 1) : Number(`0.${m[5]}`);
  return (m[1] ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]) + frac);
};

const rad = Math.PI / 180;
const wrap = (ref, a) => ref + ((((a - ref) % 360) + 360) % 360);
// BS.2127 section 10 sectors, anticlockwise from the right surround: [azimuth, x, y]
const SECTORS = [[0, 0, 1], [-30, 1, 1], [-110, 1, -1], [110, -1, -1], [30, -1, 1]];

/**
 * ADM polar position (azimuth anticlockwise, elevation up, distance) to the Cartesian cube, exactly as ITU-R BS.2127
 * section 10 maps it: the loudspeaker azimuths (±30°, ±110°) land on the cube corners, which polarToPosition (a plain
 * projection used for MCP input) does not do.
 */
export function admPolarToCart(az, el, distance = 1) {
  const top = Math.abs(el) > 30;
  const elTilde = top ? 45 + (45 * (Math.abs(el) - 30)) / 60 : (45 * el) / 30;
  const z = top ? distance * Math.sign(el) : Math.tan(elTilde * rad) * distance;
  const r = top ? distance * Math.tan((90 - elTilde) * rad) : distance;
  let at = 0;
  for (let i = 0; i < SECTORS.length; i++) {
    if (wrap(SECTORS[(i + 1) % SECTORS.length][0], az) <= wrap(SECTORS[(i + 1) % SECTORS.length][0], SECTORS[i][0]) + 1e-9) { at = i; break; }
  }
  const [leftAz, lx, ly] = SECTORS[at];
  const [rightAz, rx, ry] = SECTORS[(at + 1) % SECTORS.length];
  const relLeft = wrap(rightAz, leftAz);
  const mid = (relLeft + rightAz) / 2;
  const gainR = 0.5 + (0.5 * Math.tan((wrap(rightAz, az) - mid) * rad)) / Math.tan((rightAz - mid) * rad);
  const p = (Math.atan2(gainR, 1 - gainR) * 2) / Math.PI;
  return { x: r * (lx + (rx - lx) * p), y: r * (ly + (ry - ly) * p), z };
}

// common-definition front channels are not described in the file itself
const COMMON_NAMES = { AC_00010001: 'Front Left', AC_00010002: 'Front Right', AC_00010003: 'Front Centre', AC_00010004: 'LFE' };

const ID_ATTR = {
  audioObject: 'audioObjectID', audioChannelFormat: 'audioChannelFormatID', audioStreamFormat: 'audioStreamFormatID',
  audioTrackFormat: 'audioTrackFormatID', audioTrackUID: 'UID'
};

function indexById(root) {
  const idx = Object.fromEntries(Object.keys(ID_ATTR).map((k) => [k, new Map()]));
  const walk = (el) => {
    for (const k of el.kids) {
      const attr = ID_ATTR[k.name];
      if (attr && k.attrs[attr] && !idx[k.name].has(k.attrs[attr])) idx[k.name].set(k.attrs[attr], k);
      walk(k);
    }
  };
  walk(root);
  return idx;
}

/** The `chna` chunk: [{ track (1-based), uid, trackFormat, packFormat }]. */
export function parseChna(chna) {
  if (chna.length < 4) throw new Error('Malformed chna chunk');
  const v = new DataView(chna.buffer, chna.byteOffset, chna.byteLength);
  const n = Math.min(v.getUint16(2, true), Math.floor((chna.length - 4) / 40));
  const str = (o, len) => String.fromCharCode(...chna.subarray(o, o + len)).replace(/\0.*$/s, '').trim();
  return Array.from({ length: n }, (_, i) => {
    const o = 4 + i * 40;
    return { track: v.getUint16(o, true), uid: str(o + 2, 12), trackFormat: str(o + 14, 14), packFormat: str(o + 28, 11) };
  });
}

function parseBlock(b) {
  const pos = {};
  for (const p of kids(b, 'position')) pos[(p.attrs.coordinate || '').toUpperCase()] = parseFloat(txt(p));
  const get = (k) => (Number.isFinite(pos[k]) ? pos[k] : 0);
  const cartesian = txt(kid(b, 'cartesian')) === '1' || 'X' in pos;
  const place = cartesian
    ? { x: get('X'), y: get('Y'), z: get('Z') }
    : admPolarToCart(get('AZIMUTH'), get('ELEVATION'), 'DISTANCE' in pos ? pos.DISTANCE : 1);
  const { x, y, z } = normalizeInsertSpatial(place);
  const jp = kid(b, 'jumpPosition');
  return { start: admSeconds(b.attrs.rtime), duration: admSeconds(b.attrs.duration), x, y, z, jump: !!jp && txt(jp) === '1' && !(Number(jp.attrs.interpolationLength) > 0) };
}

/**
 * Read ADM metadata. `axml`: the XML text, `chna`: the chunk bytes. Returns { title, tracks, skipped } where every WAV
 * track (0-based `channel`) is an `object` with timed positions (seconds, x/y/z as in spatial.js) or a `bed` channel
 * with a stereo `pan` taken from its speaker label. HOA, binaural and matrix tracks are counted in `skipped`.
 */
export function parseAdm(axml, chna) {
  if (!chna) throw new Error('Not an ADM file: it has no chna chunk');
  const root = parseXml(axml);
  const idx = indexById(root);
  const programme = (function find(el) { for (const k of el.kids) { if (k.name === 'audioProgramme') return k; const f = find(k); if (f) return f; } return null; })(root);
  const objectOf = new Map();
  for (const o of idx.audioObject.values()) for (const ref of kids(o, 'audioTrackUIDRef')) objectOf.set(txt(ref), o);
  const tracks = [];
  let skipped = 0;
  const seen = new Set();
  // Rows may share formats, so together they may look into no more elements than the XML may hold: a small chna that
  // points thousands of tracks at one huge channel format must not multiply the parse (and the automation made from it).
  let budget = MAX_ELEMENTS;
  const look = (el) => {
    if (el && (budget -= el.kids.length) < 0) throw new Error('ADM metadata is too large');
    return el;
  };
  for (const row of parseChna(chna)) {
    if (row.track < 1) continue;
    if (seen.has(row.track)) { skipped++; continue; } // a track carrying several UIDs (time-shared): the first one wins
    seen.add(row.track);
    const tf = look(idx.audioTrackFormat.get(row.trackFormat));
    const sf = tf && look(idx.audioStreamFormat.get(txt(kid(tf, 'audioStreamFormatIDRef'))));
    // AT_00030001_01 → AC_00030001 when the stream format is missing
    const cfId = (sf && txt(kid(sf, 'audioChannelFormatIDRef'))) || row.trackFormat.replace(/^AT_(\w{8}).*$/, 'AC_$1');
    const cf = look(idx.audioChannelFormat.get(cfId));
    const type = cf?.attrs.typeLabel || /^AC_(\d{4})/.exec(cfId)?.[1] || '0001';
    const common = Object.hasOwn(COMMON_NAMES, cfId) ? COMMON_NAMES[cfId] : undefined;
    const names = [objectOf.get(row.uid)?.attrs.audioObjectName, cf?.attrs.audioChannelFormatName, common];
    const name = (type === '0003' ? names : [names[2], names[1], names[0]]).find(Boolean) || `Track ${row.track}`;
    const channel = row.track - 1;
    if (type === '0003' && !cf) skipped++; // an object track without its channel format has no positions
    else if (type === '0003') {
      const blocks = kids(cf, 'audioBlockFormat').map((b) => parseBlock(look(b))).sort((p, q) => p.start - q.start);
      tracks.push({ channel, name, kind: 'object', blocks: blocks.length ? blocks : [{ start: 0, duration: 0, x: 0, y: 1, z: 0, jump: true }] });
    } else if (type === '0001') {
      const label = /^[A-Z]([+-]\d+)/.exec(txt(kid(look(kid(cf || { kids: [] }, 'audioBlockFormat')) || { kids: [] }, 'speakerLabel')));
      const pan = common ? (cfId.endsWith('1') ? -1 : cfId.endsWith('2') ? 1 : 0) : label ? Math.round(-Math.sin((Number(label[1]) * Math.PI) / 180) * 100) / 100 : 0;
      tracks.push({ channel, name, kind: 'bed', pan: Math.max(-1, Math.min(1, pan)) });
    } else skipped++;
  }
  tracks.sort((a, b) => a.channel - b.channel);
  return { title: programme?.attrs.audioProgrammeName || '', tracks, skipped };
}

/** Position keyframes in ticks: a glide arrives at the end of its block, a jump steps at its start. */
function keyframes(blocks, tps, maxTick) {
  const pts = [];
  blocks.forEach((b, i) => {
    const t = Math.min(maxTick, Math.round(b.start * tps));
    const at = (tick) => pts.push({ t: Math.min(maxTick, tick), x: b.x, y: b.y, z: b.z });
    if (i === 0 || b.jump) {
      const prev = pts[pts.length - 1];
      if (prev && prev.t < t) pts.push({ ...prev, t: t - 1 }); // hold the old place until the step
      at(t);
    }
    if (!b.jump && b.duration > 0) at(Math.round((b.start + b.duration) * tps));
  });
  // a run of identical positions only needs its first and last point
  return pts.filter((p, i) => {
    const a = pts[i - 1];
    const c = pts[i + 1];
    const same = (q) => q && q.x === p.x && q.y === p.y && q.z === p.z;
    return !(same(a) && same(c));
  });
}

/**
 * Ops that bring parsed ADM tracks into a project: every track becomes an audio clip on its own playlist track, played
 * through its own mixer insert (objects: a 3D object with x/y/z automation clips; bed channels: a panned insert).
 * `samples` maps a WAV channel index to { id, seconds } (the mono sample made from it).
 */
export function admImportOps(project, adm, samples, { startBar = 1 } = {}) {
  const tracks = adm.tracks.filter((t) => samples[t.channel]);
  const objects = tracks.filter((t) => t.kind === 'object');
  if (!tracks.length) throw new Error('Nothing to import: no object or bed tracks were found');
  if (spatialObjects(project).length + objects.length > MAX_SPATIAL_OBJECTS) throw new Error(`A project holds at most ${MAX_SPATIAL_OBJECTS} 3D objects`);
  if (project.mixer.length + tracks.length > MAX_INSERTS) throw new Error(`Not enough mixer inserts for ${tracks.length} tracks (max ${MAX_INSERTS})`);
  const tps = (project.bpm / 60) * PPQ;
  const start = Math.round((startBar - 1) * ticksPerBar(project));
  const firstInsert = project.mixer.length;
  const firstTrack = project.playlist.tracks.length;
  const plan = tracks.map((t, i) => {
    const length = Math.max(STEP, Math.round(samples[t.channel].seconds * tps));
    const frames = t.kind === 'object' ? keyframes(t.blocks, tps, length) : [];
    const axes = [['spatialX', 'x'], ['spatialY', 'y'], ['spatialZ', 'z']].filter(([, a]) => new Set(frames.map((f) => Math.round(f[a] * 1000))).size > 1);
    return { t, insert: firstInsert + i, length, frames, axes };
  });
  const autoTracks = plan.reduce((n, p) => n + p.axes.length, 0);
  if (firstTrack + plan.length + autoTracks > MAX_TRACKS) throw new Error(`Not enough playlist tracks (max ${MAX_TRACKS}): import fewer tracks`);
  const ops = [];
  if (objects.length && !project.spatial?.enabled) ops.push({ type: 'project/update', patch: { spatial: { ...project.spatial, enabled: true } } });
  ops.push({ type: 'mixer/add', count: plan.length }, { type: 'track/add', count: plan.length + autoTracks });
  let next = firstTrack + plan.length;
  plan.forEach(({ t, insert, length, frames, axes }, i) => {
    const first = frames[0];
    ops.push(
      { type: 'mixer/update', index: insert, patch: t.kind === 'object' ? { name: t.name, spatial: { ...normalizeInsertSpatial(first), enabled: true } } : { name: t.name, pan: t.pan } },
      { type: 'track/update', index: firstTrack + i, patch: { name: t.name } },
      { type: 'clip/add', clips: [{ id: uid('clip'), kind: 'audio', refId: samples[t.channel].id, track: firstTrack + i, start, length, insert }] }
    );
    for (const [param, axis] of axes) {
      const id = uid('auto');
      const span = length;
      const points = frames.map((f) => ({ t: f.t, v: Math.round(spatialToNorm(param, f[axis]) * 10000) / 10000 }));
      ops.push(
        { type: 'automation/add', automation: { id, name: `${t.name} 3D ${axis.toUpperCase()}`, target: { type: 'mixer', index: insert, param }, length: span, points } },
        { type: 'clip/add', clips: [{ id: uid('clip'), kind: 'automation', refId: id, track: next++, start, length: span }] }
      );
    }
  });
  return ops;
}
