// `npm run dev`가 떠 있는 상태에서 실행. 로컬 전용
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
ok('1GB 초과 거부');

async function upload(name, data) {
  const created = await post('/api/uploads', { name, size: data.length });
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
  ok('이어받기: Range 206·416');

  // 목록에 사용량 포함
  const list = await (await call('/api/files')).json();
  assert.ok(list.used >= data.length && list.limit > list.used && list.maxFile > 0);
  ok('목록에 사용량·상한 포함');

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
ok('삭제');

{
  // 이어올리기: 1번·3번 조각만 올린 뒤 상태 조회 → 빠진 2번만 올려 완성
  const big = randomBytes(45 * 1024 ** 2);
  const created = await post('/api/uploads', { name: 'resume.bin', size: big.length });
  const { id: rid, partSize } = await created.json();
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
