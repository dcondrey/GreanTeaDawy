// Small filesystem helpers shared by the stores.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** Write a file atomically: a crash or power loss mid-write never leaves a truncated file behind. */
export async function writeFileAtomic(file, data, { mode } = {}) {
  await writeFileDurable(file, data, { mode });
}

/**
 * Like writeFileAtomic, but the data is on disk before the rename and the rename is on disk after it, so a power
 * loss leaves either the old file or the new one. abort() is asked before the rename (e.g. "was it deleted?").
 */
export async function writeFileDurable(file, data, { mode, abort } = {}) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fh = await fs.open(tmp, 'w', mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (abort?.()) {
      await fs.rm(tmp, { force: true });
      return false;
    }
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  await syncDir(path.dirname(file));
  return true;
}

// Directory fsync makes a rename durable on Linux/macOS; Windows can't open a directory, which is fine to skip.
async function syncDir(dir) {
  let fh;
  try {
    fh = await fs.open(dir, 'r');
    await fh.sync();
  } catch (e) {
    if (!['EISDIR', 'EPERM', 'EACCES', 'EINVAL', 'ENOTSUP'].includes(e.code)) throw e;
  } finally {
    await fh?.close();
  }
}

/** Constant-time string comparison (for secrets). */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
