import { storage } from './storage.js';

const MAX_FILE = 1024 ** 3;            // 파일당 1GB
const MAX_TOTAL = 8 * 1024 ** 3;       // 전체 저장 상한 8GiB (Oracle Object Storage 무료 Standard 10GB 안쪽)
const MAX_COLLECTION_FILES = 200;      // 컬렉션당 최대 파일 수
const CLEANUP_BATCH = 20;            // 요청/cron 1회당 저장소 삭제 최대 파일 수 (Workers 무료 플랜 50 서브요청 제한 이내)
const PART = 20 * 1024 ** 2;           // 조각 크기
const TTL = 7 * 24 * 3600;             // 보관 7일
const MAX_DOWNLOAD_CHOICES = [1, 3, 5, 10]; // 다운로드 횟수 제한 선택지
const LIMIT_GRACE = 3600;              // 횟수를 다 쓴 뒤 이어받기용으로 남겨 두는 시간
const PENDING_TTL = 24 * 3600;         // 미완료 업로드 정리
const SESSION_TTL = 12 * 3600;
const LOGIN_WINDOW = 15 * 60;
const LOGIN_LIMIT = 10;

const now = () => Math.floor(Date.now() / 1000);
const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const fail = (status, error) => json({ error }, status);
const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 서명에 비밀번호를 섞어, 비밀번호를 바꾸면 기존 세션이 모두 끊긴다
const sign = (env, exp) => hmac(env.SESSION_SECRET, `${exp}.${env.UPLOAD_PASSWORD}`);

async function verifyTurnstile(env, token, ip) {
  if (!token) return false;
  const body = new FormData();
  body.append('secret', env.TURNSTILE_SECRET_KEY);
  body.append('response', token);
  if (ip) body.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
  const data = await res.json().catch(() => ({}));
  return data.success === true;
}

async function loggedIn(request, env) {
  const m = /(?:^|;\s*)session=(\d+)\.([\w-]+)/.exec(request.headers.get('Cookie') || '');
  return !!m && Number(m[1]) > now() && same(m[2], await sign(env, m[1]));
}

function cookie(url, value, maxAge) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

async function login(request, env, url) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const t = now();
  const [, , count] = await env.DB.batch([
    env.DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(t - LOGIN_WINDOW),
    env.DB.prepare('INSERT INTO login_attempts (ip, at) VALUES (?, ?)').bind(ip, t),
    env.DB.prepare('SELECT COUNT(*) AS c FROM login_attempts WHERE ip = ?').bind(ip),
  ]);
  if (count.results[0].c > LOGIN_LIMIT) return fail(429, '로그인 시도가 너무 많습니다. 15분 뒤에 다시 시도하세요.');

  const body = await request.json().catch(() => null);
  if (!(await verifyTurnstile(env, body?.token, ip))) return fail(403, '사람 확인에 실패했습니다. 다시 시도하세요.');

  const given = await hmac(env.SESSION_SECRET, String(body?.password ?? ''));
  if (!same(given, await hmac(env.SESSION_SECRET, env.UPLOAD_PASSWORD))) return fail(401, '비밀번호가 틀렸습니다.');

  await env.DB.prepare('DELETE FROM login_attempts WHERE ip = ?').bind(ip).run();
  const exp = t + SESSION_TTL;
  return json({ ok: true }, 200, { 'Set-Cookie': cookie(url, `${exp}.${await sign(env, exp)}`, SESSION_TTL) });
}

function isValidPath(p) {
  if (typeof p !== 'string' || p.length < 1 || p.length > 512) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(p)) return false;
  if (p.startsWith('/') || p.endsWith('/')) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

async function createCollection(request, env) {
  const body = await request.json().catch(() => null);
  const title = typeof body?.title === 'string' ? body.title.trim().toWellFormed() : '';
  if (!title || title.length > 200 || /[\u0000-\u001f\u007f]/.test(title)) {
    return fail(400, '컬렉션 이름이 올바르지 않습니다.');
  }
  const days = body?.days === undefined ? 7 : body.days;
  if (![1, 3, 7].includes(days)) return fail(400, '보관 기간은 1, 3, 7일 중 하나여야 합니다.');

  const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const t = now();
  const expiresAt = t + days * 86400;
  await env.DB.prepare('INSERT INTO collections (id, title, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(id, title, t, expiresAt)
    .run();
  return json({ id }, 201);
}

async function createUpload(request, env) {
  const body = await request.json().catch(() => null);
  const size = body?.size;
  const hasCollection = body?.collection !== undefined && body?.collection !== null;
  let name, collectionId = null, filePath = null, ttl = null, maxDownloads = null, pendingExp;
  const t = now();

  if (hasCollection) {
    if (!Number.isInteger(size) || size <= 0) return fail(400, '파일 정보가 올바르지 않습니다. (빈 파일은 불가)');
    if (!isValidPath(body?.path)) return fail(400, '파일 경로가 올바르지 않습니다.');
    if (size > MAX_FILE) return fail(413, '파일은 1GB까지 올릴 수 있습니다.');
    filePath = body.path.toWellFormed();
    name = filePath.split('/').at(-1).slice(0, 200);
    collectionId = typeof body.collection === 'string' && /^[\w-]{22}$/.test(body.collection) ? body.collection : null;
    if (!collectionId) return fail(404, '컬렉션이 없거나 만료되었습니다.');
    const col = await env.DB.prepare('SELECT id, expires_at FROM collections WHERE id = ? AND expires_at > ?').bind(collectionId, t).first();
    if (!col) return fail(404, '컬렉션이 없거나 만료되었습니다.');
    pendingExp = Math.min(t + PENDING_TTL, col.expires_at);
  } else {
    name = String(body?.name ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200).toWellFormed();
    if (!name || !Number.isInteger(size) || size <= 0) return fail(400, '파일 정보가 올바르지 않습니다. (빈 파일은 불가)');
    if (size > MAX_FILE) return fail(413, '파일은 1GB까지 올릴 수 있습니다.');
    const days = body?.days === undefined ? 7 : body.days;
    if (![1, 3, 7].includes(days)) return fail(400, '보관 기간은 1, 3, 7일 중 하나여야 합니다.');
    ttl = days * 24 * 3600;
    // 다운로드 횟수 제한 (단일 파일만). null = 제한 없음
    maxDownloads = body?.maxDownloads ?? null;
    if (maxDownloads !== null && !MAX_DOWNLOAD_CHOICES.includes(maxDownloads)) {
      return fail(400, `다운로드 횟수 제한은 ${MAX_DOWNLOAD_CHOICES.join(', ')}회 또는 제한 없음 중 하나여야 합니다.`);
    }
    pendingExp = t + PENDING_TTL;
  }

  const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
  // 상한 확인과 용량 예약을 한 문장으로 처리 (동시 업로드 대비)
  const res = await env.DB.prepare(
    `INSERT INTO files (id, name, size, created_at, expires_at, ttl, collection_id, path, max_downloads)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?11
     WHERE (SELECT COALESCE(SUM(size), 0) FROM files) + ?3 <= ?9
       AND (?7 IS NULL OR (
         EXISTS (SELECT 1 FROM collections WHERE id = ?7 AND expires_at > ?4)
         AND (SELECT COUNT(*) FROM files WHERE collection_id = ?7) < ?10
       ))`
  ).bind(id, name, size, t, pendingExp, ttl, collectionId, filePath, MAX_TOTAL, MAX_COLLECTION_FILES, maxDownloads).run();
  if (!res.meta.changes) {
    if (collectionId) {
      const cur = await env.DB.prepare('SELECT id FROM collections WHERE id = ? AND expires_at > ?').bind(collectionId, t).first();
      if (!cur) return fail(404, '컬렉션이 없거나 만료되었습니다.');
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM files WHERE collection_id = ?').bind(collectionId).first();
      if (cnt && cnt.c >= MAX_COLLECTION_FILES) return fail(400, `컬렉션당 파일은 최대 ${MAX_COLLECTION_FILES}개입니다.`);
    }
    return fail(507, '전체 저장 공간이 가득 찼습니다.');
  }

  const upload = await storage(env).createMultipartUpload(id);
  await env.DB.prepare('UPDATE files SET upload_id = ? WHERE id = ?').bind(upload.uploadId, id).run();
  return json({ id, partSize: PART }, 201);
}

const pending = (env, id) =>
  env.DB.prepare('SELECT * FROM files WHERE id = ? AND ready = 0 AND expires_at > ?').bind(id, now()).first();

async function uploadPart(request, env, id, n) {
  const file = await pending(env, id);
  if (!file) return fail(404, '업로드를 찾을 수 없습니다.');
  const total = Math.ceil(file.size / PART);
  if (n < 1 || n > total) return fail(400, '조각 번호가 올바르지 않습니다.');
  const expected = n === total ? file.size - PART * (total - 1) : PART;
  if (Number(request.headers.get('Content-Length')) !== expected) return fail(400, '조각 크기가 올바르지 않습니다.');

  // 길이가 고정된 스트림으로 넘긴다 (S3 UploadPart는 Content-Length가 필요해서 chunked 전송이 안 된다)
  const body = request.body.pipeThrough(new FixedLengthStream(expected));
  const part = await storage(env).resumeMultipartUpload(id, file.upload_id).uploadPart(n, body);
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO parts (file_id, n, etag) VALUES (?, ?, ?)').bind(id, n, part.etag),
    // 조각이 올라올 때마다 미완료 업로드의 정리 시점을 뒤로 민다 (이어올리기 가능 기간 연장)
    env.DB.prepare('UPDATE files SET expires_at = ? WHERE id = ? AND ready = 0').bind(now() + PENDING_TTL, id),
  ]);
  return json({ ok: true });
}

// 이어올리기용: 이미 올라간 조각 번호를 알려준다. 이미 완료된 업로드면 ready: true
async function uploadStatus(env, id) {
  const file = await env.DB.prepare('SELECT ready FROM files WHERE id = ? AND expires_at > ?').bind(id, now()).first();
  if (!file) return fail(404, '업로드를 찾을 수 없습니다.');
  if (file.ready) return json({ ready: true, path: `/d/${id}` });
  const { results } = await env.DB.prepare('SELECT n FROM parts WHERE file_id = ? ORDER BY n').bind(id).all();
  return json({ ready: false, partSize: PART, uploaded: results.map((r) => r.n) });
}

async function completeUpload(env, id) {
  const file = await pending(env, id);
  if (!file) return fail(404, '업로드를 찾을 수 없습니다.');
  const { results } = await env.DB.prepare('SELECT n AS partNumber, etag FROM parts WHERE file_id = ? ORDER BY n').bind(id).all();
  if (results.length !== Math.ceil(file.size / PART)) return fail(409, '아직 올라오지 않은 조각이 있습니다.');

  let expiresAt = now() + (file.ttl ?? TTL);
  if (file.collection_id) {
    const col = await env.DB.prepare('SELECT expires_at FROM collections WHERE id = ? AND expires_at > ?')
      .bind(file.collection_id, now())
      .first();
    if (!col) return fail(404, '컬렉션이 없거나 만료되었습니다.');
    expiresAt = col.expires_at;
  }

  const object = await storage(env).resumeMultipartUpload(id, file.upload_id).complete(results);
  if (object.size !== file.size) {
    await remove(env, { ...file, ready: 1 });
    return fail(400, '파일 크기가 일치하지 않습니다.');
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE files SET ready = 1, upload_id = NULL, expires_at = ? WHERE id = ?').bind(expiresAt, id),
    env.DB.prepare('DELETE FROM parts WHERE file_id = ?').bind(id),
  ]);
  return json({ ok: true, path: `/d/${id}` });
}

async function remove(env, file) {
  if (!file.ready && file.upload_id) {
    // 이미 완료되었거나 중단된 업로드면 abort가 실패할 수 있다. 객체 삭제는 계속 진행
    await storage(env).resumeMultipartUpload(file.id, file.upload_id).abort().catch(() => {});
  }
  await storage(env).delete(file.id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM parts WHERE file_id = ?').bind(file.id),
    env.DB.prepare('DELETE FROM files WHERE id = ?').bind(file.id),
  ]);
}

async function removeCollectionFiles(env, collectionId, { limit = MAX_COLLECTION_FILES, tolerateErrors = false } = {}) {
  const { results } = await env.DB.prepare('SELECT * FROM files WHERE collection_id = ? LIMIT ?').bind(collectionId, limit).all();
  for (let i = 0; i < results.length; i += 10) {
    const batch = results.slice(i, i + 10).map((file) => remove(env, file));
    if (!tolerateErrors) {
      await Promise.all(batch);
    } else {
      const settled = await Promise.allSettled(batch);
      for (const r of settled) {
        if (r.status === 'rejected') console.error('collection file cleanup failed', collectionId, r.reason);
      }
    }
  }
  return results.length;
}

// Range 헤더 해석 (단일 구간만). 없거나 해석할 수 없으면 null → 전체 전송, 범위 밖이면 'invalid'
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') {
    // bytes=-N : 마지막 N바이트
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { offset: start, length: end - start + 1 };
}

const gone = () =>
  new Response('다운로드 횟수를 모두 사용했습니다.', { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' } });

const notFound = () =>
  new Response('파일이 없거나 만료되었습니다.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

async function download(request, env, ctx, id) {
  const file = await env.DB.prepare('SELECT * FROM files WHERE id = ? AND ready = 1 AND expires_at > ?').bind(id, now()).first();
  if (!file) return notFound();
  const range = parseRange(request.headers.get('Range'), file.size);
  if (range === 'invalid') {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${file.size}`, 'Accept-Ranges': 'bytes' } });
  }
  const counted = !range || range.offset === 0;
  // 올린 사람(로그인 상태)이 받는 것은 횟수에 넣지 않는다
  const owner = await loggedIn(request, env);
  const limited = file.max_downloads !== null && !owner;
  const object = await storage(env).get(id, range ? { range } : {});
  if (!object) return notFound();
  if (limited && counted) {
    // 남은 횟수 확인과 차감을 한 문장으로 (동시에 받아도 넘지 않게). 마지막 회차면 이어받기용으로
    // LIMIT_GRACE 동안만 남겨 두고 만료시킨다.
    const res = await env.DB.prepare(
      `UPDATE files SET downloads = downloads + 1,
         expires_at = CASE WHEN downloads + 1 >= max_downloads THEN MIN(expires_at, ?2) ELSE expires_at END
       WHERE id = ?1 AND downloads < max_downloads`
    ).bind(id, now() + LIMIT_GRACE).run();
    if (!res.meta.changes) {
      await object.body?.cancel?.().catch(() => {});
      return gone();
    }
  } else if (counted && !owner) {
    const inc = env.DB.prepare('UPDATE files SET downloads = downloads + 1 WHERE id = ?')
      .bind(id)
      .run()
      .catch((e) => console.error('download count failed', id, e));
    if (ctx?.waitUntil) ctx.waitUntil(inc);
    else await inc;
  }
  const encoded = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const partial = range
    ? { 'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`, 'Content-Length': String(range.length) }
    : { 'Content-Length': String(object.size) };
  return new Response(object.body, {
    status: range ? 206 : 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      ...partial,
      'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encoded}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}

async function publicInfo(env, id) {
  const file = await env.DB.prepare(
    'SELECT name, size, expires_at, downloads, max_downloads FROM files WHERE id = ? AND ready = 1 AND expires_at > ?'
  ).bind(id, now()).first();
  const headers = { 'X-Robots-Tag': 'noindex' };
  if (!file) return json({ error: '파일이 없거나 만료되었습니다.' }, 404, headers);
  const info = { name: file.name, size: file.size, expires_at: file.expires_at };
  // 제한이 있는 파일만 남은 횟수를 알려 준다 (0이면 공유 페이지가 받기 버튼을 막는다)
  if (file.max_downloads !== null) info.remaining = Math.max(0, file.max_downloads - file.downloads);
  return json(info, 200, headers);
}

async function publicCollectionInfo(env, id) {
  const t = now();
  const headers = { 'X-Robots-Tag': 'noindex' };
  const col = await env.DB.prepare('SELECT title, expires_at FROM collections WHERE id = ? AND expires_at > ?')
    .bind(id, t)
    .first();
  if (!col) return json({ error: '컬렉션이 없거나 만료되었습니다.' }, 404, headers);
  const { results } = await env.DB.prepare(
    'SELECT id, path, name, size FROM files WHERE collection_id = ? AND ready = 1 AND expires_at > ? ORDER BY path ASC'
  ).bind(id, t).all();
  if (!results.length) return json({ error: '컬렉션이 없거나 만료되었습니다.' }, 404, headers);
  return json({ title: col.title, expires_at: col.expires_at, files: results }, 200, headers);
}

async function serveHtml(request, env, page) {
  if (!env.ASSETS) return notFound();
  let res = await env.ASSETS.fetch(new Request(new URL(`/${page}`, request.url)));
  if (res.status === 404) res = await env.ASSETS.fetch(new Request(new URL(`/${page}.html`, request.url)));
  if (!res.ok) return notFound();
  return res;
}

// 상태 점검: D1과 파일 저장소에 실제로 접근해 본다. 로그인 없이 열려 있으므로
// 저장소 요청 수(Oracle 무료 월 5만 회)를 아끼려고 결과를 60초 캐시한다.
async function health(request, env) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(new URL('/api/health', request.url).toString());
  const hit = cache && (await cache.match(key));
  if (hit) return hit;
  const result = { ok: true, db: false, storage: false, at: now() };
  let row = null;
  try {
    row = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS used FROM files').first();
    result.db = true;
  } catch (e) {
    result.ok = false;
    result.dbError = String(e.message || e).slice(0, 200);
  }
  // 서버 자원 감시(70% 경고)가 읽는 사용률. 공개 응답이라 업로드·삭제 시점이 드러나지 않게 10% 단위로 내린다.
  // 내림이라 70은 실제 70% 이상일 때만 나온다. 정확한 값은 로그인 뒤 /api/files에서.
  const pct = (row?.used / MAX_TOTAL) * 100;
  if (Number.isFinite(pct)) result.usedPct = Math.floor(pct / 10) * 10;
  try {
    const st = storage(env);
    if (st.check) await st.check();
    else await st.head('__health__'); // R2 바인딩 (로컬)
    result.storage = true;
  } catch (e) {
    result.ok = false;
    result.storageError = String(e.message || e).slice(0, 200);
  }
  const res = Response.json(result, { status: result.ok ? 200 : 503, headers: { 'Cache-Control': 'public, max-age=60' } });
  if (cache) await cache.put(key, res.clone()).catch(() => {});
  return res;
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  let m = /^\/d\/([\w-]{22})$/.exec(path);
  if (m && method === 'GET') return download(request, env, ctx, m[1]);
  if ((m = /^\/f\/([\w-]{22})$/.exec(path)) && method === 'GET') return serveHtml(request, env, 'share');
  if ((m = /^\/c\/([\w-]{22})$/.exec(path)) && method === 'GET') return serveHtml(request, env, 'collection');
  if (!path.startsWith('/api/')) return fail(404, 'not found');
  if (path === '/api/config' && method === 'GET') return json({ siteKey: env.TURNSTILE_SITE_KEY || '' });
  if (path === '/api/health' && method === 'GET') return health(request, env);
  if (path.startsWith('/api/public/c/') && method === 'GET') {
    const pm = /^\/api\/public\/c\/([\w-]{22})$/.exec(path);
    if (!pm) return json({ error: '컬렉션이 없거나 만료되었습니다.' }, 404, { 'X-Robots-Tag': 'noindex' });
    return publicCollectionInfo(env, pm[1]);
  }
  if (path.startsWith('/api/public/') && method === 'GET') {
    const pm = /^\/api\/public\/([\w-]{22})$/.exec(path);
    if (!pm) return json({ error: '파일이 없거나 만료되었습니다.' }, 404, { 'X-Robots-Tag': 'noindex' });
    return publicInfo(env, pm[1]);
  }

  if (!env.UPLOAD_PASSWORD || !env.SESSION_SECRET || !env.TURNSTILE_SECRET_KEY) return fail(500, '서버에 비밀값이 설정되지 않았습니다.');
  const origin = request.headers.get('Origin');
  if (method !== 'GET' && origin && origin !== url.origin) return fail(403, '허용되지 않은 출처입니다.');

  if (path === '/api/login' && method === 'POST') return login(request, env, url);
  if (path === '/api/logout' && method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': cookie(url, '', 0) });
  if (!(await loggedIn(request, env))) return fail(401, '로그인이 필요합니다.');

  if (path === '/api/files' && method === 'GET') {
    const t = now();
    const [list, cols, usage] = await env.DB.batch([
      env.DB.prepare(
        'SELECT id, name, size, expires_at, created_at, downloads, max_downloads FROM files WHERE ready = 1 AND expires_at > ? AND collection_id IS NULL ORDER BY created_at DESC'
      ).bind(t),
      env.DB.prepare(
        `SELECT c.id, c.title, c.created_at, c.expires_at,
                COUNT(f.id) AS count,
                COALESCE(SUM(f.size), 0) AS size,
                COALESCE(SUM(f.downloads), 0) AS downloads
         FROM collections c
         JOIN files f ON f.collection_id = c.id AND f.ready = 1 AND f.expires_at > ?1
         WHERE c.expires_at > ?1
         GROUP BY c.id
         HAVING COUNT(f.id) > 0
         ORDER BY c.created_at DESC`
      ).bind(t),
      // 용량 상한 계산과 같은 기준 (미완료 업로드의 예약분 포함, 컬렉션 파일 포함)
      env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS used FROM files'),
    ]);
    return json({ files: list.results, collections: cols.results, used: usage.results[0].used, limit: MAX_TOTAL, maxFile: MAX_FILE });
  }
  if (path === '/api/collections' && method === 'POST') return createCollection(request, env);
  if ((m = /^\/api\/collections\/([\w-]{22})$/.exec(path)) && method === 'DELETE') {
    const col = await env.DB.prepare('SELECT id FROM collections WHERE id = ? AND expires_at > 0').bind(m[1]).first();
    if (!col) return fail(404, '컬렉션이 없습니다.');
    await env.DB.batch([
      env.DB.prepare('UPDATE collections SET expires_at = 0 WHERE id = ?').bind(col.id),
      env.DB.prepare('UPDATE files SET expires_at = 0 WHERE collection_id = ?').bind(col.id),
    ]);
    await removeCollectionFiles(env, col.id, { limit: CLEANUP_BATCH, tolerateErrors: true });
    const rem = await env.DB.prepare('SELECT 1 FROM files WHERE collection_id = ? LIMIT 1').bind(col.id).first();
    if (!rem) await env.DB.prepare('DELETE FROM collections WHERE id = ?').bind(col.id).run();
    return json({ ok: true });
  }
  if (path === '/api/uploads' && method === 'POST') return createUpload(request, env);
  if ((m = /^\/api\/uploads\/([\w-]{22})$/.exec(path)) && method === 'GET') return uploadStatus(env, m[1]);
  if ((m = /^\/api\/uploads\/([\w-]{22})\/parts\/(\d{1,4})$/.exec(path)) && method === 'PUT') return uploadPart(request, env, m[1], Number(m[2]));
  if ((m = /^\/api\/uploads\/([\w-]{22})\/complete$/.exec(path)) && method === 'POST') return completeUpload(env, m[1]);
  if ((m = /^\/api\/files\/([\w-]{22})$/.exec(path)) && method === 'DELETE') {
    const file = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(m[1]).first();
    if (!file) return fail(404, '파일이 없습니다.');
    await remove(env, file);
    return json({ ok: true });
  }
  return fail(404, 'not found');
}

export default {
  fetch: handle,
  async scheduled(_event, env) {
    const t = now();
    let budget = CLEANUP_BATCH;
    const { results: expiredFiles } = await env.DB.prepare('SELECT * FROM files WHERE expires_at <= ? LIMIT ?')
      .bind(t, budget)
      .all();
    for (const file of expiredFiles) {
      await remove(env, file).catch((e) => console.error('cleanup failed', file.id, e));
    }
    budget -= expiredFiles.length;

    const { results: deadCollections } = await env.DB.prepare(
      `SELECT c.id FROM collections c
       WHERE c.expires_at <= ?1
          OR (c.created_at <= ?2 AND NOT EXISTS (SELECT 1 FROM files f WHERE f.collection_id = c.id AND f.ready = 1))
       LIMIT 200`
    ).bind(t, t - PENDING_TTL).all();

    for (const col of deadCollections) {
      try {
        if (budget > 0) {
          const deleted = await removeCollectionFiles(env, col.id, { limit: budget, tolerateErrors: true });
          budget -= deleted;
        }
        const rem = await env.DB.prepare('SELECT 1 FROM files WHERE collection_id = ? LIMIT 1').bind(col.id).first();
        if (!rem) await env.DB.prepare('DELETE FROM collections WHERE id = ?').bind(col.id).run();
      } catch (e) {
        console.error('collection cleanup failed', col.id, e);
      }
    }
  },
};
