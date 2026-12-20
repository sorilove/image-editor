/** Local agent CLI. JSON requests on stdin, results on stdout, progress on stderr. */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
const port = Number(process.env.ATELIER_PORT || 3738);
const base = 'http://127.0.0.1:' + port + '/v1/';
const token = process.env.ATELIER_TOKEN;
const types = { '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
async function call(path, method = 'GET', body, headers = {}) {
  const response = await fetch(base + path, {
    method,
    body,
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, ...headers },
  });
  if (!response.ok) throw Error(response.status + ' ' + (await response.text()));
  return response;
}
async function asset(name) {
  const mime = types[extname(name).toLowerCase()];
  if (!mime) throw Error('PNG, JPEG, WebP만 업로드할 수 있습니다.');
  return (await call('assets', 'POST', await readFile(name), { 'Content-Type': mime })).json();
}
async function input() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw.trim());
}
async function submit(path, value) {
  const headers = {
    'Content-Type': 'application/json',
    'Idempotency-Key': process.env.ATELIER_REQUEST_KEY || randomUUID(),
  };
  return (await call(path, 'POST', JSON.stringify(value), headers)).json();
}
function checked(id, kind) {
  if (!new RegExp('^' + kind + '_[a-f0-9]{32}$').test(id)) throw Error(kind + ' ID를 확인하세요.');
  return id;
}
async function watch(id, training = false) {
  const path = training ? 'training/runs/' + checked(id, 'run') : 'jobs/' + checked(id, 'job');
  const stream = await call(path + '/events');
  let lines = '',
    last;
  for await (const data of stream.body.pipeThrough(new TextDecoderStream())) {
    lines += data;
    const rows = lines.split('\n');
    lines = rows.pop();
    for (const row of rows) {
      if (!row.startsWith('data: ')) continue;
      last = JSON.parse(row.slice(6));
      const p = last.progress;
      const detail = p?.strip ? p.stage + ' ' + p.strip + '/' + p.strips : p?.steps ? p.step + '/' + p.steps : '';
      console.error(last.state, p?.event || '', detail);
    }
  }
  if (training && last && !['queued', 'running', 'cancelling'].includes(last.state)) {
    console.log(JSON.stringify(last));
    if (last.state !== 'succeeded') process.exitCode = 1;
    return;
  }
  if (!last || last.state !== 'succeeded')
    throw Error(last?.error || last?.state || '작업 연결이 끊겼습니다. ID로 다시 조회하세요.');
  const folder = join('output', id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const [n, output] of last.outputs.entries()) {
    const file = await call('assets/' + output.id);
    await writeFile(join(folder, n + 1 + '.png'), Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
  }
  await writeFile(join(folder, 'settings.json'), JSON.stringify(last, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ folder, job: last }, null, 2));
}
async function download(id) {
  const path = 'loras/' + checked(id, 'lora');
  const item = await (await call(path)).json();
  const folder = join('output', id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, item.simulated && !item.source ? 'preview.json' : 'adapter.safetensors');
  const tmp = file + '.' + randomUUID() + '.part';
  const sha = createHash('sha256');
  const response = await call(path + '/file');
  try {
    await pipeline(
      response.body,
      async function* (source) {
        for await (const part of source) {
          sha.update(part);
          yield part;
        }
      },
      createWriteStream(tmp, { flags: 'wx', mode: 0o600 }),
    );
    if (sha.digest('hex') !== item.sha256) throw Error('내려받은 파일의 내용이 일치하지 않습니다.');
    await rename(tmp, file);
    console.log(JSON.stringify({ file, id, sha256: item.sha256, simulated: item.simulated }));
  } finally {
    await rm(tmp, { force: true });
  }
}
async function training([action = 'status', id, ...extra]) {
  const runs = 'training/runs',
    datasets = 'training/datasets';
  const print = async (path, method) => console.log(await (await call(path, method)).text());
  if (action === 'import') {
    if (!id || extname(id).toLowerCase() !== '.safetensors' || !extra[0] || extra.length > 2)
      throw Error('training import 파일.safetensors "표시 이름" [호출단어]');
    const query = new URLSearchParams({ name: extra[0], trigger: extra[1] || '' });
    const file = await openAsBlob(id, { type: 'application/octet-stream' });
    const response = await call('loras/import?' + query, 'POST', file, {
      'Idempotency-Key': process.env.ATELIER_REQUEST_KEY || randomUUID(),
    });
    return console.log(await response.text());
  }
  if (extra.length) throw Error('한 번에 ID 하나를 지정하세요.');
  if (action === 'datasets') return print(id ? datasets + '/' + checked(id, 'dataset') : datasets);
  if (action === 'runs') return print(id ? runs + '/' + checked(id, 'run') : runs);
  if (action === 'loras') return print(id ? 'loras/' + checked(id, 'lora') : 'loras');
  if (action === 'unregistered' && id === undefined) return print('loras?registered=false');
  if (action === 'unregister' || action === 'reregister')
    return print(
      'loras/' + checked(id, 'lora') + (action === 'unregister' ? '/unregister' : '/register'),
      'POST',
    );
  if (action === 'delete-lora') return print('loras/' + checked(id, 'lora'), 'DELETE');
  if (action === 'delete-run') return print(runs + '/' + checked(id, 'run'), 'DELETE');
  if (action === 'download') return download(id);
  if (action === 'wait') return watch(id, true);
  if (['cancel', 'resume', 'checkpoints', 'discard-checkpoints'].includes(action)) {
    const path = runs + '/' + checked(id, 'run') + '/';
    if (action === 'cancel') return print(path + 'cancel', 'POST');
    if (action === 'resume') return console.log(JSON.stringify(await submit(path + 'resume', {})));
    return print(path + 'checkpoints', action === 'checkpoints' ? 'GET' : 'DELETE');
  }
  if (id !== undefined) throw Error('이 명령은 인수를 받지 않습니다. 입력 JSON을 확인하세요.');
  if (action === 'status') return print('training');
  if (['create-dataset', 'start', 'register'].includes(action)) {
    const path = action === 'create-dataset' ? datasets : action === 'start' ? runs : 'loras';
    return console.log(JSON.stringify(await submit(path, await input())));
  }
  throw Error(
    'training status, datasets, create-dataset, runs, start, wait, cancel, resume, checkpoints, discard-checkpoints, delete-run, register, import, loras, download, unregister, unregistered, reregister, delete-lora 중 하나를 지정하세요.',
  );
}
async function main() {
  if (!token) throw Error('ATELIER_TOKEN 환경 변수가 필요합니다.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('ATELIER_PORT를 확인하세요.');
  const [, , command, ...args] = process.argv;
  if (command === 'training') return training(args);
  if (command === 'upload') {
    for (const file of args) console.log((await asset(file)).id);
    return;
  }
  if (command === 'wait') return watch(args[0], args[0]?.startsWith('run_'));
  if (command === 'cancel') {
    if (args[0]?.startsWith('run_')) return training([command, ...args]);
    console.log(await (await call('jobs/' + checked(args[0], 'job') + '/cancel', 'POST')).text());
    return;
  }
  if (command === 'health' || command === 'capabilities') {
    console.log(await (await call(command)).text());
    return;
  }
  if (command !== 'run')
    throw Error('health, capabilities, upload, run, wait, cancel, training 중 하나를 지정하세요.');
  const job = await input();
  if (args.length) {
    if (job.references) throw Error('참조는 JSON의 ID 목록 또는 파일 인수 중 한 곳에서 지정하세요.');
    job.references = [];
    job.mode ??= 'edit';
    for (const file of args) job.references.push((await asset(file)).id);
  }
  const task = await submit('jobs', job);
  console.error('작업 ID', task.id);
  await watch(task.id);
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
