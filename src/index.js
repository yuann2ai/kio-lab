import { storage } from './storage.js';

const MAX_FILE = 1024 ** 3;            // 파일당 1GB
const MAX_TOTAL = 8 * 1024 ** 3;       // 전체 저장 상한 8GiB (Oracle Object Storage 무료 Standard 10GB 안쪽)
const PART = 20 * 1024 ** 2;           // 조각 크기
const TTL = 7 * 24 * 3600;             // 보관 7일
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

async function createUpload(request, env) {
  const body = await request.json().catch(() => null);
  const name = String(body?.name ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200).toWellFormed();
  const size = body?.size;
  if (!name || !Number.isInteger(size) || size <= 0) return fail(400, '파일 정보가 올바르지 않습니다. (빈 파일은 불가)');
  if (size > MAX_FILE) return fail(413, '파일은 1GB까지 올릴 수 있습니다.');

  const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const t = now();
  // 상한 확인과 용량 예약을 한 문장으로 처리 (동시 업로드 대비)
  const res = await env.DB.prepare(
    `INSERT INTO files (id, name, size, created_at, expires_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT COALESCE(SUM(size), 0) FROM files) + ?3 <= ?6`
  ).bind(id, name, size, t, t + PENDING_TTL, MAX_TOTAL).run();
  if (!res.meta.changes) return fail(507, '전체 저장 공간이 가득 찼습니다.');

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

  const object = await storage(env).resumeMultipartUpload(id, file.upload_id).complete(results);
  if (object.size !== file.size) {
    await remove(env, { ...file, ready: 1 });
    return fail(400, '파일 크기가 일치하지 않습니다.');
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE files SET ready = 1, upload_id = NULL, expires_at = ? WHERE id = ?').bind(now() + TTL, id),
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

async function download(env, id) {
  const file = await env.DB.prepare('SELECT * FROM files WHERE id = ? AND ready = 1 AND expires_at > ?').bind(id, now()).first();
  const object = file && (await storage(env).get(id));
  if (!object) return new Response('파일이 없거나 만료되었습니다.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const encoded = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return new Response(object.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(object.size),
      'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encoded}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  let m = /^\/d\/([\w-]{22})$/.exec(path);
  if (m && method === 'GET') return download(env, m[1]);
  if (!path.startsWith('/api/')) return fail(404, 'not found');
  if (path === '/api/config' && method === 'GET') return json({ siteKey: env.TURNSTILE_SITE_KEY || '' });

  if (!env.UPLOAD_PASSWORD || !env.SESSION_SECRET || !env.TURNSTILE_SECRET_KEY) return fail(500, '서버에 비밀값이 설정되지 않았습니다.');
  const origin = request.headers.get('Origin');
  if (method !== 'GET' && origin && origin !== url.origin) return fail(403, '허용되지 않은 출처입니다.');

  if (path === '/api/login' && method === 'POST') return login(request, env, url);
  if (path === '/api/logout' && method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': cookie(url, '', 0) });
  if (!(await loggedIn(request, env))) return fail(401, '로그인이 필요합니다.');

  if (path === '/api/files' && method === 'GET') {
    const { results } = await env.DB.prepare(
      'SELECT id, name, size, expires_at FROM files WHERE ready = 1 AND expires_at > ? ORDER BY created_at DESC'
    ).bind(now()).all();
    return json({ files: results });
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
    const { results } = await env.DB.prepare('SELECT * FROM files WHERE expires_at <= ? LIMIT 200').bind(now()).all();
    for (const file of results) {
      await remove(env, file).catch((e) => console.error('cleanup failed', file.id, e));
    }
  },
};
