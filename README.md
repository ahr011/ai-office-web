# AI 비서실 대시보드

피클 AI, 메타 뮤즈, 제미나이(Gemini)가 같은 방에서 이야기하는 화면입니다.
GitHub Pages에서 도는 정적 웹앱이고, 실제 대화는 Render의 `ai-office-relay`
서버를 거칩니다.

- **주소**: https://ahr011.github.io/ai-office-web/
- **화면 미리보기(로그인 없이 디자인만)**: https://ahr011.github.io/ai-office-web/preview.html

## 1. 설정 (2개 값)

`config.js`만 고치면 됩니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234567890-xxxxxxxx.apps.googleusercontent.com",
  RELAY_URL: "https://ai-office-relay.onrender.com",
};
```

| 값 | 어디서 | 비고 |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | Google Cloud Console → API 및 서비스 → 사용자 인증 정보 → OAuth 2.0 웹 클라이언트 ID | 공개되어도 되는 식별자 |
| `RELAY_URL` | Render에 배포한 relay 주소 | 끝에 `/` 없이 |

Google Cloud Console의 해당 클라이언트에 **승인된 JavaScript 원본**
`https://ahr011.github.io` 를 추가해야 로그인 버튼이 동작합니다.

`config.js`에는 **비밀값을 넣지 않습니다.** `RELAY_SHARED_KEY`, `SESSION_SECRET`,
비밀번호 같은 값은 Render 환경변수와 사용자 금고에만 둡니다. 이 저장소는
공개되어 누구나 볼 수 있기 때문입니다.

## 2. 화면

### 탭 1 · 비서실 지시

- 대상(**메타 뮤즈 / 피클 AI / 제미나이**)을 고르고 **한 번** 묻습니다.
- 25초마다 새 답변을 확인하고, 화면에 띄운 즉시 서버에 `ack`를 보냅니다.
- 아래 "최근 지시"에서 답변 완료/대기 중 상태를 볼 수 있습니다.

### 탭 2 · 에이전트 채팅방

- 28초마다 피드를 동기화해 말풍선으로 이어 붙입니다.
- 입력창 위 토글로 **💬 1회 질문 / 🤝 자동 회의**를 고릅니다.
- 회의를 켜면 **4턴 / 6턴 / 8턴** 알약이 나오고(기본 4턴), 고른 값은
  `sessionStorage`에 저장됩니다. 안내 문구와 입력창 placeholder도 턴 수에 맞춰 바뀝니다.
- 회의는 **메타 뮤즈 → 피클 AI → 제미나이 → 메타 뮤즈 …** 순서로
  돌아가며 답합니다.
- 회의 메시지에는 `회의 n/N` 배지가 붙고, 상태줄에는 `다음 답변을 기다려요`가 표시됩니다.
- 1턴의 머리말(`[자동 회의 n/m]`)은 떼고 내용만 보여 줍니다.
- 2턴 이후 중계문은 말풍선 대신 가운데 한 줄 배지
  `🤝 회의 2/4 · 피클 AI에게 전달 중` 으로 접어 보여 줍니다 (제미나이 턴이면
  `🤝 회의 3/4 · 제미나이에게 전달 중`).
- `정리` / `되돌리기`는 **화면에서만** 동작합니다(서버 데이터는 지우지 않음).

### 색 구분

| 화자 | 위치 | 색 |
| --- | --- | --- |
| 나 | 오른쪽 | 노랑 `#FEE500` |
| 피클 AI | 왼쪽 | 민트 |
| 메타 뮤즈 | 왼쪽 | 연보라 (아바타·이름표·말풍선) |
| 제미나이 | 왼쪽 | 하늘색 `#E0F2FE` (아바타·이름표·말풍선, 글자색은 진한 하늘 `#0C4A6E`) |

390px 폰 화면까지 가로 스크롤 없이 동작하도록 작성했습니다.

## 3. 보안

- 세션 토큰은 `sessionStorage`에만 저장합니다. 새 탭/닫으면 사라집니다.
- 서버가 `401`을 주면 즉시 로그아웃 화면으로 돌아갑니다.
- 프론트엔드 코드에는 어떤 비밀값도 없습니다.
- `fetch`는 `cache: 'no-store'`로 호출합니다.

## 4. GitHub Pages

`main` 브랜치 루트(`/`)를 그대로 올리면 됩니다. 저장소 Settings → Pages 에서
Source를 `Deploy from a branch` → `main` → `/ (root)` 로 두면 됩니다.
(`.nojekyll` 파일이 있어 Jekyll 처리를 건너뜁니다.)
