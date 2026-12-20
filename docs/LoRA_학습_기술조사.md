# Atelier의 LoRA 학습 기술 조사

2026년 12월 19일 · Windows x64 · [구현 계획](LoRA_학습_구현계획.md) · [기존 Mac 시험과 학습 예제](LoRA_전용모델_연구.md)

**설치된 Qwen Image 2.1 일반판 Q8과 MFLUX로 첫 실험을 시작할 근거가 있다.** Windows에서 설정과 모델 파일의 구조가 맞는지 확인했다. 조사 후 RTX 3090에서 실제 학습과 저장본 재개를 확인했다. [실기 검증과 한계](LoRA_학습_검증.md)에 결과를 따로 정리했다.

## 1. 학습 방식과 도구 선택

[LoRA 원 논문](https://arxiv.org/abs/2106.09685)은 기존 모델의 값을 고정하고 일부 층에 추가한 작은 행렬만 학습한다. Atelier에서는 화풍이나 대상마다 이 추가 파일을 따로 저장하고, 쓸 때만 일반판에 연결하는 방식이 적합하다. [DreamBooth 연구](https://dreambooth.github.io/)의 고유 단어와 새로운 장면으로 평가하는 방법도 참고했다. 두 논문의 장비 수치와 예제 장수는 이 모델의 요구 사양으로 쓰지 않았다.

| 후보와 조사한 원문 | 지원 범위와 비용 | 결정 |
|---|---|---|
| [MFLUX 고정 버전의 Qwen 2.1 학습 설명](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/README.md#training)과 [학습 코드](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/training_adapter/qwen21_training_adapter.py) | 일반판에서 그림과 설명으로 학습한다. 이미지와 문장을 미리 계산한 뒤 문장 모델을 해제한다. 입력은 RGB로 변환한다. 현재 Python 환경과 로컬 모델 경로를 활용할 수 있다. | 1순위. 실제 Q8 학습은 운영체제와 GPU별로 확인한다. Turbo 직접 학습과 편집 전후 쌍은 이 경로에서 지원하지 않는다. |
| [Hugging Face Diffusers의 Qwen 2.1 예제](https://github.com/huggingface/diffusers/blob/main/examples/dreambooth/README_qwenimage21.md#image-to-image-editing) | 일반 학습 외에 원본 `cond_image`, 목표 그림 `image`, 수정 지시 `caption`을 쓰는 별도 예제가 있다. PyTorch 환경과 해당 형식의 원본 가중치가 필요하다. | 편집 규칙 학습의 우선 후보. CUDA에서 MFLUX가 막힐 때도 별도 환경에서 비교한다. 메모리 절감 옵션과 내보낸 파일의 호환성을 따로 시험한다. |
| [AI Toolkit의 2.1 구현](https://github.com/ostris/ai-toolkit/blob/main/extensions_built_in/diffusion_models/qwen_image_2/qwen_image_2.py)과 [24GB 설정 예제](https://github.com/ostris/ai-toolkit/blob/main/config/examples/train_lora_qwen_image_24gb.yaml) | 2.1 전용 코드와 Turbo용 보조 학습 경로가 있다. 링크한 24GB 설정의 모델 이름은 구형 `Qwen/Qwen-Image`다. | 별도 비교 후보. 이 설정만으로 2.1의 24GiB 동작을 예측할 수 없다. 모델 설치·변환과 검증 비용이 추가된다. |

**적용과 학습의 차이**　화풍을 익힌 파일을 편집기에 불러와 새 사진을 고칠 수 있는지는 [편집기 로더](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/variants/edit/qwen_image_21_edit.py)로 시험한다. 예를 들어 선화를 완성 그림으로 바꾸는 규칙 자체를 가르치려면 서로 정렬된 원본·완성본과 수정 지시가 필요하다. 이 경우 별도 데이터 형식과 평가가 필요하다.

**이용 조건**　저장소에 고정한 [Qwen 연구 약관 1(i)·2~4조](https://huggingface.co/Qwen/Qwen-Image-2.1/blob/d26bb61231c349cf6b7896fa83353113880e1ba3/LICENSE)는 사용과 변경을 비상업적 연구·평가로 한정한다. 상업적 사용에는 별도 라이선스가 필요하다. 공개·배포 기능을 추가하기 전에는 약관 동봉, 변경 표시, 고지, 문서의 출처 표기와 이름 제한을 검토한다. 첫 버전은 사용 권한이 있는 자료를 로컬에서만 처리한다.

## 2. Windows에서 확인한 범위

[프로젝트 환경](../pyproject.toml)과 설치된 패키지의 버전·커밋을 대조했다. Python 3.12.16, MFLUX 0.24.0 (`6fd387f`), MLX와 mlx-cuda-13 0.32.2, RTX 3090 24GiB, 시스템 메모리 약 64GiB 환경이다. [일반판 Q8](https://huggingface.co/mflux-community/qwen-image-2-1-mflux-q8)의 프로젝트 고정 버전은 [`f5c8cc7`](../models.lock.json)이다. Q8은 가중치를 8비트로 줄인 형식이다.

### 이번에 직접 확인한 내용

[예제 설정](lora-qwen21.json)을 임시 폴더에 복사하는 방식으로 경로만 바꿨다. 공개 예시 4종의 복사본과 한글 설명을 사용했다. [명령행의 설정 검사](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/cli/train.py)가 호출하는 `TrainingSpec.resolve(..., create_output_dir=False)`를 직접 실행했다. 전체 명령행 실행과 가중치 계산은 시험하지 않았다.

| 시험 | 관찰 | 구현에 반영할 점 |
|---|---|---|
| 한글과 공백이 있는 경로에 학습 12쌍과 별도 평가 3쌍 배치 | 학습 12쌍만 읽고 결과 폴더를 만들지 않았다. 한글 설명을 유지했다. | 이 시험의 중복 그림은 파일 처리 확인용이다. 품질 평가에는 서로 다른 그림을 쓴다. |
| 설명 파일 삭제, 공백만 있는 파일, 모델 이름 변경 | 파일 누락은 거부했다. 공백 설명과 Turbo 이름은 설정 검사에서 통과했다. [실제 학습 코드](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/training_adapter/qwen21_training_adapter.py)는 Turbo를 거부한다. | 앱이 입력과 모델을 먼저 제한한다. |
| [일반판 가중치](../models.lock.json)의 transformer 파일 4개에서 헤더만 읽음 | 32블록 × 7곳 = 224곳 모두 이름, Q8 가중치, 크기 보정값 배열이 대응했다. | 파일 구조가 맞는다는 결과다. 실제 연결·학습·그림 품질은 각각 확인해야 한다. |
| 재개용 메타데이터 3개만 담은 모의 ZIP | 설정 검사에서 통과했다. 파일명을 유지하며 설명 또는 그림을 교체해도 통과했다. 파일 쌍의 이름을 바꾸면 거부했다. | 실제 복구에는 학습 상태 파일과 입력 내용의 일치 여부를 별도로 검사한다. |
| GPU를 숨긴 프로세스에서 `mlx.core` 불러오기 | 이 Windows CUDA 패키지는 초기화 중 `cudaMallocManaged` 오류가 났다. 설정 검사 모듈만 불러오면 MLX 없이 동작했다. | 개발 모드는 Pillow와 모의 작업만 사용한다. MLX를 불러오는 검사는 실제 학습 프로세스에서 한다. |
| Node 24.24.0에서 [현재 요청 비교식](../server/http.ts)의 중첩 객체 처리 | `items` 안의 사진 ID와 설명이 다른 두 요청이 모두 `{"items":[{}]}`로 직렬화됐다. | 새 학습 요청은 중첩된 키까지 정렬하고 배열 순서를 보존해 비교한다. 기존 이미지 요청은 호환성을 유지한다. |

조사 당시 GPU를 다른 계산이 사용하고 있어 실제 학습은 시작하지 않았다. 사용자 사진과 작업 DB는 시험에 쓰지 않았다.

### 기존 실험과 비교

- [이 저장소의 Mac 시험](LoRA_전용모델_연구.md#시험-범위와-한계)에서는 CPU 계산 방식을 임시 조정해 128×128 한 장을 한 번 학습했다. 압축 중 중단되어 ZIP을 다시 묶었다. 218,175,861바이트의 파일을 일반판과 Turbo에 연결했고 재개 설정까지 검사했다. 다음 학습 단계나 그림 품질은 확인하지 않았다.
- [MFLUX 개발자의 실험](https://github.com/mflux-community/mflux/pull/973)에서는 M5 Max와 512px 조건에서 화풍 12장·300회, 캐릭터 40장·320회를 시험했다. 보고한 최고 메모리 21.2~21.4GB와 회당 1.9~2.6초는 이 PC의 예상값으로 쓰지 않는다.
- [이 PC의 기존 Windows 기록](../README.md#windows-실측)은 Turbo 512px 생성·편집에서 각각 18.1GiB와 19.1GiB다. 일반판 학습에는 별도 측정이 필요하다. [MLX 0.32.2의 역방향 계산](https://github.com/ml-explore/mlx/blob/v0.32.2/mlx/primitives.cpp#L3271-L3297)은 Q8 행렬의 전치 방향을 바꾼다. [CUDA 구현](https://github.com/ml-explore/mlx/blob/v0.32.2/mlx/backend/cuda/quantized/qmm/qmm.cu#L60-L120)에서는 이때 선택 가능한 계산 경로가 달라진다. 작은 Q8 층에서 오차를 거꾸로 전달하는 계산부터 시험할 이유다.

## 3. 학습 횟수와 저장 공간 및 복구

### 예제 설정을 앱에 옮길 때

| 항목 | 고정 버전에서 확인한 동작 | 제안 |
|---|---|---|
| [입력 탐색과 설정](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/state/training_spec.py#L518-L598) | 폴더 안 그림과 같은 이름의 `.txt`를 읽는다. `*_out` 이름이 있으면 편집용 짝을 찾는다. 결과 경로가 이미 있으면 새 학습 때 시각을 덧붙인다. | 앱에서 `0001.png`와 `0001.txt`처럼 이름을 새로 붙인다. 입력과 모델은 절대 경로, 출력은 시도별 작업 폴더 아래 아직 없는 경로로 지정한다. |
| [크기 계산](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/utils.py) | `max_resolution=512`는 최대 면적을 512²로 잡고 비율에 맞춘 두 변을 16의 배수로 내린다. 작은 입력은 자동 확대하지 않는다. | 첫 실측은 512×512로 통일한다. 나중에 다른 비율을 받을 때에는 실제 변환 크기와 잘리는 영역을 보여 준다. |
| [반복 처리](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/dataset/iterator.py)와 [학습 루프](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/trainer.py) | 시도 횟수는 `ceil(학습 장수 / batch_size) × num_epochs`다. `steps=20`은 생성 쪽 설정이다. 계산 오차가 무한대이거나 숫자가 아니면 해당 회차를 건너뛸 수 있다. | 한 번에 한 장, 갱신 누적 1로 고정한다. 시도·성공한 갱신·건너뛴 횟수를 구분한다. 이상값이 있으면 자동 등록을 막는다. |
| [학습 실행기](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/runner.py)와 [디스크 캐시](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/dataset/data_cache.py) | `low_ram`은 미리 계산한 입력을 디스크에 저장한다. 시작할 때 입력 아래의 `.mflux_cache/training`을 다시 만든다. `cache_limit_gb`는 재사용 버퍼의 한도다. | 학습용 사본만 사용한다. 메모리 절약을 위해 이 옵션을 켜도 모델과 연산에 필요한 전체 메모리가 제한되지는 않는다. |
| [저장](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/state/training_state.py)과 [재개](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/training/state/training_spec.py#L628-L735) | 지정 주기와 종료 시 저장하며 마지막 번호가 같으면 같은 ZIP을 다시 쓸 수 있다. 재개는 저장된 경로로 입력 폴더를 찾고 파일명·수량 등을 비교한다. | ZIP 생성 완료 후에만 검증하고 별도 보관한다. 입력 파일과 설명 내용의 지문을 직접 대조한다. 마지막 회차는 한 번만 확정한다. |

### 저장 공간 계산

[LoRA 층 정의](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/common/lora/layer/linear_lora_layer.py)와 [저장 형식](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/training_adapter/qwen21_comfy_lora.py)을 로컬 파일 헤더와 대조했다. Q8의 32비트 저장 칸 하나에는 값 4개가 들어가므로 압축된 입력 너비에 4를 곱했다. 아래는 [예제](lora-qwen21.json)에서 rank 16으로 계산한 **압축 전 배열 크기**다. ZIP 실측이나 GPU 메모리 예측과 구분해야 한다.

| 계산 대상 | 산식 | 결과 |
|---|---|---:|
| 한 블록의 학습 값 | 4 × (4,096 + 4,096) × 16 + 3 × (4,096 + 12,288) × 16 | 1,310,720개 |
| 전체 학습 값 | 32블록 × 1,310,720 | 41,943,040개 |
| [AdamW가 보관하는 두 배열](https://github.com/ml-explore/mlx/blob/v0.32.2/python/mlx/optimizers/optimizers.py#L517-L520) | 학습 값 × 2 × 4바이트 | 320MiB |
| 적용 파일 | 블록당 두 층을 `gate_up`으로 합쳐 6쌍을 저장한다. 합친 층은 rank 32이며 0을 채운 부분도 포함한다. 총 384개 배열이다. | 208MiB |
| 저장본 1개 | 계산 상태 320MiB + 적용 파일 208MiB | 약 528MiB |

예제의 100·200·300회 저장본 3개, 압축할 임시 파일 1세트, 등록할 적용 파일 1개를 같은 디스크에 두면 **약 2,320MiB**다. 여기에 입력 사본, 캐시, 파일 구조 정보, 이미 보관 중인 결과와 [기존 여유 공간 2GiB](../server/policy.ts)를 더 고려한다. 3개 보관은 예시이며 학습 횟수와 저장 주기에 따라 다시 계산한다. 저장본을 다른 경로에 복사하면 복사본도 예산에 넣는다. Windows 임시 폴더와 데이터 폴더가 다른 드라이브일 수 있다.

### 저장본을 사용할 수 있는 조건

1. **기록을 검증한다.** 고정 버전의 ZIP은 `checkpoint.json`, `run.json`, 같은 회차의 설정·반복 위치·오차 기록 JSON 3개와 적용 파일·계산 상태 파일 2개로 구성된다. 목록, 크기 상한, 중복 이름, 내부 경로, 회차와 [ZIP 무결성](https://docs.python.org/3.12/library/zipfile.html#zipfile.ZipFile.testzip)을 확인한다. 외부 ZIP은 받지 않는다.
2. **학습된 값을 확인한다.** [Safetensors 형식](https://github.com/safetensors/safetensors#format)은 배열 안의 비정상 숫자를 걸러 주지 않는다. 적용 파일의 키·자료형·크기·유한한 값과 실제 갱신을 확인한다. 초기값이 0인 B 행렬의 변화도 층별로 기록한다. 저장된 384개 배열을 [로더](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/src/mflux/models/qwen21/weights/qwen21_lora_mapping.py)가 풀었을 때 예상한 224곳과 일치해야 한다. 이 숫자는 해당 예제에만 적용한다.
3. **복구와 적용을 따로 검증한다.** 재개에는 적용 파일 외에 계산 상태와 반복 순서, 원래 데이터가 필요하다. 원본 ZIP과 입력 사본을 유지한 채 새 폴더에서 다음 갱신을 확인한다. 생성·편집에는 `*_adapter.safetensors`만 등록한다. 로컬 경로와 학습 기록이 들어 있는 ZIP은 공개하지 않는다.

<details>
<summary>Windows에서 설정과 224개 학습 위치를 다시 확인하는 방법</summary>

이 프로젝트의 Windows x64 엔진과 일반판이 이미 설치된 상태에서 프로젝트 루트를 기준으로 PowerShell에서 실행한다. 임시 폴더에 예시를 복사하며 모델 가중치의 앞부분만 읽는다. 학습과 모델 다운로드는 실행하지 않는다.

```powershell
$python = (Get-Content -Raw -Encoding UTF8 .runtime/win32-x64.json | ConvertFrom-Json).python
@'
import json, shutil, tempfile, zipfile
from pathlib import Path
from mflux.models.common.training.state.training_spec import TrainingSpec

config = json.loads(Path("docs/lora-qwen21.json").read_text(encoding="utf-8"))
weights = {}
for file in (Path(config["model_path"]) / "transformer").glob("*.safetensors"):
    with file.open("rb") as f:
        header = json.loads(f.read(int.from_bytes(f.read(8), "little")))
    assert header.pop("__metadata__")["quantization_level"] == "8"
    weights.update(header)

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    images = root / "images"
    images.mkdir()
    for i in range(12):
        name = ("pond", "spring", "train", "stage")[i % 4]
        image = images / f"{i:04}.png"
        shutil.copyfile(f"dashboard/examples/{name}.png", image)
        image.with_suffix(".txt").write_text(name, encoding="utf-8")
    config["data"] = "images"
    config["checkpoint"]["output_path"] = str(root / "result")
    cfg = root / "config.json"
    cfg.write_text(json.dumps(config), encoding="utf-8")
    spec = TrainingSpec.resolve(str(cfg), None, create_output_dir=False)
    assert len(spec.data) == 12 and not spec.is_edit
    params = {}
    for target in spec.lora_layers.targets:
        for block in target.blocks.get_blocks():
            key = target.module_path.format(block=block)
            w = weights[key + ".weight"]
            rows, packed = w["shape"]
            assert w["dtype"] == "U32"
            assert weights[key + ".scales"]["shape"] == [rows, packed * 4 // 64]
            assert weights[key + ".biases"]["shape"] == [rows, packed * 4 // 64]
            params[key] = (rows + packed * 4) * target.rank
    assert len(params) == 224 and sum(params.values()) == 41943040
    print("pairs, layers, parameters:", len(spec.data), len(params), sum(params.values()))

    # Only metadata is present. This archive cannot restore an optimizer.
    names = dict(config="cfg.json", optimizer="opt.safetensors",
                 lora_adapter="a.safetensors", iterator="i.json", loss="l.json")
    info = dict(model=spec.model, data_root=spec.data_root, is_edit=False,
                data_fingerprint=dict(count=12, images=[d.image.name for d in spec.data]))
    archive = root / "mock.zip"
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("checkpoint.json", json.dumps(dict(files=names)))
        z.writestr("run.json", json.dumps(info))
        z.writestr("cfg.json", json.dumps(config))
    (images / "0000.txt").write_text("changed", encoding="utf-8")
    again = TrainingSpec.resolve(None, str(archive), create_output_dir=False)
    assert again.data[0].prompt == "changed" and not (root / "result").exists()
    print("metadata accepted despite a changed caption")
'@ | & $python -X utf8 -B -
```

첫 줄의 예상 숫자는 `12 224 41943040`이다. 두 번째 줄은 설명이 바뀌고 실제 학습 상태가 빠진 모의 ZIP도 설정 검사만 통과한다는 뜻이다.

</details>
