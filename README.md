# Atelier · 로컬 이미지 편집기

글로 이미지를 만들고, 사진을 올려 원하는 부분을 바꾸는 한국어 웹 앱입니다. Qwen Image 2.1을 내 컴퓨터에서 실행하며 대시보드와 API가 하나의 작업 대기열을 공유합니다.

**화면과 API를 개발할 때는 모델을 받지 않아도 됩니다.** 처음에는 개발 모드로 실행해 보세요.

| 환경 | 개발과 테스트 | 실제 AI 생성·편집 |
| --- | --- | --- |
| Apple Silicon Mac | 가능 | Metal 사용 |
| Windows | PowerShell 또는 `.cmd` 파일 | x64 NVIDIA GPU와 CUDA 13 드라이버로 직접 실행 가능 |
| Linux x64 및 WSL 2 | 가능 | NVIDIA CUDA 13 경로 제공 · GPU 실기 검증 전 |
| Intel Mac | 가능 | 개발 모드만 지원 |

![Atelier 대시보드에서 비단잉어 예시와 이미지 설정을 보는 화면](docs/대시보드.png)

## 1. 처음 설치하기

[Git](https://git-scm.com/downloads), [Node.js](https://nodejs.org/ko/download) **24.12 이상**과 npm, [uv](https://docs.astral.sh/uv/getting-started/installation/)를 준비하세요. uv는 Python 환경을 관리하는 도구입니다. Python 3.12가 없으면 설치 과정에서 자동으로 받습니다. 모델 다운로드와 다운로드 테스트에는 `curl`이 필요합니다.

Windows에서는 PowerShell에서 다음 명령으로 필요한 도구를 설치할 수 있습니다. 설치 후 터미널을 다시 여세요.

```powershell
winget install -e --id Git.Git
winget install -e --id OpenJS.NodeJS.LTS
winget install -e --id astral-sh.uv
```

macOS에서 Homebrew를 사용한다면 `brew install git node uv`로 준비할 수 있습니다. Linux에서는 배포판에 맞게 위 도구를 설치하세요. `node -v`, `npm -v`, `uv --version`, `curl --version`으로 확인합니다. Windows PowerShell에서는 `npm.cmd -v`, `curl.exe --version`을 사용하세요.

### 저장소 내려받기

```sh
git clone https://github.com/sorilove/image-editor.git
cd image-editor
```

### 모델 없이 개발하기

macOS와 Linux에서 실행합니다.

```sh
npm run setup
npm test
npm run dev
```

모델 없이 개발하려면 PowerShell에서 다음 명령을 실행하세요. 이후 [dev.cmd](dev.cmd)로 개발 서버를 시작할 수 있습니다.

```powershell
npm.cmd run setup
npm.cmd test
npm.cmd run dev
```

브라우저에서 [로컬 대시보드](http://127.0.0.1:3738)를 엽니다. 주소의 `127.0.0.1`을 그대로 사용하세요. 종료하려면 터미널에서 **Ctrl+C**를 누릅니다.

- 상단에 **개발 모드**가 표시됩니다. 문장을 입력하고 생성하면 `DEV PREVIEW`가 표시된 테스트용 PNG가 나옵니다. 편집에서는 첫 사진과 마스크 영역을 미리 볼 수 있습니다.
- 파일 업로드, 작업 기록, 취소, 다운로드, API 인증을 시험할 수 있습니다. 이미지와 문장 보완은 모의 결과입니다. API의 `simulated` 값으로 구분할 수 있습니다.
- 개발용 작업과 토큰은 `data-dev/`에 저장합니다. 실제 서버와 포트가 같으므로 모드를 바꿀 때는 먼저 서버를 종료하세요.

## 2. 실제 모델 설치하기

모델은 **비상업적 연구·평가용**입니다. 내려받기 전에 [일반판 약관](https://huggingface.co/Qwen/Qwen-Image-2.1/blob/d26bb61231c349cf6b7896fa83353113880e1ba3/LICENSE), [Turbo 약관](https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/fc13ba1986fcb905854dc8de2f52eee395f49b5b/LICENSE), [Omni 고지](https://huggingface.co/chatrlabs/Qwen-Image-2.1-Uncensored-Omni-LoRA-v0.1/blob/63a5339deed64c829baef5600c8c199c64d18a58/Notice)를 확인하세요. 상업적 모델 사용에는 별도 라이선스가 필요합니다.

모델 파일은 Git에 포함하지 않습니다. 두 모델에서 동일한 파일을 공유하면 약 **25.6GiB**, 별도 복사하면 약 **34.4GiB**를 사용합니다. Python 패키지, 임시 파일, 결과 저장 공간도 필요합니다. Mac은 35GiB 이상, GPU용 패키지가 큰 Linux는 50GiB 이상 여유를 권장합니다. 중복 파일 공유가 불가능한 드라이브에서는 9GiB 정도를 더 확보하세요.

### 자동 설치와 실행

Windows에서는 **[setup.cmd](setup.cmd)** 를 실행한 뒤 **[start.cmd](start.cmd)** 로 시작하세요. WSL 설치나 Conda 수동 활성화가 필요 없습니다. 다른 운영체제에서는 같은 기능을 다음 명령으로 실행합니다.

~~~sh
npm run setup:auto
npm run start:auto
~~~

- **Python 선택** — Conda가 있으면 전용 환경 `image-editor`를 찾거나 conda-forge에서 Python 3.12로 만듭니다. 같은 이름의 기존 환경도 사용하므로 이 프로젝트 전용으로 유지하세요. Conda가 없으면 프로젝트의 `.venv`를 사용합니다. 두 방식 모두 uv가 `uv.lock`에 고정된 패키지를 설치합니다. 설치 전에 환경 변수 `ATELIER_ENV`를 `conda` 또는 `uv`로 지정해 강제할 수 있습니다.
- **GPU 선택** — Apple Silicon은 Metal, x64 Windows와 Linux는 `nvidia-smi`에서 GPU와 CUDA 13 이상을 확인하면 CUDA를 선택합니다. 지원 기기를 찾지 못하면 모델을 받지 않고 개발 모드로 설치합니다. 실제 GPU 계산 검사에서 오류가 나면 설치가 중단됩니다. 드라이버와 여유 메모리를 확인하세요.
- **그래픽 메모리** — NVIDIA GPU의 메모리가 24GiB 이하이면 대시보드 초기 크기와 단일 참조 처리 크기를 512px로 설정하고 GPU 캐시를 512MiB로 제한합니다. 화면에서 출력 해상도를 변경할 수 있으며 API 출력의 기본값은 기존 1024×1024입니다. 여러 GPU가 있는 경우 설치 시 첫 번째 GPU를 기준으로 합니다. 메모리가 작은 기기에서 모델 실행을 보장하지는 않습니다.
- **저장 위치** — 선택한 Python 경로와 실행 모드는 `.runtime/`에 운영체제별로 기록합니다. 모델은 이 저장소의 `models/`에 저장하며 같은 파일은 가능한 경우 공유합니다. 환경을 옮겼다면 설치를 다시 실행하세요.

GPU만 먼저 검사하려면 `npm run setup:auto -- --skip-models`를 실행합니다. GPU 검사가 성공하면 `npm run models:all`로 모델을 받으세요. 실제 서버가 실행 중일 때 `npm run check:images`를 실행하면 Turbo로 512×512 머그잔을 생성하고 빨간색으로 편집합니다. 두 작업은 대시보드에 남고 PNG와 기록은 `data/validation/<작업 ID>/`에 저장됩니다.

#### Windows 실측

Windows x64, RTX 3090 24GiB, CUDA 드라이버 지원 버전 13.4, Conda Python 3.12.16에서 자동 설치와 모델 파일 55개 검증을 완료했습니다. Turbo Q8, FP16, 8단계, 시드 101, 512×512 조건에서 로컬 API로 확인한 한 쌍의 결과입니다.

| 작업 | 엔진 처리 시간 | MLX가 기록한 최대 메모리 |
| --- | ---: | ---: |
| 노란 머그잔 생성 | 12.7초 | 18.1GiB |
| 512px 참조로 빨간 머그잔 편집 | 4.6초 | 19.1GiB |

처리 시간은 대기, Python 시작, 모델 준비 시간을 제외합니다. 최초 실행에는 CUDA 준비로 더 오래 걸릴 수 있습니다. 컵과 손잡이의 위치가 유지됐고 벽과 타일의 질감은 일부 바뀌었습니다. 단일 참조를 1024px로 처리한 초기 시도는 메모리 사용량이 24GiB에 근접해 중단했습니다. 일반판과 Omni는 파일만 검증했습니다.

### Apple Silicon Mac

Finder에서 [설치.command](설치.command)를 한 번 실행하고, 다음부터 [시작.command](시작.command)를 열면 됩니다. [종료.command](종료.command)로 종료할 수 있습니다. 터미널에서는 아래 두 명령을 사용하세요.

```sh
npm run setup:engine
npm start
```

설치 프로그램이 Python 환경과 화면을 준비하고 GPU 계산을 확인한 뒤 Turbo, 일반판, Omni 및 문장 보완용 Heretic 파일을 받습니다. 첫 설치에는 인터넷이 필요합니다. 모델을 모두 받은 뒤에는 오프라인으로 사용할 수 있습니다. 처음 작업할 때 선택한 모델을 메모리에 올립니다.

### Linux x64와 선택 사항인 WSL 2

WSL 2는 Windows 안에서 Linux를 실행하는 기능입니다. **Windows용 설치 폴더와 Linux용 설치 폴더를 구분하세요.** 가상 환경과 실행 파일을 서로 복사하지 마세요.

1. [WSL 설치 안내](https://learn.microsoft.com/ko-kr/windows/wsl/install)에 따라 x64 Ubuntu 24.04를 준비합니다. [NVIDIA의 WSL 안내](https://docs.nvidia.com/cuda/wsl-user-guide/index.html)에 따라 Windows에서 CUDA 13을 지원하는 드라이버를 설치하고 Ubuntu 터미널에서 `nvidia-smi`로 GPU를 확인합니다.
2. Ubuntu 안에도 Git, Node.js 24.12 이상, npm, uv, curl을 준비합니다. Linux에서 OpenCV를 불러올 때 필요한 라이브러리는 Ubuntu 24.04에서 `sudo apt install libgl1 libglib2.0-0t64`로 설치할 수 있습니다.
3. 다음 명령을 **Ubuntu 터미널**에서 실행합니다. 일반 Linux x64에서도 같은 순서입니다. 먼저 GPU 계산까지 확인하고 성공하면 모델을 받습니다.

```sh
cd ~
git clone https://github.com/sorilove/image-editor.git
cd image-editor
npm run setup:engine -- --skip-models
npm run models:all
npm start
```

이 구성은 [고정한 MFLUX 버전](https://github.com/mflux-community/mflux/blob/6fd387f1b8a847936aabcad472698ebef708797f/pyproject.toml)의 [MLX CUDA 13](https://ml-explore.github.io/mlx/build/html/install.html) 패키지를 사용합니다. Linux에서 전체 생성·편집은 검증 전입니다. GPU 사전 검사는 작은 행렬과 이미지 필터 계산만 수행합니다. 전체 모델이 그래픽 메모리에 들어가는지는 별도로 확인해야 합니다. [기존 성능 기록](docs/검증.md)은 M1 Max 64GB 기준입니다.

## 3. 이미지 만들기와 편집

1. 대시보드의 **생성**에서 문장을 입력합니다. 첫 시험에는 Turbo 512px, 일반 작업에는 1024px를 권합니다. 화면의 시간은 비슷한 조건으로 M1 Max에서 측정한 참고값입니다.
2. **편집**에서는 사진을 선택하거나 끌어놓거나 붙여넣습니다. 첫 사진이 수정의 기준입니다. 번호를 누르거나 끌어서 순서를 바꿀 수 있습니다. 최대 10장까지 받지만 중요한 소재는 두 장씩 합치고 결과를 확인하세요.
3. **영역 표시**에서 수정할 곳을 칠합니다. 마스크 파일은 첫 사진과 크기가 같아야 합니다. 흰색은 수정하고 검은색은 유지합니다. 첫 사진을 바꾸면 마스크가 해제됩니다. 변경 강도를 내리면 원본에 더 가깝게 편집합니다.

| 선택 | 동작 |
| --- | --- |
| Turbo | 8단계로 처리하는 기본 모델입니다. |
| 일반판 | 35단계로 처리합니다. Omni 적용 전후를 비교할 수 있습니다. |
| Omni 무검열 실험 | 일반판에 Omni v0.1을 적용합니다. 문장 보완은 Heretic이 기본이며 ‘기본’으로 바꿀 수 있습니다. |
| 원문 | 입력한 문장을 그대로 사용합니다. |
| 문장 보완 | 보완문을 검토하고 **편집기에 적용**을 누릅니다. 한국어가 영어로 바뀌거나 지시가 빠질 수 있습니다. |
| 투명 배경 | 투명도를 요청하는 문구를 추가합니다. 결과가 불투명하면 경고가 표시됩니다. |

결과를 클릭하면 확대하거나 편집 전후를 비교할 수 있습니다. PNG와 설정 JSON을 내려받을 수 있습니다. **이어서 편집**은 결과를 새 입력으로 쓰고 **설정 불러오기**는 해당 작업의 설정과 시드(처음 난수를 정하는 값)를 불러옵니다. 같은 시드여도 모델이나 환경이 다르면 결과가 달라질 수 있습니다.

브라우저 탭을 닫아도 계산은 계속됩니다. 대기열에서 진행 상황을 확인하거나 취소할 수 있습니다. 서버 종료 시 실행 중이던 작업은 ‘중단됨’으로 남고, 대기 중이던 작업은 재시작 후 이어서 처리합니다.

## 4. 개발 명령과 복구

프로젝트 최상위 폴더에서 실행합니다. PowerShell에서 `npm` 실행이 차단되면 `npm.cmd`를 쓰세요. 설치나 모델 복구 전에는 서버를 꺼 주세요.

| 명령 | 용도 |
| --- | --- |
| `npm run setup` | Python 3.12와 Pillow를 준비하고 `npm ci`와 빌드를 실행합니다. 기존 엔진 패키지는 유지합니다. |
| `npm run build` | TypeScript 화면과 서버를 `dist/`에 다시 만듭니다. 코드 수정 후 재시작하세요. |
| `npm test` | 모델 없이 인증, 파일 처리, 대기열, 다운로드와 복구를 검사합니다. |
| `npm run spec` | API 명세를 [docs/openapi.json](docs/openapi.json)에 다시 만듭니다. |
| `npm run setup:engine -- --skip-models` | GPU용 환경만 설치하고 계산을 확인합니다. |
| `npm run models:all` | 모델과 보완 파일을 모두 받거나 복구합니다. |
| `npm run verify:all` | 내려받은 파일 55개를 인터넷 연결 없이 확인합니다. |
| `npm run models` / `npm run verify` | 이미지 모델, Omni, 약관만 받거나 확인합니다. |
| `npm run models:rewriters` / `npm run verify:rewriters` | 문장 보완용 파일만 받거나 확인합니다. |

- **다운로드가 끊기면** 같은 명령을 다시 실행하세요. 올바른 파일은 재사용하고 가능한 경우 중간부터 이어받습니다. [모델 목록](models.lock.json)과 [보완 파일 목록](rewriters.lock.json)에 고정된 버전, 크기와 SHA-256(파일 내용의 지문)을 확인합니다.
- **Heretic에 문제가 있으면** ‘기본’이나 원문으로 계속 작업하세요. macOS와 Linux에서 `ATELIER_OMNI_ENHANCER=builtin npm start`로 실행하면 기본 보완을 우선합니다.
- **저장 공간이나 메모리가 부족하면** 작업 결과를 먼저 백업하고 여유 공간을 확보하세요. 디스크 여유가 2GiB 미만이면 업로드와 새 작업이 제한됩니다. 메모리가 부족하면 출력 크기와 참조 수를 줄이세요. 마지막 작업 후 10분이 지나면 계산 프로세스가 종료됩니다.

## 5. API와 파일 위치

대시보드에서 **API 연결**을 눌러 토큰을 발급합니다. 서버는 `127.0.0.1:3738`에서만 연결을 받습니다. 토큰으로 작업과 사진을 조회할 수 있으므로 신뢰하는 프로그램에만 전달하세요. [한국어 API 사용법](docs/IMAGE-API-AGENT.ko.md)과 [명령줄 클라이언트](scripts/client.mjs)를 참고하세요.

| 경로 | 내용 |
| --- | --- |
| `dashboard/`, `server/`, `worker/` | 화면, 로컬 API와 작업 대기열, Python 이미지 처리 |
| `models/` | 내려받은 모델과 약관, 검증 기록 |
| `.runtime/`, `.venv/`, `.cache/`, `node_modules/`, `dist/` | 설치 환경과 빌드 결과 |
| `data/`, `data-dev/` | 실제 작업과 개발용 작업의 별도 저장소. 입력, 결과, 문장, 토큰 지문과 로그 포함 |
| `output/` | 명령줄 클라이언트로 내려받은 결과 |
| [dashboard/examples](dashboard/examples/) | 대시보드에 표시하는 공개 예시 6개 |

모델과 개인 작업 폴더는 [.gitignore](.gitignore)로 제외합니다. **Git에 푸시해도 작업 기록은 백업되지 않습니다.** 백업하려면 먼저 서버를 종료하고 `data/` 폴더를 통째로 복사하세요. 컴퓨터를 옮길 때는 새 폴더에서 설치 명령을 다시 실행합니다.

[Mac 설치 계획](설치계획.md) · [생성·편집 실측](docs/검증.md) · [Omni 문장 보완 검증](docs/Omni_문장보완_검증.md) · [추가 학습 연구](docs/LoRA_전용모델_연구.md)
