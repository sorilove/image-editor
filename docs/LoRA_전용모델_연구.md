# Atelier에서 내 그림을 익힌 전용 모델 쓰기

2026년 12월 19일 · Apple M1 Max 64GB · Qwen Image 2.1 · MFLUX [6fd387f](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/README.md#training)

**처음에는 일반판에 한 가지 화풍만 가르치고, 결과가 좋으면 같은 파일을 Turbo에서도 비교하는 방법을 권한다.** LoRA는 원본 모델을 그대로 두고 새로 배운 특징만 작은 파일에 저장하는 방식이다. 전용 모델 한 개는 **기본 모델 + LoRA 파일 + 적용 강도**의 조합이다. 원본 전체를 주제마다 복사할 필요가 없다.

> **이 Mac의 검증 결과**　예시 한 장으로 학습을 한 번 진행해 약 218MB의 파일을 만들었다. 일반판과 Turbo에서 각각 224개 층에 모두 연결됐다. 메모리 경고가 있어 임시로 CPU 계산 방식을 바꿔 시험했다. 기본 GPU 학습과 실제 그림 품질은 확인하지 않았다. [시험 범위와 한계](#시험-범위와-한계)

- **후속 구현**　이 문서는 Mac에서 수행한 초기 조사다. 이제 장비 검사를 통과하면 [대시보드](../README.md#내-그림으로-lora-학습하기)와 [API](IMAGE-API-AGENT.ko.md#6-lora-학습과-적용)에서 일반판 Q8(8비트로 줄인 모델)용 LoRA를 학습하고 선택할 수 있다. [Windows 실측](LoRA_학습_검증.md)을 참고한다.
- **첫 실험**　직접 그린 원본 중 학습 12장과 평가 3장을 분리한다. [예시 설정](lora-qwen21.json)으로 학습 100회, 200회, 300회 결과를 같은 문장으로 비교한다. 그림 속 대상이 바뀌어도 원하는 선과 색이 남는지 본다.
- **이용 범위**　[일반판](https://huggingface.co/Qwen/Qwen-Image-2.1/blob/main/LICENSE)과 [Turbo](https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/main/LICENSE) 약관 1(i)·2조는 모델 사용과 변경을 비상업적 연구·평가로 한정한다. 상업적 목적으로 모델을 쓰려면 [별도 허가](mailto:model-business@notice.qwencloud.com)가 필요하다. 직접 만든 LoRA를 붙여도 이 조건은 유지된다.

## 1. 무엇을 익히게 할까

| 원하는 결과 | 준비할 자료 | 권하는 방법 |
|---|---|---|
| 늘 같은 화풍으로 다른 소재 그리기 | 선·색·질감은 일관되고 대상과 구도가 다른 그림 | 일반판으로 화풍 하나부터 학습한다. 모두 같은 인물이면 화풍과 인물을 함께 외우기 쉽다. |
| 같은 캐릭터나 제품을 다른 장면에 넣기 | 동일한 대상의 정면·측면·전신·근접 모습. 배경과 조명도 바꾼다. | 대상별 파일을 구분한다. 고유 특징을 정하고, 바꾸고 싶은 의상·표정·각도는 설명에 쓴다. 처음부터 화풍까지 함께 학습하면 원인 구분이 어렵다. |
| 원본 한 장의 표정이나 배경만 바꾸기 | 원본과 수정할 부분 | 먼저 기존 **편집**과 **영역 표시**로 시험한다. 한 번만 쓸 장면이라면 학습을 생략할 수 있다. |
| 선화를 완성 그림으로 바꾸는 작업을 반복하기 | 서로 맞는 원본·완성본·변경 지시의 묶음 | 편집 규칙을 가르치는 별도 학습이 필요하다. 아래의 편집 학습 경로를 사용한다. |

**생성용 LoRA를 편집할 때 불러오는 것**과 **편집 전후의 규칙을 학습하는 것**은 다르다. 이 프로젝트에 설치된 [MFLUX의 Qwen 2.1 학습기](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/training_adapter/qwen21_training_adapter.py)는 일반판에서 그림과 설명을 짝지어 학습한다. Turbo로 직접 학습하거나 편집 전후를 쌍으로 가르치는 기능은 없다. 학습 입력을 RGB로 읽으므로 투명 PNG의 투명도 자체를 배우지도 않는다.

- **Qwen에서 편집 규칙이 필요할 때**　별도 환경에서 [Diffusers의 Qwen 2.1 편집 학습 예제](https://github.com/huggingface/diffusers/blob/main/examples/dreambooth/README_qwenimage21.md#image-to-image-editing)를 검토한다. `cond_image`에 원본, `image`에 완성본, `caption`에 변경 지시를 넣는다. 원본 Qwen 가중치를 쓰는 경로다. 이 Mac의 Q8 파일을 그대로 넣는 설정은 아니다. 결과 파일은 Atelier에서 불러오기 전에 형식과 효과를 별도로 확인한다.
- **상업적 사용을 우선할 때**　[FLUX.2 klein Base 4B](https://huggingface.co/black-forest-labs/FLUX.2-klein-base-4B)는 Apache 2.0 모델이며, 설치된 [MFLUX가 편집 쌍 학습도 지원한다](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/README.md#training-lora). 다른 계열이므로 모델 설치, 학습, 실행 연결이 따로 필요하다. Qwen용 LoRA를 옮겨 쓸 수 없다.

## 2. 한 가지 화풍으로 시험하는 순서

### 그림과 설명 준비

학습·이용 권한을 확보한 원본을 쓴다. 비슷한 연속 사진과 크기만 다른 복사본은 뺀다. 예시는 512×512 정사각형으로 시작한다. 투명 배경 그림은 의도한 바탕색과 합친 사본을 쓴다. 아래 경로는 프로젝트 폴더 기준이다.

```text
data/lora/pilot-v1/
  images/
    01.png
    01.txt
    02.png
    02.txt
    …
    12.png
    12.txt
  holdout/          학습에서 빼 둔 그림 3장
```

이미지마다 같은 이름으로 짧은 UTF-8 설명 파일을 둔다. `mrnleaf`는 이 화풍을 부르는 예시 단어다. 모든 학습 문장과 시험 문장에 같은 표기로 넣는다. 이 단어만 입력하면 모델이 바뀌는 기능은 없으므로 생성할 때 LoRA 파일도 함께 지정한다.

| 파일 | 문장 예시 |
|---|---|
| `01.txt` | `mrnleaf, a red tram crossing a bridge in the rain, side view` |
| `02.txt` | `mrnleaf, two pears on a blue plate, top view` |
| 새로운 장면의 시험 문장 | `mrnleaf, a lighthouse on a snowy island` |

### 설정 검사와 학습

[학습 설정 파일](lora-qwen21.json)은 [MFLUX의 예제](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/_example/train_qwen_image_21.json)에 로컬 모델과 데이터·결과 경로를 지정하고 자동 미리보기를 껐다. 설치한 Q8을 다시 변환하지 않도록 `quantize`는 `null`이다. 학습 도중 그리는 미리보기와 손실 그래프 대신 저장본을 꺼내 같은 조건에서 비교한다.

| 설정 | 첫 시험값과 의미 |
|---|---|
| 학습량 | 한 번에 1장씩 12장을 25번 반복하면 총 300회다. 반복 횟수는 `training_loop.num_epochs`로 정한다. `steps`는 미리보기 등에 쓰는 생성 단계 수다. |
| 학습 용량·속도 | 특징을 담을 크기인 `rank`와 배율 기준인 `alpha`를 모두 16으로 맞췄다. 학습률은 0.0001이다. |
| 메모리·저장 | 512×512에 해당하는 화소 수를 기준으로 한다. 중간 계산을 다시 해 메모리를 아끼는 옵션을 켰다. 100회마다, 그리고 끝날 때 ZIP을 저장한다. |

[MFLUX 개발자의 실험](https://github.com/mflux-community/mflux/pull/973)에서는 화풍에 12장·300회, 캐릭터에 40장·320회를 썼다. 후자는 이 설정에서 40장·8회 반복으로 맞출 수 있다. 두 수치는 출발점이다. 개발자가 512px에서 보고한 1회 1.9~2.6초와 최대 21.2~21.4GB는 **M5 Max**에서 나온 값이다. 이 Mac의 소요 시간은 512px로 1회전만 먼저 돌린 뒤, 시작과 저장을 제외한 평균 학습 시간에 총 횟수를 곱해 추정한다.

프로젝트 루트에서 실행한다. `data`는 설정 파일이 있는 폴더 기준이고, `model_path`와 저장 위치는 실행한 폴더 기준이다. 먼저 다음 명령으로 파일 짝과 설정을 검사한다. `--dry-run`은 학습을 시작하지 않는다.

```sh
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
.venv/bin/mflux-train --config docs/lora-qwen21.json --dry-run
```

따로 실행한 학습 명령은 Atelier의 작업 대기열을 거치지 않는다. 진행 중인 작업이 끝난 뒤 서버를 종료하고, 같은 터미널에서 학습한다. 짧게 시험하려면 `docs/` 안에 설정 사본을 만들어 `num_epochs`를 1로, `checkpoint.output_path`를 `./output/lora/test-v1`로 바꾼다. 아래 명령의 `--config` 뒤에 사본 경로를 넣는다. 아래 예시를 그대로 실행하면 25번 반복한다.

```sh
.venv/bin/mflux-train --config docs/lora-qwen21.json
```

첫 실행 기준으로 `output/lora/pilot-v1/checkpoints/`에 저장된다. 같은 이름의 결과 폴더가 이미 있으면 새 폴더에 날짜·시간이 붙으므로 다음 예시에서 실제 폴더를 지정한다. 중단한 학습은 원래 그림과 설명을 유지하고 `.venv/bin/mflux-train --resume output/lora/pilot-v1/checkpoints/0000100_checkpoint.zip`으로 잇는다. ZIP에는 학습 상태와 로컬 경로가 들어 있어 개인 보관용으로 둔다.

### 저장본 꺼내 쓰기

예를 들어 200회째 ZIP에서 끝이 `_adapter.safetensors`인 파일만 꺼낸다. `optimizer` 파일은 학습을 이어 갈 때 쓰인다. 아래 명령은 학습한 파일을 원본과 분리한 채 강도 0.8로 적용한다. [Atelier 일반판](../worker/engine.py)과 비교하려고 생성 35단계, 지시 강도 5, 부정 문구 공백 한 칸을 지정했다.

```sh
run=output/lora/pilot-v1
unzip -n "$run/checkpoints/0000200_checkpoint.zip" '0000200_adapter.safetensors' -d "$run"

.venv/bin/mflux-generate-qwen-2.1-edit \
  --model ./models/base-q8 --base-model qwen-image-2.1 \
  --compute-precision float16 \
  --lora "$run/0000200_adapter.safetensors" 0.8 --no-bake-lora \
  --prompt 'mrnleaf, a lighthouse on a snowy island' \
  --width 512 --height 512 --seed 42 \
  --steps 35 --guidance 5 --negative-prompt ' ' \
  --output "$run/lighthouse-200-08.png"
```

- **기준 그림**　`--lora`와 `--no-bake-lora`가 있는 줄을 통째로 빼고 출력 이름을 바꾼다. 문장 속 `mrnleaf`와 시드(그림을 그리기 시작할 때 쓰는 난수 번호)는 그대로 둔다.
- **편집**　같은 명령에 `--image-paths ./원본.png`를 추가하고 변경할 내용을 문장에 쓴다. 참조가 없으면 생성, 있으면 편집이다. 학습한 화풍이 원본까지 지나치게 바꾸는지 따로 본다.
- **Turbo**　모델 줄을 `--model ./models/turbo-q8 --base-model qwen-image-2.1-turbo`로, 단계 줄을 `--steps 8 --guidance 1`로 바꾼다. 부정 문구 옵션은 뺀다. [Turbo에 연결한 사례](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/README.md)도 있지만, 품질은 Turbo 단독 결과와 다시 비교한다.

## 3. 채택 여부와 Atelier 연결

**짧게 선별하고 낯선 장면에서 다시 확인한다.** 자동 문장 보완을 끄고 원문·시드·해상도를 맞춘다. 처음에는 새 문장 하나에 기본 모델·100회·200회·300회를 한 장씩 비교한다. 그중 나은 저장본으로 평가용 그림 세 장의 내용을 글로만 묘사해 시드 두 개씩 시험한다. 평가용 그림은 생성기에 넣지 않고 결과와 나란히 보며 판단한다. 기본 모델과 적용본을 짝지으면 여섯 쌍이다.

| 살펴볼 점 | 판단과 조치 |
|---|---|
| 배운 특징 | 새 장면에서도 원하는 선·색·질감이 보이는지 본다. 캐릭터라면 얼굴·머리·실루엣을 먼저 확인한다. 효과가 약하면 강도 0.8에서 1.0으로 한 가지만 바꾼다. |
| 지시 따르기 | 입력한 배경·각도·색이 바뀌는지 본다. 학습 그림의 배경이나 자세까지 반복하면 과하게 외운 신호다. 강도 0.6 또는 이전 저장본을 시험한다. |
| 실사용 | 원본보다 원하는 특징이 뚜렷하고 지시도 지킨 쌍이 6개 중 5개 이상이면 다음 시험 후보로 삼는다. 이는 제안한 기준이다. 실제 쓰려는 해상도와 편집에서도 확인한 뒤 채택한다. |

이 Mac의 [기존 생성 기록](검증.md)에서 512px 일반판 생성은 장당 약 213~249초였다. 새 LoRA의 속도는 따로 측정해야 한다.

### 대시보드에서 한 번에 선택하려면

현재 [서버](../server/policy.ts)와 [계산 프로그램](../worker/engine.py)은 `turbo`, `base`, `omni`만 받는다. 이미지 LoRA는 Omni로 고정돼 있다. Heretic은 문장 보완용이다. 따라서 폴더에 새 파일을 복사해도 선택지에 나타나지 않는다.

1. 검증한 파일을 `models/loras/pilot-v1/`처럼 별도 위치에 두고, 이름·기반 모델·파일의 고유 확인값(SHA-256)·호출 단어·권장 강도·학습 설정을 기록한다. 기존 Omni 파일은 유지한다.
2. [화면](../dashboard/app.ts)과 API에는 등록된 이름과 강도만 노출한다. [서버의 요청 검사](../server/policy.ts), [작업 저장](../server/store.ts), [실행 대기열](../server/queue.ts), [명세](../scripts/spec.ts)에 같은 정보를 반영한다. 파일이 없거나 변경되면 해당 선택지만 중지한다.
3. 계산 프로그램은 파일이나 강도가 바뀌면 모델을 다시 준비하고 이전 참조 기록을 비운다. 이 설정은 224개 층을 쓰지만 다른 파일은 다를 수 있다. 등록한 대상과 실제 연결한 대상을 비교하고, 적용을 끄면 기본 결과로 복귀하는지 시험한다.

개인 연구 범위를 넘어 파일을 배포할 때는 [Qwen 약관 3·4조](https://huggingface.co/Qwen/Qwen-Image-2.1/blob/main/LICENSE)의 약관 동봉, 변경 표시, 저작권 고지, 제품 문서의 출처 표기 및 명칭 제한도 확인한다.

### 시험 범위와 한계

기존 이미지 작업이 GPU를 사용 중이어서 별도 CPU 프로세스에서 시험했다. [설치된 모델 목록](../models.lock.json)의 일반판과 Turbo를 사용했고 실험 중 개인 이미지, 외부 학습 서비스, 추가 모델 다운로드는 사용하지 않았다.

| 확인 항목 | 결과 |
|---|---|
| 설정과 파일 형식 | 임시 폴더에 예시 그림 4종을 반복 배치해 그림·설명 12쌍으로 `--dry-run`을 통과했다. 일반판 Q8에서는 학습 대상 224개 층의 LoRA 변수만 변경 가능했다. |
| 학습 1회 | [연못 예시](../dashboard/examples/pond.png)를 128×128로 읽고 `koi in a lily pond, overhead view`를 붙였다. 기본 CPU 계산은 메모리 경고로 중지했다. 재시험은 Q8 가중치를 필요한 순간에 읽어 32비트 실수로 풀어 계산했고, 캐시 한도를 0.125GB로 낮췄다. 시험 프로세스에서만 바꿨다. 1회 후 224개 층 모두에 변화가 생겼고 파일 전체에 비정상 숫자는 없었다. |
| 저장과 복구 | 학습 파일은 218,175,861바이트였다. 저장 후 ZIP 압축 중 메모리 경고로 중단돼 완성된 구성 파일 7개를 다시 압축했다. 압축 무결성 검사와 `--resume … --dry-run`을 통과했다. 실제 두 번째 학습은 실행하지 않았다. |
| 사용 가능성 | 다시 묶은 ZIP에서 LoRA를 꺼내 원래 MFLUX의 `QwenImage21Edit`에 강도 0.8로 연결했다. 일반판·Turbo 모두 파일 항목 384개가 224개 층에 빠짐없이 연결됐다. 저장할 때 일부 층을 합치므로 두 숫자가 다르다. 두 모델에서 각각 첫 블록의 한 층에 같은 시험값을 넣어 LoRA를 켰을 때 계산 결과가 바뀌는 것까지 확인했다. |

**이 시험이 보여 주는 범위는 파일을 학습하고 다시 읽는 경로까지다.** 512px로 300회 돌릴 때 필요한 메모리·시간, 생성 화풍과 대상의 일관성, 실제 편집 결과는 미확인이다. 시험용 가중치는 임시로만 사용했다. 앱 코드, 설치된 모델, 사용자 작업 기록은 변경하지 않았다.
