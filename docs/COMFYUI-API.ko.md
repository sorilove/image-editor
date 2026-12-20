# 포즈 갤러리에서 Atelier 사용하기

이 PC에서 실행한 `ai-pose-gallery-kr`의 기본 워크플로 4종을 편집기에 연결합니다. 호환 API는 별도 포트에서 요청을 받아 기존 편집기 대기열에 넣습니다. 편집기의 작업 기록에서 결과와 저장 위치를 확인할 수 있습니다.

## 처음 연결할 때

1. 편집기를 먼저 켜고 [Windows-ComfyUI.cmd](../Windows-ComfyUI.cmd)를 실행하세요. 터미널에서는 프로젝트 폴더에서 `npm run comfy`를 실행합니다. 편집기를 종료하면 호환 API도 종료됩니다. 편집기를 다시 켰을 때는 호환 API도 다시 실행하세요.
2. [편집기](http://127.0.0.1:3738)의 **API 연결**에서 이름을 지정하고 **토큰 발급 → 토큰 복사**를 누르세요. 갤러리 전용으로 하나 발급해 두면 나중에 따로 폐기할 수 있습니다.
3. [갤러리 설정](http://127.0.0.1:5173/settings)의 **로컬 ComfyUI**에서 **ComfyUI 주소**를 `/comfy`로 두고 **데스크톱 8000**을 누르세요. **API 키**에는 복사한 토큰만 입력하세요. 로컬 연결 시 생략할 수 있다고 표시돼도 이 연결에는 토큰이 필요합니다. **설정 저장 → 연결 확인**을 누르세요. **HTTP 연결 가능**과 **Atelier**가 표시되면 [스튜디오](http://127.0.0.1:5173/studio)에서 인물과 포즈를 넣고 시작하세요. 3장 프리셋은 의상도 필요합니다.

| 연결 확인 결과 | 확인할 설정 |
| --- | --- |
| HTTP 404 | `3738`은 편집기 화면과 기존 API의 포트입니다. 갤러리 포트를 `8000`으로 바꾸고 Enter를 누르세요. |
| HTTP 401 | 토큰이 비어 있거나 유효하지 않습니다. 편집기의 **토큰 복사**를 사용하고 `Bearer`는 붙이지 마세요. |
| HTTP 502 또는 연결 거부 | 편집기를 켠 후 호환 API가 실행 중인지 확인하세요. 기본 포트를 바꿨다면 갤러리에도 같은 포트를 입력하세요. |

기본 주소는 `http://127.0.0.1:8000`입니다. 갤러리 개발 서버가 `/comfy` 요청을 이 주소로 전달합니다. 직접 연결할 때는 기본 주소를 그대로 입력합니다. 기존 ComfyUI가 8000번을 사용 중이라면 다른 포트를 선택하세요. 예를 들어 PowerShell에서 다음과 같이 실행하고 갤러리 주소에 `http://127.0.0.1:8189`를 입력합니다.

```powershell
$env:ATELIER_COMFY_PORT = '8189'
npm.cmd run comfy
```

- 기존 토큰은 편집기에서 이미지 조회와 삭제, 학습 관리까지 가능합니다. 신뢰하는 로컬 갤러리에서만 사용하세요. 공유용 워크플로 JSON이나 URL에 토큰을 넣지 마세요.
- 대기열이 길거나 고해상도 편집에 시간이 걸리면 스튜디오의 **최대 대기 시간(초)**을 1,200초 이상으로 늘려 보세요. 갤러리의 대기 시간이 지나도 편집기 작업은 계속됩니다. 중복 제출 전에 작업 기록을 확인하세요.
- 모형 이미지로 시험하려면 `npm run dev`로 편집기를 시작하고 다른 창에서 `npm run comfy -- --dev`를 실행하세요. 개발 모드에서 발급한 토큰을 사용합니다.

## 실제로 적용되는 설정

갤러리 요청은 엔진을 자동으로 선택합니다. 편집기 화면에서 고른 엔진은 해당 브라우저에서 직접 요청한 작업에 적용됩니다. `POST /prompt` 응답의 `atelier.engine_id`로 접수 시 선택된 엔진을, 편집기 작업 기록에서 실제 결과를 만든 엔진을 확인하세요.

| 갤러리 프리셋 | 참조 순서 | 편집기에서 사용되는 모델 |
| --- | --- | --- |
| Qwen Image Edit 2509 · 2장 | 인물, 포즈 | Qwen Image 2.1 Turbo · 8단계 |
| Qwen Image Edit 2509 · 3장 | 인물, 의상, 포즈 | Qwen Image 2.1 Turbo · 8단계 |
| Qwen Image 2.1 · 2장 | 포즈, 인물 | Qwen Image 2.1 일반판 · 35단계 |
| Qwen Image 2.1 · 3장 | 인물, 의상, 포즈 | Qwen Image 2.1 일반판 · 35단계 |

프리셋의 모델 파일명은 편집기 설정을 선택하는 데 사용합니다. 2509 체크포인트, Lightning, PoseStudio 파일은 로드하지 않습니다. 프롬프트와 참조 순서, 변경 강도(`denoise`), 시드를 전달합니다. 큰 시드는 편집기가 지원하는 정수 범위로 줄입니다. 출력 크기는 포즈 비율과 요청 해상도를 기준으로 32픽셀 단위로 맞춥니다.

편집기에서 모델별로 정해진 계산 단계 수, 프롬프트 반영 강도(CFG), 샘플러, 부정 프롬프트를 사용합니다. 워크플로의 캐시, 샘플링 보정과 참조 잠재값 계산을 그대로 재현하지는 않습니다. 원래 ComfyUI와 결과가 달라질 수 있습니다. 임의의 사용자 정의 노드나 여러 출력 노드는 지원하지 않습니다.

직접 요청할 때는 `CheckpointLoaderSimple`의 `ckpt_name` 또는 `UNETLoader`의 `unet_name`에 `atelier/omni-turbo-8`, `atelier/omni-turbo-4`, `atelier/omni`, `atelier/turbo`, `atelier/base`를 지정할 수 있습니다. 기본 생성에는 `CLIPTextEncode`와 `EmptyLatentImage`를 사용합니다.

Omni Turbo에는 전용 가속 파일이 자동으로 적용됩니다. `LoraLoaderModelOnly`에 학습했거나 외부에서 등록한 LoRA의 ID를 연결하면 함께 사용할 수 있습니다. `atelier/omni`를 추가로 연결하면 선택한 단계 수를 유지하면서 Omni 강도도 조절합니다. 각 `strength_model`의 범위는 0~1입니다. 개인 LoRA를 0으로 설정하면 해당 파일만 해제됩니다. Omni를 0으로 설정하면 일반판 35단계로 전환됩니다.

## 선택 사항인 참조 합성

기존 요청은 사진 순서와 출력 크기 계산을 그대로 유지한다. 갤러리의 2장 또는 3장 프리셋에서만 양수 조건을 만드는 `TextEncodeQwenImage21` 또는 `TextEncodeQwenImageEditPlus`의 입력에 `atelier_composition`을 추가할 수 있다. `off`는 기존 동작이고 `staged`는 단계별 적용, `together`는 동시 적용이다.

| 입력 순서 | 편집 대상 | 적용 요소 |
|---|---|---|
| 2.1 두 장 · 포즈, 인물 | 두 번째 | 첫 번째 사진의 자세 |
| 2509 두 장 · 인물, 포즈 | 첫 번째 | 두 번째 사진의 자세 |
| 세 장 · 인물, 의상, 포즈 | 첫 번째 | 세 번째 사진의 자세와 두 번째 사진의 의상 |

단계별로 대상이 항상 첫 사진이 되므로 지시문에 사진 번호를 넣지 않는다. 사진 번호가 있는 문장은 번호를 빼고 다시 보내야 한다. 포즈는 사진으로 전달한다. 관절을 추출하거나 직접 영역을 지정할 때는 [편집기 API](IMAGE-API-AGENT.ko.md#참조-합성)를 사용한다.

## 프로그램에서 호출하기

HTTP 요청에는 `Authorization: Bearer <편집기 토큰>`을 보냅니다. 모든 경로는 `/api`를 앞에 붙여도 됩니다. [ComfyUI 서버의 요청 경로](https://docs.comfy.org/development/comfyui-server/comms_routes)와 [공식 WebSocket 예제](https://github.com/Comfy-Org/ComfyUI/blob/master/script_examples/websockets_api_example.py)에 맞춰 다음 기능을 제공합니다.

| 요청 | 용도 |
| --- | --- |
| `GET /system_stats` | 연결 확인. `atelier.simulated`가 참이면 개발 모드입니다. |
| `GET /object_info`, `GET /object_info/{class_type}` | 지원하는 노드와 입력 형식 조회 |
| `POST /upload/image` | 폼의 `image`에 PNG, JPEG 또는 WebP 한 장을 첨부합니다. 응답의 `name`을 `LoadImage.inputs.image`에 넣습니다. |
| `POST /prompt` | JSON으로 `client_id`와 API 형식의 노드 맵 `prompt`를 제출합니다. 응답의 `prompt_id`를 보관하세요. `atelier`에 실제 프로필, 시드, 단계 수, CFG가 포함됩니다. |
| `GET /prompt`, `GET /queue` | 이 토큰으로 제출한 작업의 남은 수와 실행·대기 목록 |
| `GET /history/{prompt_id}`, `GET /history` | 완료·오류 확인. 아직 진행 중이면 개별 조회는 `{}`입니다. |
| `GET /view` | `outputs[노드ID].images[]`의 `filename`, `type`, `subfolder`를 쿼리로 전달해 PNG를 받습니다. |
| `POST /queue`, `POST /interrupt` | 대기 취소는 `{"delete":["작업ID"]}`, 실행 취소는 `{"prompt_id":"작업ID"}`를 보냅니다. 다른 토큰이나 편집기에서 시작한 작업에는 적용되지 않습니다. |

## 작업용 WebSocket

갤러리는 `/comfy/ws` 또는 포트가 명시된 `/comfy/port/8000/ws`를 통해 작업 알림을 자동으로 받습니다. 직접 연결하려면 `ws://127.0.0.1:8000/ws?clientId=클라이언트ID`를 사용합니다. 먼저 연결한 뒤 같은 ID를 `POST /prompt`의 `client_id`에 넣으세요. 서버 프로그램은 연결 요청 헤더에 `Authorization: Bearer <편집기 토큰>`을 지정해도 됩니다.

아래는 갤러리와 같은 주소에서 호출하는 브라우저 예제입니다. `token`은 편집기 토큰, `workflow`는 이미지 이름을 이미 채운 워크플로 객체입니다.

```js
const client_id = crypto.randomUUID()
const url = new URL('/comfy/ws', location.href)
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
url.searchParams.set('clientId', client_id)
const socket = new WebSocket(url, ['comfyui', 'comfyui-auth.' + token])
socket.onmessage = ({ data }) => {
  const event = JSON.parse(data)
  console.log(event.type, event.data.prompt_id, event.data.node, event.data.value, event.data.max)
}
socket.onopen = async () => {
  const response = await fetch('/comfy/prompt', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id, prompt: workflow }),
  })
  const result = await response.json()
  if (!response.ok) {
    socket.close()
    throw Error(result.error.message)
  }
  console.log(result.prompt_id)
}
```

| 알림 | 의미 |
| --- | --- |
| `status` | 연결한 클라이언트 ID와 이 토큰의 남은 작업 수 |
| `execution_start`, `executing` | 작업 시작, 현재 처리 중인 노드 |
| `progress` | 노드별 완료 수 `value`와 단계 수 `max`. 변환 구간은 `stage`가 `base` 또는 `detail`입니다. |
| `executed`, `execution_success` | 출력 이미지 정보, 작업 성공 |
| `execution_interrupted`, `execution_error` | 취소 또는 오류. `exception_message`에 원인이 있습니다. |

알림의 `data.prompt_id`로 작업을 구분하세요. 마지막에는 `executing`의 `node`가 `null`입니다. 성공 여부는 종료 알림이나 `GET /history/{prompt_id}`로 확인하세요. 연결이 끊기면 **같은 토큰과 clientId로 재연결**하고 기록을 조회하면 됩니다. 다시 제출할 필요가 없습니다. 편집기 기록에서 지운 결과는 호환 API의 기록에서도 빠집니다.
