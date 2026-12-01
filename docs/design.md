# Dragthancopy — 설계 초안 (v0.1)

> **2026-12-01 갱신:** OCR 엔진은 Tesseract.js에서 PaddleOCR(onnxruntime-web)로 교체됨 — `docs/paddle-design.md` 참고. 아래의 Tesseract 관련 내용(OCR/후처리 절)은 기록용이며, 메시지 프로토콜·Content·Service Worker 절은 여전히 유효.

Shift + 드래그한 화면 영역을 캡처 → 로컬 OCR(Tesseract.js, kor+eng) → 클립보드에 바로 복사하는 Chrome 확장프로그램 (Manifest V3).

## 확정된 결정
- OCR: 로컬 Tesseract.js, 모든 자산(worker, wasm core, traineddata)을 확장 내부에 번들 (원격 코드/데이터 없음, 오프라인 동작)
- 언어: `kor+eng`
- 결과: 확인 없이 즉시 클립보드 복사 + 토스트 알림
- 특수기호: 문자 화이트리스트 없음, 후처리에서 기호 제거 금지
- 줄바꿈: 화면의 줄 구조 그대로 유지
- 구조: OCR과 클립보드 쓰기는 Offscreen Document에서 수행
- 범위 밖(v1): chrome:// 페이지, 크롬 내장 PDF 뷰어, DOM 텍스트 우선 추출, 언어 선택 UI

## 파일 구조 (소유자)
```
manifest.json                       [A]
src/content/selection.js            [A]  Shift+드래그, 오버레이, 좌표
src/content/toast.js                [A]  Shadow DOM 토스트
src/background/service-worker.js    [A]  캡처, offscreen 관리, 중계 (ES module)
src/offscreen/offscreen.html        [B]
src/offscreen/offscreen.js          [B]  메시지 수신 → crop → ocr → postprocess → clipboard
src/offscreen/crop.js               [B]  순수 함수 (ES module)
src/offscreen/ocr.js                [B]  Tesseract 워커 싱글턴
src/offscreen/postprocess.js        [B]  순수 함수 (ES module)
vendor/tesseract/                   [B]  tesseract.min.js, worker.min.js, core/*, lang/{kor,eng}.traineddata.gz
scripts/fetch-vendor.mjs            [B]  vendor 자산 복사/다운로드 스크립트
package.json, tests/                [B]  node --test 로 순수 함수 테스트
README.md                           [A]  설치(압축해제 로드), 사용법, 알려진 한계
```

## manifest.json 요구사항
- `manifest_version: 3`
- permissions: `offscreen`, `clipboardWrite`, `scripting`, `tabs`
- host_permissions: `<all_urls>` (captureVisibleTab에 필요 — Shift+드래그는 activeTab을 부여하지 않음)
- background: `{ "service_worker": "src/background/service-worker.js", "type": "module" }`
- content_scripts: matches `<all_urls>`, js `[src/content/toast.js, src/content/selection.js]`, run_at `document_idle`, all_frames false
- content_security_policy.extension_pages: `"script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"`
- web_accessible_resources: 불필요

## 메시지 프로토콜 (chrome.runtime 메시지, 모든 메시지는 `target` 필드로 수신자 구분)

1. Content → SW
   `{ target: 'sw', type: 'REGION_SELECTED', rect: {x, y, w, h}, viewportWidth }`
   - rect: 뷰포트 기준 CSS px (clientX/clientY 기반), viewportWidth = `window.innerWidth`
2. SW → Content (tabs.sendMessage, 즉시)
   `{ target: 'content', type: 'STATUS', status: 'working' }`  → "인식 중…" 토스트
3. SW → Offscreen
   `{ target: 'offscreen', type: 'OCR', dataUrl, rect, viewportWidth, requestId }`
4. Offscreen → SW (sendResponse로 응답; 핸들러는 `return true`로 비동기 응답)
   `{ ok: true, text }` | `{ ok: false, error: 'NO_TEXT' | 'OCR_FAILED' | 'CLIPBOARD_FAILED', message? }`
5. SW → Content
   `{ target: 'content', type: 'RESULT', ok, text?, error? }`

SW 실패 케이스: captureVisibleTab 실패 시 `{ok:false, error:'CAPTURE_FAILED'}`를 Content로 전송.

## Content 동작
- Shift 누른 상태 + 좌클릭 mousedown(capture 단계)에서 시작. `preventDefault` + `stopPropagation`.
- position:fixed 전체화면 오버레이(최상위 z-index 2147483647, cursor crosshair, user-select none) + 선택 사각형(반투명 파랑 테두리).
- Esc → 취소. mouseup에서 w<5 또는 h<5 이면 무시.
- 메시지 전송 전 오버레이 제거 후 `requestAnimationFrame` 2회 대기 (캡처에 사각형이 찍히지 않도록).
- 같은 페이지에서 진행 중 요청이 있으면 새 드래그 무시.
- toast.js는 `window.__dtcToast = { show(kind, text) }` 형태 전역 노출 (kind: 'working'|'success'|'error'). Shadow DOM, 화면 우하단, success/error는 2.5초 후 자동 숨김. success 문구: `복사됨: <앞 40자…>`. error 문구: NO_TEXT→"텍스트를 찾지 못했어요", CAPTURE_FAILED→"이 페이지는 캡처할 수 없어요", 기타→"인식에 실패했어요".

## Service Worker 동작
- `chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' })`
- offscreen 보장: `chrome.offscreen.createDocument({ url: 'src/offscreen/offscreen.html', reasons: ['CLIPBOARD','WORKERS'], justification: 'OCR and clipboard write' })`. 이미 있으면 재사용 (`chrome.runtime.getContexts` 로 확인, 동시 생성 경쟁은 진행 중 Promise 공유로 방지).

## Offscreen / OCR
- offscreen.html은 `vendor/tesseract/tesseract.min.js`(전역 `Tesseract`)를 classic script로 로드한 후 `offscreen.js`를 module로 로드.
- 워커: `Tesseract.createWorker('kor+eng', 1 /* LSTM */, { workerPath, corePath, langPath, gzip: true, cacheMethod: 'none', workerBlobURL: false })` — 모든 경로는 `chrome.runtime.getURL('vendor/tesseract/...')`. 최초 1회 생성 후 재사용.
- 파라미터: `tessedit_pageseg_mode = 6` (단일 텍스트 블록), `preserve_interword_spaces = '1'`.
- crop.js: `scale = imageWidth / viewportWidth`; 소스 영역을 이미지 경계로 클램프; 결과 높이가 작으면 업스케일 (목표: 크롭 높이가 < 100px 이면 2~3배, 최대 3배); 그레이스케일 변환. OffscreenCanvas 사용. 좌표 계산은 별도 순수 함수 `computeCropRect(rect, viewportWidth, imageW, imageH)`로 분리해 테스트.
- 클립보드: 숨김 textarea에 값 설정 → select → `document.execCommand('copy')`. 실패 시 CLIPBOARD_FAILED.

## 후처리 (postprocess.js) — 줄/단어 bbox 기반
입력: Tesseract 결과의 lines(각 line의 words: `{text, bbox:{x0,y0,x1,y1}}`). 출력: 문자열.
1. 각 줄에서 인접 단어 사이 간격 `gap = next.x0 - cur.x1` 계산. 줄 높이 h = 단어 bbox 높이 중앙값.
   - 두 단어 경계가 모두 한글(앞 단어 마지막 글자, 뒷 단어 첫 글자가 `[가-힣]`)이고 `gap < 0.35 * h` → 공백 없이 붙임 (Tesseract의 음절 사이 가짜 공백 제거)
   - 그 외 → 공백 1개
2. 줄은 `\n`으로 연결, 각 줄 끝 공백 제거, 앞뒤 빈 줄 제거.
3. 기호/문장부호는 절대 삭제하지 않음. 정규화는 NFC만 적용.
4. 결과가 공백뿐이면 NO_TEXT.
- 순수 함수 `formatLines(lines)` export, 테스트 케이스 포함 (음절 분리 붙이기, 정상 띄어쓰기 유지, 영문 유지, 기호 유지, 줄바꿈 유지).

## 알려진 한계 (README에 기재)
- 수학 기호, 화살표, 원문자, 이모지 등은 인식 정확도가 낮음
- 첫 사용 시 언어 데이터 로딩으로 1~3초 지연
- 보이는 영역만 캡처 (스크롤 밖 영역 불가)
- chrome://, 크롬 웹스토어, 내장 PDF 뷰어에서는 동작 안 함
