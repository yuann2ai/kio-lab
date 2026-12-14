// `npm run dev`가 떠 있는 상태에서 실행. 로컬 전용
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const BASE = process.env.BASE || 'http://localhost:8787';
const password = /UPLOAD_PASSWORD="?([^"\r\n]+)/.exec(readFileSync('.dev.vars', 'utf8'))[1];
const TOKEN = 'test-token'; // .dev.vars의 "항상 통과" 테스트 시크릿은 토큰 값과 무관하게 통과시킴
let cookie = '';
const call = (path, opts = {}) => fetch(BASE + path, { ...opts, headers: { Cookie: cookie, ...opts.headers } });
const post = (path, body) => call(path, { method: 'POST', body: JSON.stringify(body ?? {}) });
const ok = (name) => console.log('PASS', name);

assert.equal((await call('/api/files')).status, 401);
assert.equal((await post('/api/uploads', { name: 'a', size: 1 })).status, 401);
ok('비로그인 차단');

assert.equal((await post('/api/login', { password, token: '' })).status, 403);
ok('Turnstile 토큰 없이 거부');

assert.equal((await post('/api/login', { password: 'wrong', token: TOKEN })).status, 401);
const login = await post('/api/login', { password, token: TOKEN });
assert.equal(login.status, 200);
cookie = login.headers.get('set-cookie').split(';')[0];
ok('로그인');

assert.equal((await post('/api/uploads', { name: 'big', size: 1024 ** 3 + 1 })).status, 413);
assert.equal((await post('/api/uploads', { name: 'bad-days', size: 1, days: 2 })).status, 400);
ok('1GB 초과·잘못된 보관 기간(days=2) 거부');

async function upload(name, data, days) {
  const body = days === undefined ? { name, size: data.length } : { name, size: data.length, days };
  const created = await post('/api/uploads', body);
  assert.equal(created.status, 201);
  const { id, partSize } = await created.json();
  assert.equal((await post(`/api/uploads/${id}/complete`)).status, 409);
  assert.equal((await call(`/api/uploads/${id}/parts/1`, { method: 'PUT', body: 'x' })).status, 400);
  for (let n = 1; n <= Math.ceil(data.length / partSize); n++) {
    const res = await call(`/api/uploads/${id}/parts/${n}`, { method: 'PUT', body: data.subarray((n - 1) * partSize, n * partSize) });
    assert.equal(res.status, 200, await res.text());
  }
  assert.equal((await post(`/api/uploads/${id}/complete`)).status, 200);
  return id;
}

const data = randomBytes(45 * 1024 ** 2);
const id = await upload("테스트 (1)'.bin", data);
const dl = await fetch(`${BASE}/d/${id}`);
assert.equal(dl.status, 200);
assert.match(dl.headers.get('content-disposition'), /^attachment/);
assert.ok(Buffer.from(await dl.arrayBuffer()).equals(data));
ok('45MB 분할 업로드 후 비로그인 다운로드, 내용 일치');

{
  // 이어받기(Range): 중간 구간, 끝부분, 범위 밖
  const r1 = await fetch(`${BASE}/d/${id}`, { headers: { Range: 'bytes=1000-1999' } });
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get('content-range'), `bytes 1000-1999/${data.length}`);
  assert.ok(Buffer.from(await r1.arrayBuffer()).equals(data.subarray(1000, 2000)));
  const r2 = await fetch(`${BASE}/d/${id}`, { headers: { Range: 'bytes=-500' } });
  assert.equal(r2.status, 206);
  assert.ok(Buffer.from(await r2.arrayBuffer()).equals(data.subarray(data.length - 500)));
  const r3 = await fetch(`${BASE}/d/${id}`, { headers: { Range: `bytes=${data.length}-` } });
  assert.equal(r3.status, 416);
  // Range 0부터 시작하는 GET은 다운로드 횟수를 증가시킨다
  const r0 = await fetch(`${BASE}/d/${id}`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(r0.status, 206);
  await r0.arrayBuffer();
  ok('이어받기: Range 206·416');

  // 목록에 사용량·created_at·downloads 포함 (기본 7일, Range 비-0 미증가, Range 0 증가)
  let item;
  for (let i = 0; i < 10; i++) {
    const list = await (await call('/api/files')).json();
    assert.ok(list.used >= data.length && list.limit > list.used && list.maxFile > 0);
    item = list.files.find((f) => f.id === id);
    if (item?.downloads === 2) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(item && Number.isInteger(item.created_at) && item.downloads === 2);
  assert.ok(Math.abs((item.expires_at - item.created_at) - 7 * 86400) < 60);
  ok('목록에 사용량·상한·created_at·downloads(2회)·기본 7일 포함');

  // 공개 메타 조회 /api/public/<id> (로그인 불필요)
  const pub = await fetch(`${BASE}/api/public/${id}`);
  assert.equal(pub.status, 200);
  assert.match(pub.headers.get('cache-control') || '', /no-store/);
  assert.equal(pub.headers.get('x-robots-tag'), 'noindex');
  assert.deepEqual(await pub.json(), { name: "테스트 (1)'.bin", size: data.length, expires_at: item.expires_at });
  const pub404 = await fetch(`${BASE}/api/public/${'A'.repeat(22)}`);
  assert.equal(pub404.status, 404);
  assert.equal(pub404.headers.get('x-robots-tag'), 'noindex');
  assert.ok((await pub404.json()).error);
  assert.equal((await fetch(`${BASE}/api/public/bad`)).status, 404);
  ok('공개 정보 /api/public 200·404');

  // 공유 페이지 /f/<id> (200 HTML, 잘못된 id는 404)
  assert.equal((await fetch(`${BASE}/f/bad`)).status, 404);
  const sharePath = 'public/share.html';
  const hadShare = existsSync(sharePath);
  if (!hadShare) writeFileSync(sharePath, '<!doctype html><meta charset="utf-8"><title>share</title>');
  try {
    let shareRes;
    for (let i = 0; i < 25; i++) {
      shareRes = await fetch(`${BASE}/f/${id}`);
      if (hadShare || shareRes.status !== 404) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(shareRes.status, 200);
    assert.match(shareRes.headers.get('content-type') || '', /text\/html/);
    assert.match(await shareRes.text(), /<title>|<html|<!doctype/i);
  } finally {
    if (!hadShare && existsSync(sharePath)) unlinkSync(sharePath);
  }
  ok('공유 페이지 /f/<id> 200 HTML·404');

  // days=1 지정 시 1일 만료
  const d1 = await upload('one-day.txt', Buffer.from('1d'), 1);
  const d1Pub = await (await fetch(`${BASE}/api/public/${d1}`)).json();
  const d1Item = (await (await call('/api/files')).json()).files.find((f) => f.id === d1);
  assert.ok(Math.abs((d1Pub.expires_at - d1Item.created_at) - 86400) < 60);
  await call(`/api/files/${d1}`, { method: 'DELETE' });
  ok('보관 기간 days=1 적용');

  // 상태 점검 (로그인 불필요)
  const h = await fetch(`${BASE}/api/health`);
  assert.equal(h.status, 200);
  const hj = await h.json();
  assert.equal(hj.ok && hj.db && hj.storage, true);
  ok('상태 점검 /api/health');
}

{
  // 조각을 동시에 올려도 완성된다 (브라우저는 4개씩 병렬)
  const par = randomBytes(70 * 1024 ** 2);
  const { id: pid, partSize } = await (await post('/api/uploads', { name: 'parallel.bin', size: par.length })).json();
  const n = Math.ceil(par.length / partSize);
  const res = await Promise.all(Array.from({ length: n }, (_, i) =>
    call(`/api/uploads/${pid}/parts/${i + 1}`, { method: 'PUT', body: par.subarray(i * partSize, (i + 1) * partSize) })));
  assert.deepEqual(res.map((r) => r.status), Array(n).fill(200));
  assert.equal((await post(`/api/uploads/${pid}/complete`)).status, 200);
  assert.ok(Buffer.from(await (await fetch(`${BASE}/d/${pid}`)).arrayBuffer()).equals(par));
  await call(`/api/files/${pid}`, { method: 'DELETE' });
  ok('조각 병렬 업로드 후 내용 일치');
}

assert.equal((await call(`/api/files/${id}`, { method: 'DELETE' })).status, 200);
assert.equal((await fetch(`${BASE}/d/${id}`)).status, 404);
assert.equal((await fetch(`${BASE}/api/public/${id}`)).status, 404);
ok('삭제');

{
  // 이어올리기: 1번·3번 조각만 올린 뒤 상태 조회 → 빠진 2번만 올려 완성
  const big = randomBytes(45 * 1024 ** 2);
  const created = await post('/api/uploads', { name: 'resume.bin', size: big.length });
  const { id: rid, partSize } = await created.json();
  assert.equal((await fetch(`${BASE}/api/public/${rid}`)).status, 404);
  const put = (n) => call(`/api/uploads/${rid}/parts/${n}`, { method: 'PUT', body: big.subarray((n - 1) * partSize, n * partSize) });
  assert.equal((await put(1)).status, 200);
  assert.equal((await put(3)).status, 200);

  const status = await (await call(`/api/uploads/${rid}`)).json();
  assert.deepEqual(status, { ready: false, partSize, uploaded: [1, 3] });
  assert.equal((await post(`/api/uploads/${rid}/complete`)).status, 409);

  assert.equal((await put(2)).status, 200);
  assert.equal((await put(2)).status, 200); // 같은 조각을 다시 올려도 안전
  assert.equal((await post(`/api/uploads/${rid}/complete`)).status, 200);
  const done = await (await call(`/api/uploads/${rid}`)).json();
  assert.deepEqual(done, { ready: true, path: `/d/${rid}` });
  assert.ok(Buffer.from(await (await fetch(`${BASE}/d/${rid}`)).arrayBuffer()).equals(big));
  assert.equal((await call(`/api/uploads/${'A'.repeat(22)}`)).status, 404);
  assert.equal((await fetch(`${BASE}/api/uploads/${rid}`)).status, 401);
  await call(`/api/files/${rid}`, { method: 'DELETE' });
  ok('이어올리기: 올라간 조각 조회, 빠진 조각만 업로드 후 완성');
}

const old = await upload('old.txt', Buffer.from('hello'));
execSync(`npx wrangler d1 execute file-share --local --env local --command "UPDATE files SET expires_at = 1 WHERE id = '${old}'"`, { stdio: 'ignore' });
assert.equal((await fetch(`${BASE}/d/${old}`)).status, 404);
assert.equal((await fetch(`${BASE}/api/public/${old}`)).status, 404);
assert.equal((await fetch(`${BASE}/__scheduled?cron=0+*+*+*+*`)).status, 200);
assert.equal((await call(`/api/files/${old}`, { method: 'DELETE' })).status, 404);
ok('만료 차단 및 예약 정리');

assert.equal((await call('/api/uploads', { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } })).status, 403);
ok('다른 출처 차단');

const codes = [];
for (let i = 0; i < 11; i++) codes.push((await post('/api/login', { password: 'wrong', token: TOKEN })).status);
assert.equal(codes.at(-1), 429);
ok('로그인 시도 제한');
execSync('npx wrangler d1 execute file-share --local --env local --command "DELETE FROM login_attempts"', { stdio: 'ignore' });
