import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join, sep } from 'node:path';
import { Problem } from './policy.js';
import { data, pathOf, type Store } from './store.js';

export const outputLocation = {
  directory: join(data, 'outputs'),
  separator: sep,
  manager: process.platform === 'win32' ? '탐색기' : process.platform === 'darwin' ? 'Finder' : '파일 관리자',
};

export function outputFile(db: Store, request: unknown) {
  if (
    !request ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    Object.keys(request).some((key) => key !== 'asset_id')
  )
    throw new Problem(400, 'invalid_request', '결과 이미지 ID만 지정하세요.');
  if (!lstatSync(outputLocation.directory, { throwIfNoEntry: false })?.isDirectory())
    throw new Problem(404, 'not_found', '결과 폴더를 찾을 수 없습니다.');
  if (!('asset_id' in request)) return undefined;
  const key = request.asset_id;
  if (typeof key !== 'string' || !/^asset_[a-f0-9]{32}$/.test(key))
    throw new Problem(400, 'invalid_request', '결과 이미지 ID를 확인하세요.');
  const asset = db.getAsset(key);
  if (
    asset?.id !== key ||
    asset.kind !== 'outputs' ||
    !lstatSync(pathOf(asset), { throwIfNoEntry: false })?.isFile()
  )
    throw new Problem(404, 'not_found', '결과 파일을 찾을 수 없습니다. 저장 위치를 확인하세요.');
  return pathOf(asset);
}

export function folderCommand(file?: string, platform: NodeJS.Platform = process.platform) {
  const dir = outputLocation.directory;
  if (platform === 'win32')
    return {
      exe: join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'),
      args: file ? ['/select,', file] : [dir],
    };
  if (platform === 'darwin') return { exe: '/usr/bin/open', args: file ? ['-R', file] : [dir] };
  return { exe: 'xdg-open', args: [dir] };
}

export function openOutputFolder(file?: string) {
  const { exe, args } = folderCommand(file);
  return new Promise<void>((resolve, reject) => {
    const failed = () =>
      reject(new Problem(503, 'open_failed', '폴더를 열지 못했습니다. 표시된 경로를 복사해 주세요.'));
    const child = spawn(exe, args, { shell: false, stdio: 'ignore' });
    child.once('error', failed);
    // Explorer hands the request to the desktop and has no reliable exit status.
    if (process.platform === 'win32') {
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    } else child.once('exit', (code) => (code === 0 ? resolve() : failed()));
  });
}
