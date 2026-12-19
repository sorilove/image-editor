import { existsSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { backend, workerEnv } from '../scripts/platform.js';
import { Store, data, development } from './store.js';
import { Queue, python } from './queue.js';
import { application } from './http.js';
process.umask(0o077);
if (!development && !backend()) {
  console.error(
    '이 환경에서는 npm run dev로 개발 서버를 실행하세요. Windows의 GPU 설정은 README를 참고하세요.',
  );
  process.exit(1);
}
const probe = development ? 'import PIL' : 'import PIL, mlx, mflux';
if (!existsSync(python) || spawnSync(python, ['-c', probe], { env: workerEnv() }).status !== 0) {
  console.error('먼저 ' + (development ? 'npm run setup' : 'npm run setup:engine') + '을 실행하세요.');
  process.exit(1);
}
const db = new Store(),
  queue = new Queue(db);
const server = application(db, queue);
const pid = join(data, 'server.pid');
let started = false,
  closing = false;
async function close() {
  if (closing) return;
  closing = true;
  server.close();
  server.closeAllConnections();
  await queue.shutdown();
  db.db.close();
  if (started) rmSync(pid, { force: true });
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
  writeFileSync(pid, String(process.pid));
  started = true;
  queue.start();
  if (development) console.log('개발 모드 · 실제 모델을 사용하지 않습니다.');
  console.log('Atelier http://127.0.0.1:3738');
});
