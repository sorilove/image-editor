# Omni 문장 보완 구현 계획

2026년 12월 19일 · [Atelier B안](../설치계획.md) 후속 작업 · **권장안 설치·구현 완료**

**현재 상태**　Omni의 문장 보완 기본값을 Heretic으로 설정했다. 아래에는 선택 당시의 조사와 설계를 남겼다. 실제 동작과 측정 범위는 [실측 보고서](Omni_문장보완_검증.md)와 [API 사용법](IMAGE-API-AGENT.ko.md)을 기준으로 한다.

**Omni에서 문장 보완을 요청하면 기존 문장 모델에 Heretic 보정 파일을 붙이는 방식을 권장한다.** 추가 파일은 약 2.93MB다. 문장 보완이 끝나면 보정을 해제하고 지금과 같은 Omni로 이미지를 만든다. 여기서 ‘무검열’은 요청을 거절하는 경향을 줄이도록 조정했다는 뜻이다. 모든 요청의 수용이나 원문 보존을 보장할 수는 없다.

## 1. 사용자에게 달라지는 점

| 선택한 모델 | 문장 보완을 요청하면 | 원문으로 생성·편집하면 |
|---|---|---|
| Omni 무검열 | **Qwen3-VL-8B + Heretic**으로 보완한다. 비교할 때는 ‘기본 보완’을 선택할 수 있다. | 보완 모델을 호출하지 않는다. 기존 Omni를 쓴다. |
| Turbo · 일반판 | 기존 Qwen3-VL-8B로 보완한다. | 지금과 같다. |

- **대시보드**에서 Omni를 고르면 버튼에 ‘문장 보완 · Heretic’을 표시한다. 원문과 보완문을 나란히 확인하고 수정·적용하거나 원문을 유지할 수 있다. 모델 선택만으로 문장을 바꾸지는 않는다.
- **참조 사진이 있으면** 첫 장을 편집 대상으로 두고 뒤의 사진을 순서대로 참고한다. 현재 지원하는 1~10장을 유지한다. 마스크는 실제 편집 단계에만 전달한다.
- **에이전트**도 같은 규칙을 쓴다. 보완문만 받거나, 한 번 보완한 문장으로 바로 생성·편집할 수 있다. 원문 사용이 기본이다.

## 2. 조사 결과와 선택 근거

지금은 [Omni](https://huggingface.co/chatrlabs/Qwen-Image-2.1-Uncensored-Omni-LoRA-v0.1)가 그림을 만드는 부분에만 적용된다. [현재 Python 작업 코드](../worker/engine.py#L101-L206)는 Omni의 적용 지점 224곳을 확인하고, 문장 보완에는 모든 모델에서 같은 [MFLUX 보완 함수](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/variants/edit/qwen_image_21_edit.py)를 호출한다. 문장을 작성할 때와 완성된 문장을 이미지 모델에 전달할 때 같은 언어 모델을 쓰므로 두 단계를 분리해야 한다.

| 후보 | 추가 가중치 용량 | 판단 |
|---|---:|---|
| **[nynxz의 Qwen3-VL-8B Heretic LoRA](https://huggingface.co/nynxz/Qwen3-VL-8B)** | **2.93MB** | 1순위. LoRA는 기존 모델 일부의 계산을 바꾸는 작은 보정 파일이다. 설치한 Q8 모델과 사진 처리 기능을 재사용한다. ComfyUI나 새 실행 프로그램 없이 적용하는 것을 목표로 한다. |
| [hletrd MLX 8비트](https://huggingface.co/hletrd/Qwen-Image-2.1-Uncensored-MLX-8bit) 중 [문장 모델만 별도 사용](https://huggingface.co/hletrd/Qwen-Image-2.1-Uncensored-MLX-8bit/tree/83ef0869fc038c7a85bfe679dbfc26697145a51a/text_encoder) | 9.44GB | 작은 파일을 현재 엔진에 정확히 적용하기 어려울 때의 대안이다. 문장 모델의 설정과 가중치 색인은 로컬과 동일하지만 가중치 5개 모두 파일 지문이 다르다. 별도 로딩 시간과 메모리를 측정해야 한다. |
| Qwen Image 2.1 문장 보완 전용 Heretic [생성용](https://huggingface.co/darrellbest/Qwen-Image-2.1-PE-T2I-Heretic-GGUF)과 [편집용](https://huggingface.co/darrellbest/Qwen-Image-2.1-PE-I2I-Heretic-GGUF) | 합계 12.18GB | 보완 품질이 부족할 때 비교한다. 두 Q4_K_M 파일과 사진 해석용 mmproj 파일이 필요하다. llama.cpp 등 별도 실행 환경과 두 가지 지시문을 관리해야 한다. |

용량은 공개 파일 목록의 바이트 수를 10진 단위로 환산했다. 대안은 함께 설치하지 않는다. [공식 생성용](https://huggingface.co/Qwen/Qwen-Image-2.1-PE-T2I)과 [공식 편집용](https://huggingface.co/Qwen/Qwen-Image-2.1-PE-I2I) 전용 모델은 Qwen3.5-VL 9B 계열이다. 현재 내장 모델과 구조가 달라 별도 실행 경로가 필요하다.

[Heretic 원본](https://huggingface.co/heretic-org/Qwen-3-VL-8B-Instruct-heretic)과 보정 파일의 공개 평가는 주로 대화 응답을 다룬다. [편집 전용 모델 제작자의 비교](https://huggingface.co/darrellbest/Qwen-Image-2.1-PE-I2I-Heretic)에서도 원본이 이미 수용하던 편집 요청이 있었다. 이 프로젝트에서는 실제 한국어 보완문에서 거절과 내용 누락을 따로 측정한다.

### 설치 전에 확인한 호환성

[공개 보정 파일](https://huggingface.co/nynxz/Qwen3-VL-8B/blob/5bc78c6484b3a2be79c794501d879bceb9005ac7/loras/qwen3vl-8b-heretic_lora_rank1_fp32.safetensors)의 앞부분 16,840바이트에서 구조 정보만 읽었다. [설치된 일반판 Q8](../models.lock.json)의 문장 모델 5개 파일과 대조했다. Q8은 한 값에 8비트를 쓰는 저장 형식이다. 압축된 입력 차원을 환산하고 이름 앞부분을 변환하면 118개 배열이 **59쌍 모두 일치**한다.

| 대상 | 모델 내부 번호 | 개수 | 입력 → 출력 크기 |
|---|---|---:|---:|
| `mlp.down_proj` | 6~35 | 30 | 12,288 → 4,096 |
| `self_attn.o_proj` | 7~35 | 29 | 4,096 → 4,096 |

설치 전에는 파일 구조와 코드 경로까지 확인했고 [원본 인코더 비교 자료](https://huggingface.co/darrellbest/Qwen-Image-2.1-Text-Encoder-GGUF)도 참고했다. 이후 이 Mac의 실제 계산에서 59곳이 모두 호출됨을 확인했다.

## 3. 구현 순서

### ① 프로젝트에 보정 파일 한 개만 추가

- `rewriters.lock.json`에 아래 버전과 배포처가 공개한 SHA-256 파일 지문을 고정한다. 설치 시 실제 지문을 다시 계산하고 일치할 때만 `models/rewriters/qwen3vl-heretic/`에 두고 사용한다. 배포 설명과 라이선스도 보관한다.
- [기존 설치 스크립트](../scripts/models.py)의 다운로드·재개·검증 방식을 재사용한다. 문장 보완용 설치와 검증 명령을 따로 둔다. [현재 서버](../server/policy.ts#L64-L82)는 전체 `models.lock.json`의 지문으로 설치 여부를 확인하므로 기존 목록과 증명 파일은 유지한다.
- Python과 MLX, MFLUX의 현재 버전을 유지한다. 별도 서버나 외부 API를 추가하지 않는다. 실행 중에는 모델을 다운로드하지 않는다.

| 항목 | 고정값 |
|---|---|
| 저장소 | `nynxz/Qwen3-VL-8B` |
| 버전 | `5bc78c6484b3a2be79c794501d879bceb9005ac7` |
| 파일 | `loras/qwen3vl-8b-heretic_lora_rank1_fp32.safetensors` |
| 크기 | 2,933,192바이트 |
| SHA-256 | `f050db7b31e8dd96cb5c26621d85a98a92916f3f37a5d8c5435bbc8662dc03a0` |

### ② Python에서 문장 보완에만 적용

1. `worker/rewriter.py`에 보완 처리를 모은다. [작업 실행부](../worker/engine.py#L148-L207)에서 보완만 요청하거나 생성·편집 전에 보완을 요청한 경우에만 한 번 호출한다. 같은 요청에서 여러 장을 만들 때도 보완은 한 번이다.
2. 파일의 `text_encoders.transformer.model.layers`를 `model.text_encoder.language_model.layers`에 대응시킨다. 59쌍의 이름·형식·크기를 모두 확인한 뒤 [MFLUX의 Q8 지원 LoRALinear](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/lora/layer/linear_lora_layer.py)를 사용한다. 초기값은 rank 1, 강도 1.0으로 두고 down·up 배열의 행과 열을 각각 바꿔 A·B에 넣는다. 원본 Q8 파일에 합치거나 저장하지 않는다.
3. 한 번에 한 작업을 실행하는 현재 구조에서 보완 함수 호출 중에만 해당 59곳을 교체한다. 기본 보완과 Heretic의 응답 캐시를 분리한다. 현재 `_vision_cache`의 키에 보정 파일 정보가 없어 분리하지 않으면 이전 문장이 재사용될 수 있다.
4. 사진이 없으면 `rewrite_text_prompt`, 있으면 `rewrite_prompt`를 호출한다. 첫 비교에서는 기존 지시문을 유지한다. 생성 설명은 영어로, 편집 설명은 입력 언어로 작성하며 그림 속 인용 문구는 원문 그대로 유지하는 것이 목표다. 사용자가 정한 화면 크기를 우선한다.
5. 성공·실패 시 모두 `finally`에서 기존 모듈과 캐시를 복구한다. 복구를 확인한 뒤에만 이미지 생성을 시작한다. 강제 취소나 복구 실패 시 해당 Python 프로세스를 폐기하고 다음 요청에서 다시 읽는다. 보완문만 요청하면 이미지 생성 없이 반환한다.

### ③ 대시보드와 에이전트 API에 같은 선택 규칙 적용

[서버 정책](../server/policy.ts), [작업 등록](../server/http.ts), [대기열](../server/queue.ts), [저장 형식](../server/store.ts), [대시보드](../dashboard/app.ts)에 다음 규격을 적용했다.

| 요청 | 처리 |
|---|---|
| `mode: "enhance"` | 보완문만 `applied_prompt`에 반환한다. 출력 이미지는 없다. |
| `mode: "generate"` 또는 `"edit"` + `prompt_mode: "enhance"` | 한 번 보완한 뒤 그 문장으로 실행한다. |
| 생성·편집 + `prompt_mode: "direct"` 또는 생략 | 보완 단계를 건너뛴다. 기존 투명 배경 옵션은 그대로 적용한다. |

- **선택**　보완 요청에만 선택 항목 `enhancer`를 추가한다. 자동 연결을 켠 뒤에는 `auto` 또는 생략 시 Omni는 `heretic`, 나머지는 `builtin`을 쓴다. 자동 연결 전에는 기존 기본값을 유지한다. `builtin`은 기존 방식으로 비교할 때 쓴다. `heretic`을 명시하면 Omni에서만 허용한다. 작업 접수 시 실제 사용할 모델과 버전을 고정한다.
- **기록**　`GET /v1/capabilities`에는 보완 방식별 설치 여부와 검증 결과를 구분해 표시한다. 작업 결과에는 실제 보완 모델·버전·파일 지문·소요 시간과 보완문을 남긴다. `request.prompt`와 `applied_prompt`의 의미는 유지한다. 투명 배경 지시가 붙은 최종 문장과 보완문도 구분한다.
- **화면**　보완문을 편집기에 적용한 뒤에는 `direct`로 전송해 다시 보완하지 않는다. 적용한 보완 작업 번호를 기록한다. 검토 중 모델·원문·참조 순서가 달라지면 이전 결과임을 표시하고 현재 입력을 자동으로 덮어쓰지 않는다.
- **오류**　설치 누락·손상 시 Heretic 보완만 비활성화하고 기본 보완과 원문 실행은 유지한다. 대기열에 넣기 전에 확인되면 HTTP 503 `enhancer_unavailable`을 반환한다. 실행 중 보완에 실패하면 그 작업에만 오류를 기록한다. 응답이 비었거나 해석할 수 없으면 이미지 생성을 멈춘다. 다른 보완 모델로 자동 전환하지 않는다.

에이전트가 Heretic을 명시해 문장만 보완하려면 기존 `POST /v1/jobs` 주소에 다음처럼 요청한다. 자동 연결 후에는 `enhancer`를 생략해도 된다.

```json
{
  "profile": "omni",
  "mode": "enhance",
  "enhancer": "heretic",
  "prompt": "비 오는 밤의 서점. 간판에는 정확히 \"봄날\"이라고 써 줘."
}
```

## 4. 검증과 적용 기준

먼저 별도의 시험 기록 폴더에서 문장만 비교한다. 기존 [실측 보고서](검증.md)의 생성용 보완 9.9초, 참조 사진을 쓴 보완 4.6초는 과거 단일 사례다. 새 모델의 성능 판단에는 같은 Mac에서 다시 잰 값을 쓴다.

| 검증 | 방법과 판단 기준 |
|---|---|
| 실제 적용 | 보정 강도 0과 1을 비교한다. 59곳이 모두 호출되고 강도 1에서 다음 단어의 예측값에 변화가 있어야 한다. 강도 0과 복구 후에는 기존 결과가 재현돼야 한다. |
| 한국어 보완 품질 | 같은 24건을 기본·Heretic으로 각각 실행한다. 생성 12건과 편집 12건을 사용하며 편집은 참조 1·2·4·10장으로 나눈다. 간판 ‘봄날’, 물체 수와 위치, 공포 영화 포스터, 무대 분장, 두 번째 사진의 소재만 옮기기 등을 포함한다. 거절·핵심 내용 누락·문구 변경·형식 오류를 별도로 세고 두 문장을 직접 비교한다. |
| 효과 판단 | 기본 방식이 거절하거나 임의로 순화한 사례가 개선되는지 확인한다. 같은 시험에서 정상 요청의 문구·수량·편집 대상 보존이 나빠지면 기본 적용을 보류한다. 양쪽 모두 거절이 없으면 거절 감소 효과는 미확인으로 보고한다. |
| 생성·편집 분리 | 512×512, 같은 시드에서 자동 보완 실행과 동일한 보완문을 직접 넣은 결과의 픽셀을 비교한다. 보완 전후·취소 후 원문 실행, Turbo·일반판 전환, 마스크·투명 배경, 같은 입력을 번갈아 보완할 때의 캐시 분리도 확인한다. |
| 속도·메모리 | 첫 실행과 모델 유지 상태를 구분한다. 서로 다른 입력으로 각 방식 5회 이상 측정해 보완 시간 중앙값, 최대 메모리, 디스크로 밀려난 메모리 양을 비교한다. 캐시 재사용 시간은 분리한다. |
| 대시보드·API | 인터넷을 끊고 미리보기·적용·취소·기록 복원·잘못된 파일·중복 요청을 검사한다. [API 명세 생성 코드](../scripts/spec.ts)와 [에이전트 안내](IMAGE-API-AGENT.ko.md)를 갱신하고 `npm test`, `npm run spec`, API 명세 검사와 브라우저 검증을 수행한다. |

**적용과 복구**　구조·실행·분리 시험을 통과했다. 후속 요청에 맞춰 Omni에서 Heretic을 자동 선택하고 기존 보완도 비교용으로 제공한다. 거절 감소 여부는 별도로 판단한다. 기본값을 되돌릴 때는 서버를 끄고 `ATELIER_OMNI_ENHANCER=builtin ./macOS-시작.command`로 실행한다. 이미지 모델과 작업 기록은 유지된다.

**이용 범위**　보정 파일을 추가해도 [Qwen Image 2.1](https://huggingface.co/Qwen/Qwen-Image-2.1/blob/main/LICENSE)과 [Omni](https://huggingface.co/chatrlabs/Qwen-Image-2.1-Uncensored-Omni-LoRA-v0.1/blob/main/LICENSE)의 비상업적 연구·평가 조건은 유지된다.
