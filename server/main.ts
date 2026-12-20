import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { backend, workerEnv } from '../scripts/platform.js';
import { listenForStop } from '../scripts/server-control.js';
import { Store, data, development, root } from './store.js';
import { Queue, python } from './queue.js';
import { application } from './http.js';
import { engineOrder, probe } from './engines.js';
process.umask(0o077);
if (!development && !backend()) {
  console.error(
    '이 환경에서는 npm run dev로 개발 서버를 실행하세요. Windows의 GPU 설정은 README를 참고하세요.',
  );
  process.exit(1);
}
if (!existsSync(python) || spawnSync(python, ['-c', 'import PIL'], { env: workerEnv() }).status !== 0) {
  console.error('먼저 ' + (development ? 'npm run setup' : 'npm run setup:auto') + '를 실행하세요.');
  process.exit(1);
}
if (!development) {
  for (const id of engineOrder(backend())) {
    console.log(id + ' 실행 환경 확인 중…');
    const result = probe(id);
    console.log(id, result.reason || result.device || result.backend);
  }
}
const db = new Store(),
  queue = new Queue(db);
const server = application(db, queue);
const pid = join(data, 'server.pid');
let release: (() => void) | undefined;
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  server.close();
  server.closeAllConnections();
  await queue.shutdown();
  db.db.close();
  if (existsSync(pid) && readFileSync(pid, 'utf8') === String(process.pid)) rmSync(pid, { force: true });
  release?.();
  process.exit(0);
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error('3738 포트를 사용 중입니다. 실행 중인 서버를 종료한 뒤 다시 시도하세요.');
  db.db.close();
  process.exit(1);
});
server.listen(3738, '127.0.0.1', () => {
  if (process.platform === 'win32') release = listenForStop(root, data, close);
  writeFileSync(pid, String(process.pid));
  queue.start();
  if (development) console.log('개발 모드 · 실제 모델을 사용하지 않습니다.');
  console.log('Atelier http://127.0.0.1:3738');
  if (process.platform === 'win32') console.log('종료하려면 Windows-종료.cmd 또는 Ctrl+C를 사용하세요.');
});
