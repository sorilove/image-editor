import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { serverData } from '../scripts/server-control.js';
import type { Composition } from '../dashboard/composition-types.js';

export const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
export const id = (kind: string) => kind + '_' + randomUUID().replaceAll('-', '');
export const root = resolve(import.meta.dirname, '../..');
// Explicit opt-in only. A preview server must never drain the real job queue.
export const development = process.argv[2] === '--dev' || process.env.ATELIER_DEV === '1';
export const data = serverData(root, development);
export type Asset = {
  id: string;
  width: number;
  height: number;
  bytes: number;
  kind: 'inputs' | 'outputs';
};
export const pathOf = (a: Pick<Asset, 'kind' | 'id'>) => join(data, a.kind, a.id + '.png');
export type Profile = 'turbo' | 'omni' | 'omni-turbo-8' | 'omni-turbo-4' | 'base';
export type ImageEngine = 'mlx' | 'pytorch';
export type EngineChoice = 'auto' | ImageEngine;
export const textModels = ['q8', 'bf16'] as const;
export type TextModel = (typeof textModels)[number];
export const gpuMemoryModes = ['auto', 'speed', 'memory'] as const;
export type GpuMemoryMode = (typeof gpuMemoryModes)[number];
export type Offload = 'model' | 'group' | 'sequential';
export const referenceSizes = ['auto', 512, 768, 1024, 1280, 1536, 2048] as const;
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
  composition?: Composition;
  locate?: boolean;
  engine?: EngineChoice;
  pytorch_precision?: 'q8';
  text_model?: TextModel;
  mode: 'generate' | 'edit' | 'enhance';
  profile: Profile;
  prompt_mode: 'enhance' | 'direct';
  enhancer?: Enhancer;
  lora_id?: string;
  lora_scale?: number;
  omni_scale?: number;
  source_job_id?: string;
  prompt: string;
  references: string[];
  gpu_memory_mode?: GpuMemoryMode;
  gpu_memory_saver?: boolean;
  reference_size?: (typeof referenceSizes)[number];
  edit_size?: 'off' | 'auto' | 'fast' | 'balanced' | 'quality';
  edit_method?: 'lanczos' | 'pad' | 'ai';
  restore_size?: boolean;
  restore_method?: 'lanczos' | 'ai';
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
type AdapterSpec = { sha256: string; revision: string; scale: number; id?: string; name?: string; layers?: number };
export type Job = {
  stages?: {
    label: string;
    outputs: Asset[];
    applied_prompt: string;
    seconds: number;
    scale?: number;
    used_model: boolean;
    model?: { engine?: string; profile: Profile; adapter?: AdapterSpec; omni?: AdapterSpec; turbo?: AdapterSpec };
    dimensions?: { width: number; height: number }[];
    work_width: number;
    work_height: number;
    content_width: number;
    content_height: number;
    peak_bytes?: number;
    upscale_sha256?: string;
    upscaled_seconds?: number;
  }[];
  located?: number[];
  id: string;
  state: State;
  created: number;
  started?: number;
  ended?: number;
  request: Params;
  model: Record<string, unknown> & {
    engine_id?: ImageEngine | 'preview';
    text_model?: TextModel;
    text_revision?: string;
    text_sha256?: string;
    vae_sha256?: string;
    vae_precision?: 'float32';
    pytorch_precision?: 'q8' | 'bf16';
    enhancer?: EnhancerSpec;
    adapter?: AdapterSpec | null;
    omni_adapter?: AdapterSpec;
    turbo_adapter?: AdapterSpec | null;
    upscaler?: { id: string; revision: string; sha256: string };
  };
  enhancement?: {
    id: Enhancer;
    prompt: string;
    seconds: number;
    layers: number;
    cache_hit: boolean;
    translation_ko?: string | null;
    missing_quotes?: string[];
  };
  progress?: {
    part?: number;
    parts?: number;
    part_label?: string;
    event: string;
    offload?: Offload;
    memory_retry?: boolean;
    phase?: 'encode' | 'draw' | 'decode' | 'idle';
    step?: number;
    steps?: number;
    index?: number;
    stage?: 'base' | 'detail';
    strip?: number;
    strips?: number;
  };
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
  metrics?: {
    applied_engine?: ImageEngine;
    text_model?: TextModel;
    pytorch_precision?: 'q8' | 'bf16';
    q8_layers?: number;
    vae_encode_precision?: 'float32';
    vae_decode_precision?: 'float32';
    gpu_memory_mode?: GpuMemoryMode;
    offload?: Offload;
    memory_retry?: boolean;
    free_gpu_mib?: number;
    available_ram_mib?: number;
    model_budget_mib?: number;
    resident_blocks?: number;
    group_size?: number;
    load_s: number;
    seconds: number;
    peak_bytes?: number;
    gpu_memory_saver?: boolean;
    offload_bytes?: number;
    offload_s?: number;
    lora_layers?: number;
    lora_scale?: number | null;
    lora_sha256?: string | null;
    omni_scale?: number;
    omni_sha256?: string;
    turbo_sha256?: string;
    turbo_scale?: number;
    personal_layers?: number;
    original_width?: number;
    original_height?: number;
    reference_size?: number | null;
    reference_dimensions?: { width: number; height: number }[];
    work_width?: number;
    work_height?: number;
    edit_method?: Params['edit_method'];
    content_width?: number;
    content_height?: number;
    prepare_s?: number;
    upscale_s?: number;
    upscale_sha256?: string | null;
    restore_s?: number;
    restore_sha256?: string | null;
    restore_count?: number;
    saved_width?: number;
    saved_height?: number;
    free_before_mib?: number | null;
    free_loaded_mib?: number | null;
    memory_reloaded?: boolean;
  };
};
export const active = (j: { state: State }) => ['queued', 'running', 'cancelling'].includes(j.state);
// Hiding a picture preserves the job. Only an explicit file deletion prunes its outputs.
const historyQuery = `
  SELECT j.json, h.output_ids FROM job_history h JOIN jobs j ON j.id=h.job_id`;
function historyJob(row: Record<string, unknown>): Job {
  const job: Job = JSON.parse(String(row.json));
  if (row.output_ids !== null) {
    const ids: string[] = JSON.parse(String(row.output_ids));
    job.outputs = job.outputs.filter((pic) => ids.includes(pic.id));
  }
  return job;
}
export class Store {
  db: DatabaseSync;
  readonly instance: string;
  constructor(options: { readOnly?: boolean } = {}) {
    if (options.readOnly) {
      this.db = new DatabaseSync(join(data, 'jobs.sqlite'), { readOnly: true });
      this.instance = String(
        this.db.prepare('SELECT public_id FROM installation WHERE id=1').get()!.public_id,
      );
      return;
    }
    for (const dir of ['inputs', 'outputs', 'logs'])
      mkdirSync(join(data, dir), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(data, 'jobs.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, state TEXT NOT NULL, json TEXT NOT NULL, idem TEXT UNIQUE, fingerprint TEXT);
      CREATE INDEX IF NOT EXISTS by_state ON jobs(state);
      CREATE TABLE IF NOT EXISTS training(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT, json TEXT NOT NULL,
        idem TEXT UNIQUE, fingerprint TEXT
      );
      CREATE INDEX IF NOT EXISTS training_by_kind_state ON training(kind,state);
      -- One insertion order survives restarts, equal timestamps and clock adjustments.
      CREATE TABLE IF NOT EXISTS waiting(id TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO waiting(id)
        SELECT id FROM (
          SELECT id,json FROM jobs WHERE state='queued'
          UNION ALL SELECT id,json FROM training WHERE kind='run' AND state='queued'
        ) ORDER BY json_extract(json,'$.created');
      CREATE TRIGGER IF NOT EXISTS queue_image AFTER INSERT ON jobs WHEN NEW.state='queued'
        BEGIN INSERT INTO waiting VALUES(NEW.id); END;
      CREATE TRIGGER IF NOT EXISTS queue_training AFTER INSERT ON training WHEN NEW.state='queued'
        BEGIN INSERT INTO waiting VALUES(NEW.id); END;
      CREATE TRIGGER IF NOT EXISTS dequeue_image AFTER UPDATE OF state ON jobs
        WHEN OLD.state='queued' AND NEW.state<>'queued' BEGIN DELETE FROM waiting WHERE id=NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS dequeue_training AFTER UPDATE OF state ON training
        WHEN OLD.state='queued' AND NEW.state<>'queued' BEGIN DELETE FROM waiting WHERE id=NEW.id; END;
      CREATE TABLE IF NOT EXISTS tokens(id TEXT PRIMARY KEY, name TEXT, created INTEGER, digest TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS installation(id INTEGER PRIMARY KEY CHECK(id=1), public_id TEXT NOT NULL);
      INSERT OR IGNORE INTO installation VALUES(1,lower(hex(randomblob(16))));
    `);
    // Public identifier for the agent's unauthenticated health check, stable across restarts.
    this.instance = String(this.db.prepare('SELECT public_id FROM installation WHERE id=1').get()!.public_id);
    // Seed existing installations once. A restart must never restore removed entries.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='job_history'").get())
        this.db.exec(`
          CREATE TABLE job_history(job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE, output_ids TEXT);
          INSERT INTO job_history(job_id) SELECT id FROM jobs ORDER BY rowid;
          CREATE TRIGGER record_job AFTER INSERT ON jobs
            BEGIN INSERT INTO job_history(job_id) VALUES(NEW.id); END;
        `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
      .prepare(historyQuery + ' ORDER BY h.rowid DESC LIMIT ? OFFSET ?')
      .all(limit, offset)
      .map(historyJob);
  }
  historyEntry(key: string): Job | undefined {
    const row = this.db.prepare(historyQuery + ' WHERE h.job_id=?').get(key);
    return row && historyJob(row);
  }
  // Only later submissions could have selected a result of this job as an input.
  *laterHistory(key: string) {
    const rows = this.db.prepare(
      historyQuery + ' WHERE h.rowid > (SELECT rowid FROM job_history WHERE job_id=?)',
    );
    for (const row of rows.iterate(key)) yield historyJob(row);
  }
  finishedHistory(): Job[] {
    return this.db
      .prepare(
        historyQuery +
          " WHERE j.state IN ('succeeded','failed','cancelled','interrupted') ORDER BY h.rowid DESC",
      )
      .all()
      .map(historyJob);
  }
  removeHistory(job: Job, output?: string) {
    if (active(job) || (output && !job.outputs.some((pic) => pic.id === output))) return 0;
    return this.keepHistory(
      job.id,
      output ? job.outputs.filter((pic) => pic.id !== output).map((pic) => pic.id) : [],
    );
  }
  private keepHistory(jobId: string, remaining: string[]) {
    if (remaining.length) {
      return this.db
        .prepare('UPDATE job_history SET output_ids=? WHERE job_id=?')
        .run(JSON.stringify(remaining), jobId).changes;
    }
    return this.db.prepare('DELETE FROM job_history WHERE job_id=?').run(jobId).changes;
  }
  removeSelection(rows: { job: Job; ids: string[] }[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let removed = 0;
      for (const { job, ids } of rows) {
        const keep = job.outputs.map((pic) => pic.id).filter((id) => !ids.includes(id));
        removed += Number(this.keepHistory(job.id, keep));
      }
      this.db.exec('COMMIT');
      return removed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  clearHistory() {
    return this.db
      .prepare(
        `
      DELETE FROM job_history WHERE job_id IN
        (SELECT id FROM jobs WHERE state IN ('succeeded','failed','cancelled','interrupted'))
    `,
      )
      .run().changes;
  }
  // One transaction per PNG. If the OS refuses removal, keep both the asset and
  // its history entry so the user can retry. Never construct a path from a URL.
  deleteOutput(jobId: string, output: string, checkpoint = false) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const job = this.get(jobId);
      const visible = this.historyEntry(jobId);
      const asset = this.getAsset(output);
      // Jobs resumed from an earlier canvas borrow it. Only the job that created
      // a file may remove it, and only after its final results have been removed.
      const stage = checkpoint ? job?.stages?.slice(job.request.composition?.resume?.step ?? 0)
        .find(s => s.outputs.some(pic => pic.id === output && pic.kind === 'outputs')) : undefined;
      if (
        !job ||
        active(job) ||
        !/^asset_[a-f0-9]{32}$/.test(output) ||
        asset?.id !== output ||
        asset.kind !== 'outputs' ||
        (checkpoint ? !stage || job.outputs.length > 0 :
          !visible?.outputs.some((pic) => pic.id === output && pic.kind === 'outputs')) ||
        !lstatSync(join(data, 'outputs')).isDirectory()
      )
        throw Error('Invalid history output');
      const file = pathOf(asset);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw Error('Invalid output file');
      if (stage) stage.outputs = stage.outputs.filter(pic => pic.id !== output);
      else {
        this.removeHistory(visible!, output);
        job.outputs = job.outputs.filter((pic) => pic.id !== output);
      }
      this.update(job);
      this.db.prepare('DELETE FROM assets WHERE id=?').run(output);
      if (stat) unlinkSync(file);
      this.db.exec('COMMIT');
      return !!stat;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  nextWaiting() {
    return this.db.prepare('SELECT id FROM waiting ORDER BY rowid LIMIT 1').get()?.id as string | undefined;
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
