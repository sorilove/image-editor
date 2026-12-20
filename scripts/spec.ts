// Generate the self-contained OpenAPI document without a schema package.
import { writeFileSync } from 'node:fs';
import { gpuMemoryModes, referenceSizes, textModels } from '../server/store.js';
import { limits, profiles, isOmni } from '../server/policy.js';
import { roles } from '../dashboard/composition-types.js';
const obj = (properties: object, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
});
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const array = (items: object) => ({ type: 'array', items });
const string = { type: 'string' },
  integer = { type: 'integer' },
  number = { type: 'number' },
  bool = { type: 'boolean' };
const nullable = { type: ['string', 'null'] };
const assetId = { ...string, pattern: '^asset_[a-f0-9]{32}$' };
const jobId = { ...string, pattern: '^job_[a-f0-9]{32}$' };
const profile = { ...string, enum: profiles, default: 'turbo' };
const imageEngine = { ...string, enum: ['pytorch', 'mlx'] };
const memoryMode = { ...string, enum: gpuMemoryModes };
const textModel = { ...string, enum: textModels };
const vaePrecision = { ...string, const: 'float32' };
const sharedModels = { text_model: textModel, text_revision: string, text_sha256: string, vae_sha256: string, vae_precision: vaePrecision };
const precision = { ...string, const: 'q8' };
const recordedPrecision = { ...string, enum: ['q8', 'bf16'] };
const offload = { ...string, enum: ['model', 'group', 'sequential'] };
const appliedEngine = { ...string, enum: [...imageEngine.enum, 'preview'] };
const omniProfile = { enum: profiles.filter(isOmni) };
const datasetId = { ...string, pattern: '^dataset_[a-f0-9]{32}$' };
const runId = { ...string, pattern: '^run_[a-f0-9]{32}$' };
const loraId = { ...string, pattern: '^lora_[a-f0-9]{32}$' };
const stepNumber = { ...integer, minimum: 1, maximum: 1000 };
const caption = {
  ...string,
  minLength: 1,
  description: '공백 제거 후 UTF-8 최대 768바이트. 학습용 설명에는 호출 단어를 포함하세요.',
};
const name = { ...string, minLength: 1, maxLength: 60 };
const trigger = { ...string, minLength: 1, maxLength: 48 };
const dataset = {
  name,
  trigger,
  background: { ...string, pattern: '^#[0-9a-fA-F]{6}$', default: '#ffffff' },
  items: {
    ...array({
      ...obj(
        { asset_id: assetId, caption, split: { ...string, enum: ['train', 'holdout'], default: 'train' } },
        ['asset_id', 'caption'],
      ),
      additionalProperties: false,
    }),
    minItems: 1,
    maxItems: 64,
  },
};
const summaryFields = { id: datasetId, name, trigger, created: integer, count: integer };
const registration = { run_id: runId, step: stepNumber, name: { ...name, maxLength: 80 } };
const runFields = {
  dataset_id: datasetId,
  preset: { const: 'style-512' },
  epochs: { ...stepNumber, default: 1 },
  seed: { ...integer, minimum: 0, maximum: 2147483647, default: 42 },
};
const state = {
  ...string,
  enum: ['queued', 'running', 'cancelling', 'cancelled', 'failed', 'interrupted', 'succeeded'],
};
const checkpoint = {
  step: stepNumber,
  bytes: integer,
  sha256: string,
  adapter_sha256: string,
  changed_layers: integer,
};
const enhancer = { ...string, enum: ['builtin', 'heretic'] };
const enhancerFields = {
  id: enhancer,
  repo: string,
  revision: string,
  sha256: { ...string, pattern: '^[0-9a-f]{64}$' },
  layers: integer,
  scale: number,
};
const enhancementChoices = array(obj({
  ...enhancerFields, available: bool, reason: nullable, tested: { type: ['object', 'null'] },
}));
const rewriting = {
  anyOf: [
    { properties: { mode: { const: 'enhance' } }, required: ['mode'] },
    { properties: { prompt_mode: { const: 'enhance' } }, required: ['prompt_mode'] },
  ],
};
const dimension = {
  ...integer,
  minimum: limits.min_side,
  maximum: limits.max_side,
  multipleOf: limits.alignment,
  default: 1024,
};
const unit = { ...number, minimum: 0, maximum: 1 };
const point = { ...array(unit), minItems: 3, maxItems: 3 };
const element = {
  ...obj({
    source: assetId, role: { ...string, enum: Object.keys(roles) },
    method: { ...string, enum: ['blend','paste'] },
    note: { ...string, maxLength: 300 }, source_mask: assetId, target_mask: assetId,
    placement: obj({ x: unit, y: unit, width: { ...number, minimum: .01, maximum: 2 },
      angle: { ...number, minimum: -180, maximum: 180 } }),
    personal: bool, scale: { ...number, minimum: .01, maximum: 1 }, seam: bool,
    hands: bool, face: bool,
    detected: obj({model:{const:'DWPose-384'},person:{...integer,minimum:1,maximum:10},
      target_person:{...integer,minimum:1,maximum:10}},['model','person']),
    joints: { oneOf: [17,133].map(n => ({ ...array(point), minItems:n, maxItems:n })) },
  }, ['source','role','method']),
  additionalProperties: false,
  allOf: [{ if: { properties:{method:{const:'paste'}} }, then: {required:['placement']},
    else: { properties: {placement:false} } }],
};
const params = {
  composition: {
    ...obj({ version:{const:1}, mode:{...string,enum:['staged','together']}, target:assetId, protect:assetId,
      elements:{ ...array(element),minItems:1,maxItems:16 },
      resume:obj({job:jobId,step:{...integer,minimum:1,maximum:15}}) }, ['version','mode','target','elements']),
    additionalProperties:false,
    description:'단계별 또는 한 번에 합성합니다. resume.step은 재사용할 앞 단계 수입니다.',
  },
  locate: {const:true,description:'MLX 기본 보완에서 사진 한 장의 물체 위치를 찾습니다.'},
  prompt: {
    ...string,
    minLength: 1,
    maxLength: limits.max_prompt,
    description: '공백만 있는 문장은 거절합니다. 원문 모드에서는 앞뒤 공백도 유지합니다.',
  },
  mode: {
    ...string,
    enum: ['generate', 'edit', 'enhance'],
    default: 'generate',
    description: 'enhance는 선택한 이미지 엔진에서 문장을 보완하고 참고용 한국어 번역을 함께 반환합니다.',
  },
  profile,
  engine: {
    ...string, enum: ['auto', ...imageEngine.enum], default: 'auto',
    description: '자동은 사용 가능한 CUDA에서 PyTorch, Apple Silicon에서 MLX를 우선합니다. 직접 선택한 엔진이 호환되지 않으면 503을 반환합니다.',
  },
  text_model: { ...textModel, default: 'q8',
    description: '두 이미지 엔진이 공유하는 Qwen3-VL 문장 모델. 문장 인코딩과 보완, 한국어 번역에 모두 적용합니다. 개발 모드에서는 생략합니다.' },
  pytorch_precision: { ...precision,
    description: '이미지 모델은 Q8로 고정됩니다. 이 필드는 생략하세요. 기존 PyTorch 요청의 q8 값만 허용합니다.' },
  prompt_mode: { ...string, enum: ['direct', 'enhance'], default: 'direct' },
  enhancer: {
    ...string,
    enum: ['auto', 'builtin', 'heretic'],
    description:
      '보완 요청에만 사용합니다. 생략 또는 auto이면 프로필의 default_enhancer를 사용합니다. heretic은 Omni 전용입니다. 응답에는 확정된 값을 반환합니다.',
  },
  lora_id: {
    ...loraId,
    description:
      '모든 모델에서 학습하거나 가져온 LoRA 1개를 선택할 수 있습니다. 호출 단어가 있으면 보완 후에도 자동 적용됩니다.',
  },
  lora_scale: { ...number, exclusiveMinimum: 0, maximum: 1, default: 0.8 },
  omni_scale: {
    ...number,
    exclusiveMinimum: 0,
    maximum: 1,
    default: 1,
    description: 'Omni와 Omni Turbo에서 사용합니다. 가속 파일 강도는 1로 고정되며 개인 LoRA 강도와 편집 변경 강도는 별도입니다.',
  },
  source_job_id: {
    ...jobId,
    description:
      '검토 후 직접 실행할 때 적용한 보완 작업 ID입니다. 모델, 보완에 사용한 LoRA, 참조 이미지와 순서가 일치해야 합니다.',
  },
  references: {
    ...array(assetId),
    maxItems: 10,
    default: [],
    description: '순서대로 입력합니다. 편집할 때 첫 이미지가 기준입니다.',
  },
  reference_size: {
    enum: referenceSizes, default: 'auto',
    description: '편집 전용. 자동이면 각 참조의 원본 크기를 기준으로 32픽셀 격자에 맞춥니다. 숫자를 지정하면 모든 참조에 같은 면적 기준을 적용합니다.',
  },
  mask: {
    ...assetId,
    description: '첫 이미지와 크기가 같은 흑백 이미지입니다. 흰색을 수정하고 검정은 보존합니다.',
  },
  width: dimension,
  height: dimension,
  seed: {
    ...integer,
    minimum: 0,
    maximum: 2147483647,
    description: '생략하면 자동 선택합니다. 마지막 시드까지 범위 안에 있어야 합니다.',
  },
  count: { ...integer, minimum: 1, maximum: 4, default: 1 },
  gpu_memory_mode: { ...memoryMode,
    description: 'PyTorch 전용. 생략하면 자동(auto)으로 남은 메모리와 작업 크기에 맞춰 선택합니다. speed는 속도 우선, memory는 메모리 절약입니다.' },
  gpu_memory_saver: { ...bool,
    description: 'MLX CUDA에서는 기본으로 켭니다. PyTorch의 기존 요청은 true를 memory, false를 speed로 처리합니다. gpu_memory_mode와 함께 지정할 수 없습니다.' },
  strength: { ...number, minimum: 0.15, maximum: 1, default: 1 },
  edit_size: { ...string, enum: ['off', 'auto', 'fast', 'balanced', 'quality'], default: 'off',
    description: '편집 전용. 기본값은 직접 설정입니다. 최적화를 켜면 가로·세로 설정보다 우선합니다.' },
  restore_size: { ...bool, default: true, description: '편집 최적화 후 첫 참조의 원래 크기로 저장합니다.' },
  restore_method: { ...string, enum: ['lanczos', 'ai'], default: 'lanczos',
    description: '원본 복원용 확대 방식입니다. ai는 여백을 제거한 편집 결과가 원본보다 작을 때만 Real-ESRGAN으로 확대합니다.' },
  edit_method: { ...string, enum: ['lanczos', 'pad', 'ai'], default: 'lanczos',
    description: '최적화 편집의 첫 참조 처리 방식입니다. pad는 원본 그대로 여백만 더하고, ai는 확대가 필요할 때만 Real-ESRGAN을 사용합니다.' },
  transparent: {
    ...bool,
    default: false,
    description: '투명 배경 지시문을 추가하고 결과 알파 채널을 검사합니다.',
  },
};
const asset = {
  id: assetId,
  width: integer,
  height: integer,
  bytes: integer,
  kind: { ...string, enum: ['inputs', 'outputs'] },
};
const paths: Record<string, unknown> = {};
const schemas = {
  Error: obj({ error: string, message: string }),
  TrainingCapabilities: obj({
    available: bool,
    reason: nullable,
    simulated: bool,
    profile: { const: 'base' },
    preset: { const: 'style-512' },
    resolution: integer,
    max_items: integer,
    max_caption_bytes: integer,
    environment: string,
    max_steps: integer,
  }),
  TrainingStatus: obj({
    capabilities: ref('TrainingCapabilities'),
    counts: obj({ datasets: integer, runs: integer, loras: integer }),
    free_bytes: integer,
    running: { ...runId, type: ['string', 'null'], description: '실행 또는 취소 중인 학습 ID' },
    queued: { ...array(runId), description: '대기 순서대로 나열한 학습 ID' },
  }),
  Checkpoints: obj({
    run_id: runId,
    state,
    simulated: bool,
    bytes: { ...integer, description: '기록된 저장본의 합계 크기' },
    can_discard: bool,
    checkpoints: array(
      obj({
        ...checkpoint,
        present: {
          ...bool,
          description: '저장 당시와 파일 크기가 같습니다. 내용은 실제 사용 시 검사합니다.',
        },
        can_resume: { ...bool, description: '재개 조건을 만족하는 마지막 저장본입니다.' },
        can_register: bool,
      }),
    ),
  }),
  DatasetSummary: obj(summaryFields),
  Dataset: obj({ ...summaryFields, ...dataset, files: { type: 'object', additionalProperties: string } }),
  CreateDataset: { ...obj(dataset, ['name', 'trigger', 'items']), additionalProperties: false },
  CreateRun: {
    ...obj(runFields, ['dataset_id']),
    additionalProperties: false,
    description: '학습 장수 × 반복 횟수는 최대 1,000회입니다.',
  },
  Run: obj(
    {
      id: runId,
      name,
      trigger,
      ...runFields,
      state,
      simulated: bool,
      count: integer,
      created: integer,
      started: integer,
      ended: integer,
      steps: stepNumber,
      frequency: integer,
      start: integer,
      parent_id: runId,
      error: string,
      recipe: string,
      environment: string,
      revision: string,
      engine: string,
      progress: obj(
        {
          event: string,
          step: integer,
          steps: integer,
          index: integer,
          loss: number,
          peak_bytes: integer,
          elapsed: number,
          seconds: number,
          updated: integer,
        },
        ['event'],
      ),
      checkpoints: array(obj(checkpoint)),
    },
    [
      'id',
      'dataset_id',
      'name',
      'trigger',
      'state',
      'simulated',
      'steps',
      'start',
      'count',
      'epochs',
      'seed',
      'checkpoints',
      'created',
    ],
  ),
  RegisterLora: { ...obj(registration), additionalProperties: false },
  Lora: obj(
    {
      ...registration,
      id: loraId,
      trigger: { ...string, maxLength: 48 },
      source: { const: 'external', description: '외부에서 가져온 파일에 표시합니다. 학습 회차가 없습니다.' },
      layers: { ...integer, minimum: 1, maximum: 224 },
      bytes: integer,
      sha256: string,
      revision: string,
      scale: number,
      created: integer,
      simulated: bool,
      registered: bool,
      available: bool,
    },
    [
      'name',
      'id',
      'trigger',
      'bytes',
      'sha256',
      'revision',
      'scale',
      'created',
      'simulated',
    ],
  ),
  Health: obj({
    ok: bool,
    simulated: bool,
    ready: bool,
    loaded: nullable,
    loaded_engine: { ...nullable, enum: [...appliedEngine.enum, null] },
    running: nullable,
    queued: integer,
    free_bytes: integer,
    version: string,
  }),
  Capabilities: obj({
    training: ref('TrainingCapabilities'),
    simulated: bool,
    default_engine: { const: 'auto' },
    default_text_model: { const: 'q8' },
    text_models: array(obj({ id: textModel, available: bool, reason: nullable, revision: string })),
    engines: array(obj({
      id: imageEngine, backend: { enum: ['cuda', 'metal'] }, device: string, vram_mib: integer,
      torch: string, diffusers: string, q8: bool, gpu_memory_modes: array(memoryMode), reason: nullable,
    }, ['id', 'reason'])),
    profiles: array(
      obj({
        profile,
        engine_id: appliedEngine,
        engine: string,
        bits: integer,
        compute_precision: string,
        ...sharedModels,
        pytorch_precision: precision,
        engines: array(obj({
          id: imageEngine, available: bool, reason: nullable, bits: integer,
          prompt_modes: array({ enum: ['direct', 'enhance'] }),
          enhancers: enhancementChoices,
        }, ['id', 'available', 'reason', 'bits', 'prompt_modes', 'enhancers'])),
        available: bool,
        default_enhancer: enhancer,
        enhancers: enhancementChoices,
        tested: array(
          obj({
            mode: string,
            width: integer,
            height: integer,
            refs: integer,
            ref_size: { type: ['integer', 'null'] },
            mask: bool,
            seconds: number,
            peak_gib: number,
          }),
        ),
        reason: nullable,
        steps: integer,
        cfg: number,
        revision: string,
        adapter: { type: ['object', 'null'] },
        turbo_adapter: { type: ['object', 'null'], description: 'Omni Turbo의 전용 가속 파일 정보' },
      }, ['profile', 'engine_id', 'engine', 'bits', 'compute_precision', 'engines', 'available', 'default_enhancer',
        'enhancers', 'tested', 'reason', 'steps', 'cfg', 'revision', 'adapter', 'turbo_adapter']),
    ),
    limits: { type: 'object' },
    modes: array(string),
    prompt_modes: array(string),
    offline: bool,
    gpu_memory_saver: bool,
    queue_concurrency: integer,
    composition: obj({version:{const:1},max_elements:integer,pose:bool,locate:bool}),
    reference_size: obj({ single: integer, multiple: integer, choices: array({ enum: referenceSizes }), auto: { const: 'original' } }),
    edit_methods: array(string),
    upscaler: obj({ id: string, revision: string, sha256: string, reason: nullable }),
    reference_note: string,
    upload_types: array(string),
  }),
  Request: {
    ...obj(params, []),
    anyOf: [{ required: ['prompt'] }, { required: ['composition'] }],
    additionalProperties: false,
    dependentRequired: { lora_scale: ['lora_id'] },
    allOf: [
      { if: { required:['composition'] }, then: { required:['mode','references'], properties:{
        mode:{const:'edit'}, prompt_mode:{const:'direct'}, references:{minItems:2,uniqueItems:true}
      } } },
      { if: { required:['locate'] }, then: { required:['mode','references','engine','enhancer'], properties:{
        mode:{const:'enhance'}, enhancer:{const:'builtin'}, references:{minItems:1,maxItems:1}, lora_id:false
      } } },
      {
        if: { required: ['pytorch_precision'] },
        then: { properties: { engine: { enum: ['auto', 'pytorch'] } } },
      },
      {
        if: { required: ['gpu_memory_mode'] },
        then: { properties: { gpu_memory_saver: false, engine: { enum: ['auto', 'pytorch'] } } },
      },
      {
        if: { required: ['omni_scale'] },
        then: { required: ['profile'], properties: { profile: omniProfile } },
      },
      {
        if: rewriting,
        then: { properties: { source_job_id: false } },
        else: { properties: { enhancer: false } },
      },
      {
        if: { properties: { enhancer: { const: 'heretic' } }, required: ['enhancer'] },
        then: { properties: { profile: omniProfile }, required: ['profile'] },
      },
      {
        if: { properties: { mode: { const: 'edit' } }, required: ['mode'] },
        then: { required: ['references'], properties: { references: { minItems: 1 } } },
        else: { properties: { mask: false, strength: { const: 1 }, edit_size: false, restore_size: false, edit_method: false, restore_method: false, reference_size: false } },
      },
      {
        if: { required: ['edit_size'], properties: { edit_size: { const: 'off' } } },
        then: { properties: { edit_method: false, restore_size: false, restore_method: false } },
      },
      {
        if: { required: ['restore_method'] },
        then: { properties: { restore_size: { const: true }, edit_method: { enum: ['lanczos', 'ai'] } } },
      },
      {
        if: { properties: { mode: { const: 'generate' } } },
        then: { properties: { references: { maxItems: 0 } } },
      },
      {
        if: { properties: { mode: { const: 'enhance' } }, required: ['mode'] },
        then: { properties: { count: { const: 1 }, transparent: { const: false } } },
      },
    ],
  },
  Asset: obj(asset),
  EditSizes: obj({
    side: integer, work_width: integer, work_height: integer, content_width: integer, content_height: integer,
  }),
  EditMethods: obj({
    lanczos: ref('EditSizes'), ai: ref('EditSizes'), pad: { oneOf: [ref('EditSizes'), { type: 'null' }] },
  }),
  EditPlans: obj({
    fast: ref('EditMethods'), balanced: ref('EditMethods'), quality: ref('EditMethods'),
    auto: ref('EditMethods'), auto_multiple: ref('EditMethods'), auto_low: ref('EditMethods'), auto_high: ref('EditMethods'),
  }),
  Output: obj({
    ...asset,
    seed: integer,
    seconds: number,
    alpha_min: integer,
    alpha_max: integer,
    clear_pixels: integer,
    warning: nullable,
  }),
  Job: obj(
    {
      located: { ...array(unit), minItems:4, maxItems:4 },
      stages: array(obj({ label:string, outputs:array(ref('Asset')), applied_prompt:string, seconds:number,
        scale:number, used_model:bool, work_width:integer, work_height:integer,
        content_width:integer,content_height:integer, upscale_sha256:string,upscaled_seconds:number,
        model:obj({engine:string,profile:string,adapter:{type:'object'},omni:{type:'object'},turbo:{type:'object'}},['profile']),
        dimensions:array(obj({width:integer,height:integer})),peak_bytes:integer },['label','outputs','used_model'])),
      id: jobId,
      created: integer,
      started: integer,
      ended: integer,
      state,
      request: ref('Request'),
      model: obj(
        {
          engine: string, engine_id: appliedEngine, bits: integer, compute_precision: string,
          ...sharedModels,
          pytorch_precision: recordedPrecision,
          repo: string, revision: string, shared_revision: string, transformer_sha256: array(string),
          enhancer: obj(enhancerFields),
          upscaler: obj({ id: string, revision: string, sha256: string }),
          adapter: {
            type: ['object', 'null'],
            description:
              '개인 LoRA를 쓰면 등록 ID, scale, sha256과 출처 또는 회차를 포함합니다. Omni만 쓰면 Omni 정보를 담습니다.',
          },
          omni_adapter: {
            ...obj({ repo: string, revision: string, scale: number, sha256: string }),
            description: 'Omni와 개인 LoRA를 함께 적용할 때의 Omni 정보입니다.',
          },
          turbo_adapter: {
            ...obj({ repo: string, revision: string, scale: { const: 1 }, sha256: string }),
            type: ['object', 'null'],
            description: 'Omni Turbo의 전용 가속 파일입니다.',
          },
        },
        [],
      ),
      enhancement: obj(
        {
          id: enhancer,
          prompt: string,
          layers: integer,
          seconds: number,
          cache_hit: bool,
          translation_ko: {
            type: ['string', 'null'],
            description: '참고용 한국어 번역입니다. 번역 실패 시 null이며 이전 기록에는 없을 수 있습니다.',
          },
          missing_quotes: {
            ...array(string),
            description: '원문 큰따옴표 안의 문구 중 보완문에 그대로 남지 않은 항목입니다.',
          },
        },
        ['id', 'prompt', 'layers', 'seconds', 'cache_hit'],
      ),
      progress: obj(
        {
          event: {
            ...string,
            description:
              '그리기(step) 이후 이미지 변환(decoding), 마무리(finalizing), 선택한 경우 AI 복원(restoring), 저장(saving)이 이어집니다.',
          },
          phase: { enum: ['encode', 'draw', 'decode', 'idle'], description: 'offloading 이벤트에서 다음 처리 단계' },
          offload, memory_retry: bool,
          index: { ...integer, minimum: 0, description: '0부터 시작하는 현재 이미지 번호' },
          step: { ...integer, description: '완료한 그리기 단계 수' },
          steps: { ...integer, description: '현재 이미지의 전체 그리기 단계 수' },
          stage: { ...string, enum: ['base', 'detail'], description: '기본 변환 또는 세부 변환' },
          strip: { ...integer, minimum: 1, description: '변환 중인 구간 번호' },
          strips: { ...integer, minimum: 1, description: '현재 변환 단계의 전체 구간 수' },
        },
        ['event'],
      ),
      applied_prompt: string,
      outputs: array(ref('Output')),
      error: string,
      metrics: obj(
        {
          applied_engine: imageEngine, compute_precision: string,
          text_model: textModel, pytorch_precision: recordedPrecision, q8_layers: integer,
          vae_encode_precision: vaePrecision, vae_decode_precision: vaePrecision,
          torch_version: string, diffusers_version: string,
          gpu_memory_mode: memoryMode, offload, memory_retry: bool,
          free_gpu_mib: integer, available_ram_mib: integer, model_budget_mib: integer,
          resident_blocks: integer, group_size: integer,
          lora_layers: {
            ...integer,
            description: '중복을 제외한 적용 위치 수입니다. Omni 계열은 세 파일을 함께 써도 224입니다.',
          },
          lora_scale: {
            type: ['number', 'null'],
            description: '개인 LoRA 강도입니다. Omni 단독 작업에서는 기존과 같이 Omni 강도를 기록합니다.',
          },
          lora_sha256: nullable,
          omni_scale: number,
          omni_sha256: string,
          turbo_sha256: string,
          turbo_scale: { const: 1 },
          personal_layers: integer,
          original_width: integer, original_height: integer,
          gpu_memory_saver: { ...bool, description: '자동 적용을 포함해 실제로 GPU 메모리 절약 모드를 사용했는지 표시합니다.' },
          offload_bytes: { ...integer, description: '모델 가중치 보관용 시스템 RAM 바이트 수' },
          offload_s: { ...number, description: '이 작업의 메모리 전환 시간 합계(초)' },
          reference_size: { type: ['integer', 'null'], description: '직접 선택한 참조 해상도 기준값입니다. 원본 기준에서는 null입니다.' },
          reference_dimensions: { ...array(obj({ width: integer, height: integer })),
            description: '원본 기준으로 모델이 읽은 참조별 크기입니다. 업로드 순서와 같습니다.' },
          work_width: integer, work_height: integer, saved_width: integer, saved_height: integer,
          edit_method: string, content_width: integer, content_height: integer,
          prepare_s: number, upscale_s: number, upscale_sha256: nullable,
          restore_s: number, restore_sha256: nullable, restore_count: integer,
          free_before_mib: { type: ['integer', 'null'] }, free_loaded_mib: { type: ['integer', 'null'] },
          memory_reloaded: bool,
          sigma_shift_terminal: { type: 'null' },
        },
        [],
      ),
    },
    ['id', 'state', 'created', 'request', 'model', 'outputs'],
  ),
  Jobs: obj({ jobs: array(ref('Job')), pending: array(jobId) }),
};
function route(
  path: string,
  method: string,
  operationId: string,
  summary: string,
  code: number,
  schema: object,
  extra: Record<string, unknown> = {},
  mime = 'application/json',
  otherContent: Record<string, { schema: object }> = {},
) {
  const item = paths[path] || {};
  paths[path] = {
    ...item,
    [method]: {
      operationId,
      summary,
      ...(/^\/(training|loras)\b/.test(path) ? { tags: ['LoRA 학습 관리'] } : {}),
      ...extra,
      responses: {
        [code]: { description: summary, content: { [mime]: { schema }, ...otherContent } },
        default: { description: '오류 메시지', content: { 'application/json': { schema: ref('Error') } } },
      },
    },
  };
}
const identifier = (schema: object) => [{ in: 'path', name: 'id', required: true, schema }];
const binary = { type: 'string', format: 'binary' };
const idem = {
  in: 'header',
  name: 'Idempotency-Key',
  schema: { ...string, pattern: '^[-A-Za-z0-9_.:]{1,128}$' },
};
const jsonInput = (name: string) => ({
  parameters: [idem],
  requestBody: { required: true, content: { 'application/json': { schema: ref(name) } } },
});
const paging = [
  {
    in: 'query',
    name: 'limit',
    schema: { ...integer, minimum: 1, maximum: 100 },
    description: '생략하면 전체 목록',
  },
  { in: 'query', name: 'offset', schema: { ...integer, minimum: 0, default: 0 } },
];
route(
  '/training',
  'get',
  'trainingStatus',
  '학습 가능 여부, 자료 수, 실행 중인 학습과 대기 순서',
  200,
  ref('TrainingStatus'),
);
route('/training/datasets', 'get', 'datasets', '학습 자료 목록', 200, array(ref('DatasetSummary')), {
  parameters: paging,
});
route(
  '/training/datasets',
  'post',
  'createDataset',
  '학습용과 평가용 그림을 분리해 저장',
  201,
  ref('Dataset'),
  jsonInput('CreateDataset'),
);
route('/training/datasets/{id}', 'get', 'dataset', '학습 자료와 설명 조회', 200, ref('Dataset'), {
  parameters: identifier(datasetId),
});
route('/training/runs', 'get', 'runs', '학습 기록 조회', 200, array(ref('Run')), {
  parameters: [
    ...paging,
    { in: 'query', name: 'dataset_id', schema: datasetId },
    { in: 'query', name: 'state', schema: state },
  ],
});
route('/training/runs', 'post', 'createRun', '학습 시작', 202, ref('Run'), jsonInput('CreateRun'));
route('/training/runs/{id}', 'get', 'run', '학습 진척과 저장본 조회', 200, ref('Run'), {
  parameters: identifier(runId),
});
route(
  '/training/runs/{id}/events',
  'get',
  'runEvents',
  '학습 진행 상황 구독',
  200,
  { ...string, description: '각 data 행은 Run 객체의 JSON입니다.' },
  { parameters: identifier(runId) },
  'text/event-stream',
);
route('/training/runs/{id}/cancel', 'post', 'cancelRun', '학습 취소', 200, ref('Run'), {
  parameters: identifier(runId),
});
route(
  '/training/runs/{id}/resume',
  'post',
  'resumeRun',
  '마지막 저장본부터 새 작업으로 재개',
  202,
  ref('Run'),
  { parameters: [...identifier(runId), idem] },
);
route(
  '/training/runs/{id}/checkpoints',
  'get',
  'checkpoints',
  '학습 저장본과 회차별 재개·등록 가능 여부 조회',
  200,
  ref('Checkpoints'),
  { parameters: identifier(runId) },
);
route(
  '/training/runs/{id}/checkpoints',
  'delete',
  'discardCheckpoints',
  '학습용 ZIP 전체 정리. 재개할 수 없으며 등록한 파일과 자료는 보존',
  200,
  ref('Run'),
  { parameters: identifier(runId) },
);
route(
  '/training/runs/{id}',
  'delete',
  'deleteRun',
  '종료한 학습 기록과 재개용 저장본 삭제. 자료와 LoRA 파일 보존',
  200,
  obj({ id: runId, deleted: bool }),
  { parameters: identifier(runId) },
);
route('/loras', 'get', 'loras', 'LoRA 목록 조회', 200, array(ref('Lora')), {
  parameters: [
    ...paging,
    { in: 'query', name: 'run_id', schema: runId },
    {
      in: 'query',
      name: 'registered',
      schema: { ...bool, default: true },
      description: 'false이면 등록 해제한 파일만 조회',
    },
  ],
});
route('/loras/{id}', 'get', 'lora', '등록한 LoRA 하나의 정보와 사용 가능 여부 조회', 200, ref('Lora'), {
  parameters: identifier(loraId),
});
route('/loras/{id}/unregister', 'post', 'unregisterLora', '파일을 유지하고 등록 해제', 200, ref('Lora'), {
  parameters: identifier(loraId),
});
route(
  '/loras/{id}/register',
  'post',
  'reregisterLora',
  '등록 해제한 LoRA를 같은 ID로 다시 등록',
  200,
  ref('Lora'),
  { parameters: identifier(loraId) },
);
route(
  '/loras/{id}',
  'delete',
  'deleteLora',
  '개인 LoRA 파일과 등록 정보 영구 삭제',
  200,
  obj({ id: loraId, deleted: bool }),
  { parameters: identifier(loraId) },
);
route(
  '/loras/{id}/file',
  'get',
  'downloadLora',
  '내용을 검사한 등록 파일 다운로드',
  200,
  binary,
  {
    parameters: identifier(loraId),
    description:
      '가져온 파일과 실제 학습 결과는 .safetensors이며 모의 학습 결과는 .preview.json입니다. 파일이 손상되면 409를 반환합니다.',
  },
  'application/octet-stream',
  { 'application/json': { schema: obj({ simulated: { const: true }, step: stepNumber }) } },
);
route(
  '/loras',
  'post',
  'registerLora',
  '지정한 학습 회차를 등록',
  201,
  ref('Lora'),
  jsonInput('RegisterLora'),
);
const types = ['image/png', 'image/jpeg', 'image/webp'];
route('/loras/import', 'post', 'importLora', '외부 Qwen Image 2.1 LoRA 검사 및 등록', 201, ref('Lora'), {
  parameters: [
    idem,
    { in: 'query', name: 'name', required: true, schema: registration.name },
    { in: 'query', name: 'trigger', schema: { ...string, maxLength: 48 } },
  ],
  requestBody: {
    required: true,
    description: '최대 2GiB의 .safetensors 파일 원본을 Content-Length와 함께 전송하세요.',
    content: { 'application/octet-stream': { schema: binary } },
  },
});
route('/health', 'get', 'health', '상태와 디스크 여유 확인', 200, ref('Health'), {
  description:
    '토큰 없이 접속 주소를 확인하면 HTTP 401을 반환합니다. 응답 헤더 X-Atelier-Instance가 전달받은 가이드의 서버 식별값과 일치하는지 확인한 뒤 신뢰하는 주소에만 토큰을 보냅니다.',
});
route('/capabilities', 'get', 'capabilities', '설치한 모델과 지원 범위 조회', 200, ref('Capabilities'));
route('/assets', 'post', 'upload', '원본 바이너리 업로드 후 PNG로 저장', 201, ref('Asset'), {
  requestBody: {
    required: true,
    description: '최대 24MiB, 16,777,216화소. multipart를 사용하지 않습니다.',
    content: Object.fromEntries(types.map((t) => [t, { schema: binary }])),
  },
});
route(
  '/assets/{id}',
  'get',
  'download',
  '이미지 다운로드',
  200,
  binary,
  { parameters: identifier(assetId) },
  'image/png',
);
route('/assets/{id}/edit-plans', 'get', 'editPlans', '첫 참조의 작업 크기와 여백 제외 크기 미리 계산', 200, ref('EditPlans'), {
  parameters: identifier(assetId),
  description: '이미지 처리 없이 계산합니다. pad가 null이면 원본을 넣을 수 없습니다. 자동 모드는 실행 시 GPU 상황에 따라 달라집니다.',
});
route('/assets/{id}/pose','post','extractPose','DWPose로 사람별 관절 추출',200,
  obj({model:string,format:string,width:integer,height:integer,people:array(array(point))}),
  {parameters:identifier(assetId),description:'CPU에서 사진을 분석합니다. 좌표는 0~1의 가로, 세로, 신뢰도 순서입니다.'});
route('/jobs', 'post', 'submit', '작업 등록', 202, ref('Job'), {
  parameters: [
    {
      in: 'header',
      name: 'Idempotency-Key',
      schema: { ...string, pattern: '^[-A-Za-z0-9_.:]{1,128}$' },
      description: '토큰별 요청 키입니다. 같은 요청의 재시도에 재사용하세요.',
    },
  ],
  requestBody: {
    required: true,
    content: {
      'application/json': {
        schema: ref('Request'),
        example: { prompt: '달빛 아래 핀 수련', seed: 42, width: 1024, height: 1024 },
      },
    },
  },
});
const historyPreview = obj({
  records: { ...integer, description: '대상 작업 수' },
  files: { ...integer, description: '삭제 가능한 결과 수' },
  protected_files: { ...integer, description: '남은 작업이나 학습에서 사용 중인 결과 수' },
  revision: string,
});
const removed = obj(
  {
    removed: { ...integer, description: '변경한 작업 수' },
    deleted_files: { ...integer, description: '실제 삭제한 파일 수' },
    deleted_outputs: { ...array(assetId), description: '작업에서 제거한 결과 ID 목록' },
    protected_files: integer,
    failed_files: integer,
  },
  ['removed'],
);
function historyRoutes(path: string, operation: string, scope: string, parameters: object[] = []) {
  const selection = path === '/history/selection';
  const body = selection
    ? {
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: obj({ outputs: { ...array(assetId), minItems: 1, maxItems: 400, uniqueItems: true } }),
            },
          },
        },
      }
    : {};
  route(
    path,
    selection ? 'post' : 'get',
    operation + 'Preview',
    scope + ' 삭제 범위 확인',
    200,
    historyPreview,
    {
      ...body,
      parameters,
      description: '응답의 ETag 헤더를 삭제 요청의 If-Match에 그대로 전달할 수 있습니다.',
    },
  );
  route(path, 'delete', operation, scope + ' 기록 삭제', 200, removed, {
    ...body,
    parameters: [
      ...parameters,
      {
        in: 'query',
        name: 'delete_files',
        schema: { ...bool, default: false },
        description:
          'true이면 기록에 표시된 결과 PNG도 영구 삭제합니다. 사용 중이거나 삭제에 실패한 파일과 기록은 남습니다.',
      },
      {
        in: 'header',
        name: 'If-Match',
        schema: string,
        description: '삭제 범위 확인 응답의 ETag입니다. 대상이 달라지면 412로 중단합니다.',
      },
    ],
  });
}
historyRoutes('/history/finished', 'clearHistory', '모든 페이지의 종료된 작업');
historyRoutes('/history/selection', 'removeSelectedHistory', '선택한 이미지');
historyRoutes('/history/{id}', 'removeJobHistory', '종료된 작업 한 건', identifier(jobId));
historyRoutes('/history/{id}/outputs/{output}', 'removePictureHistory', '결과 이미지 한 장', [
  ...identifier(jobId),
  { in: 'path', name: 'output', required: true, schema: assetId },
]);
route('/jobs', 'get', 'list', '최근 작업부터 조회', 200, ref('Jobs'), {
  description:
    '기록에서 지운 작업과 이미지는 제외합니다. 기록만 삭제하면 개별 작업 ID 조회와 이미지 파일은 유지됩니다.',
  parameters: [
    { in: 'query', name: 'limit', schema: { ...integer, minimum: 1, maximum: 100, default: 50 } },
    { in: 'query', name: 'offset', schema: { ...integer, minimum: 0, default: 0 } },
  ],
});
route('/jobs/{id}', 'get', 'status', '작업 상세 조회', 200, ref('Job'), { parameters: identifier(jobId) });
route(
  '/jobs/{id}/events',
  'get',
  'events',
  '작업의 현재 상태와 이후 변경을 SSE로 전달',
  200,
  { ...string, description: '각 data 행은 Job 객체의 JSON입니다. 최종 상태에서 연결을 닫습니다.' },
  { parameters: identifier(jobId) },
  'text/event-stream',
);
route('/jobs/{id}/cancel', 'post', 'cancel', '대기 또는 실행 중인 작업 취소', 200, ref('Job'), {
  parameters: identifier(jobId),
});
const spec = {
  openapi: '3.1.0',
  info: {
    title: 'Atelier Local API',
    version: '0.1.0',
    description:
      '이 컴퓨터에서 Qwen Image 2.1 이미지 생성·편집과 LoRA 학습을 관리합니다. 비상업적 연구·평가용.',
  },
  servers: [{ url: 'http://127.0.0.1:3738/v1' }],
  security: [{ bearer: [] }],
  paths,
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, schemas },
};
writeFileSync('docs/openapi.json', JSON.stringify(spec, null, 2) + '\n');
