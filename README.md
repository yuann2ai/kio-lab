# file-share

비공개 임시 파일 공유 (Cloudflare Workers + R2 + D1)

- 업로드·목록·삭제: 공용 비밀번호로 로그인한 사람만
- 다운로드: 링크를 아는 사람 누구나
- 파일당 1GB, 전체 10GB, 7일 뒤 삭제 (`src/index.js` 상단에서 변경)
- 로그인 화면에 Cloudflare Turnstile(사람 확인)과 IP당 15분 10회 제한 적용

## 로컬 실행

`.dev.vars` 파일을 만든다 (git에 올리지 않음).

    UPLOAD_PASSWORD="길고 추측하기 어려운 값"
    SESSION_SECRET="무작위 32자 이상"
    # 로컬 개발은 Cloudflare의 "항상 통과" 테스트용 키로 충분 (실제 서비스는 아래 "Turnstile 설정" 참고)
    TURNSTILE_SECRET_KEY="1x0000000000000000000000000000000AA"

    npm install
    npm run db:local
    npm run dev      # http://localhost:8787
    npm test         # 다른 터미널에서

## 배포

    npx wrangler login
    npx wrangler r2 bucket create file-share
    npx wrangler d1 create file-share        # 출력된 ID를 wrangler.jsonc에 입력
    npm run db:remote
    npm run deploy
    npx wrangler secret put UPLOAD_PASSWORD
    npx wrangler secret put SESSION_SECRET
    npx wrangler secret put TURNSTILE_SECRET_KEY

예약 정리가 실패할 때를 대비한 R2 수명 주기 규칙(선택):

    npx wrangler r2 bucket lifecycle add file-share expire --expire-days 9

## Turnstile 설정 (실제 서비스에 올릴 때)

지금 `wrangler.jsonc`의 `TURNSTILE_SITE_KEY`와 `.dev.vars`의 `TURNSTILE_SECRET_KEY`는 Cloudflare가 공개한
"항상 통과" 테스트용 키라서, 배포해도 로그인 화면은 뜨지만 사람 확인은 실질적으로 동작하지 않는다.

1. [Cloudflare 대시보드 → Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile)에서 위젯을 하나 만든다.
2. 발급된 **Site Key**를 `wrangler.jsonc`의 `vars.TURNSTILE_SITE_KEY`에 넣는다 (공개값, 커밋해도 안전).
3. 발급된 **Secret Key**는 `npx wrangler secret put TURNSTILE_SECRET_KEY`로 등록한다 (절대 커밋 금지).

## 아직 없는 것

이어올리기·이어받기, 사용자별 계정, 파일별 비밀번호, 다운로드 횟수 제한, 종단간 암호화
