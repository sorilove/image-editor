import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freemem } from 'node:os';
import { createInterface } from 'node:readline';
import { root, data, development, id, pathOf, Store, active, type Job, type Profile, type ImageEngine } from './store.js';
import { torchLayoutMatches, torchMemoryMode, torchRestart, workerFor } from './engines.js';
import { appPython, workerEnv } from '../scripts/platform.js';
import { stepCommand } from './composition.js';
import { label, usesModel } from '../dashboard/composition-types.js';
import { Training, adapterPath, runPath, type Run } from './training.js';
import {
  availableSpace,
  enhancerReason,
  textReason,
  upscalerReason,
  enhancerSpec,
  isOmni,
  manifest,
  missingQuotes,
  reason,
  engineErrors,
  singleReference,
} from './policy.js';

export const python = appPython(root);
export class Queue extends EventEmitter {
  current?: Job;
  readonly training: Training;
  run?: Run;
  private trainer?: ChildProcessWithoutNullStreams;
  private proc?: ChildProcessWithoutNullStreams;
  private idle?: NodeJS.Timeout;
  private killTimer?: NodeJS.Timeout;
  private destinations: string[] = [];
  private stopping = false;
  private retiring = false;
  private saverWorker = false;
  private workerEngine?: ImageEngine;
  private workerModel?: string;
  private failure?: string;
  private pendingCommand?: string;
  private part?: ReturnType<typeof stepCommand>;
  private compositionCommand?: Record<string, unknown>;
  loaded?: Profile;
  get loadedEngine() {
    return this.loaded ? (development ? 'preview' : this.workerEngine) : undefined;
  }
  constructor(
    private db: Store,
    private engine = join(root, development ? 'worker/preview.py' : 'worker/engine.py'),
    private idleMs = 600000,
  ) {
    super();
    this.training = new Training(db);
    this.setMaxListeners(100);
  }
  start() {
    for (const r of this.training.pending()) {
      if (r.state !== 'queued') {
        r.state = 'interrupted';
        r.ended = Date.now();
        r.error = r.checkpoints.length
          ? '서버가 종료되었습니다. 마지막 저장본을 확인하세요.'
          : '저장하기 전에 서버가 종료되었습니다. 새로 학습해 주세요.';
        this.saveRun(r);
      }
    }
    for (const j of this.db.pending())
      if (j.state !== 'queued') {
        j.state = 'interrupted';
        j.ended = Date.now();
        j.error = '서버가 작업 중에 종료되었습니다.';
        this.save(j);
      }
    this.pump();
  }
  private saveRun(r: Run) {
    this.training.update(r);
    this.emit(r.id, r);
  }
  cancelRun(run: Run) {
    const r = run.id === this.run?.id ? this.run : run;
    if (r.state === 'queued') {
      r.state = 'cancelled';
      r.ended = Date.now();
      this.saveRun(r);
    } else if (r.state === 'running') {
      r.state = 'cancelling';
      this.saveRun(r);
      const child = this.trainer;
      try {
        writeFileSync(join(runPath(r.id), 'cancel'), '');
      } catch {
        child?.kill();
      }
      this.killTimer = setTimeout(() => child?.kill('SIGKILL'), 120000).unref();
    }
    return r;
  }
  private startRun(run: Run) {
    this.run = run;
    run.started = Date.now();
    run.state = 'running';
    run.progress = { event: 'starting', step: run.start, steps: run.steps };
    this.saveRun(run);
    let complete = false;
    const finish = (ok: boolean) => {
      clearTimeout(this.killTimer);
      this.trainer = undefined;
      this.run = undefined;
      run.ended = Date.now();
      run.state = this.stopping
        ? 'interrupted'
        : run.state === 'cancelling'
          ? 'cancelled'
          : ok && complete && run.checkpoints.at(-1)?.step === run.steps
            ? 'succeeded'
            : 'failed';
      if (run.state === 'failed') run.error ??= '학습이 중단되었습니다. GPU 메모리와 학습 로그를 확인하세요.';
      this.saveRun(run);
      this.emit('trainingClosed');
      setImmediate(() => this.pump());
    };
    try {
      const command = this.training.command(run);
      const child = (this.trainer = this.spawnWorker(join(root, 'worker/train.py')));
      child.on('error', () => {
        run.error = '학습 프로세스를 시작하지 못했습니다.';
      });
      child.stdin.on('error', () => child.kill());
      child.stderr.on('data', (buf) => {
        try {
          appendFileSync(join(data, 'logs/training.log'), buf);
        } catch {}
      });
      const errors: Record<string, string> = {
        gpu_busy: '다른 작업이 GPU를 사용하고 있습니다.',
        gpu_memory: 'GPU 메모리가 부족합니다. 다른 앱을 닫은 뒤 마지막 저장본부터 재개하세요.',
        dataset_changed: '학습 자료가 바뀌었습니다. 자료를 다시 등록하세요.',
        nonfinite: '계산 결과에 이상이 있어 학습을 멈췄습니다.',
        disk_full: '저장 공간이 부족합니다.',
        invalid_checkpoint: '저장본이 손상되었거나 설정과 맞지 않습니다.',
        invalid_adapter: 'LoRA 파일 검사에 실패했습니다.',
        training_changed: '학습 환경이 바뀌었습니다. npm run check:training 으로 다시 검사하세요.',
      };
      createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.event === 'error') run.error = errors[msg.reason];
          if (msg.event === 'checkpoint') {
            const cp = msg.checkpoint;
            if (
              !Number.isInteger(cp.step) ||
              cp.step <= (run.checkpoints.at(-1)?.step ?? run.start) ||
              cp.step > run.steps ||
              !/^[a-f0-9]{64}$/.test(cp.sha256) ||
              !/^[a-f0-9]{64}$/.test(cp.adapter_sha256)
            )
              throw Error();
            run.checkpoints.push(cp);
          }
          if (msg.event === 'done') complete = msg.step === run.steps && msg.simulated === run.simulated;
          const { reason, checkpoint, ...progress } = msg;
          run.progress = {
            ...progress,
            step: msg.step ?? run.progress?.step,
            steps: run.steps,
            loss: msg.loss ?? run.progress?.loss,
            updated: msg.updated ?? run.progress?.updated,
            peak_bytes: msg.peak_bytes ?? run.progress?.peak_bytes,
          };
          this.saveRun(run);
        } catch {
          child.kill();
        }
      });
      child.once('close', (code) => finish(code === 0));
      child.stdin.end(JSON.stringify(command) + '\n');
    } catch (e) {
      run.error = (e as Error).message;
      finish(false);
    }
  }
  private save(j: Job) {
    this.db.update(j);
    this.emit(j.id, j);
  }
  private spawnWorker(script: string, executable = python) {
    const sandbox = '/usr/bin/sandbox-exec';
    const cmd =
      process.platform === 'darwin' && existsSync(sandbox)
        ? [sandbox, '-p', '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))', executable]
        : [executable];
    return spawn(cmd[0], [...cmd.slice(1), '-u', script], {
      cwd: root,
      env: workerEnv(),
      windowsHide: true,
    });
  }
  private launch(id: ImageEngine) {
    const worker = id === 'pytorch' ? workerFor(id) : { script: this.engine, python };
    this.workerEngine = id;
    const proc = (this.proc = this.spawnWorker(worker.script, worker.python));
    let retry: string | undefined;
    proc.stderr.on('data', (buf) => {
      try {
        appendFileSync(join(data, 'logs/worker.log'), buf);
      } catch {}
    });
    proc.on('error', () => {
      this.failure = 'Python을 실행할 수 없습니다.';
    });
    proc.stdin.on('error', () => {
      if (this.proc === proc) this.retire();
    });
    createInterface({ input: proc.stdout }).on('line', (line) => {
      if (proc !== this.proc || !this.current || this.current.state !== 'running' || this.retiring) return;
      try {
        const msg = JSON.parse(line);
        if (msg.event === 'recycle' || msg.event === 'memory_retry') {
          if (!this.pendingCommand) throw Error('Unexpected worker restart');
          const command = JSON.parse(this.pendingCommand);
          const fallback = msg.event === 'memory_retry';
          if (fallback && id !== 'pytorch') throw Error('Unexpected memory retry');
          retry = JSON.stringify(id === 'pytorch' ? torchRestart(command, msg)
            : { ...command, reloaded_from_mib: msg.free_before_mib }) + '\n';
          this.pendingCommand = id === 'pytorch' && !fallback ? retry : undefined;
          this.current.progress = { event: fallback ? 'memory_retry' : 'reloading' };
          this.save(this.current);
          this.retire();
          return;
        }
        this.receive(msg);
      } catch {
        this.failure = '결과를 저장하지 못했습니다. 저장 공간과 작업 로그를 확인하세요.';
        this.retire();
      }
    });
    proc.once('close', () => {
      clearTimeout(this.killTimer);
      this.proc = undefined;
      this.loaded = undefined;
      this.workerEngine = undefined;
      this.retiring = false;
      if (retry && !this.stopping && this.current?.state === 'running') {
        try {
          this.launch(id).stdin.write(retry);
          return;
        } catch {
          this.failure = '이미지 엔진을 다시 시작하지 못했습니다.';
        }
      }
      this.workerModel = undefined;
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
          if (j.request.composition && /^asset_[a-f0-9]{32}$/.test(name)) {
            try {
              rmSync(p + '.work', { recursive: true, force: true, maxRetries: 2 });
            } catch {
              console.warn('합성 임시 폴더가 사용 중이어서 정리할 수 없습니다.', name);
            }
          }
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
    // Closing a healthy worker's input lets Python release its hooks and the
    // file lock before the next engine starts. Busy cancellation needs a signal.
    if (this.workerEngine === 'pytorch' && !this.current && proc.stdin.writable) {
      this.killTimer = setTimeout(() => this.terminate(proc), 6000);
      proc.stdin.end();
      return;
    }
    this.terminate(proc);
  }
  private terminate(proc: ChildProcessWithoutNullStreams) {
    if (proc !== this.proc || proc.exitCode !== null || proc.signalCode !== null) return;
    // The Windows venv launcher starts a child interpreter. Cancelling only
    // the launcher can leave the child owning CUDA memory and the GPU lease.
    if (this.workerEngine === 'pytorch' && process.platform === 'win32' && proc.pid) {
      const kill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      if (spawnSync(kill, ['/PID', String(proc.pid), '/T', '/F'],
        { windowsHide: true, timeout: 5000, stdio: 'ignore' }).status === 0) return;
    }
    proc.kill('SIGTERM');
    this.killTimer = setTimeout(() => proc.kill('SIGKILL'), 3500);
  }
  async shutdown() {
    this.stopping = true;
    clearTimeout(this.idle);
    if (this.run) {
      const run = this.run;
      await new Promise<void>((resolve) => {
        this.once('trainingClosed', resolve);
        this.cancelRun(run);
      });
    }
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
    if (this.stopping || this.current || this.run || this.retiring) return;
    clearTimeout(this.idle);
    const next = this.db.nextWaiting();
    if (next?.startsWith('run_')) {
      if (this.proc) return this.retire();
      return this.startRun(this.training.run(next));
    }
    const job = next && this.db.get(next);
    if (!job) {
      if (this.proc) this.idle = setTimeout(() => this.retire(), this.idleMs).unref();
      return;
    }
    const r = job.request;
    // Pre-engine-selection jobs were always MLX. Keep the original model pinned.
    const selected = job.model.engine_id === 'pytorch' ? 'pytorch' : 'mlx';
    if (this.proc && selected !== this.workerEngine) return this.retire();
    // Accelerate hooks and mapped BF16 tensors can keep a second model's worth
    // of committed RAM alive. Release the old process before changing weights.
    const textModel = r.text_model ?? (selected === 'pytorch' ? 'bf16' : 'q8');
    const workerModel = selected === 'pytorch' ? JSON.stringify([
      textModel, r.profile, r.omni_scale, r.lora_id, job.model.adapter?.sha256, r.lora_scale,
    ]) : textModel;
    if (this.proc && workerModel !== this.workerModel) return this.retire();
    // CUDA can retain the high-water mark of a previous normal job.
    // Release that pool before claiming a queued low-memory job.
    if (this.proc && selected === 'mlx' && r.gpu_memory_saver && !this.saverWorker) return this.retire();
    this.failure = undefined;
    this.current = job;
    job.started = Date.now();
    job.state = 'running';
    job.progress = { event: 'starting' };
    this.save(job);
    try {
      availableSpace();
      const error = reason(r.profile, selected) || textReason(textModel);
      if (error) throw Error(error);
      const planned = manifest(r.profile, r.enhancer, r.omni_scale, r.edit_method, r.restore_method, selected, textModel);
      if (!development && (job.model.engine !== planned.engine ||
          (r.text_model !== undefined && (job.model.text_model !== planned.text_model ||
            job.model.text_revision !== planned.text_revision || job.model.text_sha256 !== planned.text_sha256 ||
            job.model.vae_sha256 !== planned.vae_sha256)) ||
          (selected === 'pytorch' && (job.model.bits !== planned.bits ||
            job.model.pytorch_precision !== 'q8' || r.pytorch_precision !== 'q8')) ||
          job.model.revision !== planned.revision || job.model.shared_revision !== planned.shared_revision ||
          JSON.stringify(job.model.transformer_sha256) !== JSON.stringify(planned.transformer_sha256) ||
          (r.engine && r.engine !== 'auto' && r.engine !== selected)))
        throw Error('접수한 뒤 엔진 또는 모델 버전이 바뀌었습니다. 다시 요청하세요.');
      const issue = enhancerReason(r.enhancer);
      if (issue) throw Error(issue);
      if ((r.edit_method === 'ai' || r.restore_method === 'ai') && !development) {
        const reason = upscalerReason();
        if (reason) throw Error(reason);
        if (job.model.upscaler?.sha256 !== planned.upscaler?.sha256)
          throw Error('접수한 뒤 AI 확대 모델이 변경되었습니다. 다시 요청하세요.');
      }
      const personal = r.lora_id && this.training.adapter(r.lora_id);
      const pinned = job.model.adapter;
      if (
        personal &&
        (personal.id !== pinned?.id ||
          personal.sha256 !== pinned.sha256 ||
          personal.revision !== pinned.revision ||
          job.model.revision !== planned.revision ||
          r.lora_scale !== pinned.scale)
      )
        throw Error('작업을 접수한 뒤 LoRA가 바뀌었습니다.');
      if (isOmni(r.profile)) {
        const omni = personal ? job.model.omni_adapter : pinned;
        const expected = planned.adapter!;
        const turbo = job.model.turbo_adapter;
        if (
          job.model.revision !== planned.revision ||
          job.model.steps !== planned.steps ||
          job.model.cfg !== planned.cfg ||
          turbo?.sha256 !== planned.turbo_adapter?.sha256 ||
          turbo?.revision !== planned.turbo_adapter?.revision ||
          turbo?.scale !== planned.turbo_adapter?.scale ||
          omni?.sha256 !== expected.sha256 ||
          omni.revision !== expected.revision ||
          omni.scale !== expected.scale
        )
          throw Error('작업을 접수한 뒤 Omni 버전이나 강도가 바뀌었습니다.');
      }
      if (r.enhancer) {
        const spec = enhancerSpec(r.profile, r.enhancer, textModel);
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
        engine: selected,
        text_model: textModel,
        ...(selected === 'pytorch' ? { gpu_memory_mode: torchMemoryMode(r), pytorch_precision: 'q8' } :
          r.gpu_memory_saver ? { available_ram_bytes: freemem() } : {}),
        ...(personal
          ? {
              lora_path: adapterPath(personal.id, personal.source),
              lora_sha256: personal.sha256,
              personal_layers: personal.layers ?? 224,
              lora_trigger: personal.trigger,
            }
          : {}),
        // Persisted jobs from before enhancers were introduced used the built-in encoder.
        enhancer: r.enhancer ?? 'builtin',
        enhancer_spec: job.model.enhancer,
        reference_paths: r.references.map(resolveAsset),
        // The existing worker budget also drives automatic work sizing. Keep it independent.
        reference_override: r.reference_size,
        reference_size: r.references.length === 1 ? singleReference : 512,
        mask_path: r.mask ? resolveAsset(r.mask) : null,
        output_paths: this.destinations.map((id) => pathOf({ kind: 'outputs', id })),
      };
      const proc = this.proc || this.launch(selected);
      this.saverWorker = !!r.gpu_memory_saver;
      this.workerModel = workerModel;
      if (r.composition) {
        this.compositionCommand = command;
        this.sendPart(job);
      } else {
        const line = JSON.stringify(command) + '\n';
        this.pendingCommand = selected === 'pytorch' || (r.edit_size && r.edit_size !== 'off') ? line : undefined;
        proc.stdin.write(line);
      }
    } catch (e) {
      job.state = 'failed';
      job.error = (e as Error).message;
      this.finish(job);
    }
  }
  private sendPart(job: Job) {
    const part = this.part = stepCommand(job, this.db);
    job.progress = { event: 'composing', part: part.part, parts: part.parts, part_label: label(part.elements) };
    this.save(job);
    const cmd = { ...this.compositionCommand, composition_step: part,
      output_paths: this.destinations.map(id => pathOf({kind:'outputs', id})) };
    this.pendingCommand = JSON.stringify(cmd) + '\n';
    this.proc!.stdin.write(this.pendingCommand);
  }
  private receive(msg: any) {
    const job = this.current!;
    const part = this.part;
    const drawing = !part || usesModel(part.elements);
    if (msg.event === 'error') {
      if (msg.reason === 'empty_selection' || msg.reason === 'location_missing') {
        this.failure = msg.reason === 'empty_selection'
          ? '합성할 영역이 없습니다. 선택 위치와 보호 영역을 확인하세요.'
          : '해당 위치를 찾지 못했습니다. 직접 영역을 지정해 주세요.';
        this.retire();
        return;
      }
      if (msg.reason === 'gpu_memory') {
        this.failure = this.workerEngine === 'pytorch' && torchMemoryMode(job.request) !== 'speed'
          ? '메모리 절약 방식에서도 GPU 메모리가 부족합니다. 다른 앱을 닫거나 참조 크기와 수를 줄여 주세요.'
          : 'GPU 메모리가 부족합니다. 메모리 절약을 선택하거나 해상도와 참조 수를 줄여 주세요.';
        this.retire();
        return;
      }
      if (msg.reason === 'insufficient_ram' || msg.reason === 'offload_failed') {
        this.failure = msg.reason === 'insufficient_ram'
          ? '시스템 RAM 여유가 부족합니다. 다른 프로그램을 닫거나 GPU 메모리 절약 모드를 꺼 주세요.'
          : 'GPU와 시스템 RAM 사이에서 모델을 옮기지 못했습니다. 작업 로그를 확인하거나 절약 모드를 꺼 주세요.';
        this.retire();
        return;
      }
      if (msg.reason === 'padding_too_small' || msg.reason === 'upscale_failed') {
        this.failure = msg.reason === 'padding_too_small'
          ? '원본을 그대로 넣기에는 작업 크기가 작습니다. 해상도를 높이거나 일반 확대를 선택하세요.'
          : 'AI 확대에 실패했습니다. 확대 모델 파일과 작업 로그를 확인하세요.';
        this.retire();
        return;
      }
      if (job.request.lora_id && msg.reason === 'lora_corrupt') {
        this.training.rejectAdapter(job.request.lora_id);
        this.failure = '등록 이후 LoRA 파일이 변경되었습니다. 원본 파일이나 학습 저장본으로 다시 등록하세요.';
        this.retire();
        return;
      }
      if (job.request.lora_id && msg.loading) {
        this.failure = 'LoRA를 불러오지 못했습니다. 파일과 GPU 메모리를 확인하세요.';
        this.retire();
        return;
      }
      this.failure =
        msg.reason === 'critical_pressure'
          ? '메모리가 부족합니다. 다른 앱의 사용량을 확인하거나 크기와 참조 수를 줄여 주세요.'
          : msg.reason === 'gpu_busy'
            ? '다른 작업이 GPU를 사용하고 있습니다. 잠시 후 다시 시도하세요.'
            : msg.loading
              ? '모델 로드에 실패했습니다. ' +
                (this.workerEngine === 'pytorch' ? 'npm run verify:pytorch' : 'npm run verify') + '와 작업 로그를 확인하세요.'
              : msg.reason === 'enhancement_failed' || job.request.mode === 'enhance'
                ? '문장을 보완하지 못했습니다. 원문을 사용하거나 다시 시도하세요.'
                : '이미지를 처리하지 못했습니다. 작업 로그를 확인하세요.';
      // A failure specific to an optional text model must not disable the other choice.
      if (msg.loading && this.workerEngine && !job.request.text_model)
        engineErrors[this.workerEngine][job.request.profile] = this.failure;
      this.retire();
      return;
    }
    if (msg.event !== 'done') {
      if (part) Object.assign(msg, { part: part.part, parts: part.parts, part_label: label(part.elements) });
      if (msg.event === 'ready') this.loaded = job.request.profile;
      job.progress = job.progress?.offload
        ? { offload: job.progress.offload, memory_retry: job.progress.memory_retry, ...msg }
        : msg;
      this.save(job);
      return;
    }
    const { outputs, event, applied_prompt, enhancement, ...metrics } = msg;
    if (drawing && !development && (metrics.applied_engine !== this.workerEngine ||
        metrics.compute_precision !== job.model.compute_precision ||
        (job.model.text_model && metrics.text_model !== job.model.text_model)))
      throw Error('접수한 이미지 엔진과 실제 실행 결과가 일치하지 않습니다.');
    const torch = this.workerEngine === 'pytorch';
    if (drawing && torch && !development && (metrics.pytorch_precision !== 'q8' || metrics.q8_layers !== 228))
      throw Error('PyTorch 이미지 모델 정밀도가 요청과 일치하지 않습니다.');
    if (drawing && torch && !development && job.request.mode !== 'enhance' &&
        (metrics.vae_decode_precision !== 'float32' ||
          (job.request.mode === 'edit' && metrics.vae_encode_precision !== 'float32')))
      throw Error('PyTorch VAE의 FP32 변환을 확인하지 못했습니다.');
    const mode = torchMemoryMode(job.request);
    const saver = torch ? metrics.offload !== 'model' : !!job.request.gpu_memory_saver;
    if (drawing && !development && (saver !== Boolean(metrics.gpu_memory_saver) ||
        (saver && !(metrics.offload_bytes > 0)) ||
        (torch && !torchLayoutMatches(mode, metrics, this.pendingCommand === undefined))))
      throw Error('GPU 메모리 절약 모드 적용을 확인하지 못했습니다.');
    if (
      drawing && job.request.lora_id && (!part || part.enabled) &&
      !development &&
      (metrics.personal_layers !== (job.model.adapter?.layers ?? 224) ||
        metrics.lora_layers !== (isOmni(job.request.profile) ? 224 : metrics.personal_layers) ||
        metrics.lora_scale !== (part?.scale ?? job.request.lora_scale) ||
        metrics.lora_sha256 !== job.model.adapter?.sha256)
    )
      throw Error();
    if (part && (!drawing || !part.enabled) && metrics.lora_sha256) throw Error('Unexpected personal LoRA');
    if (drawing && isOmni(job.request.profile) && !development) {
      const omni = job.request.lora_id ? job.model.omni_adapter : job.model.adapter;
      const turbo = job.model.turbo_adapter;
      if (
        metrics.turbo_sha256 !== turbo?.sha256 ||
        metrics.turbo_scale !== turbo?.scale ||
        (turbo && metrics.sigma_shift_terminal !== null) ||
        (job.request.mode !== 'enhance' &&
          (metrics.steps !== job.model.steps || metrics.cfg !== job.model.cfg ||
            metrics.negative_prompt !== job.model.negative_prompt)) ||
        metrics.omni_scale !== omni?.scale ||
        metrics.omni_sha256 !== omni?.sha256 ||
        metrics.lora_layers !== 224
      )
        throw Error();
    }
    if (
      job.request.enhancer &&
      (enhancement?.id !== job.request.enhancer ||
        enhancement?.layers !== job.model.enhancer?.layers ||
        !enhancement.prompt?.trim() ||
        (job.request.mode === 'enhance' && enhancement.prompt !== applied_prompt))
    )
      throw Error();
    if (job.request.locate) {
      if (!Array.isArray(metrics.located) || metrics.located.length !== 4 ||
          metrics.located.some((n: number) => !Number.isFinite(n) || n < 0 || n > 1))
        throw Error('Invalid bounding box');
      job.located = metrics.located;
    }
    if (enhancement) {
      job.enhancement = {
        ...enhancement,
        missing_quotes: missingQuotes(job.request.prompt, enhancement.prompt),
      };
    }
    if (!Array.isArray(outputs) || outputs.length !== this.destinations.length) throw Error();
    if (drawing && typeof job.request.reference_size === 'number' && metrics.reference_size !== job.request.reference_size)
      throw Error('선택한 참조 해상도와 적용한 해상도가 다릅니다.');
    if (drawing && job.request.reference_size === 'auto' &&
        (!Array.isArray(metrics.reference_dimensions) ||
          metrics.reference_dimensions.length !== (part ? 1 + part.elements.length : job.request.references.length) ||
          !metrics.reference_dimensions.every(({ width, height }: { width: number; height: number }) =>
            [width, height].every(n => Number.isInteger(n) && n > 0 && n % 32 === 0) &&
            width * height >= 65536 && width * height <= 16777216)))
      throw Error('원본 기준 참조 크기를 확인하지 못했습니다.');
    if (part) {
      const {work_width: w, work_height: h} = metrics;
      const last = part.part === part.parts - 1;
      if (![w,h].every(n => Number.isInteger(n) && n >= 256 && n <= 2048 && n % 32 === 0) ||
          part.part !== job.stages!.length || (part.part > 0 &&
          (w !== job.stages![0].work_width || h !== job.stages![0].work_height))) throw Error('Invalid stage canvas');
      const checkpoint = last ? [] : this.destinations.map((id) => {
        const a = { id, kind: 'outputs' as const, width: w, height: h, bytes: statSync(pathOf({id, kind:'outputs'})).size };
        this.db.put(a);
        return a;
      });
      job.stages!.push({label: label(part.elements), outputs: checkpoint, seconds: metrics.seconds,
        model: drawing ? { engine: job.model.engine_id, profile: job.request.profile,
          adapter: part.enabled && job.model.adapter ? { ...job.model.adapter, scale: part.scale! } : undefined,
          omni: job.model.omni_adapter ?? (!job.request.lora_id && job.model.adapter || undefined),
          turbo: job.model.turbo_adapter ?? undefined } : undefined,
        work_width: w, work_height: h, used_model: drawing, applied_prompt, peak_bytes: metrics.peak_bytes,
        content_width: metrics.content_width ?? w, content_height: metrics.content_height ?? h,
        dimensions: metrics.stage_dimensions, scale: drawing ? part.scale : undefined,
        upscale_sha256: metrics.upscale_sha256, upscaled_seconds: metrics.upscale_s });
      if (!last) {
        this.destinations = Array.from({ length: job.request.count }, () => id('asset'));
        this.sendPart(job);
        return;
      }
      metrics.seconds = job.stages!.reduce((n,s) => n + s.seconds, 0);
      metrics.peak_bytes = Math.max(...job.stages!.map(s => s.peak_bytes ?? 0));
    }
    const optimized = job.request.edit_size && job.request.edit_size !== 'off';
    const width = optimized ? metrics.saved_width : job.request.width;
    const height = optimized ? metrics.saved_height : job.request.height;
    if (!optimized && job.request.mode === 'edit') {
      const source = this.db.getAsset(job.request.references[0])!;
      metrics.original_width = source.width;
      metrics.original_height = source.height;
    }
    if (optimized) {
      const original = this.db.getAsset(job.request.references[0])!;
      if (metrics.edit_method !== (job.request.edit_method ?? 'lanczos'))
        throw Error('편집 준비 방식이 일치하지 않습니다.');
      if (metrics.edit_method === 'pad' &&
          (metrics.content_width !== original.width || metrics.content_height !== original.height ||
           width !== original.width || height !== original.height))
        throw Error('여백 처리 중 원본 크기가 변경되었습니다.');
      if (!development && metrics.edit_method === 'ai' &&
          (metrics.content_width > original.width || metrics.content_height > original.height) &&
          (!metrics.upscale_sha256 || metrics.upscale_sha256 !== job.model.upscaler?.sha256))
        throw Error('AI 확대 모델을 검증하지 못했습니다.');
      const restoreAI = !development && job.request.restore_method === 'ai' &&
        job.request.restore_size && (width > metrics.content_width || height > metrics.content_height);
      if (restoreAI
        ? !metrics.restore_sha256 || metrics.restore_sha256 !== job.model.upscaler?.sha256 ||
          metrics.restore_count !== outputs.length
        : metrics.restore_sha256 || metrics.restore_count)
        throw Error('편집 후 AI 복원 결과를 검증하지 못했습니다.');
      if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) ||
          (job.request.restore_size
            ? width !== original.width || height !== original.height
            : width > 2048 || height > 2048)) throw Error('잘못된 편집 결과 크기입니다.');
    }
    job.outputs = this.destinations.map((id, i) => {
      const file = pathOf({ kind: 'outputs', id });
      return {
        ...outputs[i],
        id,
        kind: 'outputs',
        bytes: statSync(file).size,
        width,
        height,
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
    this.part = undefined;
    this.compositionCommand = undefined;
    this.pendingCommand = undefined;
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
