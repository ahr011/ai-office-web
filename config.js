/**
 * AI 비서실 대시보드 설정.
 *
 * 여기에는 비밀값을 절대 넣지 않습니다. 아래 두 값은 공개되어도 되는
 * 식별자·주소입니다. RELAY_SHARED_KEY, SESSION_SECRET, 비밀번호 등은
 * 서버(Render 환경변수)와 사용자 금고에만 둡니다.
 *
 * 1) GOOGLE_CLIENT_ID — Google Cloud Console → API 및 서비스 → 사용자 인증 정보
 *    에서 만든 OAuth 2.0 웹 클라이언트 ID. 예:
 *    "1234567890-abcdefghijklmnop.apps.googleusercontent.com"
 * 2) RELAY_URL — Render에 배포한 ai-office-relay 주소. 끝에 / 를 붙이지 않습니다.
 *    예: "https://ai-office-relay.onrender.com"
 *
 * 두 값이 비어 있으면 대시보드가 무엇을 채워야 하는지 안내만 보여 줍니다.
 */
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "829764314626-gjvas3g0jcteg6unmjsnblu6arfgqgsb.apps.googleusercontent.com",
  RELAY_URL: "https://ai-office-relay-nith.onrender.com",
};
