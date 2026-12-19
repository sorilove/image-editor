// Also imported by the installer before TypeScript has been compiled.
import { join } from 'node:path';

export function pythonPath(root: string, platform: string = process.platform) {
  return join(root, '.venv', platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
}

export function backend(platform: string = process.platform, arch: string = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'metal';
  if (platform === 'linux' && arch === 'x64') return 'cuda';
  return null;
}

// Keep tokens and proxy credentials out of the worker. Windows needs the system
// and user paths to start the venv launcher. WSL may need a driver library path.
export function workerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    LANG: 'en_US.UTF-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
  };
  const keys =
    process.platform === 'win32'
      ? ['SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'PATH']
      : ['HOME'];
  if (process.platform !== 'win32') env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  if (process.platform === 'linux')
    keys.push('LD_LIBRARY_PATH', 'CUDA_VISIBLE_DEVICES', 'CUDA_HOME', 'CUDA_PATH');
  for (const key of keys) if (process.env[key]) env[key] = process.env[key];
  return env;
}
