import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { backend, pythonPath, torchPython, workerEnv } from '../scripts/platform.js';
import { root, type EngineChoice, type GpuMemoryMode, type ImageEngine, type Job, type Params } from './store.js';

export const engineIds: ImageEngine[] = ['pytorch', 'mlx'];
export const diffusersRevision = '80c7ed262aeffbeb43ef13ae04baeb9b84515a69';
export type Probe = {
  reason: string | null;
  backend?: 'cuda' | 'metal';
  device?: string;
  vram_mib?: number;
  torch?: string;
  q8?: boolean;
  diffusers?: string;
};
const probes = new Map<ImageEngine, Probe>();

export function workerFor(id: ImageEngine) {
  return id === 'pytorch'
    ? { python: torchPython(root), script: join(root, 'worker/torch_engine.py') }
    : { python: pythonPath(root), script: join(root, 'worker/engine.py') };
}

// Run the actual worker's offline imports, matrix multiply and convolution once
// per server lifetime, without allocating model weights or taking the job lock.
export function probe(id: ImageEngine): Probe {
  const prior = probes.get(id);
  if (prior) return prior;
  const result = inspect(id);
  probes.set(id, result);
  return result;
}

function inspect(id: ImageEngine): Probe {
  const target = backend();
  if (!target) return { reason: '지원하는 GPU 플랫폼이 아닙니다.' };
  if (id === 'pytorch' && target !== 'cuda')
    return { reason: 'PyTorch CUDA는 NVIDIA GPU가 있는 Windows·Linux에서 사용할 수 있습니다.' };
  const { python, script } = workerFor(id);
  const setup = id === 'pytorch' ? 'npm run setup:pytorch' : 'npm run setup:engine';
  if (!existsSync(python) || (id === 'mlx' && python === torchPython(root)))
    return { reason: setup + '으로 설치하세요.' };
  const child = spawnSync(python, ['-u', script, '--check'], {
    env: workerEnv(), cwd: root, windowsHide: true, encoding: 'utf8', timeout: 180000,
  });
  if (child.status === 0) {
    try {
      const { event, engine, backend: actual, device, vram_mib, torch, diffusers, source, q8 } =
        JSON.parse(child.stdout);
      if (id === 'pytorch' && source !== 'https://github.com/huggingface/diffusers/archive/' + diffusersRevision + '.zip')
        return { reason: '설치한 Diffusers의 버전을 확인하세요. ' + setup };
      if (event === 'gpu_ok' && engine === id && actual === target)
        return { reason: null, backend: actual, device, vram_mib, torch, diffusers, q8 };
    } catch { /* Reject unrecognized probe output. */ }
  }
  console.warn(id + ' GPU 검사 실패', child.error?.message || child.stderr?.slice(-1200));
  return { reason: (id === 'pytorch' ? 'BF16 CUDA' : 'MLX') +
    ' 실행 검사에 실패했습니다. 드라이버와 설치 상태를 확인하세요. ' + setup };
}

// Old clients and queued jobs used the MLX switch for both engines.
export function torchMemoryMode(r: Pick<Params, 'gpu_memory_mode' | 'gpu_memory_saver'>): GpuMemoryMode {
  return r.gpu_memory_mode ?? (r.gpu_memory_saver === undefined ? 'auto' : r.gpu_memory_saver ? 'memory' : 'speed');
}

export function torchRestart(
  command: { gpu_memory_mode: GpuMemoryMode; edit_available_mib?: number; memory_retry?: boolean },
  event: { event: 'recycle' | 'memory_retry'; edit_available_mib: number },
) {
  const retry = event.event === 'memory_retry';
  if (!Number.isSafeInteger(event.edit_available_mib) || event.edit_available_mib < 0 || command.memory_retry ||
      (retry ? command.gpu_memory_mode !== 'auto' : command.edit_available_mib !== undefined))
    throw Error('Unexpected memory retry');
  // Reuse the original edit_size=auto canvas, even if available VRAM changed.
  return { ...command, edit_available_mib: command.edit_available_mib ?? event.edit_available_mib, memory_retry: retry };
}

export function torchLayoutMatches(mode: GpuMemoryMode, metrics: NonNullable<Job['metrics']>, retried: boolean) {
  if (metrics.gpu_memory_mode !== mode || metrics.memory_retry !== retried) return false;
  if (retried && (mode !== 'auto' || metrics.offload !== 'sequential')) return false;
  switch (metrics.offload) {
    case 'model': return mode !== 'memory' && metrics.resident_blocks === 32;
    case 'group': return mode === 'auto' && (metrics.resident_blocks ?? 0) > 0 && (metrics.group_size ?? 0) > 0 &&
      metrics.resident_blocks! + metrics.group_size! <= 32;
    case 'sequential': return mode !== 'speed' && metrics.resident_blocks === 0;
    default: return false;
  }
}

export function engineOrder(target: ReturnType<typeof backend>): ImageEngine[] {
  return target === 'cuda' ? ['pytorch', 'mlx'] : ['mlx', 'pytorch'];
}

// Preferences apply only before admission. Never silently reroute a pinned job.
export function selectEngine(
  choice: EngineChoice, target: ReturnType<typeof backend>, issue: (id: ImageEngine) => string | null,
) {
  const ids = choice === 'auto' ? engineOrder(target) : [choice];
  const errors = [];
  for (const id of ids) {
    const reason = issue(id);
    if (!reason) return { id, reason: null };
    errors.push((id === 'pytorch' ? 'PyTorch · ' : 'MLX · ') + reason);
  }
  return { id: ids[0], reason: errors.join(' / ') };
}
