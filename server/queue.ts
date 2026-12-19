import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { root, data, development, id, pathOf, Store, active, type Job, type Profile } from './store.js';
import { pythonPath, workerEnv } from '../scripts/platform.js';
import {
  availableSpace,
  enhancerReason,
  enhancerSpec,
  missingQuotes,
  reason,
  runtimeErrors,
  singleReference,
} from './policy.js';

export const python = pythonPath(root);
export class Queue extends EventEmitter {
  current?: Job;
  private proc?: ChildProcessWithoutNullStreams;
  private idle?: NodeJS.Timeout;
  private killTimer?: NodeJS.Timeout;
  private destinations: string[] = [];
  private stopping = false;
  private retiring = false;
  private failure?: string;
  loaded?: Profile;
  constructor(
    private db: Store,
    private engine = join(root, development ? 'worker/preview.py' : 'worker/engine.py'),
    private idleMs = 600000,
  ) {
    super();
    this.setMaxListeners(100);
  }
  start() {
    for (const j of this.db.pending())
      if (j.state !== 'queued') {
        j.state = 'interrupted';
        j.ended = Date.now();
        j.error = '서버가 작업 중에 종료되었습니다.';
        this.save(j);
      }
    this.pump();
  }
  private save(j: Job) {
    this.db.update(j);
    this.emit(j.id, j);
  }
  private launch() {
    const sandbox = '/usr/bin/sandbox-exec';
    const cmd =
      process.platform === 'darwin' && existsSync(sandbox)
        ? [sandbox, '-p', '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))', python]
        : [python];
    const proc = (this.proc = spawn(cmd[0], [...cmd.slice(1), '-u', this.engine], {
      cwd: root,
      env: workerEnv(),
    }));
    proc.stderr.on('data', (buf) => {
      try {
        appendFileSync(join(data, 'logs/worker.log'), buf);
      } catch {}
    });
    proc.on('error', () => {
      this.failure = 'Python을 실행할 수 없습니다.';
    });
    proc.stdin.on('error', () => proc.kill('SIGKILL'));
    createInterface({ input: proc.stdout }).on('line', (line) => {
      if (proc !== this.proc || !this.current || this.current.state !== 'running' || this.retiring) return;
      try {
        this.receive(JSON.parse(line));
      } catch {
        this.failure = '결과를 저장하지 못했습니다. 저장 공간과 작업 로그를 확인하세요.';
        this.retire();
      }
    });
    proc.once('close', () => {
      clearTimeout(this.killTimer);
      this.proc = undefined;
      this.loaded = undefined;
      this.retiring = false;
      if (this.current) {
        const j = this.current;
        if (j.state === 'cancelling') j.state = 'cancelled';
        else if (this.stopping) {
          j.state = 'interrupted';
          j.error = '서버가 작업 중에 종료되었습니다.';
        } else {
          j.state = 'failed';
          j.error = this.failure || '이미지 엔진이 중단되었습니다. 작업 로그를 확인하세요.';
        }
        for (const name of this.destinations) {
          const p = pathOf({ kind: 'outputs', id: name });
          rmSync(p, { force: true });
          rmSync(p + '.part', { force: true });
        }
        this.finish(j);
      }
      this.pump();
      this.emit('closed');
    });
    return proc;
  }
  private retire() {
    if (!this.proc || this.retiring) return;
    const proc = this.proc;
    this.retiring = true;
    proc.kill('SIGTERM');
    this.killTimer = setTimeout(() => proc.kill('SIGKILL'), 3500);
  }
  async shutdown() {
    this.stopping = true;
    clearTimeout(this.idle);
    if (this.proc)
      await new Promise<void>((resolve) => {
        this.once('closed', resolve);
        this.retire();
      });
  }
  cancel(job: Job) {
    const j = this.current?.id === job.id ? this.current : job;
    if (j.state === 'running') {
      j.state = 'cancelling';
      this.save(j);
      this.retire();
    } else if (j.state === 'queued') {
      j.state = 'cancelled';
      j.ended = Date.now();
      this.save(j);
    }
    return j;
  }
  pump() {
    if (this.stopping || this.current || this.retiring) return;
    clearTimeout(this.idle);
    const job = this.db.pending().find((j) => j.state === 'queued');
    if (!job) {
      if (this.proc) this.idle = setTimeout(() => this.retire(), this.idleMs).unref();
      return;
    }
    const r = job.request;
    this.failure = undefined;
    this.current = job;
    job.started = Date.now();
    job.state = 'running';
    job.progress = { event: 'starting' };
    this.save(job);
    try {
      availableSpace();
      const error = reason(r.profile);
      if (error) throw Error(error);
      const issue = enhancerReason(r.enhancer);
      if (issue) throw Error(issue);
      if (r.enhancer) {
        const spec = enhancerSpec(r.profile, r.enhancer);
        const pinned = job.model.enhancer;
        if (
          !pinned ||
          pinned.id !== spec.id ||
          pinned.revision !== spec.revision ||
          pinned.sha256 !== spec.sha256
        )
          throw Error('접수한 문장 보완 모델의 버전이 바뀌었습니다. 새 작업으로 요청하세요.');
      }
      const resolveAsset = (key: string) => pathOf(this.db.getAsset(key)!);
      this.destinations = Array.from({ length: r.mode === 'enhance' ? 0 : r.count }, () => id('asset'));
      const command = {
        ...r,
        // Persisted jobs from before enhancers were introduced used the built-in encoder.
        enhancer: r.enhancer ?? 'builtin',
        enhancer_spec: job.model.enhancer,
        reference_paths: r.references.map(resolveAsset),
        reference_size: r.references.length === 1 ? singleReference : 512,
        mask_path: r.mask ? resolveAsset(r.mask) : null,
        output_paths: this.destinations.map((id) => pathOf({ kind: 'outputs', id })),
      };
      const proc = this.proc || this.launch();
      proc.stdin.write(JSON.stringify(command) + '\n');
    } catch (e) {
      job.state = 'failed';
      job.error = (e as Error).message;
      this.finish(job);
    }
  }
  private receive(msg: any) {
    const job = this.current!;
    if (msg.event === 'error') {
      this.failure =
        msg.reason === 'critical_pressure'
          ? '메모리가 부족합니다. 다른 앱의 사용량을 확인하거나 크기와 참조 수를 줄여 주세요.'
          : msg.reason === 'gpu_busy'
            ? '다른 성능 시험이 GPU를 사용하고 있습니다. 잠시 후 다시 시도하세요.'
            : msg.loading
              ? '모델 로드에 실패했습니다. npm run verify와 작업 로그를 확인하세요.'
              : msg.reason === 'enhancement_failed' || job.request.mode === 'enhance'
                ? '문장을 보완하지 못했습니다. 원문을 사용하거나 다시 시도하세요.'
                : '이미지를 처리하지 못했습니다. 작업 로그를 확인하세요.';
      if (msg.loading) runtimeErrors[job.request.profile] = this.failure;
      this.retire();
      return;
    }
    if (msg.event !== 'done') {
      if (msg.event === 'ready') this.loaded = job.request.profile;
      job.progress = msg;
      this.save(job);
      return;
    }
    const { outputs, event, applied_prompt, enhancement, ...metrics } = msg;
    if (
      job.request.enhancer &&
      (enhancement?.id !== job.request.enhancer ||
        enhancement?.layers !== job.model.enhancer?.layers ||
        !enhancement.prompt?.trim())
    )
      throw Error();
    if (enhancement) {
      job.enhancement = {
        ...enhancement,
        missing_quotes: missingQuotes(job.request.prompt, enhancement.prompt),
      };
    }
    if (!Array.isArray(outputs) || outputs.length !== this.destinations.length) throw Error();
    job.outputs = this.destinations.map((id, i) => {
      const file = pathOf({ kind: 'outputs', id });
      return {
        ...outputs[i],
        id,
        kind: 'outputs',
        bytes: statSync(file).size,
        width: job.request.width,
        height: job.request.height,
      };
    });
    job.applied_prompt = applied_prompt;
    job.metrics = metrics;
    job.progress = { event: 'done' };
    job.state = 'succeeded';
    try {
      this.finish(job);
    } catch (e) {
      job.state = 'running';
      job.outputs = [];
      throw e;
    }
  }
  private finish(j: Job) {
    j.ended = Date.now();
    if (active(j)) throw Error('Job still active');
    if (j.state === 'succeeded') this.db.saveSuccess(j);
    else this.db.update(j);
    this.current = undefined;
    this.destinations = [];
    this.emit(j.id, j);
    setImmediate(() => this.pump());
  }
}
