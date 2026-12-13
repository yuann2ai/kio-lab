# file-share

비공개 임시 파일 공유 (Cloudflare Workers + D1, 파일은 S3 호환 저장소 — 배포본은 Oracle Object Storage, 로컬은 R2 시뮬레이터)

- 업로드·목록·삭제: 공용 비밀번호로 로그인한 사람만
- 다운로드: 링크를 아는 사람 누구나
- 파일당 1GB, 전체 8GiB, 7일 뒤 삭제 (`src/index.js` 상단에서 변경)
- 이어올리기: 업로드가 끊겨도 같은 파일을 다시 선택하면 빠진 조각만 올림 (마지막 조각 업로드 후 24시간 이내, 같은 브라우저에서)
- 업로드는 20MB 조각을 4개씩 동시에 올리고, 진행률·속도·남은 시간을 보여 준다. 저장 공간 사용량도 표시 (`/api/files`의 `used`·`limit`)
- 다운로드는 이어받기(Range 요청, 206) 지원
- 상태 점검 `GET /api/health`: D1과 파일 저장소에 실제로 접근해 `{"ok":true,...}` (실패 시 503). 로그인 불필요, 저장소 요청 수를 아끼려고 60초 캐시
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

## 배포 (https://files.ya100.shop)

`wrangler.jsonc` 최상위 설정이 배포용이다 (커스텀 도메인, S3 변수). 로컬 개발은 `env.local`(R2 시뮬레이터)을 쓴다.

    npx wrangler d1 create file-share --location apac   # 출력된 ID를 wrangler.jsonc 두 곳에 입력
    npx wrangler d1 execute file-share --remote --file=schema.sql
    npx wrangler deploy
    npx wrangler secret bulk <비밀값 JSON>   # UPLOAD_PASSWORD, SESSION_SECRET, TURNSTILE_SECRET_KEY, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY

### 파일 저장소 (S3 호환)

`src/storage.js`가 R2 바인딩과 같은 메서드를 S3 API로 구현한다. `S3_ENDPOINT`가 있으면 S3, 없으면 `env.FILES`(R2).

- vars: `S3_ENDPOINT`(path-style, 예 `https://<namespace>.compat.objectstorage.ap-tokyo-1.oraclecloud.com`), `S3_REGION`, `S3_BUCKET`
- secret: `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (Oracle에서는 Customer Secret Key)
- 조각 업로드 본문은 해시하지 않는다(`UNSIGNED-PAYLOAD`) — Worker 무료 CPU 10ms 절약. 본문은 `FixedLengthStream`으로 길이를 고정해 보낸다.
- 버킷 수명 주기 규칙(예: 9일 뒤 삭제, 미완료 업로드 2일 뒤 취소)을 걸어 두면 예약 정리가 실패해도 쌓이지 않는다. Oracle은 이 규칙을 쓰려면 `objectstorage-<region>` 서비스에 권한 정책이 필요하다.
- 실제 저장소로 로컬 테스트: `.dev.vars`에 S3 키 2개를 잠깐 넣고 `npx wrangler dev --test-scheduled` (env 없이) → `npm test`. 끝나면 키를 지운다.

## Turnstile 설정 (실제 서비스에 올릴 때)

지금 `wrangler.jsonc`의 `TURNSTILE_SITE_KEY`와 `.dev.vars`의 `TURNSTILE_SECRET_KEY`는 Cloudflare가 공개한
"항상 통과" 테스트용 키라서, 배포해도 로그인 화면은 뜨지만 사람 확인은 실질적으로 동작하지 않는다.

1. [Cloudflare 대시보드 → Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile)에서 위젯을 하나 만든다.
2. 발급된 **Site Key**를 `wrangler.jsonc`의 `vars.TURNSTILE_SITE_KEY`에 넣는다 (공개값, 커밋해도 안전).
3. 발급된 **Secret Key**는 `npx wrangler secret put TURNSTILE_SECRET_KEY`로 등록한다 (절대 커밋 금지).

## 아직 없는 것

이어받기, 사용자별 계정, 파일별 비밀번호, 다운로드 횟수 제한, 종단간 암호화
