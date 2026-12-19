// Runs before npm ci. Node 24.12+ can load the shared, type-only TS annotations.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backend, pythonPath, workerEnv } from './platform.ts';

const root = resolve(import.meta.dirname, '..');
const python = pythonPath(root);
const [command, ...args] = process.argv.slice(2);
const [major, minor] = process.versions.node.split('.').map(Number);
process.umask(0o077);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function run(file, argv, env = process.env) {
  const result = spawnSync(file, argv, { cwd: root, env, stdio: 'inherit' });
  if (result.error) {
    if (file === 'uv' && result.error.code === 'ENOENT')
      fail('uv를 설치한 다음 새 터미널에서 다시 실행하세요. https://docs.astral.sh/uv/');
    fail(result.error.message);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (major < 24 || (major === 24 && minor < 12)) fail('Node.js 24.12 이상이 필요합니다.');

if (command === 'setup') {
  const engine = args.includes('--engine');
  const skip = args.includes('--skip-models');
  if (args.some((arg) => !['--engine', '--skip-models'].includes(arg)) || (skip && !engine))
    fail('사용법  npm run setup  또는  npm run setup:engine [-- --skip-models]');
  if (engine && !backend())
    fail(
      '모델은 Apple Silicon Mac 또는 NVIDIA GPU가 있는 x64 Linux(WSL 2 포함)에서 설치하세요. 개발용은 npm run setup을 사용하세요.',
    );
  const npm = process.env.npm_execpath;
  if (!npm) fail('npm run setup 또는 npm run setup:engine으로 실행하세요.');
  console.log(engine ? '이미지 엔진 설치' : '개발 환경 설치 · 모델 다운로드 없음');
  const sync = ['sync', '--frozen', '--python', '3.12'];
  // A developer setup must not uninstall an existing GPU environment.
  if (engine) sync.push('--extra', 'engine');
  else sync.push('--inexact');
  run('uv', sync, {
    ...process.env,
    UV_CACHE_DIR: join(root, '.cache', 'uv'),
    UV_PROJECT_ENVIRONMENT: join(root, '.venv'),
  });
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
  if (skip) console.log('모델 다운로드를 건너뛰었습니다. npm run models:all로 설치하세요.');
  else console.log('설치 완료 · ' + (engine ? 'npm start' : 'npm run dev'));
} else if (command === 'python') {
  if (!existsSync(python)) fail('먼저 npm run setup으로 개발 환경을 설치하세요.');
  if (!backend() && args[0] !== 'scripts/models.py')
    fail('GPU 실측은 Apple Silicon Mac 또는 x64 Linux의 이미지 엔진이 필요합니다.');
  run(python, args, { ...process.env, PYTHONUTF8: '1' });
} else {
  fail('npm run setup으로 시작하세요.');
}
