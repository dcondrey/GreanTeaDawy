// File-backed project store. Projects are JSON files in <dataDir>/projects, each owned by one user.
// All edits go through applyOps(); every change emits an 'ops' event used for live sync.
// Also keeps named versions (snapshots on disk) and a short undo history of Claude's (MCP) edits.
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { applyOps, prepareOps, normalizeProject, projectLimitError, createProjectFromTemplate, describeOps, uid } from '@greanteadawy/core';
import { httpError } from './errors.js';
import { writeFileAtomic, writeFileDurable } from './fsutil.js';

const SAVE_DELAY_MS = 400;
const MAX_VERSIONS = 50;
const MAX_UNDO = 30;


export class ProjectStore extends EventEmitter {
  /**
   * @param {string} dataDir
   * @param {{ saveDelay?: number, cache?: boolean }} opts  cache=false + saveDelay=0 is used by the
   *   standalone stdio MCP server so it never holds stale copies while the web server may also write.
   */
  constructor(dataDir, { saveDelay = SAVE_DELAY_MS, cache = true } = {}) {
    super();
    this.dataDir = dataDir;
    this.saveDelay = saveDelay;
    this.useCache = cache;
    this.dir = path.join(dataDir, 'projects');
    this.versionsDir = path.join(dataDir, 'versions');
    this.cache = new Map();
    this.timers = new Map();
    this.locks = new Map(); // projectId -> promise chain (serializes edits + writes)
    this.writes = new Map(); // projectId -> promise chain of file writes (each writes the newest copy, in order)
    this.failed = new Set(); // projects whose last debounced save failed: flush() retries them
    this.undo = new Map(); // projectId -> [{ project, revAfter, description, time }]
    // tombstones: deleted ids must never be resurrected by a late read or write (ids are never reused, so this grows
    // by one short string per deleted project)
    this.deleted = new Set();
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.mkdir(this.versionsDir, { recursive: true });
    return this;
  }

  file(id) {
    if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) throw httpError(400, 'Invalid project id');
    return path.join(this.dir, `${id}.json`);
  }

  /** Project metadata, newest first. ownerId filters to one user (undefined = all projects). */
  async list(ownerId) {
    const files = (await fs.readdir(this.dir)).filter((f) => f.endsWith('.json'));
    const out = [];
    for (const f of files) {
      try {
        const p = await this.get(f.slice(0, -5));
        if (ownerId === undefined || p.ownerId === ownerId) out.push(meta(p));
      } catch { /* skip unreadable files */ }
    }
    return out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  async get(id) {
    this.file(id); // validates the id before it is used as a cache key
    if (this.deleted.has(id)) throw httpError(404, `Project ${id} not found`);
    if (this.useCache && this.cache.has(id)) return this.cache.get(id);
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(this.file(id), 'utf8'));
    } catch (e) {
      if (e.status) throw e;
      throw httpError(404, `Project ${id} not found`);
    }
    const p = { ...normalizeProject(raw), ownerId: raw.ownerId || null };
    if (this.deleted.has(id)) throw httpError(404, `Project ${id} not found`); // deleted while reading
    // another read (or an edit) filled the cache while this one waited on disk: that copy is current
    if (this.useCache && this.cache.has(id)) return this.cache.get(id);
    this.cache.set(id, p);
    return p;
  }

  /** Like get(), but 404s unless the project belongs to `ownerId` (never reveals other users' projects). */
  async getOwned(id, ownerId) {
    const p = await this.get(id);
    if (!ownerId || p.ownerId !== ownerId) throw httpError(404, `Project ${id} not found`);
    return p;
  }

  async exists(id, ownerId) {
    try { await this.getOwned(id, ownerId); return true; } catch { return false; }
  }

  async create({ ownerId, name, bpm, key, template = 'default', project } = {}) {
    if (!ownerId) throw new Error('create() needs an ownerId');
    let p;
    if (project) {
      const tooBig = projectLimitError(project);
      if (tooBig) throw httpError(413, tooBig);
      p = normalizeProject({ ...project, id: uid('prj'), rev: 0 });
    } else {
      try {
        p = createProjectFromTemplate(template, { name, bpm, key });
      } catch (e) {
        throw httpError(400, e.message);
      }
    }
    if (name) p.name = String(name).slice(0, 100);
    const now = new Date().toISOString();
    p = { ...p, ownerId, createdAt: now, updatedAt: now };
    this.cache.set(p.id, p);
    await this.writeNow(p.id);
    this.emit('list-changed', ownerId);
    return p;
  }

  async duplicate(id, ownerId, name) {
    const src = await this.getOwned(id, ownerId);
    return this.create({ ownerId, project: JSON.parse(JSON.stringify(src)), name: name || `${src.name} (copy)` });
  }

  /**
   * Delete one of a user's projects, refusing to delete their last one. Deletes by the same user run one at a time,
   * so two at once can't both see "2 left" and leave none.
   */
  removeOwned(id, ownerId, lastMessage = "You can't delete your only project — create another one first") {
    return this.withLock(`owner:${ownerId}`, async () => {
      await this.getOwned(id, ownerId);
      if ((await this.list(ownerId)).length <= 1) throw httpError(400, lastMessage);
      await this.remove(id);
    });
  }

  /** Delete a project and its versions (waits for edits in flight; a late save can't bring it back). */
  remove(id) {
    return this.withLock(id, async () => {
      const p = await this.get(id);
      this.deleted.add(id);
      this.cache.delete(id);
      clearTimeout(this.timers.get(id));
      this.timers.delete(id);
      this.undo.delete(id);
      this.failed.delete(id);
      await this.writes.get(id); // a write already renaming must land before the file is removed
      await fs.rm(this.file(id), { force: true });
      await fs.rm(path.join(this.versionsDir, id), { recursive: true, force: true });
      this.emit('list-changed', p.ownerId);
    });
  }

  /** Assign projects without an owner (created before accounts existed) to a user. */
  async claimOrphans(ownerId) {
    let n = 0;
    for (const f of (await fs.readdir(this.dir)).filter((x) => x.endsWith('.json'))) {
      const id = f.slice(0, -5);
      try {
        const p = await this.get(id);
        if (!p.ownerId) {
          this.cache.set(id, { ...p, ownerId });
          await this.writeNow(id);
          n++;
        }
      } catch { /* ignore */ }
    }
    if (n) this.emit('list-changed', ownerId);
    return n;
  }

  /** Run fn exclusively for one project (edits are applied strictly in arrival order). */
  withLock(id, fn) {
    const prev = this.locks.get(id) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this.locks.set(id, tail);
    tail.then(() => { if (this.locks.get(id) === tail) this.locks.delete(id); });
    return run;
  }

  /**
   * Apply ops to a project. Throws (status 400) if any op is invalid; nothing is applied in that case.
   * meta: { source: 'ui' | 'mcp' | 'api', clientId, userId (owner check), undoable (keep an undo snapshot) }
   */
  applyOps(id, ops, meta = {}) {
    if (!Array.isArray(ops) || !ops.length) return Promise.reject(httpError(400, 'ops must be a non-empty array'));
    if (ops.length > 5000) return Promise.reject(httpError(413, 'Too many ops in one request'));
    return this.withLock(id, () => this.applyOpsNow(id, ops, meta));
  }

  async applyOpsNow(id, rawOps, meta) {
    const loaded = meta.userId ? await this.getOwned(id, meta.userId) : await this.get(id);
    // re-read the cache after the await so concurrent calls never apply ops to a stale copy
    const before = this.useCache ? this.cache.get(id) : loaded;
    let ops;
    let after;
    try {
      // ids are fixed here, and the prepared ops are what gets broadcast, so every replica builds the same project
      ops = prepareOps(rawOps);
      after = applyOps(before, ops);
    } catch (e) {
      throw httpError(400, e.message);
    }
    const rev = (before.rev || 0) + 1;
    after = { ...after, ownerId: before.ownerId, rev, updatedAt: new Date().toISOString() };
    this.cache.set(id, after);
    if (this.saveDelay > 0) this.scheduleSave(id);
    else await this.writeNow(id);
    const descriptions = describeOps(ops, after);
    if (meta.undoable) {
      const stack = this.undo.get(id) || [];
      stack.push({ project: before, revAfter: rev, description: descriptions.join('; '), time: Date.now() });
      if (stack.length > MAX_UNDO) stack.shift();
      this.undo.set(id, stack);
    }
    this.emit('ops', {
      projectId: id, ownerId: after.ownerId, ops, rev, source: meta.source || 'api', clientId: meta.clientId || null,
      coalesce: typeof meta.coalesce === 'string' ? meta.coalesce.slice(0, 64) : null, descriptions
    });
    if (ops.some((o) => (o.type === 'project/update' && 'name' in (o.patch || {})) || o.type === 'project/replace')) this.emit('list-changed', after.ownerId);
    return after;
  }

  /**
   * Revert the most recent undoable (Claude) change. Refuses if the project was edited after it,
   * unless force is set (then those later edits are discarded too).
   */
  undoLast(id, ownerId, { force = false, source = 'mcp' } = {}) {
    return this.withLock(id, async () => {
      const p = await this.getOwned(id, ownerId);
      const stack = this.undo.get(id) || [];
      const last = stack[stack.length - 1];
      if (!last) throw httpError(400, 'Nothing to undo (only changes made through MCP in this server session can be undone)');
      if (last.revAfter !== p.rev && !force) {
        throw httpError(409, 'The project was edited after that change. Pass force=true to revert anyway (later edits are lost), or use restore_version.');
      }
      stack.pop();
      const after = await this.applyOpsNow(id, [{ type: 'project/replace', project: last.project }], { source, userId: ownerId });
      // the state is now what it was right after the previous undoable change, so that one can be undone next
      const top = stack[stack.length - 1];
      if (top && top.revAfter === last.project.rev) top.revAfter = after.rev;
      return { project: after, undone: last.description };
    });
  }

  // ---------------------------------------------------------------- versions (named snapshots)

  versionDir(id) {
    this.file(id); // validates id
    return path.join(this.versionsDir, id);
  }

  /** Under the project's lock, so a delete can't run between the owner check and the write (orphaned versions). */
  saveVersion(id, ownerId, name, opts) {
    return this.withLock(id, () => this.saveVersionNow(id, ownerId, name, opts));
  }

  async saveVersionNow(id, ownerId, name, { source = 'api' } = {}) {
    const p = await this.getOwned(id, ownerId);
    const dir = this.versionDir(id);
    await fs.mkdir(dir, { recursive: true });
    const version = { id: uid('ver'), name: String(name || `Version ${new Date().toLocaleString('en-GB')}`).slice(0, 80), createdAt: new Date().toISOString(), rev: p.rev, bpm: p.bpm };
    await writeFileAtomic(path.join(dir, `${version.id}.json`), JSON.stringify({ ...version, project: p }));
    const list = await this.listVersions(id, ownerId);
    for (const old of list.slice(MAX_VERSIONS)) await fs.rm(path.join(dir, `${old.id}.json`), { force: true });
    this.emit('versions-changed', { projectId: id, ownerId, source, saved: version });
    return version;
  }

  async listVersions(id, ownerId) {
    await this.getOwned(id, ownerId);
    const dir = this.versionDir(id);
    let files = [];
    try { files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const f of files) {
      try {
        const { project, ...v } = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8'));
        out.push({ ...v, channels: project?.channels?.length ?? 0, patterns: project?.patterns?.length ?? 0 });
      } catch { /* skip */ }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async restoreVersion(id, ownerId, versionId, meta = {}) {
    await this.getOwned(id, ownerId);
    if (!/^[\w-]+$/.test(String(versionId))) throw httpError(400, 'Invalid version id');
    let data;
    try {
      data = JSON.parse(await fs.readFile(path.join(this.versionDir(id), `${versionId}.json`), 'utf8'));
    } catch {
      throw httpError(404, `Version ${versionId} not found`);
    }
    return this.applyOps(id, [{ type: 'project/replace', project: data.project }], { ...meta, userId: ownerId });
  }

  async deleteVersion(id, ownerId, versionId) {
    await this.getOwned(id, ownerId);
    if (!/^[\w-]+$/.test(String(versionId))) throw httpError(400, 'Invalid version id');
    await fs.rm(path.join(this.versionDir(id), `${versionId}.json`), { force: true });
    this.emit('versions-changed', { projectId: id, ownerId, source: 'api' });
  }

  // ---------------------------------------------------------------- persistence

  scheduleSave(id) {
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id);
      this.writeNow(id).catch((e) => {
        this.failed.add(id);
        console.error('[store] save failed', e);
      });
    }, this.saveDelay));
  }

  /**
   * Write the project's newest copy. Writes of one project run in order (an older copy can never rename over a
   * newer one) and each is fsynced before it replaces the file.
   */
  writeNow(id) {
    const file = this.file(id);
    const prev = this.writes.get(id) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const p = this.cache.get(id); // read when this write starts, so it carries every edit made before it
      if (!p || this.deleted.has(id)) return;
      await writeFileDurable(file, JSON.stringify(p), { abort: () => this.deleted.has(id) });
      this.failed.delete(id);
    });
    const tail = run.catch(() => {});
    this.writes.set(id, tail);
    tail.then(() => { if (this.writes.get(id) === tail) this.writes.delete(id); });
    return run;
  }

  /** Write every pending save now and wait for writes already in progress (shutdown). */
  async flush() {
    const ids = [...new Set([...this.timers.keys(), ...this.failed])];
    for (const id of ids) {
      clearTimeout(this.timers.get(id));
      this.timers.delete(id);
    }
    const results = await Promise.allSettled([...ids.map((id) => this.writeNow(id)), ...this.writes.values()]);
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

export function meta(p) {
  return {
    id: p.id,
    name: p.name,
    bpm: p.bpm,
    ownerId: p.ownerId || null,
    channels: p.channels.length,
    patterns: p.patterns.length,
    clips: p.playlist.clips.length,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt
  };
}
