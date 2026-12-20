import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';
import { data, root, hash, id, pathOf, development, active, Store, type State } from './store.js';
import { Problem, fail, availableSpace, storage, reason, textReason, manifest } from './policy.js';
import { appPython, pythonPath, workerEnv } from '../scripts/platform.js';

export type Dataset = {
  id: string;
  name: string;
  trigger: string;
  created: number;
  background: string;
  items: { asset_id: string; caption: string; split: 'train' | 'holdout' }[];
  count: number;
  files: Record<string, string>;
};
type Checkpoint = {
  step: number;
  bytes: number;
  sha256: string;
  adapter_sha256: string;
  changed_layers: number;
};
export type Run = {
  id: string;
  name: string;
  dataset_id: string;
  trigger: string;
  preset: string;
  epochs: number;
  seed: number;
  count: number;
  steps: number;
  frequency: number;
  state: State;
  simulated: boolean;
  created: number;
  started?: number;
  ended?: number;
  recipe: string;
  revision: string;
  engine: string;
  environment: string;
  parent_id?: string;
  start: number;
  checkpoints: Checkpoint[];
  error?: string;
  progress?: {
    event: string;
    step?: number;
    steps?: number;
    index?: number;
    loss?: number;
    peak_bytes?: number;
    seconds?: number;
    elapsed?: number;
    updated?: number;
  };
};
export type Personal = {
  id: string;
  name: string;
  run_id?: string;
  step?: number;
  source?: 'external';
  layers?: number;
  trigger: string;
  created: number;
  sha256: string;
  bytes: number;
  revision: string;
  scale: number;
  simulated: boolean;
  registered?: boolean;
  invalid?: boolean;
};
type Records = { dataset: Dataset; run: Run; lora: Personal };
type RecordKind = keyof Records;
const home = join(data, 'lora');
const recipe = () => hash(readFileSync(join(root, 'docs/lora-qwen21.json')));
const base = () => manifest('base');
const dependencies = hash(readFileSync(join(root, 'uv.lock')));
export const runPath = (key: string) => join(home, 'runs', key);
const checkpointPath = (key: string, step: number) =>
  join(runPath(key), 'checkpoints', String(step).padStart(7, '0') + '_checkpoint.zip');
const folderOf = (key: string) => join(home, 'datasets', key);
export const adapterPath = (key: string, source?: Personal['source']) =>
  join(home, 'adapters', key, development && !source ? 'preview.json' : 'adapter.safetensors');
const maxItems = 64,
  maxCaption = 768,
  maxSteps = 1000;
const frequencyFor = (steps: number) => Math.min(100, Math.max(1, Math.ceil(steps / 3)));
const states: State[] = [
  'queued',
  'running',
  'cancelling',
  'cancelled',
  'failed',
  'interrupted',
  'succeeded',
];

function present(path: string, bytes: number) {
  try {
    const file = lstatSync(path);
    return file.isFile() && file.size === bytes;
  } catch {
    return false;
  }
}

// Never traverse a link or junction when removing application-owned files.
function checkDirectory(...parts: string[]) {
  let dir = data;
  for (const part of ['lora', ...parts]) {
    dir = join(dir, part);
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) break;
    if (!entry.isDirectory() || entry.isSymbolicLink())
      throw new Problem(409, 'unsafe_directory', '저장 폴더가 변경되었습니다. 경로를 확인하세요.');
  }
}

export function trainingCapabilities() {
  let problem = reason('base') || textReason();
  let environment = development ? 'preview' : '';
  if (!development && !problem) {
    try {
      const checked = JSON.parse(
        readFileSync(join(root, '.runtime', 'training-' + process.platform + '.json'), 'utf8'),
      );
      if (
        checked.recipe !== recipe() ||
        checked.revision !== base().revision ||
        checked.engine !== base().engine ||
        checked.python !== pythonPath(root) ||
        !checked.passed ||
        checked.platform !== process.platform ||
        !checked.gpu ||
        !checked.mlx ||
        checked.dependencies !== dependencies
      )
        throw Error();
      environment = hash(
        JSON.stringify([checked.platform, checked.gpu, checked.visible, checked.mlx, dependencies]),
      );
    } catch {
      problem = '이 환경에서 학습 검사가 필요합니다. npm run check:training 을 실행하세요.';
    }
  }
  return {
    available: !problem,
    environment,
    reason: problem,
    simulated: development,
    profile: 'base',
    preset: 'style-512',
    resolution: 512,
    max_items: maxItems,
    max_caption_bytes: maxCaption,
    max_steps: maxSteps,
  };
}

function checkSpace(steps: number, frequency: number) {
  availableSpace();
  if (development) return;
  const mb = Math.ceil(steps / frequency) * 536 + 1400;
  if (storage() < 2 * 1024 ** 3 + mb * 1024 ** 2)
    throw new Problem(507, 'disk_full', '학습 저장본을 위한 디스크 공간이 부족합니다.');
}

function fields(value: any, keys: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    fail('지원하지 않는 학습 설정입니다.');
}
function label(value: any, max: number, field: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
    fail(field + '을(를) 1~' + max + '자로 입력하세요.');
  return value.trim() as string;
}
export function canonical(value: any, depth = 0): string {
  if (depth > 6) fail('학습 요청 구조를 확인하세요.');
  if (Array.isArray(value)) return '[' + value.map((v) => canonical(v, depth + 1)).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonical(value[k], depth + 1))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

// Keep image conversion and checksum work off the server event loop.
async function prepare(dir: string, command: object) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, id('pending'));
  mkdirSync(tmp, { mode: 0o700 });
  try {
    const result = await new Promise<any>((resolve, reject) => {
      const p = spawn(appPython(root), [join(root, 'worker/lora_data.py')], {
        env: workerEnv(),
        windowsHide: true,
        timeout: 180000,
      });
      let output = '';
      p.stdout.on('data', (chunk) => (output += chunk));
      p.stderr.resume();
      p.on('error', reject);
      p.stdin.on('error', reject);
      p.on('close', (code) => {
        try {
          if (code !== 0) throw Error();
          resolve(JSON.parse(output));
        } catch {
          reject(new Problem(422, 'invalid_training_data', '자료를 처리할 수 없습니다.'));
        }
      });
      p.stdin.end(JSON.stringify({ ...command, directory: tmp }));
    });
    if (result.error === 'duplicate') fail('같은 그림이 두 번 들어 있습니다. 평가용 그림도 따로 선택하세요.');
    if (result.error) throw new Problem(422, 'invalid_training_data', '원본이나 학습 저장본을 확인하세요.');
    return { result, tmp };
  } catch (e) {
    rmSync(tmp, { force: true, recursive: true });
    throw e;
  }
}

export class Training {
  private registrations = new Set<Run>();
  private preparing = new Set<Dataset['items']>();
  sourceAssets() {
    const ids = new Set<string>();
    for (const items of this.preparing) for (const item of items) ids.add(item.asset_id);
    for (const row of this.store.db
      .prepare(
        "SELECT json_extract(item.value,'$.asset_id') AS asset FROM training, json_each(training.json,'$.items') item WHERE training.kind='dataset'",
      )
      .iterate())
      ids.add(String(row.asset));
    return ids;
  }
  constructor(private store: Store) {}
  private get<K extends RecordKind>(kind: K, key: string): Records[K] {
    const row =
      typeof key === 'string' &&
      this.store.db.prepare('SELECT json FROM training WHERE kind=? AND id=?').get(kind, key);
    if (!row) throw new Problem(404, 'not_found', '학습 자료나 결과를 찾을 수 없습니다.');
    return JSON.parse(String(row.json));
  }
  dataset(key: string) {
    return this.get('dataset', key);
  }
  run(key: string) {
    return this.get('run', key);
  }
  overview() {
    const counts = this.store.db
      .prepare(
        `
      SELECT count(*) FILTER (WHERE kind='dataset') AS datasets,
             count(*) FILTER (WHERE kind='run') AS runs,
             count(*) FILTER (WHERE kind='lora' AND coalesce(json_extract(json,'$.registered'),1)=1) AS loras
      FROM training`,
      )
      .get();
    const pending = this.pending();
    return {
      capabilities: trainingCapabilities(),
      counts,
      free_bytes: storage(),
      running: pending.find((r) => r.state !== 'queued')?.id ?? null,
      queued: pending.filter((r) => r.state === 'queued').map((r) => r.id),
    };
  }
  describeAdapter(key: string) {
    const item = this.get('lora', key);
    return { ...item, registered: item.registered !== false, available: this.available(item) };
  }
  adapter(key: string) {
    const a = this.get('lora', key);
    if (!this.available(a))
      throw new Problem(409, 'lora_unavailable', 'LoRA 파일과 일반판 버전을 확인하세요.');
    return a;
  }
  rejectAdapter(key: string) {
    const item = this.get('lora', key);
    item.invalid = true;
    this.store.db
      .prepare("UPDATE training SET json=? WHERE id=? AND kind='lora'")
      .run(JSON.stringify(item), key);
  }
  private available(a: Personal) {
    return (
      a.registered !== false &&
      !a.invalid &&
      a.simulated === development &&
      a.revision === base().revision &&
      present(adapterPath(a.id, a.source), a.bytes)
    );
  }
  private unusedAdapter(key: string) {
    const item = this.get('lora', key);
    if (this.store.pending().some((job) => job.request.lora_id === key))
      throw new Problem(409, 'in_use', '대기 중이거나 진행 중인 이미지 작업에서 사용 중입니다.');
    return item;
  }
  setRegistered(key: string, registered: boolean) {
    const item = this.unusedAdapter(key);
    if (registered && !this.available({ ...item, registered: true }))
      throw new Problem(409, 'lora_unavailable', 'LoRA 파일과 일반판 버전을 확인하세요.');
    item.registered = registered;
    this.store.db
      .prepare("UPDATE training SET json=? WHERE id=? AND kind='lora'")
      .run(JSON.stringify(item), key);
    return this.describeAdapter(key);
  }
  deleteAdapter(key: string) {
    const item = this.unusedAdapter(key);
    if (!/^lora_[a-f0-9]{32}$/.test(key) || item.id !== key || item.simulated !== development)
      fail('등록된 LoRA ID와 실행 환경을 확인하세요.');
    checkDirectory('adapters', key);
    const dir = join(home, 'adapters', key);
    try {
      rmSync(adapterPath(key, item.source), { force: true });
      rmSync(join(dir, 'manifest.json'), { force: true });
    } catch {
      throw new Problem(409, 'in_use', '파일을 삭제하지 못했습니다. 사용 중인 프로그램을 확인하세요.');
    }
    // Leave any other files the user placed in this folder alone.
    try {
      rmdirSync(dir);
    } catch {}
    return this.forget('lora', key);
  }
  list<K extends RecordKind>(kind: K, query = new URLSearchParams()): Records[K][] {
    // Unpaged requests keep the original array response for the dashboard.
    const limit = query.has('limit') ? Number(query.get('limit')) : -1;
    const offset = Number(query.get('offset') ?? 0);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      (query.has('limit') && (!Number.isInteger(limit) || limit < 1 || limit > 100))
    )
      fail('목록 범위를 확인하세요.');
    const args: (string | number)[] = [kind];
    let sql = 'SELECT json FROM training WHERE kind=?';
    if (kind === 'run' && query.has('state')) {
      const state = query.get('state')!;
      if (!states.includes(state as State)) fail('학습 상태를 확인하세요.');
      sql += ' AND state=?';
      args.push(state);
    }
    if (kind === 'run' && query.has('dataset_id')) {
      const key = query.get('dataset_id')!;
      if (!/^dataset_[a-f0-9]{32}$/.test(key)) fail('학습 자료 ID를 확인하세요.');
      sql += " AND json_extract(json,'$.dataset_id')=?";
      args.push(key);
    }
    if (kind === 'lora' && query.has('run_id')) {
      const key = query.get('run_id')!;
      if (!/^run_[a-f0-9]{32}$/.test(key)) fail('학습 작업 ID를 확인하세요.');
      sql += " AND json_extract(json,'$.run_id')=?";
      args.push(key);
    }
    if (kind === 'lora') {
      const registered = query.get('registered') ?? 'true';
      if (!['true', 'false'].includes(registered)) fail('등록 상태를 확인하세요.');
      sql += " AND coalesce(json_extract(json,'$.registered'),1)=?";
      args.push(registered === 'true' ? 1 : 0);
    }
    return this.store.db
      .prepare(sql + ' ORDER BY rowid DESC LIMIT ? OFFSET ?')
      .all(...args, limit, offset)
      .map((r) => JSON.parse(String(r.json)));
  }
  adapters(query?: URLSearchParams) {
    return this.list('lora', query).map((a) => ({
      ...a,
      registered: a.registered !== false,
      available: this.available(a),
    }));
  }
  pending(): Run[] {
    return this.store.db
      .prepare(
        "SELECT json FROM training WHERE kind='run' AND state IN ('queued','running','cancelling') ORDER BY rowid",
      )
      .all()
      .map((row) => JSON.parse(String(row.json)));
  }
  size() {
    return this.store.pending().length + this.pending().length;
  }
  update(run: Run) {
    this.store.db
      .prepare('UPDATE training SET state=?,json=? WHERE id=?')
      .run(run.state, JSON.stringify(run), run.id);
  }
  existing(key: string, fp: string) {
    const row = this.store.db.prepare('SELECT kind,json,fingerprint FROM training WHERE idem=?').get(key);
    if (!row) return;
    if (row.fingerprint !== fp)
      throw new Problem(409, 'key_conflict', '같은 요청 키에 다른 설정이 있습니다.');
    if (row.kind === 'deleted')
      throw new Problem(410, 'deleted', '이미 삭제된 항목입니다. 새로 실행하려면 새 요청 키를 사용하세요.');
    return JSON.parse(String(row.json));
  }
  private forget(kind: 'run' | 'lora', key: string) {
    // A late retry of an earlier POST must not retrain or republish a deleted item.
    const db = this.store.db;
    if (!db.prepare('DELETE FROM training WHERE id=? AND kind=? AND idem IS NULL').run(key, kind).changes)
      db.prepare("UPDATE training SET kind='deleted',state=NULL,json='{}' WHERE id=? AND kind=?").run(
        key,
        kind,
      );
    return { id: key, deleted: true };
  }
  private add<K extends RecordKind>(kind: K, value: Records[K], key: string | null, fp: string) {
    this.store.db
      .prepare('INSERT INTO training VALUES (?,?,?,?,?,?)')
      .run(value.id, kind, 'state' in value ? value.state : null, JSON.stringify(value), key, fp);
    return value;
  }
  async createDataset(value: any, key: string | null, fp: string) {
    fields(value, ['name', 'trigger', 'items', 'background']);
    const name = label(value.name, 60, '이름'),
      trigger = label(value.trigger, 48, '호출 단어');
    const background = value.background ?? '#ffffff';
    if (typeof background !== 'string' || !/^#[0-9a-f]{6}$/i.test(background)) fail('바탕색을 확인하세요.');
    if (!Array.isArray(value.items) || !value.items.length || value.items.length > maxItems)
      fail('그림은 1~64장까지 선택하세요.');
    const items: Dataset['items'] = value.items.map((item: any) => {
      fields(item, ['asset_id', 'caption', 'split']);
      const caption = label(item.caption, maxCaption, '설명');
      const split = item.split ?? 'train';
      if (
        !['train', 'holdout'].includes(split) ||
        Buffer.byteLength(caption) > maxCaption ||
        typeof item.asset_id !== 'string' ||
        !/^asset_[a-f0-9]{32}$/.test(item.asset_id)
      )
        fail('이미지 ID, 구분, 설명 길이를 확인하세요.');
      if (split === 'train' && !caption.includes(trigger)) fail('학습용 설명에 호출 단어를 넣어 주세요.');
      return { asset_id: item.asset_id, caption, split };
    });
    const count = items.filter((i) => i.split === 'train').length;
    if (!count) fail('학습용 그림이 필요합니다.');
    const sources = items.map((item) => {
      const a = this.store.getAsset(item.asset_id);
      if (!a || !existsSync(pathOf(a))) return fail('등록된 이미지 ID를 사용하세요.');
      return { ...item, source: pathOf(a) };
    });
    availableSpace();
    this.preparing.add(items);
    const { tmp, result } = await prepare(join(home, 'datasets'), {
      op: 'prepare',
      items: sources,
      background,
    }).finally(() => this.preparing.delete(items));
    const ds: Dataset = {
      id: id('dataset'),
      name,
      trigger,
      count,
      items,
      background,
      created: Date.now(),
      files: result.files,
    };
    renameSync(tmp, folderOf(ds.id));
    return this.add('dataset', ds, key, fp);
  }
  private inUse(run: Run) {
    return active(run) || this.pending().some((r) => r.parent_id === run.id);
  }
  private canDiscard(run: Run) {
    return !this.inUse(run) && ![...this.registrations].some((r) => r.id === run.id);
  }
  private canRegister(run: Run) {
    return !active(run) && run.revision === base().revision && run.simulated === development;
  }
  private resumeProblem(run: Run, cap: ReturnType<typeof trainingCapabilities>) {
    const cp = run.checkpoints.at(-1);
    if (!cp || cp.step >= run.steps || this.inUse(run) || !present(checkpointPath(run.id, cp.step), cp.bytes))
      return new Problem(409, 'not_resumable', '이어서 학습할 수 있는 저장본이 없습니다.');
    if (
      run.recipe !== recipe() ||
      run.revision !== base().revision ||
      run.simulated !== development ||
      run.engine !== base().engine ||
      run.environment !== cap.environment ||
      run.frequency !== frequencyFor(run.steps)
    )
      return new Problem(409, 'training_changed', '설정 또는 모델이 바뀌어 새 학습이 필요합니다.');
  }
  checkpoints(run: Run) {
    const cap = trainingCapabilities();
    const resume = cap.available && !this.resumeProblem(run, cap);
    const register = this.canRegister(run);
    return {
      run_id: run.id,
      state: run.state,
      simulated: run.simulated,
      bytes: run.checkpoints.reduce((n, cp) => n + cp.bytes, 0),
      can_discard: run.checkpoints.length > 0 && this.canDiscard(run),
      checkpoints: run.checkpoints.map((cp) => {
        const exists = present(checkpointPath(run.id, cp.step), cp.bytes);
        return {
          ...cp,
          present: exists,
          can_resume: exists && resume && cp === run.checkpoints.at(-1),
          can_register: exists && register,
        };
      }),
    };
  }
  enqueue(value: any, key: string | null, fp: string, parent?: Run) {
    fields(value, ['dataset_id', 'epochs', 'seed', 'preset']);
    const cap = trainingCapabilities();
    if (!cap.available) throw new Problem(503, 'training_unavailable', cap.reason!);
    if (this.size() >= 32) throw new Problem(429, 'queue_full', '대기열이 가득 찼습니다.');
    const problem = parent && this.resumeProblem(parent, cap);
    if (problem) throw problem;
    if (!parent && typeof value.dataset_id !== 'string') fail('학습 자료 ID를 확인하세요.');
    const ds = this.dataset(parent?.dataset_id ?? value.dataset_id);
    const epochs = parent?.epochs ?? value.epochs ?? 1;
    const seed = parent?.seed ?? value.seed ?? 42;
    if (!Number.isInteger(epochs)) fail('반복 횟수는 정수로 입력하세요.');
    const steps = ds.count * epochs;
    if (
      epochs < 1 ||
      steps > maxSteps ||
      !Number.isInteger(seed) ||
      seed < 0 ||
      seed > 2147483647 ||
      (value.preset !== undefined && value.preset !== cap.preset)
    )
      fail('학습 횟수, 설정, 시드를 확인하세요. 최대 1,000회입니다.');
    const frequency = frequencyFor(steps);
    const start = parent?.checkpoints.at(-1)?.step || 0;
    const run: Run = {
      id: id('run'),
      dataset_id: ds.id,
      name: ds.name,
      trigger: ds.trigger,
      preset: cap.preset,
      epochs,
      seed,
      steps,
      count: ds.count,
      frequency,
      state: 'queued',
      simulated: development,
      created: Date.now(),
      checkpoints: [],
      start,
      parent_id: parent?.id,
      engine: base().engine,
      environment: cap.environment,
      recipe: recipe(),
      revision: base().revision,
    };
    checkSpace(steps - start, frequency);
    return this.add('run', run, key, fp);
  }
  command(r: Run) {
    const cap = trainingCapabilities();
    if (
      !cap.available ||
      cap.simulated !== r.simulated ||
      cap.environment !== r.environment ||
      r.recipe !== recipe() ||
      r.revision !== base().revision ||
      r.engine !== base().engine
    )
      throw Error(cap.reason || '학습 설정 또는 모델 버전이 변경되었습니다.');
    checkSpace(r.steps - r.start, r.frequency);
    const ds = this.dataset(r.dataset_id);
    const files = Object.fromEntries(
      Object.entries(ds.files)
        .filter(([k]) => k.startsWith('train/'))
        .map(([k, v]) => [k.slice(6), v]),
    );
    const parent = r.parent_id && this.run(r.parent_id);
    const resume = parent
      ? { resume: checkpointPath(parent.id, r.start), checkpoint_sha256: parent.checkpoints.at(-1)!.sha256 }
      : {};
    mkdirSync(runPath(r.id), { recursive: true, mode: 0o700 });
    return {
      directory: runPath(r.id),
      calibrated: !development,
      images: join(folderOf(ds.id), 'train'),
      files,
      seed: r.seed,
      epochs: r.epochs,
      resolution: cap.resolution,
      frequency: r.frequency,
      count: r.count,
      start: r.start,
      simulated: r.simulated,
      ...resume,
    };
  }
  discardCheckpoints(run: Run) {
    if (!this.canDiscard(run))
      throw new Problem(409, 'in_use', '학습이나 등록 작업에서 사용 중인 저장본입니다.');
    if (!/^run_[a-f0-9]{32}$/.test(run.id) || run.checkpoints.some((c) => !Number.isSafeInteger(c.step)))
      fail('학습 작업과 저장 회차를 확인하세요.');
    checkDirectory('runs', run.id, 'checkpoints');
    // Only a run's verified ZIPs. Registered adapters and all datasets are independent.
    const retained = run.checkpoints.filter((cp) => {
      try {
        rmSync(checkpointPath(run.id, cp.step), { force: true });
        return false;
      } catch {
        return true;
      }
    });
    run.checkpoints = retained;
    this.update(run);
    if (retained.length)
      throw new Problem(409, 'in_use', '일부 파일이 사용 중입니다. 잠시 후 다시 시도하세요.');
    return run;
  }
  deleteRun(run: Run) {
    this.discardCheckpoints(run);
    return this.forget('run', run.id);
  }
  async importAdapter(
    query: URLSearchParams, key: string | null,
    receive: (path: string) => Promise<{ bytes: number; sha256: string; layers: number }>,
  ) {
    if ([...query.keys()].some((k) => !['name', 'trigger'].includes(k) || query.getAll(k).length !== 1))
      fail('표시 이름과 호출 단어만 지정할 수 있습니다.');
    const name = label(query.get('name'), 80, '이름');
    const trigger = query.get('trigger')?.trim() ? label(query.get('trigger'), 48, '호출 단어') : '';
    checkDirectory('adapters');
    const folder = join(home, 'adapters');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const tmp = join(folder, id('pending'));
    mkdirSync(tmp, { mode: 0o700 });
    try {
      const { sha256, bytes, layers } = await receive(join(tmp, 'adapter.safetensors'));
      const fp = hash(canonical({ name, trigger, sha256 }));
      const prior = key && this.existing(key, fp);
      if (prior) return prior;
      return this.publish(tmp, {
        id: id('lora'), name, trigger, bytes, source: 'external', layers,
        sha256, scale: 0.8, registered: true, created: Date.now(),
        revision: base().revision, simulated: development,
      }, key, fp);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  private publish(tmp: string, a: Personal, key: string | null, fp: string) {
    const dest = join(home, 'adapters', a.id);
    writeFileSync(join(tmp, 'manifest.json'), JSON.stringify(a, null, 2));
    renameSync(tmp, dest);
    try {
      return this.add('lora', a, key, fp);
    } catch (error) {
      rmSync(dest, { recursive: true, force: true });
      throw error;
    }
  }
  async promote(value: any, key: string | null, fp: string) {
    fields(value, ['run_id', 'step', 'name']);
    const r = this.run(value.run_id);
    const cp = r.checkpoints.find((c) => c.step === value.step);
    if (!cp || !this.canRegister(r))
      throw new Problem(409, 'invalid_checkpoint', '완료된 저장본을 선택하세요.');
    const name = label(value.name, 80, '이름');
    availableSpace();
    this.registrations.add(r);
    const { result, tmp } = await prepare(join(home, 'adapters'), {
      op: 'promote',
      source: checkpointPath(r.id, cp.step),
      ...cp,
      simulated: development,
    }).finally(() => this.registrations.delete(r));
    const a: Personal = {
      id: id('lora'),
      run_id: r.id,
      step: cp.step,
      trigger: r.trigger,
      name,
      created: Date.now(),
      bytes: result.bytes,
      sha256: result.sha256,
      scale: 0.8,
      registered: true,
      revision: r.revision,
      simulated: development,
    };
    return this.publish(tmp, a, key, fp);
  }
}
