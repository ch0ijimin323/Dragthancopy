# Dragthancopy

**Shift + 드래그**한 화면 영역의 글자를 인식해 바로 클립보드에 복사하는 Chrome 확장 프로그램(Manifest V3)입니다.

- OCR은 [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) 모델(텍스트 검출 + 한국어/영어 인식)을 [ONNX Runtime Web](https://onnxruntime.ai/)(WebAssembly)으로 **로컬에서** 실행합니다.
- ONNX Runtime의 wasm 파일, 검출/인식 모델, 문자 사전이 모두 확장 안에 들어 있어서 외부 서버로 이미지를 보내지 않고, 오프라인에서도 동작합니다.
- 인식 결과는 확인 창 없이 바로 복사되고, 화면 오른쪽 아래 토스트로 알려 줍니다.

## 설치

1. 의존성을 설치하고 OCR 자산(vendor)을 준비합니다.

   ```bash
   npm install && npm run fetch-vendor
   ```

   실행이 끝나면 `vendor/ort/`(onnxruntime-web의 `ort.wasm.min.mjs`, `ort-wasm-simd-threaded.{mjs,wasm}`)와 `vendor/paddle/models/`(`det.onnx`, `rec.onnx`, `dict.txt`)가 생깁니다.

2. Chrome에서 `chrome://extensions`를 엽니다.
3. 오른쪽 위 **개발자 모드**를 켭니다.
4. **압축해제된 확장 프로그램 로드**를 누르고 이 저장소 폴더(`manifest.json`이 있는 폴더)를 고릅니다.

설치하면 이미 열려 있던 탭에도 확장이 자동으로 주입됩니다. 동작하지 않는 탭이 있으면 새로고침해 주세요.

## 사용법

1. 웹 페이지에서 **Shift를 누른 채** 마우스 왼쪽 버튼으로 글자가 있는 영역을 드래그합니다.
2. 마우스 버튼을 놓으면 "인식 중…" 토스트가 뜹니다.
3. 인식이 끝나면 텍스트가 클립보드에 복사되고 `복사됨: …` 토스트가 표시됩니다. 원하는 곳에 붙여넣으면 됩니다.

- 드래그 도중 **Esc**를 누르거나 창 밖으로 포커스가 옮겨지면 취소됩니다.
- 5px보다 작은 영역은 무시됩니다.
- 화면의 줄 구조를 그대로 살려 복사하고, 특수기호를 일부러 지우지 않습니다.
- Shift를 누르지 않은 상태의 클릭이나 드래그에는 아무 영향을 주지 않습니다.

### 토스트 메시지

| 메시지 | 의미 |
| --- | --- |
| 인식 중… | 캡처가 끝나고 OCR이 진행 중 |
| 복사됨: … | 복사 성공 (앞 40자 미리보기) |
| 텍스트를 찾지 못했어요 | 선택 영역에서 글자를 찾지 못함 |
| 이 페이지는 캡처할 수 없어요 | 브라우저가 이 페이지의 캡처를 막음 |
| 인식에 실패했어요 | 그 밖의 오류 (OCR, 클립보드 등) |

## 알려진 한계

- 인식 모델의 문자 사전(한국어 + 영문/숫자/기본 기호)에 없는 글자(수학 기호, 화살표, 원문자, 이모지, 한자 등)는 인식되지 않거나 비슷한 글자로 바뀝니다.
- 검출된 글자 영역이 기울어져 있으면 축에 맞춘 사각형으로 잘라 인식하므로, 크게 기울어지거나 회전된 글자는 정확도가 떨어집니다.
- 인식 신뢰도가 낮은(0.5 미만) 영역은 결과에서 빠집니다.
- 처음 사용할 때는 모델을 불러오고 wasm을 초기화하느라 1~3초쯤 늦어집니다. WebAssembly 단일 스레드로 실행하므로(offscreen 문서는 cross-origin isolated가 아님) 큰 영역은 수 초가 걸릴 수 있습니다.
- 화면에 보이는 영역만 캡처하므로 스크롤해야 보이는 부분은 인식할 수 없습니다.
- `chrome://` 페이지, 크롬 웹스토어, 크롬 내장 PDF 뷰어에서는 동작하지 않습니다.

## 정확도 확인 (벤치마크)

```bash
node scripts/bench.mjs                 # tests/fixtures/*.png
node scripts/bench.mjs a.png b.png     # 원하는 PNG
```

확장과 동일한 파이프라인(`src/offscreen/paddle/engine.js`)을 onnxruntime-node로 실행해 복사될 텍스트를 그대로 출력합니다.

## 구조

```
manifest.json
src/content/selection.js          Shift+드래그, 선택 오버레이, 좌표 계산
src/content/toast.js              Shadow DOM 토스트
src/background/service-worker.js  탭 캡처, offscreen 문서 관리, 메시지 중계
src/offscreen/                    이미지 자르기 → OCR → 후처리 → 클립보드 쓰기
src/offscreen/paddle/             PaddleOCR 파이프라인 (검출 → 영역 자르기 → 인식 → 줄 묶기)
vendor/ort/                       onnxruntime-web 자산 (npm run fetch-vendor로 생성)
vendor/paddle/models/             PaddleOCR ONNX 모델과 문자 사전 (npm run fetch-vendor로 생성)
scripts/bench.mjs                 node(onnxruntime-node)로 같은 파이프라인을 돌려 정확도 비교
tests/                            순수 함수 테스트 (npm test)
```
