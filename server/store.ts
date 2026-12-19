import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
export const id = (kind: string) => kind + '_' + randomUUID().replaceAll('-', '');
export const root = resolve(import.meta.dirname, '../..');
// Explicit opt-in only. A preview server must never drain the real job queue.
export const development = process.argv[2] === '--dev' || process.env.ATELIER_DEV === '1';
export const data = development
  ? resolve(process.env.ATELIER_DEV_DATA || join(root, 'data-dev'))
  : resolve(process.env.ATELIER_DATA || join(root, 'data'));
export type Asset = {
  id: string;
  width: number;
  height: number;
  bytes: number;
  kind: 'inputs' | 'outputs';
};
export const pathOf = (a: Pick<Asset, 'kind' | 'id'>) => join(data, a.kind, a.id + '.png');
export type Profile = 'turbo' | 'omni' | 'base';
export type Enhancer = 'builtin' | 'heretic';
export interface EnhancerSpec {
  id: Enhancer;
  repo: string;
  revision: string;
  sha256: string;
  layers: number;
  scale: number;
}
export interface Params {
  mode: 'generate' | 'edit' | 'enhance';
  profile: Profile;
  prompt_mode: 'enhance' | 'direct';
  enhancer?: Enhancer;
  source_job_id?: string;
  prompt: string;
  references: string[];
  mask?: string;
  strength: number;
  transparent: boolean;
  seed: number;
  count: number;
  width: number;
  height: number;
}
export type State =
  'queued' | 'running' | 'cancelling' | 'cancelled' | 'failed' | 'interrupted' | 'succeeded';
export type Job = {
  id: string;
  state: State;
  created: number;
  started?: number;
  ended?: number;
  request: Params;
  model: Record<string, unknown> & { enhancer?: EnhancerSpec };
  enhancement?: {
    id: Enhancer;
    prompt: string;
    seconds: number;
    layers: number;
    cache_hit: boolean;
    missing_quotes?: string[];
  };
  progress?: { event: string; step?: number; steps?: number; index?: number };
  error?: string;
  applied_prompt?: string;
  outputs: (Asset & {
    seed: number;
    seconds: number;
    warning: string | null;
    alpha_min: number;
    alpha_max: number;
    clear_pixels: number;
  })[];
  metrics?: { load_s: number; seconds: number; peak_bytes?: number; lora_layers?: number };
};
export const active = (j: Job) => ['queued', 'running', 'cancelling'].includes(j.state);
export class Store {
  db: DatabaseSync;
  constructor() {
    for (const dir of ['inputs', 'outputs', 'logs'])
      mkdirSync(join(data, dir), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(data, 'jobs.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, state TEXT NOT NULL, json TEXT NOT NULL, idem TEXT UNIQUE, fingerprint TEXT);
      CREATE INDEX IF NOT EXISTS by_state ON jobs(state);
      CREATE TABLE IF NOT EXISTS tokens(id TEXT PRIMARY KEY, name TEXT, created INTEGER, digest TEXT UNIQUE);
    `);
  }
  issue(name: string) {
    const token = 'atl_' + randomBytes(32).toString('base64url');
    const key = id('key');
    this.db.prepare('INSERT INTO tokens VALUES(?,?,?,?)').run(key, name, Date.now(), hash(token));
    return { id: key, token };
  }
  tokens() {
    return this.db.prepare('SELECT id,name,created FROM tokens ORDER BY rowid DESC').all();
  }
  revoke(key: string) {
    return this.db.prepare('DELETE FROM tokens WHERE id=?').run(key).changes > 0;
  }
  agent(token: string) {
    return this.db.prepare('SELECT id FROM tokens WHERE digest=?').get(hash(token))?.id as string | undefined;
  }
  getAsset(key: string): Asset | undefined {
    const row = this.db.prepare('SELECT json FROM assets WHERE id=?').get(key);
    if (row) return JSON.parse(String(row.json));
  }
  put(a: Asset) {
    this.db.prepare('INSERT INTO assets VALUES(?,?)').run(a.id, JSON.stringify(a));
  }
  get(key: string): Job | undefined {
    const row = this.db.prepare('SELECT json FROM jobs WHERE id=?').get(key);
    if (row) return JSON.parse(String(row.json));
  }
  existing(key: string) {
    return this.db.prepare('SELECT id,fingerprint FROM jobs WHERE idem=?').get(key);
  }
  list(limit = 50, offset = 0): Job[] {
    return this.db
      .prepare('SELECT json FROM jobs ORDER BY rowid DESC LIMIT ? OFFSET ?')
      .all(limit, offset)
      .map((r) => JSON.parse(String(r.json)));
  }
  pending(): Job[] {
    return this.db
      .prepare("SELECT json FROM jobs WHERE state IN ('queued','running','cancelling') ORDER BY rowid")
      .all()
      .map((r) => JSON.parse(String(r.json)));
  }
  add(job: Job, key: string | null, fp: string) {
    this.db
      .prepare('INSERT INTO jobs VALUES(?,?,?,?,?)')
      .run(job.id, job.state, JSON.stringify(job), key, fp);
  }
  update(job: Job) {
    this.db.prepare('UPDATE jobs SET state=?,json=? WHERE id=?').run(job.state, JSON.stringify(job), job.id);
  }
  saveSuccess(job: Job) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const asset of job.outputs) this.put(asset);
      this.update(job);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}
