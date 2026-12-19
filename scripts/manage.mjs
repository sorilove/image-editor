// Runs before npm ci. Node 24.12+ can load the shared, type-only TS annotations.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { backend, chooseEngine, pythonPath, referenceBudget, runtime, runtimeFile, workerEnv } from './platform.ts';

const root = resolve(import.meta.dirname, '..');
const [command, ...args] = process.argv.slice(2);
const [major, minor] = process.versions.node.split('.').map(Number);
process.umask(0o077);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function run(file, argv, env = process.env, stdio = 'inherit') {
  const result = spawnSync(file, argv, { cwd: root, env, stdio });
  if (result.error) {
    if (file === 'uv' && result.error.code === 'ENOENT')
      fail('uv를 설치한 다음 새 터미널에서 다시 실행하세요. https://docs.astral.sh/uv/');
    fail(result.error.message);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (major < 24 || (major === 24 && minor < 12)) fail('Node.js 24.12 이상이 필요합니다.');

function findConda() {
  const windows = process.platform === 'win32';
  const candidates = [process.env.CONDA_EXE, windows ? 'conda.exe' : 'conda'];
  for (const base of [homedir(), process.env.ProgramData, process.env.LOCALAPPDATA, '/opt']) {
    if (!base || (windows && base === '/opt')) continue;
    for (const name of ['anaconda3', 'miniconda3', 'miniforge3']) {
      const path = join(base, name, windows ? 'Scripts/conda.exe' : 'bin/conda');
      if (existsSync(path)) candidates.push(path);
    }
  }
  for (const conda of new Set(candidates.filter(Boolean))) {
    const list = () => spawnSync(conda, ['env', 'list', '--json'], {
      encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' },
    });
    const info = list();
    if (info.status === 0) return { conda, list, info };
  }
}

function installPython(engine) {
  const extra = engine ? ['--extra', 'engine'] : [];
  const preference = process.env.ATELIER_ENV || 'auto';
  if (!['auto', 'conda', 'uv'].includes(preference)) fail('ATELIER_ENV는 auto, conda, uv 중 하나입니다.');
  const detected = preference !== 'uv' && findConda();
  if (detected) {
    const { conda, list, info } = detected;
    const find = (result) => JSON.parse(result.stdout).envs.find(p => basename(p) === 'image-editor');
    let prefix = find(info);
    if (!prefix) {
      run(conda, ['create', '-y', '-n', 'image-editor', '--override-channels', '-c', 'conda-forge', 'python=3.12', 'pip']);
      prefix = find(list());
    }
    if (!prefix || !existsSync(join(prefix, 'conda-meta'))) fail('image-editor 환경을 확인하세요.');
    const python = join(prefix, process.platform === 'win32' ? 'python.exe' : 'bin/python');
    console.log('Conda', python);
    run(python, ['-c', 'import sys; sys.exit(0 if sys.version_info[:2] == (3,12) else "image-editor requires Python 3.12")']);
    // Install only locked packages. Never prune Conda-managed packages.
    const requirements = join(root, '.runtime', engine ? 'engine.txt' : 'dev.txt');
    run('uv', ['export', '--frozen', '--no-emit-project', ...extra, '--output-file', requirements],
      process.env, ['ignore', 'ignore', 'inherit']);
    run('uv', ['pip', 'install', '--python', python, '--no-deps', '-r', requirements]);
    return python;
  }
  if (preference === 'conda') fail('conda를 실행할 수 없습니다.');
  console.log('uv .venv');
  run('uv', ['sync', '--frozen', '--python', '3.12', ...extra, '--inexact'], {
    ...process.env,
    UV_CACHE_DIR: join(root, '.cache', 'uv'),
    UV_PROJECT_ENVIRONMENT: join(root, '.venv'),
  });
  return join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
}

if (command === 'setup') {
  const auto = args.includes('--auto');
  const smi = (...flags) => spawnSync('nvidia-smi', flags,
    { encoding: 'utf8', timeout: 10000 }).stdout || '';
  const cuda = auto && backend() === 'cuda';
  const engine = args.includes('--engine') || (auto && chooseEngine(backend(),
    cuda ? smi('-L') : '', cuda ? smi() : ''));
  if (cuda && !engine) console.log('CUDA 13 지원 GPU와 드라이버를 확인하지 못해 개발 모드를 선택했습니다.');
  const skip = args.includes('--skip-models');
  if (args.some((arg) => !['--auto', '--engine', '--skip-models'].includes(arg)) || (skip && !engine && !auto))
    fail('사용법  npm run setup  또는  npm run setup:auto / setup:engine [-- --skip-models]');
  if (engine && !backend())
    fail(
      'Apple Silicon Mac 또는 NVIDIA GPU가 있는 x64 Windows/Linux가 필요합니다.',
    );
  const npm = process.env.npm_execpath;
  if (!npm) fail('npm run setup 또는 npm run setup:engine으로 실행하세요.');
  console.log(engine ? '이미지 엔진 설치' : '개발 환경 설치 · 모델 다운로드 없음');
  mkdirSync(join(root, '.runtime'), { recursive: true });
  const python = installPython(engine);
  run(python, ['-c', 'from PIL import Image'], workerEnv());
  run(process.execPath, [npm, 'ci', '--include=dev', '--no-audit', '--no-fund']);
  run(process.execPath, [npm, 'run', 'build']);
  if (engine) {
    // Fail early before transferring any weights.
    run(python, ['worker/engine.py', '--check'], workerEnv());
    if (!skip) {
      run(python, ['scripts/models.py']);
      run(python, ['scripts/models.py', '--rewriters']);
    }
  }
  const singleReference = engine && backend() === 'cuda'
    ? referenceBudget(smi('--query-gpu=memory.total', '--format=csv,noheader,nounits')) : 1024;
  writeFileSync(runtimeFile(root), JSON.stringify({ python, engine, singleReference }));
  if (skip && engine) console.log('모델 다운로드를 건너뛰었습니다. npm run models:all로 설치하세요.');
  else console.log('설치 완료 · ' + (engine ? 'npm start' : 'npm run dev'));
} else if (command === 'start') {
  const config = runtime(root);
  if (!config || !existsSync(config.python)) fail('npm run setup:auto를 먼저 실행하세요.');
  run(process.execPath, ['dist/server/main.js', ...(config.engine ? [] : ['--dev'])]);
} else if (command === 'python') {
  const python = pythonPath(root);
  if (!existsSync(python)) fail('먼저 npm run setup으로 개발 환경을 설치하세요.');
  if (!backend() && args[0] !== 'scripts/models.py')
    fail('이 시스템에서는 GPU 실측을 지원하지 않습니다.');
  run(python, args, { ...process.env, PYTHONUTF8: '1' });
} else {
  fail('npm run setup으로 시작하세요.');
}
