# file-share

비공개 임시 파일 공유 (Cloudflare Workers + D1, 파일은 S3 호환 저장소 — 배포본은 Oracle Object Storage, 로컬은 R2 시뮬레이터)

- 업로드·목록·삭제: 공용 비밀번호로 로그인한 사람만
- 공유 페이지(`/f/<id>`, `/c/<id>`)와 다운로드(`/d/<id>`): 링크를 아는 사람 누구나
- 컬렉션(`/c/<id>`): 여러 파일·폴더를 링크 하나로 공유 (컬렉션당 최대 200개, `POST /api/collections`, `POST /api/uploads`의 `collection`·`path`, `DELETE /api/collections/<id>`)
- 파일당 1GB, 전체 8GiB, 보관 기간 1·3·7일 선택 (기본 7일, `POST /api/uploads`의 `days`)
- 이어올리기: 업로드가 끊겨도 같은 파일을 다시 선택하면 빠진 조각만 올림 (마지막 조각 업로드 후 24시간 이내, 같은 브라우저에서)
- 업로드는 20MB 조각을 4개씩 동시에 올리고, 진행률·속도·남은 시간을 보여 준다. 저장 공간 사용량(`used`·`limit`)과 파일별 생성 시각(`created_at`)·다운로드 횟수(`downloads`)도 반환한다.
- 다운로드는 이어받기(Range 요청, 206) 지원. Range가 없거나 0바이트부터 시작하는 GET 요청만 `downloads`를 1 증가시킨다. 로그인한 사람(올린 사람)이 받는 것은 세지 않는다.
- 다운로드 횟수 제한 (단일 파일만): `POST /api/uploads`의 `maxDownloads`(1·3·5·10, 없으면 제한 없음. 화면에는 1·3·10회). 남은 횟수 확인과 차감을 한 SQL 문으로 처리해 동시에 받아도 넘지 않는다. 다 쓰면 처음부터 받는 요청은 410, 이어받기(중간부터)는 1시간 유예 뒤 파일이 만료된다. 횟수를 다 쓰기 전에는 중간부터 받는 요청이 횟수에 안 들어가므로, 엄격한 1회 보장(DRM)이 아니라 편의 기능이다.
- 공유 링크 QR 코드: 목록의 QR 버튼 (브라우저에서 생성, `public/vendor/qrcode.js` — qrcode-generator 1.4.4, MIT)
- 로그인 화면의 Turnstile은 `appearance: interaction-only`라 평소엔 보이지 않고, 확인이 필요할 때만 체크박스가 뜬다.
- 목록 `GET /api/files`: 로그인 필요, `{ files, collections, used, limit, maxFile }` 반환 (`files`는 단일 파일만이며 `max_downloads` 포함, `collections`는 ready 파일이 있는 컬렉션별 `{ id, title, created_at, expires_at, count, size, downloads }`)
- 공개 파일 정보 `GET /api/public/<id>`: 로그인 없이 `{ name, size, expires_at }` 조회 (횟수 제한이 있으면 `remaining` 추가) (없거나 만료되면 404, `Cache-Control: no-store`, `X-Robots-Tag: noindex`)
- 공개 컬렉션 정보 `GET /api/public/c/<id>`: 로그인 없이 `{ title, expires_at, files: [{ id, path, name, size }] }` 조회 (`path` 순 정렬, 없거나 만료·빈 컬렉션이면 404, `Cache-Control: no-store`, `X-Robots-Tag: noindex`)
- 공유 페이지 `GET /f/<id>`·`GET /c/<id>`: 로그인 없이 각각 `public/share.html`, `public/collection.html` 반환 (잘못된 id는 404)
- 상태 점검 `GET /api/health`: D1과 파일 저장소에 실제로 접근해 `{"ok":true,...}` (실패 시 503). 로그인 불필요, 저장소 요청 수를 아끼려고 60초 캐시. `usedPct`는 저장 공간 사용률을 10% 단위로 내린 값(정확한 값은 `GET /api/files`)
- 변경 내역: [RELEASE_NOTES.md](RELEASE_NOTES.md)
- 로그인 화면에 Cloudflare Turnstile(사람 확인)과 IP당 15분 10회 제한 적용

## 로컬 실행

`.dev.vars` 파일을 만든다 (git에 올리지 않음).

    UPLOAD_PASSWORD="길고 추측하기 어려운 값"
    SESSION_SECRET="무작위 32자 이상"
    # 로컬 개발은 Cloudflare의 "항상 통과" 테스트용 키로 충분 (아래 "Turnstile 설정" 참고)
    TURNSTILE_SECRET_KEY="1x0000000000000000000000000000000AA"

    npm install
    npm run db:local   # 새 DB를 만들 때만 (이어서 아래 "DB 마이그레이션"의 기록 단계)
    npx wrangler d1 migrations apply file-share --local --env local   # 기존 로컬 DB 업그레이드 시
    npm run dev      # http://localhost:8787
    npm test         # 다른 터미널에서

### DB 마이그레이션

`migrations/`의 적용 여부는 DB의 `d1_migrations` 테이블에 기록된다. 기존 DB는 `migrations apply`로만 올린다. 파일을 `d1 execute --file`로 직접 실행하면 기록이 남지 않아, 다음 `apply`가 컬럼 중복 오류로 실패한다.

`schema.sql`로 새로 만든 DB는 마이그레이션 내용이 이미 들어 있으므로, 실행하지 않고 적용된 것으로 기록만 한다. `VALUES`에는 그때 `migrations/`에 있는 파일 이름을 모두 적는다 (원격은 `--local --env local` 대신 `--remote`).

    npx wrangler d1 migrations list file-share --local --env local   # 기록 테이블이 없으면 만들어진다
    npx wrangler d1 execute file-share --local --env local --command "INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0002_release2.sql'), ('0003_collections.sql'), ('0004_download_limit.sql')"

## 배포 (https://files.ya100.shop)

`wrangler.jsonc` 최상위 설정이 배포용이다 (커스텀 도메인, S3 변수). 로컬 개발은 `env.local`(R2 시뮬레이터)을 쓴다.

    npx wrangler d1 create file-share --location apac   # 출력된 ID를 wrangler.jsonc 두 곳에 입력
    npx wrangler d1 execute file-share --remote --file=schema.sql   # 신규 설치 (이어서 위 "DB 마이그레이션"의 기록 단계)
    npx wrangler d1 migrations apply file-share --remote   # 기존 배포본 업그레이드 시, 배포 전에
    npx wrangler deploy
    npx wrangler secret bulk <비밀값 JSON>   # UPLOAD_PASSWORD, SESSION_SECRET, TURNSTILE_SECRET_KEY, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY

### 파일 저장소 (S3 호환)

`src/storage.js`가 R2 바인딩과 같은 메서드를 S3 API로 구현한다. `S3_ENDPOINT`가 있으면 S3, 없으면 `env.FILES`(R2).

- vars: `S3_ENDPOINT`(path-style, 예 `https://<namespace>.compat.objectstorage.ap-tokyo-1.oraclecloud.com`), `S3_REGION`, `S3_BUCKET`
- secret: `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (Oracle에서는 Customer Secret Key)
- 조각 업로드 본문은 해시하지 않는다(`UNSIGNED-PAYLOAD`) — Worker 무료 CPU 10ms 절약. 본문은 `FixedLengthStream`으로 길이를 고정해 보낸다.
- 버킷 수명 주기 규칙(예: 9일 뒤 삭제, 미완료 업로드 2일 뒤 취소)을 걸어 두면 예약 정리가 실패해도 쌓이지 않는다. Oracle은 이 규칙을 쓰려면 `objectstorage-<region>` 서비스에 권한 정책이 필요하다.
- 실제 저장소로 로컬 테스트: `.dev.vars`에 S3 키 2개를 잠깐 넣고 `npx wrangler dev --test-scheduled` (env 없이) → `npm test`. 끝나면 키를 지운다.

## Turnstile 설정

- 배포본: `wrangler.jsonc` 최상위 `vars`에 실제 위젯 `file-share`(허용 도메인 `files.ya100.shop`)의 Site Key가 들어 있다. Secret Key는 Worker secret이다.
- 로컬: `env.local`의 Site Key와 `.dev.vars`의 Secret Key는 Cloudflare가 공개한 "항상 통과" 테스트용 키라서 실제로 사람을 확인하지는 않는다.

다른 도메인에 새로 배포할 때:

1. [Cloudflare 대시보드 → Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile)에서 위젯을 하나 만든다.
2. 발급된 **Site Key**를 `wrangler.jsonc` 최상위의 `vars.TURNSTILE_SITE_KEY`에 넣는다 (공개값, 커밋해도 안전).
3. 발급된 **Secret Key**는 `npx wrangler secret put TURNSTILE_SECRET_KEY`로 등록한다 (절대 커밋 금지).

## 아직 없는 것

사용자별 계정, 파일별 비밀번호, 다운로드 횟수 제한, 종단간 암호화
