# 에이전트가 Atelier를 사용하는 방법

설치한 로컬 모델로 비상업적 연구·평가를 할 때 사용한다. [기계가 읽는 명세](openapi.json)와 [호출 코드](../scripts/client.mjs)가 함께 있다.

ai-pose-gallery-kr에는 [별도 ComfyUI 호환 API](COMFYUI-API.ko.md)를 사용할 수 있다. 편집기를 시작한 뒤 `Windows-ComfyUI.cmd` 또는 `npm run comfy`를 실행한다. 기본 주소는 `http://127.0.0.1:8000`이고 같은 토큰을 사용한다.

## 접속 주소 확인 순서

**로컬호스트(localhost) → 테일스케일(Tailscale) → 이더넷 → 기타** 순서로 확인한다. 기본 주소는 `http://127.0.0.1:3738/v1`이다. 서버는 기본적으로 같은 PC의 `127.0.0.1`에서만 요청을 받는다.

<!-- atelier-addresses -->

1. **토큰 없이** 각 후보의 `GET {BASE}/health`를 순서대로 확인한다. 주소당 최대 3초만 기다리고 다른 주소로 리디렉션하지 않는다. 로컬호스트는 에이전트가 실행되는 PC를 가리킨다. 다른 PC에서는 사용자가 허용한 연결 경로만 확인한다.
2. HTTP **401**과 응답 헤더 `X-Atelier-Instance`가 오면 위 서버 식별값과 대조한다. 연결 실패, 시간 초과, 다른 응답 또는 식별값 불일치 시 토큰을 보내지 말고 다음 주소를 확인한다. 식별값은 다른 Atelier 인스턴스를 구분하는 용도다. 식별값이 없는 공통 가이드는 사용자가 직접 확인한 서버 주소만 쓴다. 공개망의 평문 HTTP에는 토큰을 보내지 않는다.
3. 처음 일치한 신뢰할 수 있는 주소를 `BASE`로 정한다. 전달받은 토큰이 있으면 새로 발급하지 않는다. 이 주소에서만 `Authorization: Bearer <토큰>`으로 `GET {BASE}/health`를 다시 호출한다. HTTP 200과 `ok: true`를 확인한 뒤 `GET {BASE}/capabilities`로 필요한 모델을 확인한다. 인증 후 401·403이면 토큰과 권한을 확인하고 중단한다.
4. 이후 같은 주소로 작업을 요청한다. `BASE`에는 이미 `/v1`이 포함되어 있다. 연결할 수 없으면 작업을 보내지 말고 확인한 주소와 실패 이유만 보고한다. **토큰은 답변, 로그, 파일에 남기지 않는다.**

프로젝트의 `scripts/client.mjs`는 같은 PC의 127.0.0.1에 연결한다. 로컬 포트가 다르면 `ATELIER_PORT`에 지정한다. 다른 PC에서 실행하거나 프로젝트 파일이 없으면 4절의 HTTP 예제에 위에서 확인한 `BASE`를 사용한다.

## 개발 모드에서 시험하기

`npm run dev`로 실행하면 `/v1/health`와 `/v1/capabilities`의 `simulated`가 `true`다. 개발 모드에서는 이미지와 보완문을 모의로 만든다. 실제 결과가 필요하면 `simulated`가 `false`이고 `ready`가 `true`인지 확인한다. 개발 서버는 작업과 토큰을 `data-dev/`에 따로 보관한다.

개발 서버 토큰이 없을 때만 PowerShell에서 새 창을 열고 프로젝트 폴더에서 다음을 실행한다.

```powershell
$env:ATELIER_TOKEN = node dist/server/token.js --dev local-agent
node scripts/client.mjs health
node scripts/client.mjs capabilities
```

macOS와 Linux 개발 서버에서도 토큰을 만들거나 관리할 때 `node dist/server/token.js --dev`를 쓴다. 아래 명령은 실제 모델 서버 기준이다.

## 1. 토큰 발급

대시보드의 **API 연결**에서 에이전트마다 토큰 하나를 만든다. **가이드 + 토큰 복사**에는 발급한 토큰 원문이 포함되며 **MD 다운로드**에는 주소와 사용법만 포함된다. 서버는 토큰의 SHA-256 지문만 보관하므로 창을 닫은 뒤에는 보관한 토큰을 직접 입력한다. 전달받은 토큰은 현재 작업의 `ATELIER_TOKEN`으로 사용한다. 토큰이 없고 직접 발급할 때만 프로젝트 폴더에서 다음을 실행한다.

```sh
export ATELIER_TOKEN="$(node dist/server/token.js local-agent)"
node scripts/client.mjs health
node scripts/client.mjs capabilities
```

- HTTP에는 `Authorization: Bearer <토큰>`을 넣는다. 브라우저 쿠키를 복사하지 않는다. 토큰 원문은 저장소나 작업 파일, 채팅에 적지 않는다.
- 발급된 토큰은 모든 이미지와 학습 자료를 조회하고 작업을 시작·취소할 수 있다. 작업 기록과 저장본 삭제, LoRA 다운로드·등록 해제, 결과 이미지와 LoRA 파일 영구 삭제도 가능하다. 다른 에이전트의 토큰을 관리할 수는 없다. 신뢰하는 프로그램에만 준다.
- `node dist/server/token.js list`로 ID를 확인하고 `node dist/server/token.js revoke key_…`로 폐기한다. 대시보드에서도 가능하다. 새 요청부터 차단되며 이미 승인한 작업은 별도로 취소한다.
- 호출 전 `GET /health`에서 상태와 여유 공간을, `GET /capabilities`에서 해당 모델의 `available`과 `reason`을 확인한다. 모델별 `tested`는 기준 장비인 M1 Max에서 실제로 성공한 크기와 참조 수, 시간, 최대 메모리다. 입력 한도와 검증 범위가 다를 수 있다. 사용자가 지정한 모델이 불가능하면 사유를 보고한다. 자동으로 다른 모델에 넘기지 않는다.

## 2. 바로 실행

별도 패키지 없이 Node.js로 실행한다. 입력 JSON은 표준 입력으로 보낸다. 진행 상황은 표준 오류로, 최종 결과는 표준 출력으로 받는다. 결과는 실행한 폴더의 `output/<작업 ID>/`에도 저장된다.

```sh
echo '{"prompt":"꽃집 입구에 한글 간판 “봄날”과 분홍 튤립 화분이 있다.","seed":42}' | node scripts/client.mjs run

echo '{"mode":"edit","prompt":"첫 사진 속 가게 앞에 두 번째 사진의 귤을 놓아 줘."}' \
  | node scripts/client.mjs run shop.png orange.png

node scripts/client.mjs upload photo.png mask.png
node scripts/client.mjs wait job_실제ID
node scripts/client.mjs cancel job_실제ID
```

작업 ID가 나온 다음에 연결이 끊기면 `wait`로 다시 연결한다. 명시적으로 같은 요청 키를 쓰려면 `ATELIER_REQUEST_KEY`를 한 명령에만 지정한다. 파일을 다시 업로드하면 다른 ID가 나오므로 재시도할 때는 처음 받은 ID를 재사용한다.

## 3. Omni 문장 보완

Omni 35단계(`omni`), Omni Turbo 8단계(`omni-turbo-8`)와 4단계(`omni-turbo-4`)에서 문장 보완을 요청하면 Heretic을 사용한다. `mode: "enhance"`로 이미지를 만들기 전에 내용을 확인할 수 있다. 아래 두 명령은 각각 문장만 반환한다. 두 번째는 기본 보완과 비교할 때 쓴다.

```sh
echo '{"profile":"omni","mode":"enhance","prompt":"밤의 서점. 간판에는 정확히 \"봄날\"이라고 써 줘."}' | node scripts/client.mjs run
echo '{"profile":"omni","mode":"enhance","enhancer":"builtin","prompt":"밤의 서점. 간판에는 정확히 \"봄날\"이라고 써 줘."}' | node scripts/client.mjs run
```

- `enhancer`는 보완할 때만 보낸다. 생략하거나 `auto`를 지정하면 `GET /v1/capabilities`의 `profiles[].default_enhancer`로 결정한다. Omni는 기본적으로 `heretic`, Turbo·일반판은 `builtin`이다. `heretic`을 직접 지정할 수 있는 모델은 Omni다. 각 방식의 `available`, `reason`, `tested`는 자동 선택이면 `profiles[].enhancers[]`, 엔진을 지정하면 `profiles[].engines[].enhancers[]`에서 조회한다. `tested: null`은 해당 조합에 등록된 실측 자료가 없다는 뜻이다.
- 보완 요청 접수 시 `request.enhancer`에 확정한 방식이 들어간다. `model.enhancer`는 버전·파일 지문·보정 강도·적용 지점 수를 담는다. `sha256`은 Heretic에서는 보정 파일, 기본 방식에서는 문장 모델의 파일 목록에 대한 값이다. 완료 후 `enhancement.prompt`는 보완문, `enhancement.seconds`는 보완 시간, `enhancement.cache_hit`은 이전 결과를 재사용했는지 나타낸다. `applied_prompt`에는 투명 배경 등 최종 지시까지 포함된다.
- `enhancement.translation_ko`는 보완문을 이 PC에서 번역한 참고용 한국어 문장이다. 이미지 생성과 편집에는 보완문을 사용한다. 번역에 실패하면 값은 `null`이고 이전 기록에는 필드가 없을 수 있다. 보완문을 직접 수정해도 번역은 처음 보완한 문장을 기준으로 한다.
- `enhancement.missing_quotes`는 원문 큰따옴표 안의 문구가 보완문에 그대로 남지 않았을 때 알려 준다. 원문이나 결과를 변경하지 않는다. 최종 그림 속 글자가 맞는지는 직접 확인한다.
- 검토한 문장으로 실행할 때는 `prompt_mode: "direct"`를 쓴다. 이때 `enhancer`는 제외한다. `source_job_id`에 완료한 보완 작업 ID를 선택적으로 넣어 출처를 남긴다. 모델과 참조 ID 순서가 같아야 하며 문장은 수정할 수 있다.
- 한 번에 실행하려면 `mode: "generate"` 또는 `"edit"`에 `prompt_mode: "enhance"`를 지정한다. 여러 장을 요청해도 한 번만 보완한다. 편집 시 첫 사진과 나머지 참조를 순서대로 보낸다. 마스크는 이미지 편집에만 사용한다.
- Heretic이 모든 요청을 수용하거나 문구를 그대로 보존한다는 보장은 없다. 입력 문구와 수량이 중요하면 보완문 확인 후 직접 실행한다. 보완 모델의 문제가 확인되면 HTTP 503 `enhancer_unavailable`을 반환한다. 작업 중 실패하면 해당 작업이 `failed`로 끝난다. 다른 방식으로 자동 변경하지 않는다.

## 4. HTTP 예제

업로드는 파일의 바이트만 보낸다. 서버는 파일을 열어 검증하고 방향을 보정한 뒤 메타데이터를 제거한 PNG로 저장한다. 로컬 경로, 외부 URL, Base64 문자열이나 multipart 양식은 받지 않는다.

```sh
# 접속 확인을 마친 주소를 BASE에 설정한 뒤 실행한다.
: "${BASE:?확인한 API 기본 주소가 필요합니다}"
AUTH="Authorization: Bearer $ATELIER_TOKEN"
curl -fsS -H "$AUTH" "$BASE/capabilities"
curl -fsS -H "$AUTH" -H "Content-Type: image/png" --data-binary @photo.png "$BASE/assets"
```

작업을 등록하면 바로 HTTP 202와 작업 객체가 온다. 응답의 `id`를 기록한다. 네트워크 재시도에는 같은 토큰·요청 키·JSON을 유지한다. 같은 키로 내용을 바꾸면 HTTP 409다. 키는 1~128자이며 영문, 숫자, 마침표, 콜론, 밑줄, 하이픈을 쓴다.

```sh
KEY="$(uuidgen)"
curl -fsS -H "$AUTH" -H 'Content-Type: application/json' -H "Idempotency-Key: $KEY" \
  -d '{"profile":"turbo","mode":"generate","prompt_mode":"direct","prompt":"밤하늘 아래 연꽃 한 송이","width":512,"height":512,"seed":42}' \
  "$BASE/jobs"
```

편집 예제의 ID는 실제 업로드 결과로 바꾼다. 결과의 `outputs[i].id`도 바로 입력할 수 있다.

```json
{
  "mode": "edit",
  "profile": "omni",
  "prompt_mode": "direct",
  "prompt": "첫 사진 속 기타의 색을 금색으로 바꾸고 조명은 유지해 줘.",
  "references": ["asset_첫사진ID"],
  "mask": "asset_마스크ID",
  "strength": 1,
  "width": 1024,
  "height": 1024,
  "seed": 42,
  "count": 1,
  "transparent": false
}
```

| 항목 | 의미 |
|---|---|
| `mode` | `generate`가 기본이다. `edit`에는 1~10장의 참조가 필요하다. `enhance`는 사진 유무에 맞춰 문장만 다듬고 `applied_prompt`로 반환한다. |
| `prompt` | 필수, 최대 4000자. `prompt_mode: direct`가 기본으로 원문을 그대로 쓴다. `enhance`를 설정하면 다듬은 문장으로 바로 실행한다. 먼저 검토하려면 `mode: enhance`를 쓰고 수정한 문장을 별도 작업으로 보낸다. |
| `engine` | 기본값은 `auto`다. NVIDIA CUDA에서는 `pytorch`, Apple Silicon에서는 `mlx`를 우선한다. 직접 선택하면 다른 엔진으로 전환하지 않는다. 사용할 수 없으면 HTTP 503과 `engine_unavailable`을 반환한다. |
| `text_model` | 두 엔진 공용 Qwen3-VL 문장 모델. 기본값은 `q8`이며 선택값은 `bf16`이다. 문장 해석·보완·번역에 적용한다. 개발 모드에서는 생략한다. 미설치 시 HTTP 503과 `text_model_unavailable`을 반환한다. |
| `pytorch_precision` | 생략한다. 이미지 모델은 Q8로 고정된다. 기존 PyTorch 요청과 호환되도록 `q8` 값만 허용한다. MLX와 개발 모드에서는 사용할 수 없다. |
| `profile` | 생략하면 `turbo` 8단계다. Omni Turbo는 `omni-turbo-8` 또는 `omni-turbo-4`로 지정한다. 세 가속 모델은 지시 강도 1을 쓴다. `base`와 `omni`는 35단계, 지시 강도 5, 부정 지시문은 공백 한 칸이다. 모든 모델에서 추가 LoRA 하나를 선택할 수 있다. |
| `references`, `mask` | 사진은 배열 순서대로 입력한다. 4장·10장 시험에서는 일부 소재가 빠졌다. `reference_note`도 확인한다. 마스크는 첫 사진과 가로·세로가 같아야 한다. 흰색은 수정, 검정은 보존, 회색은 혼합한다. 가로·세로가 출력과 다르면 출력 크기로 조정한 첫 사진을 기준으로 한다. |
| `reference_size` | 편집에서 생략하거나 `"auto"`를 지정하면 각 참조의 원본을 32픽셀 격자에 맞춘다. 가장자리를 연장해 원본을 보존하고 최대 면적을 넘을 때만 줄인다. 실제 크기는 `metrics.reference_dimensions`에 입력 순서대로 기록한다. 숫자 `512`, `768`, `1024`, `1280`, `1536`, `2048`을 지정하면 각 참조에 같은 면적 기준을 적용하고 `metrics.reference_size`로 반환한다. |
| `gpu_memory_mode` | PyTorch에서 `auto`(기본), `speed`(속도 우선), `memory`(메모리 절약) 중 하나를 보낸다. 지원값은 `GET /capabilities`의 `engines[].gpu_memory_modes`로 확인한다. 엔진 자동 선택 시 MLX도 허용하려면 이 필드를 생략한다. |
| `gpu_memory_saver` | MLX CUDA에서는 기본으로 켜진다. 끄려면 `false`를 보낸다. 이전 PyTorch 요청은 `true`를 `memory`, `false`를 `speed`로 처리한다. 두 메모리 설정을 함께 보낼 수 없다. 모의 실행에서는 실제로 옮기지 않는다. |
| `width`, `height` | 생성과 수동 편집은 기본 1024×1024, 각 변은 256~2048의 32 배수. 편집에서 한 변이라도 명시하면 기본적으로 수동 설정을 유지한다. |
| `edit_size` | 편집 전용. 기본값 `off`는 지정한 `width`와 `height`로 편집하고 저장한다. 둘 다 생략하면 1024×1024다. `auto`는 자동 최적화, `fast`, `balanced`, `quality`는 512², 768², 1024² 기준이다. 최적화를 켜면 `width`와 `height`를 생략한다. |
| `edit_method` | 최적화 편집 전용. 첫 참조를 `lanczos`(기본, 일반 확대), `pad`(원본 픽셀 유지 후 여백 추가), `ai`(확대가 필요할 때만 Real-ESRGAN 사용) 중 하나로 처리한다. `pad`는 항상 원본 크기로 저장한다. 원본보다 작업 화면이 작다면 작업 해상도를 높인다. |
| `restore_size` | 최적화 편집 전용. 기본 `true`는 첫 참조의 원래 크기, `false`는 여백을 자른 작업 크기로 저장한다. 실제 크기는 `outputs[].width`, `outputs[].height`에서 확인한다. `metrics.work_width`, `work_height`는 작업 크기, `memory_reloaded`는 메모리 부족에 따른 재로딩 여부다. |
| `restore_method` | 최적화 편집에서 원본 크기로 복원할 때 `lanczos`(기본) 또는 `ai`를 사용한다. `ai`는 여백을 제거한 결과가 원본보다 작은 경우에만 CPU에서 Real-ESRGAN으로 확대한다. `edit_method: pad`, `restore_size: false`, 수동 크기에서는 이 필드를 생략한다. |
| `strength` | 편집 강도 0.15~1, 기본 1. 작을수록 원본에서 출발해 남은 단계만 계산한다. |
| `seed`, `count` | 시드는 생략 시 자동 선택한다. 한 번에 1~4장까지 순차 생성한다. 0부터 시작해 마지막 시드까지 2,147,483,647 이하여야 한다. 장마다 1씩 올라간다. |
| `transparent` | 기본은 false다. true면 원문 또는 보완문에 투명 배경 지시를 추가한다. 원문 그대로 실행하는 비교에는 false를 쓴다. PNG의 `alpha_min`, `alpha_max`, `clear_pixels`(투명도 값 16 미만)와 `warning`을 확인한다. |

정사각형 참조를 768×768로 읽고 1024×1024에서 직접 편집하려면 `"reference_size": 768, "edit_size": "quality"`를 지정한다. 이후 원본 복원 여부는 `restore_size`로 정한다. 이미지 생성과 문장 보완만 요청할 때는 `reference_size`를 생략한다.

`GET /capabilities`의 `engines[]`에는 GPU 실행 검사 결과가 있다. `profiles[].engines[]`의 `available`, `reason`, `prompt_modes`로 모델별 호환성을 확인한다. `profiles[].engine_id`는 원문 실행의 자동 선택 결과다. `GET /health`의 `loaded_engine`은 현재 적재된 엔진이다. 개발 모드는 `preview`로 표시하며 실제 엔진 지정을 거절한다.

일반판과 Omni 35·8·4단계는 기본 이미지 모델을 공유하고 Turbo는 전용 모델을 쓴다. 두 엔진의 `model.bits`는 8이다. 그리기 계산은 PyTorch에서 BF16, MLX에서 FP16이다. PyTorch의 `metrics.pytorch_precision`은 `q8`, `metrics.q8_layers`는 228이다.

`GET /v1/capabilities`의 `default_text_model`은 `q8`이다. `text_models[]`에서 사용 가능 여부와 설치 명령을 확인한다. 두 엔진은 같은 문장 파일을 읽는다. `model.text_model`과 `metrics.text_model`에서 선택과 실행 결과를 확인한다. 이전 보완문을 `source_job_id`로 연결할 때도 같은 문장 모델을 지정한다.

공용 VAE는 일반판과 Turbo에서 모두 FP32 원본을 사용한다. `model.vae_sha256`은 파일 지문이고 `model.vae_precision`은 `float32`다. PyTorch는 실제로 수행된 단계만 `metrics.vae_encode_precision`과 `metrics.vae_decode_precision`에 기록한다. 생성은 디코딩, 참조 편집은 인코딩과 디코딩을 모두 수행한다.

문장 보완(`mode: "enhance"` 또는 `prompt_mode: "enhance"`)과 한국어 번역은 이미지 엔진 선택을 따른다. `engine: "pytorch"`는 PyTorch의 Qwen3-VL로, `engine: "mlx"`는 기존 MLX로 처리한다. `auto`는 이미지 생성과 같은 기준으로 선택한다. 보완과 생성·편집을 함께 요청하면 모든 단계가 같은 엔진에서 실행된다. Heretic은 보완 단계에서만 적용한다. 번역 단계에는 참조 이미지를 보내지 않는다. PyTorch의 `gpu_memory_mode`는 보완 요청에도 사용할 수 있다. 학습은 MLX에서만 실행한다.

PyTorch는 작업 직전에 GPU와 시스템 RAM 여유, 출력과 각 참조 크기, 모델과 LoRA를 확인한다. `progress.offload`와 `metrics.offload`에서 실제 방식을 확인한다. `model`은 그리기 모델 전체를 GPU에 유지하고 `group`은 일부만 유지하며 나머지를 묶어서 옮긴다. `sequential`은 작은 단위로 옮긴다. 자동에서 전체 또는 일부 유지 중 GPU 메모리가 부족하면 같은 시드와 해상도로 `sequential`을 한 번 재시도한다. 이때 `progress.event`는 `memory_retry`, 완료 후 `metrics.memory_retry`는 참이다. 수동 선택은 자동 전환하지 않는다.

`metrics.gpu_memory_mode`는 요청 방식이다. `free_gpu_mib`, `available_ram_mib`는 실행 직전의 여유 공간이고 `model_budget_mib`는 전체 유지에 필요한 GPU 메모리 추정값이다. `resident_blocks`와 `group_size`는 그리는 동안 유지한 층 수와 한 번에 옮기는 층 수다. 실제 최대 사용량은 `peak_bytes`를 참고한다.

MLX GPU 메모리 절약 모드에서 `progress.event`가 `offloading`이면 `phase`가 다음 단계(`encode`, `draw`, `decode`, `idle`)를 나타낸다. 실제 절약 적용 여부는 `metrics.gpu_memory_saver`로 확인한다. PyTorch에서는 `group`과 `sequential`일 때 참이다. `metrics.offload_bytes`는 시스템 RAM에 보관한 가중치 크기다. GPU 메모리 절감량은 작업에 따라 다르다. MLX의 `metrics.offload_s`는 첫 준비부터 마지막 전환까지 모델 이동에 쓴 시간의 합이다. 일부는 `metrics.seconds`에도 포함된다.

예를 들어 첫 이미지의 픽셀을 유지한 채 작업 영역만 키우려면 아래와 같이 요청한다. `edit_method`를 `lanczos`, `pad`, `ai`로 바꾸면 같은 시드로 비교할 수 있다.

```json
{
  "profile": "omni-turbo-8", "mode": "edit", "prompt": "노란 머그잔만 빨간색으로 바꿔 줘.",
  "references": ["asset_실제ID"], "seed": 101, "edit_size": "fast",
  "edit_method": "pad", "restore_size": true
}
```

`GET /v1/capabilities`의 `upscaler.reason`에 복구 안내가 있으면 AI 확대 모델을 확인한다. 일반 확대와 여백 처리는 별도로 작동한다. 개발 모드는 AI 모델을 실행하지 않는다. 실사용 작업에서 `metrics.content_width`, `content_height`는 여백 안쪽 이미지 크기다. `prepare_s`는 참조 준비 시간이며 그중 AI 확대 시간은 `upscale_s`다. 실제 AI 확대 시 `upscale_sha256`에 사용한 파일의 지문이 기록된다. `metrics.seconds`는 준비 후 처리 시간이다. 재시작 등 준비 시간을 포함하려면 `(ended - started) / 1000`으로 초를 계산한다.

`GET /v1/assets/{id}/edit-plans`로 GPU 작업 없이 첫 참조의 크기를 미리 계산할 수 있다. 예를 들어 `fast.lanczos`에서 `work_width`, `work_height`는 여백 포함 크기이며 `content_width`, `content_height`는 여백을 제외한 크기다. `pad`가 null이면 해당 크기에 원본이 들어가지 않는다. `auto`는 단일 참조, `auto_multiple`은 복수 참조의 예상값이며 `auto_low`, `auto_high`는 GPU 여유에 따른 단일 참조의 예시다.

큰 원본을 축소 편집한 뒤 AI로 복원하려면 위 요청에서 `edit_method`를 `lanczos`로 바꾸고 `"restore_method": "ai"`를 추가한다. 실제 적용 시 장마다 `restoring` 진행 이벤트가 발생한다. `metrics.restore_s`는 전체 결과의 AI 복원 시간 합계(초), `restore_count`는 복원한 장수, `restore_sha256`은 모델 지문이다. 복원에 AI가 필요 없으면 각각 0, 0, null이다.

### 참조 합성

`GET /v1/capabilities`의 `composition`에서 버전과 포즈 분석·이름으로 찾기 지원 여부를 확인한다. 아래 값은 설명용 별칭이다. 사진과 영역 이미지를 먼저 업로드하고 응답으로 받은 `asset_…` ID로 바꿔서 `POST /v1/jobs`로 보낸다.

```json
{
  "mode": "edit",
  "engine": "mlx",
  "profile": "omni-turbo-8",
  "prompt": "얼굴과 배경을 유지해 주세요.",
  "references": ["person", "jacket", "bag"],
  "reference_size": "auto",
  "edit_size": "fast",
  "restore_size": true,
  "composition": {
    "version": 1,
    "target": "person",
    "mode": "staged",
    "protect": "face-mask",
    "elements": [
      { "role": "top", "source": "jacket", "source_mask": "jacket-mask", "target_mask": "body-mask", "method": "blend" },
      { "role": "item", "source": "bag", "method": "paste", "seam": true, "personal": false,
        "placement": { "x": 0.68, "y": 0.55, "width": 0.24, "angle": -10 } }
    ]
  }
}
```

- `target`이 항상 첫 이미지가 된다. 출처는 대상과 다른 참조 ID다. 요소를 여러 번 지정할 수 있다. 마스크는 흰 곳이 선택된다. `source_mask`는 출처, `target_mask`와 `protect`와 최상위 `mask`는 대상의 가로·세로와 일치해야 한다. 위치는 대상 내 중심 좌표와 너비의 비율이며 각도는 시계 방향의 도 단위다.
- `staged`는 최대 16개 요소를 순서대로 실행한다. `together`는 최대 9개를 동일한 LoRA 설정으로 함께 다시 그린다. `lora_id`와 `lora_scale`은 최상위에서 지정한다. 단계별 `personal: false`로 끄거나 `scale`로 강도를 바꾼다. 보완할 문장은 별도로 검토하고 직접 입력 모드로 보낸다.
- `POST /v1/assets/{id}/pose`는 CPU로 감지한 사람마다 COCO WholeBody 순서로 133개 좌표를 반환한다. `people[i]`의 각 값은 0~1 범위의 가로 비율, 세로 비율, 신뢰도다. 대상 비율과 위치에 맞춘 뒤 포즈 요소에 `joints`로 넣는다. 처음 17개의 몸 관절만 넣을 수도 있다. 좌표를 빼면 사진을 그대로 참고한다.
- 이름으로 영역을 찾을 때는 `mode: "enhance"`, `engine: "mlx"`, `enhancer: "builtin"`, `locate: true`, `references` 한 장과 검색어 `prompt`로 별도 작업을 만든다. 성공 시 `located`가 왼쪽, 위, 오른쪽, 아래의 비율을 담는다. 위치를 확인한 뒤 마스크를 만든다.
- `stages`에 각 단계의 적용 문장·크기·모델·시간과 중간 파일이 있다. 마지막 결과는 최상위 `outputs`에 있다. 이전 단계까지 유지하려면 원래 요청의 시드, 장수, 작업 크기와 앞 요소를 유지하고 `composition.resume`에 `{"job":"job_…","step":1}`을 넣는다. 이 예시는 첫 단계를 재사용하고 두 번째부터 실행한다.

[화면 사용법](참조_합성_사용법.md) · [전체 입력 형식](openapi.json)

## 5. 진행과 결과 확인

```sh
JOB=job_실제ID
curl -fsS -H "$AUTH" "$BASE/jobs/$JOB"
curl -fsSN -H "$AUTH" "$BASE/jobs/$JOB/events"
ASSET=asset_결과ID
curl -fsS -H "$AUTH" "$BASE/assets/$ASSET" -o result.png
```

- 진행 이벤트는 SSE 형식이다. 연결 직후 현재 상태를 보내며, 각 `data:` 뒤에 전체 작업 JSON이 온다. `:`로 시작하는 연결 유지 행은 건너뛴다. 종료되면 연결도 닫는다. 주기적으로 조회할 때는 3~5초를 권한다.
- 생성·편집에서 `progress.index`는 0부터 시작하는 이미지 번호다. `encoding`은 입력 분석, `event=step`의 `step/steps`는 완료한 그리기 단계 수와 전체 단계 수다. 0이면 첫 단계를 계산 중이다. `event=decoding`은 이미지 변환이며, 구간 처리가 시작되면 `stage`(기본 변환 `base`, 세부 변환 `detail`)와 `strip/strips`(1부터 시작하는 현재 구간과 전체 구간 수)가 온다. 이후 `finalizing`(마무리·마스크 합성), `saving`(PNG 저장)이 이어진다. 마지막 구간을 처리하는 동안에도 상태는 `running`이다. 완료 여부는 `state`로 확인한다.
- `queued → running → succeeded`이면 `outputs`를 순회한다. 원문은 `request.prompt`, 실제 적용 문장은 `applied_prompt`다. `request.engine`은 요청값이고 `model.engine_id`는 접수 시 확정한 엔진이다. 완료 후 `metrics.applied_engine`으로 실제 적용을 확인한다. `model`에는 모델과 추가 학습 파일 버전, `metrics`에는 계산 시간과 엔진이 기록한 최대 GPU 메모리가 있다. `started` 등 시각은 유닉스 밀리초다.
- 취소는 `POST /jobs/{id}/cancel`이다. 실행 중에는 `cancelling`을 거쳐 프로세스 종료 후 `cancelled`가 된다. `failed`, `interrupted` 상태는 원인을 확인한다. 의도적으로 다시 실행할 때는 새 키를 쓴다. 이미 완료된 결과는 유지한다.
- 목록은 `GET /jobs?limit=50&offset=0`으로 받는다. 최대 100개씩이다. 동시에 실행되는 작업은 1개, 실행·대기 합산 한도는 32개다.
- `DELETE /v1/history/{job_id}/outputs/{asset_id}`는 이미지 한 장, `DELETE /v1/history/{job_id}`는 종료한 작업 한 건을 목록에서 지운다. 마지막 이미지를 지우면 해당 작업도 목록에서 빠진다. 진행 중인 개별 작업은 409를 반환한다.
- `DELETE /v1/history/finished`는 모든 페이지에서 종료된 이미지 작업과 문장 보완 기록을 지운다. 대기·진행 중인 작업은 유지한다. 기본값은 기록만 삭제다. 응답의 `removed`는 변경한 작업 수다.
- 같은 경로를 먼저 `GET`으로 조회하면 대상 작업 수(`records`), 삭제 가능한 결과 수(`files`), 보호할 결과 수(`protected_files`)를 받는다. 응답의 `ETag` 헤더를 따옴표까지 그대로 `DELETE`의 `If-Match`에 보내면 대상이 바뀌었을 때 412로 중단한다. 이때 다시 조회하고 범위를 확인한다.
- 여러 장은 `POST /v1/history/selection`에 `{"outputs":["asset_첫번째ID","asset_두번째ID"]}`를 보내 범위를 먼저 확인한다. 같은 JSON과 `If-Match`를 `DELETE /v1/history/selection`에 보낸다. 기록에 보이는 서로 다른 결과 ID 1~400개를 지정한다. 일부만 선택한 작업에서는 선택한 사진만 지운다.
- 결과 PNG도 영구 삭제할 때만 `DELETE` 경로에 `?delete_files=true`를 붙인다. 기록에 남아 있는 결과가 대상이다. 업로드한 원본 및 기록만 지운 파일은 제외한다. 남은 작업의 참조·마스크와 학습 자료에 쓰인 파일, 삭제에 실패한 파일은 기록과 함께 유지한다.
- 파일 삭제를 요청하면 `deleted_files`(실제 삭제한 파일 수), `deleted_outputs`(작업에서 제거한 결과 ID 목록), `protected_files`(보호한 수), `failed_files`(실패 수)도 반환한다. 제거한 결과는 작업 ID 조회와 동일 요청 키 재시도에서도 빠진다. 기록만 삭제하면 파일과 작업 ID별 결과는 유지된다.

## 6. LoRA 학습과 적용

**`GET /v1/training`으로 시작한다.** 이미지 작업과 같은 토큰을 `Authorization: Bearer <토큰>`으로 보낸다. 대시보드 **API 연결 → LoRA 학습 · 관리 API**에서 현황 주소를 복사할 수 있다. 실제 학습과 이미지 작업은 GPU 한 개와 대기열 32칸을 공유한다. 모든 입력 경로는 서버가 정한다.

| 현황 응답 | 의미 |
|---|---|
| `capabilities` | `available`은 학습 가능 여부, `reason`은 불가 사유, `simulated`는 모의 실행 여부다. `GET /v1/capabilities`의 `training`과 같다. 실제 학습에는 `available=true`, `simulated=false`가 필요하다. [장비 검사 안내](../README.md#내-그림으로-lora-학습하기)를 참고한다. |
| `counts.datasets`, `counts.runs`, `counts.loras` | 등록한 자료 묶음, 학습 기록, 등록한 LoRA 개수다. |
| `running`, `queued`, `free_bytes` | 실행 또는 취소 중인 학습 ID(없으면 `null`), 대기 순서대로 나열한 학습 ID 배열, 디스크 여유 공간이다. 이미지 작업까지 포함한 상태는 `GET /v1/health`에서 확인한다. |

### PowerShell에서 처음부터 끝까지 실행

서버를 켠 뒤 프로젝트 폴더에서 실행한다. 먼저 1절의 토큰을 `ATELIER_TOKEN`에 설정한다. 아래는 예제 그림 한 장으로 2회 학습하고 마지막 저장본을 등록하는 **연결 시험**이다. 실제 모드에서는 GPU와 디스크를 사용한다. 개발 모드에서는 모의 파일만 받는다.

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$client = 'scripts/client.mjs'
$status = node $client training status | ConvertFrom-Json
if (!$status.capabilities.available) { throw $status.capabilities.reason }
$image = node $client upload dashboard/examples/pond.png
$dataset = @{
  name = '연못 예제'
  trigger = 'mywash'
  items = @(@{asset_id = $image; caption = 'mywash, 연못의 잉어'})
} | ConvertTo-Json -Depth 5 -Compress | node $client training create-dataset | ConvertFrom-Json
$run = @{dataset_id = $dataset.id; epochs = 2; seed = 42} |
  ConvertTo-Json -Compress | node $client training start | ConvertFrom-Json
if (!$run.id) { throw '학습 접수 실패' }
$run.id
$done = node $client training wait $run.id | ConvertFrom-Json
if ($done.state -ne 'succeeded') { throw "학습 상태 $($done.state) $($done.error)" }
$files = node $client training checkpoints $run.id | ConvertFrom-Json
$lora = @{run_id = $run.id; step = $files.checkpoints[-1].step; name = '연못 2회'} |
  ConvertTo-Json -Compress | node $client training register | ConvertFrom-Json
node $client training download $lora.id
```

`training start`는 접수 직후 응답한다. `training wait`는 진행 상황을 표준 오류로 보내며 마지막 학습 기록을 JSON으로 출력한다. 중단·취소·실패 시 종료 코드는 1이다. 창을 닫아도 서버의 학습은 계속된다. 아래 명령은 `node scripts/client.mjs training` 뒤에 붙인다.

| 명령 | 동작 |
|---|---|
| `datasets`, `runs`, `loras` | 목록을 조회한다. 뒤에 ID 하나를 주면 해당 항목만 조회한다. |
| `create-dataset`, `start`, `register` | 아래 HTTP 예시와 동일한 JSON을 표준 입력으로 받는다. |
| `cancel <run_id>`, `resume <run_id>` | 취소하거나 마지막 저장본에서 새 학습을 시작한다. 재개 후에는 새 ID로 `wait`를 실행한다. |
| `checkpoints <run_id>`, `discard-checkpoints <run_id>` | 저장본 상태를 확인하거나 해당 작업의 재개용 ZIP을 **모두 삭제**한다. |
| `download <lora_id>` | 파일 내용이 맞는지 검사한 뒤 `output/<lora_id>/adapter.safetensors`에 저장한다. 모의 파일은 `preview.json`이다. |
| `import <파일.safetensors> <표시이름> [호출단어]` | 외부 Qwen Image 2.1 LoRA를 검사하고 등록한다. |
| `delete-run <run_id>` | 종료한 학습의 기록과 재개용 저장본을 삭제한다. |
| `unregister <lora_id>`, `unregistered`, `reregister <lora_id>` | 등록을 해제하고, 해제 목록을 조회하거나 다시 등록한다. |
| `delete-lora <lora_id>` | 지정한 LoRA 파일과 등록 정보를 영구 삭제한다. |

### 목록에서 필요한 항목만 조회

`GET /v1/training/datasets`, `GET /v1/training/runs`, `GET /v1/loras`는 최신 등록순의 배열이다. `limit`을 생략하면 전체, 지정하면 1~100개다. `offset`은 0부터 시작한다. 학습 기록은 `dataset_id`와 `state`, LoRA는 `run_id`로도 좁힐 수 있다. 아래는 4절의 `BASE`와 `AUTH`를 사용한다.

```sh
curl -fsS -H "$AUTH" "$BASE/training"
curl -fsS -H "$AUTH" "$BASE/training/runs?state=succeeded&limit=10&offset=0"
```

### 그림과 설명 등록

`POST /v1/assets`로 등록한 그림 또는 기존 결과의 ID를 쓴다. 다음 JSON의 예시 ID는 모두 실제 값으로 바꾼다. `POST /v1/training/datasets`에 보내면 201과 자료 ID가 온다.

```json
{
  "name": "수채화 풍경",
  "trigger": "mywash",
  "background": "#ffffff",
  "items": [
    {"asset_id":"asset_00000000000000000000000000000001","caption":"mywash, 연못에서 헤엄치는 잉어","split":"train"},
    {"asset_id":"asset_00000000000000000000000000000002","caption":"작은 꽃집 정면","split":"holdout"}
  ]
}
```

- 1~64장 중 학습용 `train`이 한 장 이상이어야 한다. `holdout`은 평가용으로 따로 보관한다. 투명 영역을 바탕색에 합성하고 중앙을 512×512로 맞춘 결과가 같은 그림은 거부한다.
- 학습용 설명에 호출 단어를 포함한다. 이름은 최대 60자, 호출 단어는 48자, 설명은 한 장당 UTF-8 768바이트다. 전체 요청은 65,536바이트 이하다.
- 목록은 `GET /v1/training/datasets`, 상세 정보와 파일 지문은 `GET /v1/training/datasets/{id}`에서 확인한다. 수정한 자료는 새 ID로 등록한다.

### 시작과 복구

`POST /v1/training/runs`에 아래처럼 보낸다. 기본 반복 횟수는 1이다. 학습용 12장에 25바퀴면 300회다. 최대 1,000회까지 지원한다. 자료 등록·학습 시작·재개·LoRA 등록을 재시도할 때는 같은 경로와 내용에 동일한 `Idempotency-Key`를 쓴다.

```json
{"dataset_id":"dataset_00000000000000000000000000000001","preset":"style-512","epochs":25,"seed":42}
```

| 요청 | 확인할 내용 |
|---|---|
| `GET /v1/training/runs`, `GET /v1/training/runs/{id}` | 응답의 `state`, `progress`, `steps`, `checkpoints`를 읽는다. `progress.step`은 계산 진행 위치이고 재개 위치는 검증을 마친 저장본의 `step`이다. |
| `GET /v1/training/runs/{id}/events` | 기존 이미지 작업처럼 상태가 바뀔 때마다 JSON을 보낸다. 연결이 끊기면 상세 조회로 복구한다. |
| `GET /v1/training/runs/{id}/checkpoints` | `bytes`는 기록된 용량 합계, `can_discard`는 전체 정리 가능 여부다. `checkpoints[]`의 `step`, `present`, `can_register`, `can_resume`으로 저장 회차와 가능한 작업을 확인한다. |
| `POST /v1/training/runs/{id}/cancel` | 현재 계산과 저장이 끝날 때까지 취소 중 상태가 이어질 수 있다. 첫 저장 전 취소하면 새로 시작해야 한다. |
| `POST /v1/training/runs/{id}/resume` | 중단한 작업에 남은 학습량과 정상 저장본이 있으면 202와 새 작업 ID를 받는다. `parent_id`와 `start`로 확인한다. |
| `DELETE /v1/training/runs/{id}/checkpoints` | 그 작업의 재개용 ZIP을 모두 지운다. 되돌릴 수 없으므로 사용자가 정리를 요청했을 때만 실행한다. 등록한 파일과 그림은 보존한다. |
| `DELETE /v1/training/runs/{id}` | 종료한 학습의 기록과 재개용 ZIP을 삭제한다. 학습 자료와 등록·등록 해제한 LoRA 파일은 보존한다. |

취소·재개·정리에는 요청 본문을 비우거나 빈 JSON 객체 `{}`를 사용한다. 특정 회차만 삭제하는 기능은 없다. `can_resume`은 마지막 저장본에서만 `true`가 될 수 있다. 조회 시점에는 파일 크기와 학습 상태·버전을 확인하고, 실제 사용 시 파일 내용과 필요한 여유 공간을 검사한다. 등록이나 재개에 사용 중인 저장본을 정리하면 409 `in_use`가 반환된다.

### 외부 LoRA 가져오기

권한이 있는 파일을 사용한다. 명령줄 예시는 다음과 같다. 호출 단어는 생략할 수 있다.

```sh
node scripts/client.mjs training import "sketch.safetensors" "연필 스케치" "pencilstyle"
```

직접 호출할 때는 `POST /v1/loras/import?name=sketch&trigger=pencilstyle`에 `Content-Type: application/octet-stream`과 `Content-Length`를 지정하고 파일 바이트를 그대로 전송한다. 이름은 1~80자, 호출 단어는 최대 48자이며 쿼리 값은 URL 인코딩한다. `Idempotency-Key`로 같은 파일과 설정을 재시도할 수 있다. 201 응답의 `id`를 이미지 작업의 `lora_id`로 사용한다. `source`는 `external`이며 학습 작업 ID나 회차 대신 `layers`로 적용 위치 수를 알려 준다.

- `.safetensors` 한 개, 최대 2GiB. F16·BF16·F32 형식, 행렬의 중간 크기(rank) 1~512를 지원한다. Qwen Image 2.1의 32개 `transformer_blocks` 중 일부만 포함해도 된다. 지원 대상은 `attn.to_q`, `to_k`, `to_v`, `to_out.0` 및 `img_mlp.proj`, `gate_layer`, `out`이다. 합쳐서 저장한 `img_mlp.gate_up`도 읽는다.
- 일반적인 Diffusers와 MFLUX 형식의 `lora_A/lora_B` 또는 `lora_down/lora_up` 쌍을 지원한다. 언어 모델용, 전체 체크포인트, DoRA·LoKr 및 개별 정규식 강도 설정은 지원하지 않는다. 422 `invalid_lora`가 반환되면 `message`에서 이유를 확인한다. 등록은 파일 구조를 확인하는 절차이며 결과 품질을 보장하지 않는다.

### 등록하고 다시 사용하기

학습이 멈춘 뒤 `checkpoints`에서 원하는 회차를 골라 `POST /v1/loras`로 등록한다. 예시는 300회 학습 중 200회를 고른 경우다.

```json
{"run_id":"run_00000000000000000000000000000001","step":200,"name":"수채화 풍경 200"}
```

`GET /v1/loras`에서 `available`인 항목의 ID를 사용한다. 아래는 `POST /v1/jobs`에 보낼 예시다. 다섯 모델 모두 생성·편집·문장 보완에서 학습했거나 외부에서 등록한 파일 한 개를 지원한다. 강도 `lora_scale`은 0 초과 1 이하이고 기본값은 0.8이다. 편집 강도 `strength`, Omni 강도 `omni_scale`과 별개다. 끄려면 `lora_id`와 `lora_scale`을 모두 생략한다. 같은 시드와 문장으로 두 경우를 비교한다.

입력 문장에 등록한 호출 단어가 없으면 문장 앞에 자동으로 붙인다. `mode=enhance`로 보완만 요청하거나 `prompt_mode=enhance`로 생성·편집까지 요청해도 `enhancement.prompt`와 `applied_prompt`에 호출 단어가 유지된다. 보완한 문장을 `source_job_id`로 연결할 때는 보완에 사용한 LoRA ID를 유지한다.

```json
{
  "mode":"generate","profile":"base","prompt_mode":"direct",
  "prompt":"mywash, 석양 아래의 작은 꽃집","seed":42,"width":512,"height":512,
  "lora_id":"lora_00000000000000000000000000000001","lora_scale":0.8
}
```

**Omni와 개인 LoRA 동시 적용**은 `omni`, `omni-turbo-8`, `omni-turbo-4`에서 지원한다. Omni 강도는 0 초과 1 이하이고 생략하면 1이다. 다음 편집 요청은 8단계에서 Omni 65%, 개인 LoRA 80%, 원본 변경 강도 55%를 사용한다. 예시 ID는 업로드한 이미지와 등록된 LoRA의 ID로 바꾼다.

```json
{
  "mode":"edit","profile":"omni-turbo-8","prompt":"연못 가운데에 별을 그려 줘",
  "references":["asset_00000000000000000000000000000001"],"strength":0.55,
  "omni_scale":0.65,"lora_id":"lora_00000000000000000000000000000001","lora_scale":0.8
}
```

동시 적용 시 `model.adapter`는 개인 파일, `model.omni_adapter`는 Omni의 지문과 강도를 기록한다. 개인 파일이 없으면 `model.adapter`에 Omni 정보를 담는다. Omni Turbo에서는 전용 가속 파일을 `model.turbo_adapter`에 따로 기록한다. 가속 강도는 1로 고정한다. 일반판의 해상도별 계산을 유지하고 마지막 단계의 추가 보정은 끈다.

실제 엔진의 `metrics.lora_layers`는 중복을 제외한 적용 위치의 수다. Omni 계열은 세 파일을 함께 써도 224다. `metrics.personal_layers`는 개인 파일이 적용된 위치 수다. 각 강도는 `metrics.lora_scale`, `metrics.omni_scale`, `metrics.turbo_scale`에서 확인한다. 등록 후 파일이 바뀌면 다시 등록한다. `simulated=true`는 개발용 결과다.

### 등록 해제와 삭제

- `POST /v1/loras/{id}/unregister`는 파일을 보관하고 적용을 막는다. `GET /v1/loras?registered=false`로 해제 목록을 조회한다. `POST /v1/loras/{id}/register`로 같은 ID를 다시 등록할 수 있다.
- `DELETE /v1/loras/{id}`는 해당 파일과 등록 정보를 영구 삭제한다. 원본, 학습 자료와 재개용 저장본은 유지한다. 삭제한 학습이나 LoRA의 최초 등록 요청을 같은 요청 키로 재전송하면 410이 반환된다.
- 위 변경 요청은 본문을 비워서 보낸다. 대기·진행 중인 이미지 작업 또는 다운로드에서 사용 중인 파일은 409를 반환한다.

### 등록한 파일 내려받기

`GET /v1/loras/{id}`에서 `available`, `simulated`, `bytes`, `sha256`을 확인한다. `GET /v1/loras/{id}/file`은 등록 당시 지문을 확인하고 파일을 전송한다. 외부에서 가져온 파일과 실제 학습 결과는 `application/octet-stream` 형식의 `.safetensors`, 모의 학습 결과는 `application/json` 형식의 `.preview.json`이다. 내려받은 내용의 SHA-256 지문은 응답의 `ETag` 및 상세 정보의 `sha256`과 같아야 한다. 파일이 손상되거나 사용할 수 없으면 409 `lora_unavailable`이 반환된다.

```sh
curl -fsS -H "$AUTH" "$BASE/loras/$LORA_ID"
curl -fS -H "$AUTH" -OJ "$BASE/loras/$LORA_ID/file"
```

## 오류 대응

| HTTP | 확인할 것 |
|---|---|
| 400 · 409 | 문장, 크기, 강도, 참조·마스크 ID 또는 중복 키의 요청 내용이 맞는지 확인한다. |
| 401 · 403 | 토큰, 정확한 호스트, 같은 출처인지 확인한다. |
| 413 · 415 · 422 | PNG·JPEG·WebP 정지 이미지만 가능하다. 파일당 24MiB, 16,777,216화소, 한 변 16~8192, 긴 변은 짧은 변의 8배 이하다. |
| 429 | 진행 중 업로드 또는 대기열이 많다. 잠시 기다린 후 같은 키로 재시도한다. |
| 503 · 507 | 모델 사용 불가 또는 저장 공간 부족이다. `reason`과 복구 안내를 확인한다. |
