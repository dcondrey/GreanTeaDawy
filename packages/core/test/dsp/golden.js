// Serialise case results (nested objects, arrays, typed arrays) to JSON and compare them with a tolerance.
const TYPED = { Float32Array, Float64Array, Int32Array, Uint32Array, Uint8Array, Int16Array };

export function encode(v) {
  if (ArrayBuffer.isView(v)) {
    const f64 = Float64Array.from(v);
    return { $t: v.constructor.name, b64: Buffer.from(f64.buffer).toString('base64') };
  }
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)]));
  if (typeof v === 'number' && !Number.isFinite(v)) return { $n: String(v) };
  return v;
}

export function decode(v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === 'object') {
    if (v.$t) { const b = Buffer.from(v.b64, 'base64'); const f = new Float64Array(b.buffer, b.byteOffset, b.length / 8); return TYPED[v.$t].from(f); }
    if (v.$n) return Number(v.$n);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
  }
  return v;
}

/** First difference between got and want beyond the tolerance (relative to the largest |value| of an array), or null. */
export function diff(got, want, tol, path = '') {
  if (ArrayBuffer.isView(want)) {
    if (!ArrayBuffer.isView(got)) return `${path}: expected ${want.constructor.name}`;
    if (got.constructor !== want.constructor) return `${path}: ${got.constructor.name} vs ${want.constructor.name}`;
    if (got.length !== want.length) return `${path}: length ${got.length} vs ${want.length}`;
    let scale = 1e-30;
    for (const x of want) if (Number.isFinite(x)) scale = Math.max(scale, Math.abs(x));
    for (let i = 0; i < want.length; i++) {
      const a = got[i]; const b = want[i];
      if (Number.isNaN(b) ? !Number.isNaN(a) : Math.abs(a - b) > tol * Math.max(scale, 1e-6)) return `${path}[${i}]: ${a} vs ${b}`;
    }
    return null;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) return `${path}: array length ${got?.length} vs ${want.length}`;
    for (let i = 0; i < want.length; i++) { const d = diff(got[i], want[i], tol, `${path}[${i}]`); if (d) return d; }
    return null;
  }
  if (want && typeof want === 'object') {
    const keys = new Set([...Object.keys(want), ...Object.keys(got || {})]);
    for (const k of keys) { const d = diff(got?.[k], want[k], tol, `${path}.${k}`); if (d) return d; }
    return null;
  }
  if (typeof want === 'number' && typeof got === 'number') {
    if (Number.isNaN(want) ? Number.isNaN(got) : Math.abs(got - want) <= tol * Math.max(1, Math.abs(want))) return null;
    return `${path}: ${got} vs ${want}`;
  }
  return Object.is(got, want) ? null : `${path}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`;
}
