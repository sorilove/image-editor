// Generate the self-contained OpenAPI document without a schema package.
import { writeFileSync } from 'node:fs';
import { limits, profiles } from '../server/policy.js';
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
const enhancer = { ...string, enum: ['builtin', 'heretic'] };
const enhancerFields = {
  id: enhancer,
  repo: string,
  revision: string,
  sha256: { ...string, pattern: '^[0-9a-f]{64}$' },
  layers: integer,
  scale: number,
};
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
const params = {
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
    description: 'enhance는 문장만 반환합니다.',
  },
  profile,
  prompt_mode: { ...string, enum: ['direct', 'enhance'], default: 'direct' },
  enhancer: {
    ...string,
    enum: ['auto', 'builtin', 'heretic'],
    description:
      '보완 요청에만 사용합니다. 생략 또는 auto이면 프로필의 default_enhancer를 사용합니다. heretic은 Omni 전용입니다. 응답에는 확정된 값을 반환합니다.',
  },
  source_job_id: {
    ...jobId,
    description:
      '검토 후 직접 실행할 때 적용한 보완 작업 ID입니다. 같은 모델과 순서가 같은 참조가 필요합니다.',
  },
  references: {
    ...array(assetId),
    maxItems: 10,
    default: [],
    description: '순서대로 입력합니다. 편집할 때 첫 이미지가 기준입니다.',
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
  strength: { ...number, minimum: 0.15, maximum: 1, default: 1 },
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
  Health: obj({
    ok: bool,
    simulated: bool,
    ready: bool,
    loaded: nullable,
    running: nullable,
    queued: integer,
    free_bytes: integer,
    version: string,
  }),
  Capabilities: obj({
    simulated: bool,
    profiles: array(
      obj({
        profile,
        available: bool,
        default_enhancer: enhancer,
        enhancers: array(
          obj({
            ...enhancerFields,
            available: bool,
            reason: nullable,
            tested: { type: ['object', 'null'] },
          }),
        ),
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
      }),
    ),
    limits: { type: 'object' },
    modes: array(string),
    prompt_modes: array(string),
    offline: bool,
    queue_concurrency: integer,
    reference_size: { type: 'object' },
    reference_note: string,
    upload_types: array(string),
  }),
  Request: {
    ...obj(params, ['prompt']),
    additionalProperties: false,
    allOf: [
      {
        if: rewriting,
        then: { properties: { source_job_id: false } },
        else: { properties: { enhancer: false } },
      },
      {
        if: { properties: { enhancer: { const: 'heretic' } }, required: ['enhancer'] },
        then: { properties: { profile: { const: 'omni' } }, required: ['profile'] },
      },
      {
        if: { properties: { mode: { const: 'edit' } }, required: ['mode'] },
        then: { required: ['references'], properties: { references: { minItems: 1 } } },
        else: { properties: { mask: false, strength: { const: 1 } } },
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
      id: jobId,
      created: integer,
      started: integer,
      ended: integer,
      state: {
        ...string,
        enum: ['queued', 'running', 'cancelling', 'cancelled', 'failed', 'interrupted', 'succeeded'],
      },
      request: ref('Request'),
      model: obj({ enhancer: obj(enhancerFields) }, []),
      enhancement: obj(
        {
          id: enhancer,
          prompt: string,
          layers: integer,
          seconds: number,
          cache_hit: bool,
          missing_quotes: {
            ...array(string),
            description: '원문 큰따옴표 안의 문구 중 보완문에 그대로 남지 않은 항목입니다.',
          },
        },
        ['id', 'prompt', 'layers', 'seconds', 'cache_hit'],
      ),
      progress: { type: 'object' },
      applied_prompt: string,
      outputs: array(ref('Output')),
      error: string,
      metrics: { type: 'object' },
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
) {
  const item = paths[path] || {};
  paths[path] = {
    ...item,
    [method]: {
      operationId,
      summary,
      ...extra,
      responses: {
        [code]: { description: summary, content: { [mime]: { schema } } },
        default: { description: '오류 메시지', content: { 'application/json': { schema: ref('Error') } } },
      },
    },
  };
}
const identifier = (schema: object) => [{ in: 'path', name: 'id', required: true, schema }];
const binary = { type: 'string', format: 'binary' };
const types = ['image/png', 'image/jpeg', 'image/webp'];
route('/health', 'get', 'health', '상태와 디스크 여유 확인', 200, ref('Health'));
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
route('/jobs', 'get', 'list', '최근 작업부터 조회', 200, ref('Jobs'), {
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
    description: '이 컴퓨터의 Qwen Image 2.1 작업 대기열. 비상업적 연구·평가용.',
  },
  servers: [{ url: 'http://127.0.0.1:3738/v1' }],
  security: [{ bearer: [] }],
  paths,
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, schemas },
};
writeFileSync('docs/openapi.json', JSON.stringify(spec, null, 2) + '\n');
