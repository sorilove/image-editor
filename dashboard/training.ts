import type { Dataset, Personal, Run, trainingCapabilities } from '../server/training.js';
import type { Asset, State } from '../server/store.js';

type View = {
  importFile?: boolean;
  content: HTMLElement;
  api: <T>(path: string, method?: string, body?: unknown, headers?: Record<string, string>) => Promise<T>;
  notify: (message: unknown) => void;
  upload: (blob: Blob) => Promise<Asset>;
  makeBtn: (label: string, handler: () => unknown, cls?: string) => HTMLButtonElement;
  current?: string;
  stateName: Record<State, string>;
  apply: (a: Personal) => Promise<void>;
  refreshPersonal: () => Promise<void>;
  confirmAction: (title: string, description: string, action: string) => Promise<boolean>;
};
type Entry = Dataset['items'][number];
type Library = (Personal & { available: boolean })[];
type Cap = ReturnType<typeof trainingCapabilities>;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
};
const fileSize = (bytes: number) => (bytes < 1024 ? bytes + ' B' : (bytes / 1024 ** 2).toFixed(1) + ' MiB');
function field(text: string, input: HTMLElement) {
  input.setAttribute('aria-label', text);
  const label = el('label', 'ltField', text);
  label.append(input);
  return label;
}
function box(placeholder: string, value = '', type = 'text') {
  const input = el('input');
  input.type = type;
  input.placeholder = placeholder;
  input.value = value;
  return input;
}
const running = (r: Run) => ['queued', 'running', 'cancelling'].includes(r.state);
const events: Record<string, string> = {
  starting: '환경 확인',
  loading: '일반판 준비',
  encoding: '그림과 설명 읽기',
  training: '학습 준비',
  step: '학습 중',
  saving: '저장본 검사 중',
  checkpoint: '저장 완료',
  done: '완료',
  cancelled: '취소됨',
  error: '오류',
};

export async function openTraining(view: View) {
  const { content, api, notify, makeBtn, upload, stateName, apply } = view;
  const post = <T>(path: string, data: unknown) =>
    api<T>(path, 'POST', data, { 'Idempotency-Key': crypto.randomUUID() });
  const wrap = el('div', 'ltWrap');
  const tabs = el('div', 'tabs ltTabs'),
    body = el('div', 'ltBody');
  content.append(wrap);
  wrap.append(tabs, body);
  const status = await api<{ capabilities: Cap; running: string | null; queued: string[] }>('training');
  const cap = status.capabilities;
  const runs = 'training/runs',
    datasets = 'training/datasets';
  const draft: Entry[] = [];
  const recent = await api<Pick<Dataset, 'id' | 'name' | 'count' | 'created'>[]>(datasets);
  const name = box('예) 수채화 풍경'),
    trigger = box('예) mywash'),
    background = box('바탕색', '#ffffff', 'color');
  const epochs = box('반복 횟수', '1', 'number');
  epochs.min = '1';
  const seed = box('시드', '42', 'number');
  seed.min = '0';
  seed.max = '2147483647';
  let activeTab = -1;
  let timer = 0;
  let busy = false;
  const selectTab = (index: number) => {
    clearTimeout(timer);
    activeTab = index;
    Array.from(tabs.children).forEach((t, i) => {
      t.classList.toggle('on', index === i);
      t.setAttribute('aria-pressed', String(index === i));
    });
    body.replaceChildren();
    content.querySelector('.notice')?.remove();
    content.scrollTop = 0;
    if (cap.simulated || (!cap.available && index !== 2))
      body.append(
        el(
          'p',
          'ltWarning',
          cap.simulated
            ? '개발 모드 · 모의 학습으로 진행하며 실제 LoRA 파일은 만들지 않습니다.'
            : cap.reason || '학습을 사용할 수 없습니다.',
        ),
      );
  };
  async function locked(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    wrap.inert = true;
    content.querySelector('.notice')?.remove();
    try {
      await action();
    } finally {
      busy = false;
      wrap.inert = false;
    }
  }
  const loadDraft = (d: Dataset) => {
    name.value = d.name;
    trigger.value = d.trigger;
    background.value = d.background;
    draft.splice(0, draft.length, ...d.items);
    editor();
  };
  function editor() {
    selectTab(0);
    if (recent.length) {
      const use = el('select');
      use.add(new Option('저장한 자료 선택', ''));
      for (const data of recent)
        use.add(
          new Option(
            data.name + ' · ' + data.count + '장 · ' + new Date(data.created).toLocaleString('ko'),
            data.id,
          ),
        );
      use.onchange = () => {
        if (use.value)
          locked(async () => loadDraft(await api<Dataset>(datasets + '/' + use.value))).catch(notify);
      };
      body.append(field('기존 자료 불러오기', use));
    }
    const summary = el('div', 'ltGrid');
    name.maxLength = 60;
    trigger.maxLength = 48;
    summary.append(field('학습 이름', name), field('호출 단어', trigger));
    const list = el('div', 'ltList');
    const total = el('strong', 'ltTotal');
    const options = el('div', 'ltGrid');
    options.append(field('반복 횟수', epochs), field('시드', seed));
    const files = el('input');
    files.type = 'file';
    files.multiple = true;
    files.accept = 'image/png,image/webp,image/jpeg';
    files.hidden = true;
    const add = (asset_id: string) => {
      if (draft.length >= cap.max_items)
        throw Error('그림은 최대 ' + cap.max_items + '장까지 추가할 수 있습니다.');
      if (!draft.some((d) => d.asset_id === asset_id)) draft.push({ asset_id, caption: '', split: 'train' });
    };
    const drop = makeBtn('그림 추가 · 파일 선택 또는 끌어놓기', () => files.click(), 'ltDrop');
    const ingest = (images: File[]) =>
      locked(async () => {
        if (draft.length + images.length > cap.max_items) throw Error('한 묶음에 최대 64장까지 추가하세요.');
        try {
          for (const [i, image] of images.entries()) {
            drop.textContent = '그림 읽는 중 ' + (i + 1) + ' / ' + images.length;
            add((await upload(image)).id);
          }
        } finally {
          drop.textContent = '그림 추가 · 파일 선택 또는 끌어놓기';
          files.value = '';
          render();
        }
      });
    files.onchange = () => ingest(Array.from(files.files || [])).catch(notify);
    drop.ondragover = (e) => e.preventDefault();
    drop.ondrop = (e) => {
      e.preventDefault();
      ingest(Array.from(e.dataTransfer?.files || [])).catch(notify);
    };
    const tools = el('div', 'ltTools');
    const addTrigger = () => {
      const word = trigger.value.trim();
      if (!word) throw Error('호출 단어를 먼저 입력하세요.');
      draft.forEach((d) => {
        if (d.split === 'train' && !d.caption.includes(word))
          d.caption = word + (d.caption ? ', ' + d.caption : '');
      });
      render();
    };
    if (view.current)
      tools.append(
        makeBtn(
          '현재 결과 추가',
          () => {
            add(view.current!);
            render();
          },
          'small surface',
        ),
      );
    tools.append(
      makeBtn('설명에 호출 단어 넣기', addTrigger, 'small surface'),
      field('투명 영역', background),
    );
    const bottom = el('div', 'ltBottom');
    const estimate = el('p', 'tiny');
    const start = makeBtn(
      '학습 시작',
      () =>
        locked(async () => {
          if (!name.value.trim() || !trigger.value.trim()) throw Error('이름과 호출 단어를 입력하세요.');
          if (draft.some((i) => !i.caption.trim())) throw Error('그림마다 설명을 입력하세요.');
          if (draft.some((i) => i.split === 'train' && !i.caption.includes(trigger.value.trim())))
            throw Error('학습용 설명에 호출 단어를 추가하세요.');
          if (!epochs.value || !epochs.checkValidity() || !seed.value || !seed.checkValidity())
            throw Error('반복 횟수와 시드를 확인하세요.');
          if (
            draft.some((i) => new TextEncoder().encode(i.caption.trim()).byteLength > cap.max_caption_bytes)
          )
            throw Error('그림 설명은 UTF-8 기준 ' + cap.max_caption_bytes + '바이트까지 입력할 수 있습니다.');
          const d = await post<Dataset>(datasets, {
            name: name.value,
            trigger: trigger.value,
            items: draft,
            background: background.value,
          });
          recent.unshift(d);
          await post<Run>(runs, {
            dataset_id: d.id,
            preset: cap.preset,
            epochs: +epochs.value,
            seed: +seed.value,
          });
          await history();
        }),
      'primary',
    );
    function update() {
      const count = draft.filter((i) => i.split === 'train').length;
      const steps = count * +epochs.value;
      total.textContent =
        '학습 ' + count + '장 · 평가 ' + (draft.length - count) + '장  /  총 ' + steps + '회';
      epochs.max = String(Math.floor(cap.max_steps / Math.max(1, count)));
      const every = Math.min(100, Math.max(1, Math.ceil(steps / 3)));
      const saves = Math.ceil(steps / every);
      estimate.textContent =
        steps > cap.max_steps
          ? '총 ' + cap.max_steps.toLocaleString('ko') + '회까지 가능합니다.'
          : steps > 0
            ? '약 ' +
              every +
              '회마다 저장 · 저장본 ' +
              saves +
              '개' +
              (cap.simulated ? '' : ' · 최대 약 ' + ((saves * 536) / 1024).toFixed(1) + ' GiB')
            : '학습할 그림을 추가하세요.';
      start.disabled = !cap.available || !count || !steps || steps > cap.max_steps;
    }
    function render() {
      list.replaceChildren();
      draft.forEach((d, i) => {
        const row = el('div', 'ltItem'),
          picture = el('img'),
          caption = el('textarea');
        picture.src = '/v1/assets/' + d.asset_id;
        picture.alt = i + 1 + '번 학습 미리보기';
        picture.style.backgroundColor = background.value;
        caption.setAttribute('aria-label', i + 1 + '번 설명');
        caption.placeholder = '소재와 구도를 짧게 설명하세요';
        caption.value = d.caption;
        caption.oninput = () => {
          d.caption = caption.value;
        };
        const split = el('select');
        split.setAttribute('aria-label', i + 1 + '번 용도');
        split.add(new Option('학습', 'train'));
        split.add(new Option('평가', 'holdout'));
        split.value = d.split;
        split.onchange = () => {
          d.split = split.value as Entry['split'];
          update();
        };
        const remove = makeBtn(
          '삭제',
          () => {
            draft.splice(i, 1);
            render();
          },
          'text',
        );
        row.append(picture, caption, split, remove);
        list.append(row);
      });
      update();
    }
    background.oninput = () =>
      list.querySelectorAll('img').forEach((img) => (img.style.backgroundColor = background.value));
    epochs.oninput = update;
    bottom.append(total, start);
    body.append(
      el('p', '', '같은 화풍의 그림에 서로 다른 소재와 구도를 담으세요. 평가용 그림은 학습에서 제외합니다.'),
      summary,
      files,
      drop,
      tools,
      list,
      options,
      estimate,
      el(
        'p',
        'tiny',
        '일반판 · 가운데 정사각형 512px · 최대 1,000회. 사용 권한이 있는 그림으로 비상업적 연구·평가에만 사용하세요.',
      ),
      bottom,
    );
    render();
  }
  async function history() {
    selectTab(1);
    const list = el('div', 'ltCards');
    body.append(list);
    let last = '';
    async function reload() {
      const records = await api<Run[]>(runs);
      if (!list.isConnected || activeTab !== 1) return;
      const stamp = JSON.stringify(records);
      if (stamp !== last) {
        last = stamp;
        list.replaceChildren();
        if (!records.length) list.append(el('p', '', '학습 기록이 없습니다. 새 학습에서 그림을 추가하세요.'));
        for (const r of records) {
          const card = el('section', 'ltCard'),
            header = el('div', 'row');
          const p = r.progress;
          const phase =
            r.state === 'running' && p
              ? p.event === 'encoding'
                ? '그림과 설명 읽기 ' + ((p.index ?? 0) + 1) + ' / ' + r.count
                : events[p.event] || '학습 중'
              : stateName[r.state];
          header.append(el('h2', '', r.name), el('strong', 'ltState', phase));
          const bar = el('progress');
          bar.max = r.steps;
          bar.value = p?.step ?? r.start;
          const stats = [
            new Date(r.created).toLocaleString('ko'),
            r.count + '장 × ' + r.epochs + '바퀴',
            Math.round(bar.value) + ' / ' + r.steps + '회',
            p?.loss != null ? '오차 ' + p.loss.toFixed(4) : '',
            p?.peak_bytes ? '최대 ' + (p.peak_bytes / 1024 ** 3).toFixed(1) + ' GiB' : '',
          ].filter(Boolean);
          card.append(header, el('span', 'tiny', stats.join(' · ')), bar);
          if (r.error) card.append(el('p', 'ltWarning', r.error));
          const controls = el('div', 'ltTools');
          const prefix = runs + '/' + r.id;
          if (running(r)) {
            const cancel = makeBtn('학습 취소', () =>
              locked(async () => {
                await post(prefix + '/cancel', {});
                await history();
              }),
            );
            cancel.disabled = r.state === 'cancelling';
            controls.append(cancel);
          } else {
            const cp = r.checkpoints.at(-1);
            if (cp && cp.step < r.steps)
              controls.append(
                makeBtn(cp.step + '회부터 재개', () =>
                  locked(async () => {
                    await post(prefix + '/resume', {});
                    await history();
                  }),
                ),
              );
            if (cp) controls.append(makeBtn('저장본 등록', () => register(r), 'primary'));
            if (cp) controls.append(makeBtn('저장본 정리', () => discard(r), 'text'));
            controls.append(
              makeBtn(
                '자료 다시 쓰기',
                async () => loadDraft(await api<Dataset>(datasets + '/' + r.dataset_id)),
                'text',
              ),
              makeBtn(
                '기록 삭제',
                () =>
                  locked(async () => {
                    const size = fileSize(r.checkpoints.reduce((n, c) => n + c.bytes, 0));
                    const files = r.checkpoints.length
                      ? '저장본 ' +
                        r.checkpoints.length +
                        '개(' +
                        size +
                        ')도 삭제되어 이 작업을 재개할 수 없습니다. '
                      : '';
                    if (
                      !(await view.confirmAction(
                        '학습 기록을 삭제할까요?',
                        r.name +
                          ' · ' +
                          new Date(r.created).toLocaleString('ko') +
                          '\n' +
                          files +
                          '학습 자료와 내 LoRA에 보관한 파일은 남습니다. 삭제한 기록은 복원할 수 없습니다.',
                        files ? '기록과 저장본 삭제' : '기록 삭제',
                      ))
                    )
                      return;
                    await api(prefix, 'DELETE');
                    await history();
                  }),
                'small removeAction',
              ),
            );
          }
          if (r.checkpoints.length)
            card.append(
              el('small', 'tiny', '저장 완료 ' + r.checkpoints.map((c) => c.step + '회').join(' · ')),
            );
          card.append(controls);
          list.append(card);
        }
      }
      if (records.some(running)) timer = window.setTimeout(() => reload().catch(notify), 1200);
    }
    await reload();
  }
  function discard(r: Run) {
    selectTab(1);
    const bytes = r.checkpoints.reduce((sum, c) => sum + c.bytes, 0);
    const controls = el('div', 'ltTools');
    controls.append(
      makeBtn('돌아가기', history),
      makeBtn(
        '저장본 모두 삭제',
        () =>
          locked(async () => {
            await api(runs + '/' + r.id + '/checkpoints', 'DELETE');
            await history();
          }),
        'surface ltDanger',
      ),
    );
    body.append(
      el('h2', '', r.name + ' · 저장본 정리'),
      el(
        'p',
        '',
        r.checkpoints.length +
          '개 파일 · ' +
          fileSize(bytes) +
          ' 정리 예정. 등록한 LoRA와 학습 자료는 남습니다.',
      ),
      el(
        'p',
        'ltWarning',
        '삭제하면 이 작업에서 학습을 재개하거나 다른 회차를 등록할 수 없습니다. 이 작업은 되돌릴 수 없습니다.',
      ),
      controls,
    );
  }
  function register(r: Run) {
    selectTab(1);
    const menu = el('select');
    for (const cp of r.checkpoints) {
      menu.add(new Option(cp.step + '회 · ' + fileSize(cp.bytes), String(cp.step)));
    }
    menu.selectedIndex = menu.options.length - 1;
    const name = box('표시 이름', r.name + ' · ' + menu.value + '회');
    menu.onchange = () => {
      name.value = r.name + ' · ' + menu.value + '회';
    };
    const controls = el('div', 'ltTools');
    controls.append(
      makeBtn('목록으로', history),
      makeBtn(
        '등록하고 적용',
        () =>
          locked(async () => {
            const a = await post<Personal>('loras', { run_id: r.id, step: +menu.value, name: name.value });
            await apply(a);
          }),
        'primary',
      ),
    );
    body.append(
      el('h2', '', r.name),
      field('학습 저장본', menu),
      field('표시 이름', name),
      el(
        'p',
        'tiny',
        '선택한 회차의 LoRA만 등록합니다. Turbo, 일반판, Omni에서 강도를 조절하고 적용 전후를 비교할 수 있습니다.',
      ),
      controls,
    );
  }
  function importFile() {
    selectTab(2);
    const picker = box('', '', 'file');
    picker.accept = '.safetensors';
    const title = box('예) 연필 스케치'), word = box('파일 제작자가 안내한 단어');
    title.maxLength = 80;
    word.maxLength = 48;
    const info = el('p', 'tiny', '한 번에 한 파일씩, 최대 2GiB까지 등록할 수 있습니다.');
    const actions = el('div', 'ltBottom');
    const save = makeBtn('등록하고 적용', () => locked(async () => {
      const file = picker.files?.[0];
      if (!file || !file.name.toLowerCase().endsWith('.safetensors'))
        throw Error('.safetensors 파일을 선택하세요.');
      if (!file.size || file.size > 2 * 1024 ** 3) throw Error('파일 크기를 확인하세요. 최대 2GiB입니다.');
      if (!title.value.trim()) throw Error('표시 이름을 입력하세요.');
      const query = new URLSearchParams({ name: title.value.trim(), trigger: word.value.trim() });
      save.textContent = '파일 검사 중…';
      try {
        const item = await api<Personal>('loras/import?' + query, 'POST', file, {
          'Content-Type': 'application/octet-stream', 'Idempotency-Key': crypto.randomUUID(),
        });
        if (save.isConnected) await apply(item);
        else await view.refreshPersonal();
      } finally {
        save.textContent = '등록하고 적용';
      }
    }), 'primary');
    save.disabled = true;
    picker.onchange = () => {
      const file = picker.files?.[0];
      save.disabled = !file;
      if (file) {
        title.value = file.name.replace(/\.safetensors$/i, '').slice(0, 80);
        info.textContent = fileSize(file.size) + ' · 원본은 그대로 두고 앱에 복사합니다.';
      }
    };
    const form = el('section', 'ltCard ltImport');
    actions.append(makeBtn('내 LoRA 목록', library, 'surface'), save);
    form.append(el('h2', '', '외부 LoRA 등록'),
      el('p', 'tiny', 'Qwen Image 2.1용 이미지 LoRA를 선택하세요. 모델과 맞는지 검사한 뒤 내 LoRA에 추가합니다.'),
      field('LoRA 파일 (.safetensors)', picker), info, field('표시 이름', title),
      field('호출 단어 (선택)', word), actions);
    body.append(form);
  }
  async function library(showInactive = false) {
    selectTab(2);
    body.append(makeBtn('외부 LoRA 파일 등록', importFile, 'surface'));
    const [items, inactive] = await Promise.all([
      api<Library>('loras'),
      api<Library>('loras?registered=false'),
    ]);
    if (activeTab !== 2) return;
    if (!items.length)
      body.append(
        el(
          'p',
          '',
          inactive.length
            ? '현재 적용할 수 있는 등록 파일이 없습니다.'
            : '외부 파일을 선택하거나 학습 기록에서 저장본을 등록하세요.',
        ),
      );
    function cardFor(item: Library[number]) {
      const registered = item.registered !== false;
      const path = 'loras/' + item.id;
      const change = (action: 'register' | 'unregister' | 'delete') =>
        locked(async () => {
          const remove = action === 'delete';
          const info = item.name + ' · ' + fileSize(item.bytes) + '\n';
          if (
            action !== 'register' &&
            !(await view.confirmAction(
              remove ? 'LoRA 파일을 삭제할까요?' : 'LoRA 등록을 해제할까요?',
              info +
                (remove
                  ? item.source ? '앱에 복사한 파일과 등록 정보를 영구 삭제합니다. 외부 원본 파일은 유지됩니다.'
                    : '내 LoRA의 파일과 등록 정보를 영구 삭제합니다. 학습 기록과 저장본은 유지됩니다. 저장본이 없다면 이 파일을 다시 만들 수 없습니다.'
                  : '적용 목록에서 빠지고 파일은 남습니다. 등록 해제한 파일에서 다시 등록할 수 있습니다.'),
              remove ? '파일 삭제' : '등록 해제',
            ))
          )
            return;
          if (remove) await api(path, 'DELETE');
          else await api(path + '/' + action, 'POST');
          await view.refreshPersonal();
          await library(action === 'unregister' || (remove && !registered));
        });
      const card = el('section', 'ltCard'),
        top = el('div', 'row'),
        controls = el('div', 'ltTools');
      top.append(el('h2', '', item.name));
      if (registered) {
        const choose = makeBtn(item.available ? '적용' : '파일 확인', () => apply(item), 'surface');
        choose.disabled = !item.available;
        top.append(choose);
      } else top.append(makeBtn('다시 등록', () => change('register'), 'surface'));
      if (item.available && (!item.simulated || item.source)) {
        const download = el('a', '', '다운로드');
        download.href = '/v1/' + path + '/file';
        download.download = item.id + '.safetensors';
        controls.append(download);
      }
      if (registered) controls.append(makeBtn('등록 해제', () => change('unregister'), 'surface small'));
      controls.append(makeBtn('파일 삭제', () => change('delete'), 'small removeAction'));
      card.append(
        top,
        el(
          'span',
          'tiny',
          [
            item.trigger ? '호출 단어 ' + item.trigger : '호출 단어 없음',
            item.source ? '외부 파일 · ' + item.layers + '개 층' : item.step + '회',
            fileSize(item.bytes),
            new Date(item.created).toLocaleDateString('ko'),
          ].join(' · '),
        ),
      );
      card.append(controls);
      return card;
    }
    body.append(...items.map(cardFor));
    if (inactive.length) {
      const group = el('details', 'ltInactive');
      group.open = showInactive;
      group.append(
        el('summary', '', '등록 해제한 파일 · ' + inactive.length + '개'),
        ...inactive.map(cardFor),
      );
      body.append(group);
    }
  }
  tabs.append(
    makeBtn('새 학습', editor, ''),
    makeBtn('학습 기록', history, ''),
    makeBtn('내 LoRA', library, ''),
  );
  if (view.importFile) importFile();
  else if (status.running || status.queued.length) await history();
  else editor();
}
