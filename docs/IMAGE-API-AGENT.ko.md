# 에이전트가 Atelier를 사용하는 방법

이 컴퓨터의 `http://127.0.0.1:3738/v1`에 HTTP로 연결한다. 설치한 로컬 모델로 비상업적 연구·평가를 할 때 사용한다. [기계가 읽는 명세](openapi.json)와 [호출 코드](../scripts/client.mjs)가 함께 있다.

## 개발 모드에서 시험하기

`npm run dev`로 실행하면 `/v1/health`와 `/v1/capabilities`의 `simulated`가 `true`다. 개발 모드에서는 이미지와 보완문을 모의로 만든다. 실제 결과가 필요하면 `simulated`가 `false`이고 `ready`가 `true`인지 확인한다. 개발 서버는 작업과 토큰을 `data-dev/`에 따로 보관한다.

PowerShell에서는 개발 서버를 실행한 상태에서 새 창을 열고 프로젝트 폴더에서 다음을 실행한다.

```powershell
$env:ATELIER_TOKEN = node dist/server/token.js --dev local-agent
node scripts/client.mjs health
node scripts/client.mjs capabilities
```

macOS와 Linux 개발 서버에서도 토큰을 만들거나 관리할 때 `node dist/server/token.js --dev`를 쓴다. 아래 명령은 실제 모델 서버 기준이다.

## 1. 토큰 발급

대시보드의 **API 연결**에서 에이전트마다 토큰 하나를 만든다. 토큰은 한 번만 표시된다. 서버에는 SHA-256 지문만 보관한다. 터미널에서 발급할 때는 프로젝트 폴더 안에서 다음을 실행한다. 일반 요청마다 새 토큰을 발급할 필요는 없다.

```sh
export ATELIER_TOKEN="$(node dist/server/token.js local-agent)"
node scripts/client.mjs health
node scripts/client.mjs capabilities
```

- HTTP에는 `Authorization: Bearer <토큰>`을 넣는다. 브라우저 쿠키를 복사하지 않는다. 토큰 원문은 저장소나 작업 파일, 채팅에 적지 않는다.
- 발급된 토큰은 모든 작업을 조회·취소하고 이미지를 받을 수 있다. 다른 에이전트의 토큰을 관리할 수는 없다. 이 컴퓨터에서 신뢰하는 프로그램에만 준다.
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

Omni를 선택하고 문장 보완을 요청하면 Heretic을 사용한다. `mode: "enhance"`로 이미지를 만들기 전에 내용을 확인할 수 있다. 아래 두 명령은 각각 문장만 반환한다. 두 번째는 기본 보완과 비교할 때 쓴다.

```sh
echo '{"profile":"omni","mode":"enhance","prompt":"밤의 서점. 간판에는 정확히 \"봄날\"이라고 써 줘."}' | node scripts/client.mjs run
echo '{"profile":"omni","mode":"enhance","enhancer":"builtin","prompt":"밤의 서점. 간판에는 정확히 \"봄날\"이라고 써 줘."}' | node scripts/client.mjs run
```

- `enhancer`는 보완할 때만 보낸다. 생략하거나 `auto`를 지정하면 `GET /v1/capabilities`의 `profiles[].default_enhancer`로 결정한다. Omni는 기본적으로 `heretic`, Turbo·일반판은 `builtin`이다. `heretic`을 직접 지정할 수 있는 모델은 Omni다. 각 방식의 `available`, `reason`, `tested`는 `profiles[].enhancers[]`에서 조회한다. `tested: null`은 해당 조합에 등록된 실측 자료가 없다는 뜻이다.
- 보완 요청 접수 시 `request.enhancer`에 확정한 방식이 들어간다. `model.enhancer`는 버전·파일 지문·보정 강도·적용 지점 수를 담는다. `sha256`은 Heretic에서는 보정 파일, 기본 방식에서는 문장 모델의 파일 목록에 대한 값이다. 완료 후 `enhancement.prompt`는 보완문, `enhancement.seconds`는 보완 시간, `enhancement.cache_hit`은 이전 결과를 재사용했는지 나타낸다. `applied_prompt`에는 투명 배경 등 최종 지시까지 포함된다.
- `enhancement.missing_quotes`는 원문 큰따옴표 안의 문구가 보완문에 그대로 남지 않았을 때 알려 준다. 원문이나 결과를 변경하지 않는다. 최종 그림 속 글자가 맞는지는 직접 확인한다.
- 검토한 문장으로 실행할 때는 `prompt_mode: "direct"`를 쓴다. 이때 `enhancer`는 제외한다. `source_job_id`에 완료한 보완 작업 ID를 선택적으로 넣어 출처를 남긴다. 모델과 참조 ID 순서가 같아야 하며 문장은 수정할 수 있다.
- 한 번에 실행하려면 `mode: "generate"` 또는 `"edit"`에 `prompt_mode: "enhance"`를 지정한다. 여러 장을 요청해도 한 번만 보완한다. 편집 시 첫 사진과 나머지 참조를 순서대로 보낸다. 마스크는 이미지 편집에만 사용한다.
- Heretic이 모든 요청을 수용하거나 문구를 그대로 보존한다는 보장은 없다. 입력 문구와 수량이 중요하면 보완문 확인 후 직접 실행한다. 보완 모델의 문제가 확인되면 HTTP 503 `enhancer_unavailable`을 반환한다. 작업 중 실패하면 해당 작업이 `failed`로 끝난다. 다른 방식으로 자동 변경하지 않는다.

## 4. HTTP 예제

업로드는 파일의 바이트만 보낸다. 서버는 파일을 열어 검증하고 방향을 보정한 뒤 메타데이터를 제거한 PNG로 저장한다. 로컬 경로, 외부 URL, Base64 문자열이나 multipart 양식은 받지 않는다.

```sh
BASE=http://127.0.0.1:3738/v1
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
| `profile` | `turbo` 8단계, 지시 강도 1이 기본이다. `base`와 `omni`는 35단계, 지시 강도 5, 부정 지시문은 공백 한 칸이다. Omni만 추가 학습 파일을 강도 1로 적용한다. |
| `references`, `mask` | 사진은 배열 순서대로 입력한다. 4장·10장 시험에서는 일부 소재가 빠졌다. `reference_note`도 확인한다. 마스크는 첫 사진과 가로·세로가 같아야 한다. 흰색은 수정, 검정은 보존, 회색은 혼합한다. 가로·세로가 출력과 다르면 출력 크기로 조정한 첫 사진을 기준으로 한다. |
| `width`, `height` | 기본 1024×1024, 각 변은 256~2048의 32 배수. 빠른 확인은 512×512가 편하다. 참조 한 장은 기본 1024²이며 NVIDIA GPU 메모리 24GiB 이하에서는 512²다. 여러 장은 장당 512²다. 실제 값은 `GET /v1/capabilities`의 `reference_size`에 있다. |
| `strength` | 편집 강도 0.15~1, 기본 1. 작을수록 원본에서 출발해 남은 단계만 계산한다. |
| `seed`, `count` | 시드는 생략 시 자동 선택한다. 한 번에 1~4장까지 순차 생성한다. 0부터 시작해 마지막 시드까지 2,147,483,647 이하여야 한다. 장마다 1씩 올라간다. |
| `transparent` | 기본은 false다. true면 원문 또는 보완문에 투명 배경 지시를 추가한다. 원문 그대로 실행하는 비교에는 false를 쓴다. PNG의 `alpha_min`, `alpha_max`, `clear_pixels`(투명도 값 16 미만)와 `warning`을 확인한다. |

## 5. 진행과 결과 확인

```sh
JOB=job_실제ID
curl -fsS -H "$AUTH" "$BASE/jobs/$JOB"
curl -fsSN -H "$AUTH" "$BASE/jobs/$JOB/events"
ASSET=asset_결과ID
curl -fsS -H "$AUTH" "$BASE/assets/$ASSET" -o result.png
```

- 진행 이벤트는 SSE 형식이다. 연결 직후 현재 상태를 보내며, 각 `data:` 뒤에 전체 작업 JSON이 온다. `:`로 시작하는 연결 유지 행은 건너뛴다. 종료되면 연결도 닫는다. 주기적으로 조회할 때는 3~5초를 권한다.
- `queued → running → succeeded`이면 `outputs`를 순회한다. 원문은 `request.prompt`, 실제 적용 문장은 `applied_prompt`다. `model`에 모델과 추가 학습 파일 버전이, `metrics`에 계산 시간과 최대 MLX 메모리가 있다. `started` 등 시각은 유닉스 밀리초다.
- 취소는 `POST /jobs/{id}/cancel`이다. 실행 중에는 `cancelling`을 거쳐 프로세스 종료 후 `cancelled`가 된다. `failed`, `interrupted` 상태는 원인을 확인한다. 의도적으로 다시 실행할 때는 새 키를 쓴다. 이미 완료된 결과는 유지한다.
- 목록은 `GET /jobs?limit=50&offset=0`으로 받는다. 최대 100개씩이다. 동시에 실행되는 작업은 1개, 실행·대기 합산 한도는 32개다.

## 오류 대응

| HTTP | 확인할 것 |
|---|---|
| 400 · 409 | 문장, 크기, 강도, 참조·마스크 ID 또는 중복 키의 요청 내용이 맞는지 확인한다. |
| 401 · 403 | 토큰, 정확한 호스트, 같은 출처인지 확인한다. |
| 413 · 415 · 422 | PNG·JPEG·WebP 정지 이미지만 가능하다. 파일당 24MiB, 16,777,216화소, 한 변 16~8192, 긴 변은 짧은 변의 8배 이하다. |
| 429 | 진행 중 업로드 또는 대기열이 많다. 잠시 기다린 후 같은 키로 재시도한다. |
| 503 · 507 | 모델 사용 불가 또는 저장 공간 부족이다. `reason`과 복구 안내를 확인한다. |
