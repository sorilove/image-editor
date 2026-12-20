import { readFileSync, watchFile, unwatchFile } from 'node:fs';
import { join } from 'node:path';
import { data, development, Store } from './store.js';
import { comfyServer } from './comfy.js';

process.umask(0o077);
const port = Number(process.env.ATELIER_COMFY_PORT || 8000);
if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 3738)
  throw Error('ATELIER_COMFY_PORT에는 편집기와 다른 포트를 지정하세요.');
try {
  const pidPath = join(data, 'server.pid');
  const pid = Number(readFileSync(pidPath, 'utf8'));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid editor session');
  process.kill(pid, 0);
  const db = new Store({ readOnly: true });
  const probe = await fetch('http://127.0.0.1:3738/v1/health', {
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
  await probe.body?.cancel();
  if (probe.headers.get('x-atelier-instance') !== db.instance) throw Error('Invalid editor instance');
  const server = comfyServer(db, 3738, join(data, 'comfy.sqlite'));
  server.once('error', () => {
    console.error(port + '번 포트를 열 수 없습니다. 이미 실행 중인 프로그램을 확인하세요.');
    server.shutdown();
    process.exitCode = 1;
  });
  server.once('close', () => {
    unwatchFile(pidPath);
    db.db.close();
  });
  server.listen(port, '127.0.0.1', () => {
    // A separately launched listener must not outlive this editor session.
    watchFile(pidPath, { interval: 1000, persistent: false }, () => {
      try {
        if (Number(readFileSync(pidPath, 'utf8')) === pid) return;
      } catch {}
      server.shutdown();
    });
    process.once('SIGINT', server.shutdown);
    process.once('SIGTERM', server.shutdown);
    console.log('Atelier · ComfyUI 호환 API  http://127.0.0.1:' + port);
    if (development) console.log('개발 모드 · 실제 모델을 사용하지 않습니다.');
    console.log('편집기에서 발급한 토큰을 갤러리의 API Key에 입력하세요. 종료하려면 Ctrl+C를 누르세요.');
  });
} catch {
  console.error('이미지 편집기를 먼저 실행하세요. 개발 모드에서는 npm run comfy -- --dev 를 사용하세요.');
  process.exitCode = 1;
}
