// Also imported by the installer before TypeScript has been compiled.
import { existsSync, readFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';

export function runtimeFile(root: string, platform: string = process.platform) {
  return join(root, '.runtime', platform + '-' + process.arch + '.json');
}

export function runtime(root: string, platform: string = process.platform) {
  const file = runtimeFile(root, platform);
  if (!existsSync(file)) return;
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof config.python !== 'string' || !isAbsolute(config.python))
    throw Error('Python 설정이 잘못되었습니다. 설치를 다시 실행하세요.');
  return config as { python: string; engine: boolean; singleReference?: number };
}

// A 1024px reference can exhaust 24 GiB when the model is already resident.
export function referenceBudget(memoryMiB: string) {
  const total = Number(memoryMiB.trim().split(/\r?\n/)[0]);
  return total > 0 && total <= 24 * 1024 ? 512 : 1024;
}

export function pythonPath(root: string, platform: string = process.platform) {
  return runtime(root, platform)?.python ??
    join(root, '.venv', platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
}

// CUDA PyTorch and MLX have incompatible Python dependency and CUDA DLL sets.
export function torchEnvironment(root: string, platform: string = process.platform) {
  return join(root, '.runtime', 'pytorch-' + platform + '-' + process.arch);
}

export function torchPython(root: string, platform: string = process.platform) {
  return join(torchEnvironment(root, platform), platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
}

// Asset inspection can run in either environment if one was removed after setup.
export function appPython(root: string, platform: string = process.platform) {
  const original = pythonPath(root, platform);
  const torch = torchPython(root, platform);
  return existsSync(original) || !existsSync(torch) ? original : torch;
}

export function supportsTorchInstall(gpuList: string, driver: string, compute: string) {
  const version = driver.match(/CUDA (?:UMD )?Version:\s*(\d+)\.(\d+)/i);
  return /^GPU \d+:/m.test(gpuList) && Number(compute.trim().split(/\r?\n/)[0]) >= 8 &&
    (Number(version?.[1]) > 12 || (Number(version?.[1]) === 12 && Number(version?.[2]) >= 8));
}

export function backend(platform: string = process.platform, arch: string = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'metal';
  if ((platform === 'linux' || platform === 'win32') && arch === 'x64') return 'cuda';
  return null;
}

export function chooseEngine(target: ReturnType<typeof backend>, gpuList: string, driver: string) {
  const version = driver.match(/CUDA (?:UMD )?Version:\s*(\d+)/i);
  return target === 'metal' || (target === 'cuda' && /^GPU \d+:/m.test(gpuList) && Number(version?.[1]) >= 13);
}

// Keep tokens and proxy credentials out of the worker. Windows needs the system
// and user paths to start the venv launcher. WSL may need a driver library path.
export function workerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    LANG: 'en_US.UTF-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
  };
  const keys =
    process.platform === 'win32'
      // NVML reads ProgramFiles to initialize nvidia-smi on Windows.
      ? ['SystemRoot', 'ProgramFiles', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'PATH']
      : ['HOME'];
  if (process.platform !== 'win32') env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  if (process.platform === 'linux')
    keys.push('LD_LIBRARY_PATH', 'CUDA_HOME', 'CUDA_PATH');
  if (process.platform !== 'darwin') keys.push('CUDA_VISIBLE_DEVICES');
  for (const key of keys) if (process.env[key]) env[key] = process.env[key];
  return env;
}
