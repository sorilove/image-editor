import type { EngineChoice, Enhancer, Params, Profile } from '../server/store.js';

// Only option values belong here. Never persist input files, masks or prompts.
export type Settings = {
  composition?: import('./composition.js').Recipe;
  profile: Profile;
  engine: EngineChoice;
  textModel?: Params['text_model'];
  gpuSaver: boolean;
  gpuMode?: Params['gpu_memory_mode'];
  omniScale: number;
  lora: string;
  loraSha256?:string;
  loraScale: number;
  enhancer?: Enhancer;
  strength: number;
  reference: NonNullable<Params['reference_size']>;
  optimization: NonNullable<Params['edit_size']>;
  method: NonNullable<Params['edit_method']>;
  restore: boolean;
  aiRestore: boolean;
  width: number;
  height: number;
  count: number;
  transparent: boolean;
  seed: number | null;
};

type Preset = { id: string; name: string; options: Settings };
type Controls = {
  capture: () => Settings;
  apply: (options: Settings, reset: boolean) => void;
  describe: (options: Settings) => string;
  modal: (title: string) => void;
  notify: (message: unknown) => void;
  confirm: (title: string, description: string, action: string) => Promise<boolean>;
  button: (name: string, action: () => unknown, cls?: string) => HTMLButtonElement;
};

const key = 'atelier.optionPresets.v1';
function read(): Preset[] {
  const items = JSON.parse(localStorage.getItem(key) ?? '[]');
  if (!Array.isArray(items) || !items.every(p => p && typeof p.name === 'string' &&
      typeof p.id === 'string' && p.options && typeof p.options === 'object'))
    throw Error('저장된 프리셋을 읽을 수 없습니다.');
  return items;
}

export function installPresets(ui: Controls) {
  const node = (id: string) => document.getElementById(id)!;
  const menu = node('preset') as HTMLSelectElement;
  const content = node('content');
  const dialog = node('dialog') as HTMLDialogElement;
  const defaults = ui.capture();
  const text = (tag: string, value: string, cls = '') => {
    const element = document.createElement(tag);
    element.className = cls;
    element.textContent = value;
    return element;
  };
  const sync = () => {
    menu.replaceChildren(new Option('프리셋 불러오기', ''), new Option('기본 설정', 'default'));
    for (const item of read()) menu.add(new Option(item.name, item.id));
  };
  const persist = (items: Preset[]) => {
    try { localStorage.setItem(key, JSON.stringify(items)); }
    catch { throw Error('저장하지 못했습니다. 브라우저 저장 공간과 권한을 확인하세요.'); }
    sync();
  };
  function apply(item?: Preset) {
    ui.apply(item?.options ?? defaults, !item);
    if (dialog.open) dialog.close();
    ui.notify((item ? '‘' + item.name + '’ 프리셋' : '기본 설정') + '을 적용했습니다.');
  }
  function edit(item?: Preset) {
    const now = ui.capture();
    ui.modal(item ? '프리셋 수정' : '새 프리셋 저장');
    const name = document.createElement('input');
    name.type = 'text';
    name.placeholder = '예) 인물 편집 · 원본 참조';
    name.setAttribute('aria-label', '프리셋 이름');
    name.maxLength = 40;
    name.value = item?.name ?? '';
    const replace = document.createElement('input');
    replace.type = 'checkbox';
    const summary = text('p', ui.describe(item?.options ?? now), 'presetCard');
    content.append(text('label', '프리셋 이름'), name);
    if (item) {
      const label = text('label', '현재 화면의 옵션으로 덮어쓰기', 'presetToggle');
      label.prepend(replace);
      replace.onchange = () => { summary.textContent = ui.describe(replace.checked ? now : item.options); };
      content.append(label);
    }
    content.append(summary, text('p', '이 브라우저에 설정만 저장합니다. 프롬프트, 참조 이미지와 마스크는 제외됩니다.', 'tiny'));
    const actions = text('div', '', 'presetActions');
    const save = ui.button(item ? '수정 저장' : '저장', () => {
      const title = name.value.trim().normalize('NFC');
      if (!title || title.length > 40) throw Error('프리셋 이름을 1~40자로 입력하세요.');
      const all = read();
      if (all.some(p => p.id !== item?.id && p.name.toLowerCase() === title.toLowerCase()))
        throw Error('같은 이름의 프리셋이 있습니다.');
      const options = item && !replace.checked ? item.options : now;
      if (item) {
        const target = all.find(p => p.id === item.id);
        if (!target) throw Error('이미 삭제된 프리셋입니다.');
        Object.assign(target, { name: title, options });
      } else {
        all.push({ id: crypto.randomUUID(), name: title, options });
      }
      persist(all);
      dialog.close();
      ui.notify('‘' + title + '’ 프리셋을 저장했습니다.');
    }, 'primary');
    actions.append(ui.button('취소', () => item ? manage() : dialog.close()), save);
    content.append(actions);
    name.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); save.click(); }
    };
    name.focus();
    name.select();
  }
  function manage() {
    const items = read();
    ui.modal('프리셋 관리');
    content.append(ui.button('현재 설정으로 새 프리셋 만들기', () => edit(), 'surface'));
    if (!items.length) content.append(text('p', '아직 저장한 프리셋이 없습니다.'));
    for (const item of items) {
      const card = text('section', '', 'presetCard');
      const actions = text('div', '', 'presetActions');
      actions.append(
        ui.button('삭제', async () => {
          if (await ui.confirm('프리셋 삭제', '‘' + item.name + '’ 프리셋을 삭제할까요?', '삭제')) {
            persist(read().filter(p => p.id !== item.id));
            manage();
          }
        }, 'text deletePreset'),
        ui.button('수정', () => edit(item)),
        ui.button('불러오기', () => apply(item)),
      );
      card.append(text('b', item.name), text('p', ui.describe(item.options)), actions);
      content.append(card);
    }
  }
  menu.onchange = () => {
    const id = menu.value;
    menu.value = '';
    try {
      if (id === 'default') return apply();
      const item = read().find(p => p.id === id);
      if (item) apply(item);
    } catch (error) { ui.notify(error); }
  };
  for (const [id, action] of [['savePreset', () => edit()], ['managePresets', manage]] as const) {
    node(id).onclick = () => { try { action(); } catch (error) { ui.notify(error); } };
  }
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) {
      try { sync(); } catch (error) { ui.notify(error); }
    }
  });
  sync();
  node('presetBar').hidden = false;
}
