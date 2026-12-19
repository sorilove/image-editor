/** Agent CLI. No account or SDK required. Reads a JSON job from stdin. */
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
const base = 'http://127.0.0.1:3738/v1/';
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
async function watch(id) {
  if (!/^job_[a-f0-9]{32}$/.test(id)) throw Error('작업 ID를 확인하세요.');
  const stream = await call('jobs/' + id + '/events');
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
      console.error(last.state, p?.event || '', p?.step ? p.step + '/' + p.steps : '');
    }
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
async function main() {
  if (!token) throw Error('ATELIER_TOKEN 환경 변수가 필요합니다.');
  const [, , command, ...args] = process.argv;
  if (command === 'upload') {
    for (const file of args) console.log((await asset(file)).id);
    return;
  }
  if (command === 'wait') return watch(args[0]);
  if (command === 'cancel') {
    if (!/^job_[a-f0-9]{32}$/.test(args[0])) throw Error('작업 ID를 확인하세요.');
    console.log(await (await call('jobs/' + args[0] + '/cancel', 'POST')).text());
    return;
  }
  if (command === 'health' || command === 'capabilities') {
    console.log(await (await call(command)).text());
    return;
  }
  if (command !== 'run')
    throw Error('health, capabilities, upload, run, wait, cancel 중 하나를 지정하세요.');
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  const job = JSON.parse(raw);
  if (args.length) {
    if (job.references) throw Error('참조는 JSON의 ID 목록 또는 파일 인수 중 한 곳에서 지정하세요.');
    job.references = [];
    job.mode ??= 'edit';
    for (const file of args) job.references.push((await asset(file)).id);
  }
  const headers = {
    'Content-Type': 'application/json',
    'Idempotency-Key': process.env.ATELIER_REQUEST_KEY || randomUUID(),
  };
  const task = await (await call('jobs', 'POST', JSON.stringify(job), headers)).json();
  console.error('작업 ID', task.id);
  await watch(task.id);
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
