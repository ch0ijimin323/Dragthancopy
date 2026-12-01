# OCR 엔진 교체: Tesseract.js → PaddleOCR (ONNX Runtime Web)

목표: kor+eng 인식 정확도 향상. 무료, 오프라인, 확장 내부 번들. 기존 메시지 프로토콜/에러 코드(docs/design.md)는 그대로 유지.

## 파이프라인 (offscreen 문서 안)
```
crop.js (기존: 영역 자르기, RGBA 캔버스)          ← 그레이스케일 변환은 Paddle 경로에서는 하지 않음 (RGB 입력)
  → paddle/det.js   텍스트 영역 검출 (DB 모델)  → boxes: [{x0,y0,x1,y1, score}] (입력 이미지 px, 축 정렬)
  → paddle/rec.js   박스별 인식 (CRNN/SVTR + CTC) → [{text, score, bbox}]
  → paddle/layout.js 박스를 줄로 묶기 → lines: [{ words: [{text, bbox}] }]
  → postprocess.js formatLines(lines) (기존 함수 재사용)
```

## 모델 (소유: agent MODELS)
- 검출: PP-OCR det (v4 또는 v5 mobile, 다국어 공용) ONNX
- 인식: 한국어 rec (korean_PP-OCRv4/v5 mobile rec) ONNX + 문자 사전(korean_dict.txt)
- 위치: `vendor/paddle/models/det.onnx`, `vendor/paddle/models/rec.onnx`, `vendor/paddle/models/dict.txt`
- `scripts/fetch-vendor.mjs`에 다운로드 추가 (공개 URL, 버전/커밋 고정, 멱등)
- onnxruntime-web의 wasm 파일: `vendor/ort/` (ort.wasm.min.js 또는 ort.min.js + *.wasm), 버전 고정

## 텐서 규약 (모든 에이전트 공통 — PP-OCR 표준)
### det
- 입력 `[1,3,H,W]` float32, RGB, `(px/255 - mean)/std`, mean=[0.485,0.456,0.406], std=[0.229,0.224,0.225]
- H, W는 32의 배수로 리사이즈 (긴 변 최대 960, 작은 이미지는 최소 짧은 변 기준 확대 허용: 짧은 변 < 64면 64 이상이 되게)
- 출력 `[1,1,H,W]` 확률맵 (0..1)
- 후처리(DB): thresh=0.3 이진화 → 연결요소 → 각 요소의 축정렬 bbox → 요소 평균확률 < box_thresh(0.6) 제거 → unclip(ratio 1.5: 박스를 `area*ratio/perimeter` 만큼 사방 확장) → 원본 좌표로 스케일 → 이미지 경계 클램프. 너무 작은 박스(짧은 변 < 3px) 제거.

### rec
- 입력 `[1,3,48,W]` float32, RGB, `(px/255 - 0.5)/0.5`, 높이 48로 비율 유지 리사이즈, W는 비율대로(최소 16, 최대 3200), 배치 1
- 출력 `[1,T,C]` (softmax 확률). 인덱스 0 = CTC blank, 인덱스 i(1..N) = dict.txt의 i번째 줄(0-based i-1), 마지막 인덱스 N+1 = 공백 ' ' (use_space_char). 모델의 실제 C와 dict 길이+2가 일치하는지 MODELS 에이전트가 확인해 보고.
- CTC 디코드: argmax → 연속 중복 제거 → blank 제거 → 문자 매핑. score = 선택 문자 확률 평균.

## 모듈 인터페이스 (src/offscreen/paddle/)
순수 함수는 ORT/브라우저 의존 없이 node 테스트 가능해야 함.

- `det-post.js` (소유: DET)
  - `dbPostprocess(prob: Float32Array, w, h, { thresh=0.3, boxThresh=0.6, unclipRatio=1.5, minSize=3 }) → [{x0,y0,x1,y1,score}]` (확률맵 좌표)
  - `detPreprocess(rgba: Uint8ClampedArray, w, h, { limitSide=960 }) → { data: Float32Array, dw, dh, ratioW, ratioH }` (리사이즈 포함; 리사이즈는 순수 JS bilinear)
  - `scaleBoxes(boxes, ratioW, ratioH, imgW, imgH)` → 원본 좌표, 클램프
- `rec-pre.js` (소유: REC)
  - `cropRegion(rgba, imgW, imgH, box) → { rgba, w, h }`
  - `recPreprocess(rgba, w, h) → { data: Float32Array, dw: number }` (높이 48)
  - `ctcDecode(probs: Float32Array, T, C, dict: string[]) → { text, score }`
  - `loadDict(text: string) → string[]` (줄 단위, 끝 개행 처리, 공백 문자 추가 규칙 포함)
- `layout.js` (소유: REC)
  - `groupLines(items: [{text, bbox}]) → [{ words: [{text, bbox}] }]` — y 중심이 겹치는(세로 겹침 ≥ 50% of 작은 박스 높이) 박스를 한 줄로, 줄은 y 순, 줄 내부는 x 순. 빈 텍스트 제거.
- `engine.js` (소유: INTEGRATION) — ORT 세션 싱글턴(lazy, 공유 init promise, 실패 시 재생성)
  - `recognizeImage(canvas: OffscreenCanvas) → lines` (det → crop → rec → groupLines)
- `src/offscreen/ocr.js` / `offscreen.js` 교체 (소유: INTEGRATION): `formatLines(groupLines(...))` 경로로. Tesseract 의존 코드/자산 제거, fetch-vendor에서 tesseract 부분 제거, package.json 의존성 갱신 (MODELS와 조율: package.json/fetch-vendor.mjs는 MODELS가 소유, INTEGRATION은 tesseract 제거만 요청사항으로 보고).
- manifest: CSP는 이미 `'wasm-unsafe-eval'` 포함. ORT는 `ort.env.wasm.wasmPaths = chrome.runtime.getURL('vendor/ort/')`, `numThreads = 1` (crossOriginIsolated 아님), `proxy = false`.

## 벤치마크 (최종 단계)
`scripts/bench.mjs`: node + onnxruntime-node(또는 onnxruntime-web의 node 사용)로 동일 순수 함수 파이프라인 실행, 샘플 이미지 입력 → 텍스트 출력. 샘플: 어두운 터미널(1x/2x), 한글 문장, 한 줄 crop.

## 모델 실측
측정: onnxruntime-node 1.23.2 (macOS arm64) + vendor/ort의 onnxruntime-web 1.23.2 (node, wasm EP, numThreads=1)로 교차 확인.

### 출처 (버전/커밋 고정, sha256 검증 — `scripts/fetch-vendor.mjs`)
| 파일 | 모델 | 출처 | 크기 |
|---|---|---|---|
| `vendor/paddle/models/det.onnx` | PP-OCRv5_mobile_det (다국어 공용) | HF `PaddlePaddle/PP-OCRv5_mobile_det_onnx` @ `e6f4fa85f00e168c862bc462aebca69eef9b3d3d` / `inference.onnx` (공식 ONNX export) | 4,826,518 B |
| `vendor/paddle/models/rec.onnx` | korean_PP-OCRv5_mobile_rec | HF `PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx` @ `5c6f574b8e2230adf4287b33e736d71b9fabd28e` / `inference.onnx` (공식 ONNX export) | 13,418,787 B |
| `vendor/paddle/models/dict.txt` | ppocrv5_korean_dict.txt | GitHub `PaddlePaddle/PaddleOCR` tag v3.1.0 (`31dd1984000a3823eb2b71a399feda63b22bf0e0`) `ppocr/utils/dict/ppocrv5_korean_dict.txt` | 47,451 B |

dict.txt는 rec 모델 저장소 `inference.yml`의 `PostProcess.character_dict`(11945개)와 순서까지 완전히 동일함을 확인.

### det
- 입력 `x`: float32 `[N, 3, H, W]` (N/H/W 동적). H, W는 32의 배수로 줄 것 (DB 구조; 공식 동적 shape 최소 32x32).
- 출력 `fetch_name_0`: float32 `[N, 1, H, W]` — 입력과 같은 해상도의 확률맵(이미 sigmoid 적용, 0..1). 예: `[1,3,64,96]→[1,1,64,96]`, `[1,3,960,640]→[1,1,960,640]`.
- 공식 inference.yml: `DetResizeForTest resize_long: 960`, mean/std = 텐서 규약과 동일, `DBPostProcess thresh 0.3 / box_thresh 0.6 / unclip_ratio 1.5 / max_candidates 1000`.

### rec
- 입력 `x`: float32 `[N, 3, 48, W]` (N/W 동적, 높이 48 고정). 배치 N>1도 동작 확인.
- 출력 `fetch_name_0`: float32 `[N, T, 11947]`, **softmax 이미 적용** (각 행 합 ≈ 1.0). T = floor(W/8) (W=16→2, 100→12, 320→40, 3200→400).
- **C = 11947 = dict 줄 수 11945 + 2 → 텐서 규약 그대로 맞음**: 인덱스 0 = CTC blank, 1..11945 = dict.txt의 (i-1)번째 줄, 11946 = 공백 `' '`.
  - dict.txt: UTF-8, 한 줄에 한 글자, 마지막 줄 뒤 개행 있음(`split('\n')` 후 마지막 빈 문자열 제거 필요), dict 안에 공백 문자 없음, 중복 없음.
- 스모크 테스트(합성 흰 배경 검은 글씨, 단순 det→crop→rec→CTC): `"안녕하세요 반갑습니다"`(0.996), `"Hello OCR 2026년 12월"`(0.976) — 단어 사이 공백이 인덱스 11946으로 정상 디코드됨.

### 참고 사항
- 채널 순서: 공식 inference.yml(det/rec 모두)은 `DecodeImage img_mode: BGR` — PaddleOCR은 cv2 BGR 그대로 mean/std를 적용해 학습/추론. 흑백 글씨에선 RGB/BGR 결과 동일(실측)이지만, 컬러 텍스트에서 공식과 완전히 맞추려면 채널을 B,G,R 순서로 넣는 것이 정확 (mean/std 배열 순서는 그대로 `[0.485,0.456,0.406]`/`[0.229,0.224,0.225]`를 채널 0,1,2에 적용).
- paddle2onnx 산출물이라 세션 생성 시 "Removing initializer ..." 경고가 대량 출력됨 → node는 `{ logSeverityLevel: 3 }` 세션 옵션, web은 `ort.env.logLevel = 'error'` 권장.
- 브라우저 로드 (vendor/ort, onnxruntime-web 1.23.2 wasm 전용 빌드):
  - 필요한 파일: `ort.wasm.min.mjs`(ES 모듈 엔트리) + `ort-wasm-simd-threaded.mjs` + `ort-wasm-simd-threaded.wasm`. (`ort.wasm.min.js`는 classic `<script>`용 대안, 전역 `ort`.) JSEP/WebGPU/asyncify 파일은 불필요.
  - offscreen(ES 모듈): `import * as ort from '../../../vendor/ort/ort.wasm.min.mjs';` (src/offscreen/paddle/engine.js 기준 상대경로) 후 `ort.env.wasm.wasmPaths = chrome.runtime.getURL('vendor/ort/'); ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false;`, 세션은 `executionProviders: ['wasm']`.
  - 위 4개 파일만으로 node에서 onnxruntime-web이 det/rec 둘 다 로드·실행됨을 확인.
