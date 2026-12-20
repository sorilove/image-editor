import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function serverData(root: string, development: boolean) {
  return development
    ? resolve(process.env.ATELIER_DEV_DATA || join(root, 'data-dev'))
    : resolve(process.env.ATELIER_DATA || join(root, 'data'));
}

function read(path: string) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

// Windows cannot deliver a graceful SIGTERM. Only this launch watches this request.
export function listenForStop(root: string, data: string, close: () => void) {
  const id = randomUUID();
  const control = join(data, 'server.control');
  const request = join(data, id + '.stop');
  const session = JSON.stringify({ root, pid: process.pid, id });
  watchFile(request, { interval: 300, persistent: false }, (file) => {
    if (file.isFile()) close();
  });
  writeFileSync(control, session, { mode: 0o600 });
  return () => {
    unwatchFile(request);
    rmSync(request, { force: true });
    if (read(control) === session) rmSync(control, { force: true });
  };
}

export async function stopServer(root: string) {
  let unconfirmed = false;
  // The normal and preview servers share the same port. Never signal a PID directly.
  const modes = process.env.ATELIER_DEV === '1' ? [true] : [false, true];
  for (const dev of modes) {
    const data = serverData(root, dev);
    const pid = Number(read(join(data, 'server.pid')));
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0); // Existence check only, including for older versions.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
      throw error;
    }
    const control = join(data, 'server.control');
    const session = read(control);
    const target = JSON.parse(session || 'null');
    if (target?.root !== root || target.pid !== pid || !/^[0-9a-f-]{36}$/.test(target.id)) {
      unconfirmed = true;
      continue;
    }
    try {
      writeFileSync(join(data, target.id + '.stop'), '', { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    console.log('Atelier 종료 중입니다. 작업 정리가 끝날 때까지 기다려 주세요.');
    // Training can take up to two minutes to finish writing its checkpoint.
    const deadline = Date.now() + 130_000;
    while (read(control) === session) {
      if (Date.now() >= deadline) throw new Error('종료를 확인하지 못했습니다. 서버 창을 확인하세요.');
      await delay(200);
    }
    return true;
  }
  if (unconfirmed) throw new Error('이 폴더의 서버를 확인할 수 없습니다. 서버 창에서 Ctrl+C를 누르세요.');
  return false;
}
