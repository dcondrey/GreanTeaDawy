// WAV (RIFF) encode / decode, pure JS (works in Node and the browser). Reads RIFF, RF64 and BW64 (files over 4 GB,
// ITU-R BS.2088); encodeWav writes BW64 with { rf64: true }.

const tagAt = (bytes, o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);

/**
 * Walk a RIFF/RF64/BW64 file: { fmt, data: { offset, size }, chunks }. `chunks` maps every other chunk id (chna, axml,
 * bext…) to a view of its bytes (first occurrence, no copy). Sizes come from the `ds64` chunk when a field is 0xFFFFFFFF.
 */
export function readWav(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = bytes.length >= 12 ? tagAt(bytes, 0) : '';
  if (!['RIFF', 'RF64', 'BW64'].includes(magic) || tagAt(bytes, 8) !== 'WAVE') throw new Error('Not a WAV file');
  let pos = 12;
  let fmt = null;
  let data = null;
  let dataSize64 = null;
  const chunks = {};
  while (pos + 8 <= bytes.length) {
    const id = tagAt(bytes, pos);
    let size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (id === 'ds64' && size >= 16) dataSize64 = Number(view.getBigUint64(body + 8, true));
    else if (id === 'fmt ') {
      let formatTag = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      if (formatTag === 0xfffe && size >= 40) formatTag = view.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE
      fmt = { formatTag, channels, sampleRate, bitsPerSample };
    } else if (id === 'data') {
      if (size === 0xffffffff && dataSize64 !== null) size = dataSize64;
      data = { offset: body, size: Math.min(size, bytes.length - body) };
    } else if (!(id in chunks)) {
      chunks[id] = bytes.subarray(body, Math.min(body + size, bytes.length));
    }
    pos = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV is missing fmt or data chunk');
  return { bytes, view, fmt, data, chunks };
}

/**
 * Decode a PCM/float WAV file.
 * Returns { sampleRate, channels: Float32Array[], bitsPerSample, format: 'pcm' | 'float' }.
 */
/** maxSeconds: decode only the beginning (bounded memory for analysis of long files); totalFrames is still reported. */
export function decodeWav(input, { maxSeconds = Infinity } = {}) {
  const { bytes, view, fmt, data } = readWav(input);
  const { formatTag, channels, sampleRate, bitsPerSample } = fmt;
  const isFloat = formatTag === 3;
  if (!(formatTag === 1 || isFloat)) throw new Error(`Unsupported WAV encoding (format tag ${formatTag})`);
  if (!channels || !sampleRate) throw new Error('Invalid WAV header');
  const bps = bitsPerSample / 8;
  const totalFrames = Math.floor(data.size / (bps * channels));
  const frames = Math.min(totalFrames, Number.isFinite(maxSeconds) ? Math.floor(maxSeconds * sampleRate) : totalFrames);
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  let o = data.offset;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      let v;
      if (isFloat) v = bitsPerSample === 64 ? view.getFloat64(o, true) : view.getFloat32(o, true);
      else if (bitsPerSample === 16) v = view.getInt16(o, true) / 32768;
      else if (bitsPerSample === 24) {
        let x = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
        if (x & 0x800000) x -= 0x1000000;
        v = x / 8388608;
      } else if (bitsPerSample === 32) v = view.getInt32(o, true) / 2147483648;
      else if (bitsPerSample === 8) v = (bytes[o] - 128) / 128;
      else throw new Error(`Unsupported WAV bit depth ${bitsPerSample}`);
      out[c][i] = v;
      o += bps;
    }
  }
  return { sampleRate, channels: out, bitsPerSample, format: isFloat ? 'float' : 'pcm', totalFrames };
}

/**
 * Encode float channels as PCM WAV (16 or 24 bit). 16-bit output gets TPDF dither by default (±1 LSB triangular
 * noise, seeded so encodes are reproducible): truncating quiet fades and reverb tails to 16 bits otherwise leaves
 * audible distortion. Pass { dither: false } for bit-exact output (tests, already-dithered audio).
 * More than two channels (or a `channelMask`) are written as WAVE_FORMAT_EXTENSIBLE with that speaker mask (0 = no
 * speaker assignment, e.g. ADM object tracks). `chunks` ([{ id, data: Uint8Array }]) go between fmt and data
 * (Broadcast Wave `bext`, ADM `chna`/`axml`). `rf64` writes a BW64 file (a `ds64` chunk carries 64-bit sizes) and lifts
 * the 4 GB limit. Returns a Uint8Array.
 */
export function encodeWav(channels, sampleRate, { bitDepth = 16, dither = bitDepth === 16, seed = 0, channelMask, chunks = [], rf64 = false } = {}) {
  if (bitDepth !== 16 && bitDepth !== 24) throw new Error('bitDepth must be 16 or 24');
  const ch = channels.length;
  const len = channels[0]?.length || 0;
  const bytes = bitDepth / 8;
  const dataSize = len * ch * bytes;
  const extensible = ch > 2 || channelMask !== undefined;
  const fmtSize = extensible ? 40 : 16;
  const extra = chunks.reduce((a, c) => a + 8 + c.data.length + (c.data.length % 2), 0);
  const ds = rf64 ? 36 : 0; // ds64 chunk
  const head = 12 + ds + 8 + fmtSize + extra + 8;
  if (!rf64 && head + dataSize > 0xffffffff) throw new Error('WAV would exceed 4 GB: render a shorter part or fewer channels');
  const pad = dataSize % 2; // RIFF chunks are word-aligned (odd sizes: 24-bit mono with an odd frame count)
  const buf = new Uint8Array(head + dataSize + pad);
  const v = new DataView(buf.buffer);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i); };
  const riffSize = head - 8 + dataSize + pad;
  w(0, rf64 ? 'BW64' : 'RIFF'); v.setUint32(4, rf64 ? 0xffffffff : riffSize, true); w(8, 'WAVE');
  if (rf64) {
    w(12, 'ds64'); v.setUint32(16, 28, true);
    v.setBigUint64(20, BigInt(riffSize), true); v.setBigUint64(28, BigInt(dataSize), true); v.setBigUint64(36, BigInt(len), true);
  }
  const f = 12 + ds;
  w(f, 'fmt '); v.setUint32(f + 4, fmtSize, true); v.setUint16(f + 8, extensible ? 0xfffe : 1, true); v.setUint16(f + 10, ch, true);
  v.setUint32(f + 12, sampleRate, true); v.setUint32(f + 16, sampleRate * ch * bytes, true); v.setUint16(f + 20, ch * bytes, true); v.setUint16(f + 22, bitDepth, true);
  let o = f + 24;
  if (extensible) {
    v.setUint16(o, 22, true); // cbSize
    v.setUint16(o + 2, bitDepth, true); // valid bits
    v.setUint32(o + 4, (channelMask ?? 0) >>> 0, true);
    // KSDATAFORMAT_SUBTYPE_PCM 00000001-0000-0010-8000-00aa00389b71
    buf.set([1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71], o + 8);
    o += 24;
  }
  for (const c of chunks) {
    w(o, c.id); v.setUint32(o + 4, c.data.length, true);
    buf.set(c.data, o + 8);
    o += 8 + c.data.length + (c.data.length % 2);
  }
  w(o, 'data'); v.setUint32(o + 4, rf64 ? 0xffffffff : dataSize, true);
  o += 8;
  // a different seed per file (e.g. per stem) keeps the dither of summed stems uncorrelated
  let state = (0x2545f491 ^ Math.imul(seed + 1, 0x9e3779b1)) || 1;
  const rand = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      const x = channels[c][i];
      const s = Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0;
      if (bitDepth === 24) {
        const q = Math.round(s * 8388607);
        buf[o] = q & 255; buf[o + 1] = (q >> 8) & 255; buf[o + 2] = (q >> 16) & 255;
        o += 3;
      } else {
        const d = dither ? rand() - rand() : 0; // triangular PDF in (-1, 1) LSB
        v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(s * 32767 + d))), true);
        o += 2;
      }
    }
  }
  return buf;
}

/**
 * Mono WAVs of the chosen channels (0-based), copied byte for byte: no float round trip, so 16/24/32-bit PCM and float
 * files keep their exact samples. Returns Uint8Array[] in the order of `indices`.
 */
export function splitWavChannels(input, indices) {
  const { bytes, fmt, data } = readWav(input);
  const { formatTag, channels, sampleRate, bitsPerSample } = fmt;
  if (!(formatTag === 1 || formatTag === 3) || !channels || !sampleRate || bitsPerSample < 8 || bitsPerSample % 8) throw new Error('Unsupported WAV encoding');
  const bps = bitsPerSample / 8;
  const frames = Math.floor(data.size / (bps * channels));
  if (frames * bps + 44 > 0xffffffff) throw new Error('Channel too long for a WAV');
  return indices.map((ch) => {
    if (!Number.isInteger(ch) || ch < 0 || ch >= channels) throw new Error(`WAV has no channel ${ch + 1}`);
    const size = frames * bps;
    const out = new Uint8Array(44 + size + (size % 2));
    const v = new DataView(out.buffer);
    out.set([82, 73, 70, 70], 0); v.setUint32(4, out.length - 8, true); out.set([87, 65, 86, 69, 102, 109, 116, 32], 8);
    v.setUint32(16, 16, true); v.setUint16(20, formatTag, true); v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * bps, true); v.setUint16(32, bps, true); v.setUint16(34, bitsPerSample, true);
    out.set([100, 97, 116, 97], 36); v.setUint32(40, size, true);
    const stride = channels * bps;
    for (let i = 0, src = data.offset + ch * bps, dst = 44; i < frames; i++, src += stride, dst += bps) {
      for (let b = 0; b < bps; b++) out[dst + b] = bytes[src + b];
    }
    return out;
  });
}
