import { fail, Problem } from './policy.js';
import { active, hash, type Job, type Store } from './store.js';
import type { Training } from './training.js';
import { compositionAssets } from './composition.js';

export type HistoryPreview = {
  records: number;
  files: number;
  protected_files: number;
  revision: string;
};
export type HistoryResult = {
  removed: number;
  deleted_files?: number;
  deleted_outputs?: string[];
  protected_files?: number;
  failed_files?: number;
};

function protectInputs(ids: Set<string>, job: Job) {
  for (const id of job.request.references ?? []) ids.add(id);
  if (job.request.mask) ids.add(job.request.mask);
  if (job.request.composition) {
    for (const id of compositionAssets(job.request.composition)) ids.add(id);
    for (const stage of job.stages ?? []) for (const output of stage.outputs) ids.add(output.id);
  }
}

export function selectionIds(body: unknown) {
  if (!body || typeof body !== 'object' || !('outputs' in body) || Object.keys(body).length !== 1)
    return fail('삭제할 이미지 ID 목록을 지정하세요.');
  const ids = body.outputs;
  // The history panel contains up to 100 jobs with four images each.
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 400 ||
    ids.some((id) => typeof id !== 'string' || !/^asset_[a-f0-9]{32}$/.test(id)) ||
    new Set(ids).size !== ids.length
  )
    return fail('기록에서 서로 다른 결과 이미지를 1~400장 선택하세요.');
  return new Set<string>(ids);
}

// Resolve only visible results. In particular, "all" must never expand to
// files previously kept by a history-only deletion, or to uploaded originals.
export function historyPlan(store: Store, training: Training, key: string | Set<string>, output?: string) {
  const selection = typeof key === 'string' ? undefined : key;
  const single = typeof key === 'string' && key !== 'finished';
  const entry = single ? store.historyEntry(key) : undefined;
  if (single && (!entry || (output && !entry.outputs.some((pic) => pic.id === output))))
    throw new Problem(404, 'not_found', '삭제할 기록이 없습니다.');
  if (entry && active(entry))
    throw new Problem(409, 'job_active', '진행 중인 작업의 기록은 삭제할 수 없습니다.');
  const targets = entry ? [entry] : store.finishedHistory();
  const held = training.sourceAssets();
  // A finished edit needs its inputs for comparison and reuse while it stays
  // in history. When clearing all pages, first protect only live jobs.
  for (const job of entry ? store.laterHistory(entry.id) : store.pending()) protectInputs(held, job);
  let files = 0;
  let protectedFiles = 0;
  const rows = [];
  for (const job of targets) {
    const ids = job.outputs
      .filter((pic) => (selection ? selection.has(pic.id) : !output || pic.id === output))
      .map((pic) => pic.id);
    const deletable = ids.filter((id) => !held.has(id));
    // Individual image selections never implicitly select their intermediate files.
    const checkpoints = !selection && !output && job.stages && job.outputs.length === deletable.length &&
      store.get(job.id)?.outputs.length === deletable.length
      ? job.stages.slice(job.request.composition?.resume?.step ?? 0).flatMap(s => s.outputs.map(a => a.id))
      : [];
    const disposable = checkpoints.filter(id => !held.has(id));
    files += disposable.length;
    protectedFiles += checkpoints.length - disposable.length;
    files += deletable.length;
    protectedFiles += ids.length - deletable.length;
    // Results always predate the jobs using them. Walk newest to oldest so
    // a protected edit also keeps its own references, including chains of edits.
    if (job.outputs.length !== deletable.length || (selection && !ids.length)) protectInputs(held, job);
    if (!selection || ids.length) rows.push({ job, ids, deletable, disposable });
  }
  if (selection && files + protectedFiles !== selection.size)
    throw new Problem(
      412,
      'history_changed',
      '선택한 이미지가 변경됐습니다. 기록을 확인하고 다시 선택하세요.',
    );
  const preview: HistoryPreview = {
    records: rows.length,
    files,
    protected_files: protectedFiles,
    revision: hash(JSON.stringify(rows.map(({ job, ids, deletable, disposable }) => [job.id, ids, deletable,disposable]))),
  };
  return { preview, rows };
}

export function deleteResults(store: Store, plan: ReturnType<typeof historyPlan>): HistoryResult {
  const deleted: string[] = [];
  const held = new Set<string>();
  let removed = 0,
    files = 0,
    failed = 0,
    protectedFiles = plan.preview.protected_files;
  for (const { job, ids, deletable,disposable } of plan.rows) {
    const before = deleted.length;
    for (const id of deletable) {
      if (held.has(id)) {
        protectedFiles++;
        continue;
      }
      try {
        if (store.deleteOutput(job.id, id)) files++;
        deleted.push(id);
      } catch {
        failed++;
      }
    }
    if (deleted.length !== before) removed++;
    if (deleted.length - before < ids.length) {
      protectInputs(held, job);
      protectedFiles += disposable.length;
      continue;
    }
    for (const id of disposable) {
      if (held.has(id)) { protectedFiles++; continue; }
      try {
        if(store.deleteOutput(job.id, id, true)) files++;
        deleted.push(id);
      } catch { failed++; }
    }
    if (!ids.length) removed += Number(store.removeHistory(job));
  }
  return {
    removed,
    deleted_files: files,
    deleted_outputs: deleted,
    protected_files: protectedFiles,
    failed_files: failed,
  };
}
