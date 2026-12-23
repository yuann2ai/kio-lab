// `npm run dev`가 떠 있는 상태에서 실행. 로컬 전용
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFile, execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

async function upload(name, data, opts) {
  const extra = typeof opts === 'number' ? { days: opts } : (opts || {});
  const created = await post('/api/uploads', { name, size: data.length, ...extra });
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
  assert.deepEqual(await pub.json(), { name: "테스트 (1)'.bin", size: data.length, expires_at: item.expires_at }); // 제한 없으면 remaining 없음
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

  // 다운로드 횟수 제한 (4차)
  assert.equal((await post('/api/uploads', { name: 'bad-limit', size: 1, maxDownloads: 2 })).status, 400);
  const lim = await upload('limit.txt', Buffer.from('limited body'), { maxDownloads: 1 });
  assert.equal((await (await fetch(`${BASE}/api/public/${lim}`)).json()).remaining, 1);
  // 올린 사람(로그인)이 받는 것은 횟수에 안 들어간다
  assert.equal(await (await call(`/d/${lim}`)).text(), 'limited body');
  assert.equal((await (await fetch(`${BASE}/api/public/${lim}`)).json()).remaining, 1);
  // 동시에 두 번 받아도 하나만 성공
  const [a, b] = await Promise.all([fetch(`${BASE}/d/${lim}`), fetch(`${BASE}/d/${lim}`)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 410]);
  await a.arrayBuffer(); await b.arrayBuffer();
  assert.equal((await (await fetch(`${BASE}/api/public/${lim}`)).json()).remaining, 0);
  // 이어받기(중간부터)는 유예 시간 동안 허용, 처음부터는 거절
  assert.equal((await fetch(`${BASE}/d/${lim}`, { headers: { Range: 'bytes=3-' } })).status, 206);
  assert.equal((await fetch(`${BASE}/d/${lim}`, { headers: { Range: 'bytes=0-' } })).status, 410);
  const limItem = (await (await call('/api/files')).json()).files.find((f) => f.id === lim);
  assert.ok(limItem.max_downloads === 1 && limItem.downloads === 1 && limItem.expires_at - Date.now() / 1000 <= 3600 + 5);
  await call(`/api/files/${lim}`, { method: 'DELETE' });
  ok('다운로드 횟수 제한: 소유자 제외, 동시 요청 1회만, 다 쓰면 410·1시간 뒤 만료');

  // 상태 점검 (로그인 불필요)
  const h = await fetch(`${BASE}/api/health`);
  assert.equal(h.status, 200);
  const hj = await h.json();
  assert.equal(hj.ok && hj.db && hj.storage, true);
  assert.ok(Number.isFinite(hj.usedPct) && hj.usedPct >= 0 && hj.usedPct % 10 === 0); // 공개 응답이라 10% 단위만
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

{
  // 컬렉션: 생성·유효성·업로드·목록·공개 API·HTML·삭제·200개 상한·예약 정리
  assert.equal((await post('/api/collections', { title: 'bad', days: 2 })).status, 400);
  assert.equal((await post('/api/collections', { title: '   ', days: 7 })).status, 400);
  const colRes = await post('/api/collections', { title: '테스트 컬렉션', days: 3 });
  assert.equal(colRes.status, 201);
  const { id: cid } = await colRes.json();
  assert.match(cid, /^[\w-]{22}$/);
  ok('컬렉션 생성 및 잘못된 days 거부');

  for (const badPath of ['../a', 'a//b', '/a', 'a/', './a', 'a\\b', '']) {
    assert.equal((await post('/api/uploads', { name: 'a', size: 1, collection: cid, path: badPath })).status, 400, badPath);
  }
  assert.equal((await post('/api/uploads', { name: 'a', size: 1, collection: cid })).status, 400);
  assert.equal((await post('/api/uploads', { name: 'a', size: 1, collection: 'A'.repeat(22), path: 'a' })).status, 404);
  ok('컬렉션 잘못된 path 400·없는 컬렉션 404');

  // empty 컬렉션은 목록·공개 API에서 제외됨
  const emptyCol = await (await post('/api/collections', { title: '빈 컬렉션' })).json();
  assert.equal((await fetch(`${BASE}/api/public/c/${emptyCol.id}`)).status, 404);

  const d1 = Buffer.from('hello-sub');
  const d2 = Buffer.from('hello-root');
  const cf1 = await upload('z.txt', d1, { collection: cid, path: 'sub/z.txt', days: 1 });
  const cf2 = await upload('a.txt', d2, { collection: cid, path: 'a.txt' });

  const list = await (await call('/api/files')).json();
  assert.ok(!list.files.some((f) => f.id === cf1 || f.id === cf2));
  assert.ok(!list.collections.some((c) => c.id === emptyCol.id));
  const colItem = list.collections.find((c) => c.id === cid);
  assert.ok(colItem);
  assert.equal(colItem.title, '테스트 컬렉션');
  assert.equal(colItem.count, 2);
  assert.equal(colItem.size, d1.length + d2.length);
  assert.equal(colItem.downloads, 0);
  assert.ok(Math.abs((colItem.expires_at - colItem.created_at) - 3 * 86400) < 60);
  ok('컬렉션 파일 2개 업로드 및 /api/files 분리·집계');

  const cf1Pub = await (await fetch(`${BASE}/api/public/${cf1}`)).json();
  assert.equal(cf1Pub.expires_at, colItem.expires_at);
  ok('컬렉션 파일 expires_at이 컬렉션 만료와 일치');

  const cPub = await fetch(`${BASE}/api/public/c/${cid}`);
  assert.equal(cPub.status, 200);
  assert.match(cPub.headers.get('cache-control') || '', /no-store/);
  assert.equal(cPub.headers.get('x-robots-tag'), 'noindex');
  assert.deepEqual(await cPub.json(), {
    title: '테스트 컬렉션',
    expires_at: colItem.expires_at,
    files: [
      { id: cf2, path: 'a.txt', name: 'a.txt', size: d2.length },
      { id: cf1, path: 'sub/z.txt', name: 'z.txt', size: d1.length },
    ],
  });
  const cPub404 = await fetch(`${BASE}/api/public/c/${'A'.repeat(22)}`);
  assert.equal(cPub404.status, 404);
  assert.equal(cPub404.headers.get('x-robots-tag'), 'noindex');
  assert.equal((await fetch(`${BASE}/api/public/c/bad`)).status, 404);
  ok('공개 컬렉션 /api/public/c/<id> 200·path 정렬·404');

  assert.equal((await call(`/api/collections/${cid}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${BASE}/d/${cf1}`)).status, 404);
  assert.equal((await fetch(`${BASE}/d/${cf2}`)).status, 404);
  assert.equal((await fetch(`${BASE}/api/public/c/${cid}`)).status, 404);
  assert.equal((await call(`/api/collections/${cid}`, { method: 'DELETE' })).status, 404);
  ok('컬렉션 삭제 후 파일 다운로드 404');

  // cron 정리: 만료 컬렉션(내부 파일 포함) + 24시간 지난 빈 컬렉션
  const { id: expCid } = await (await post('/api/collections', { title: '만료 테스트' })).json();
  const expFid = await upload('exp.txt', Buffer.from('bye'), { collection: expCid, path: 'exp.txt' });
  execSync(
    `npx wrangler d1 execute file-share --local --env local --command "UPDATE collections SET expires_at = 1 WHERE id = '${expCid}'; UPDATE collections SET created_at = 1 WHERE id = '${emptyCol.id}'"`,
    { stdio: 'ignore' }
  );
  assert.equal((await fetch(`${BASE}/__scheduled?cron=0+*+*+*+*`)).status, 200);
  assert.equal((await fetch(`${BASE}/d/${expFid}`)).status, 404);
  assert.equal((await call(`/api/collections/${expCid}`, { method: 'DELETE' })).status, 404);
  assert.equal((await call(`/api/collections/${emptyCol.id}`, { method: 'DELETE' })).status, 404);
  ok('컬렉션 cron 정리(만료·24시간 빈 컬렉션)');

  // 20개 초과 컬렉션 삭제: 즉시 404 숨김 + 요청당 20개만 삭제 + cron 반복으로 잔여 파일·컬렉션 정리
  const d1Counts = async (cid) => {
    const sql = `SELECT (SELECT COUNT(*) FROM files WHERE collection_id = '${cid}') AS files, (SELECT COUNT(*) FROM collections WHERE id = '${cid}') AS cols`;
    const { stdout } = await execFileAsync(process.execPath, [
      'node_modules/wrangler/bin/wrangler.js',
      'd1', 'execute', 'file-share', '--local', '--env', 'local', '--json', '--command', sql,
    ]);
    return JSON.parse(stdout)[0].results[0];
  };
  const { id: batchCid } = await (await post('/api/collections', { title: '분할 정리 테스트' })).json();
  const batchFids = [];
  for (let start = 0; start < 45; start += 5) {
    const fids = await Promise.all(
      Array.from({ length: 5 }, (_, j) => upload(`b${start + j}.txt`, Buffer.from('xx'), { collection: batchCid, path: `b${start + j}.txt` }))
    );
    batchFids.push(...fids);
  }
  assert.equal((await call(`/api/collections/${batchCid}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${BASE}/api/public/c/${batchCid}`)).status, 404);
  assert.equal((await call(`/api/collections/${batchCid}`, { method: 'DELETE' })).status, 404);
  assert.ok(!(await (await call('/api/files')).json()).collections.some((c) => c.id === batchCid));
  const dlStatuses = await Promise.all(batchFids.map((fid) => fetch(`${BASE}/d/${fid}`).then((r) => r.status)));
  assert.deepEqual(dlStatuses, Array(45).fill(404));
  assert.deepEqual(await d1Counts(batchCid), { files: 25, cols: 1 });

  assert.equal((await fetch(`${BASE}/__scheduled?cron=0+*+*+*+*`)).status, 200);
  assert.deepEqual(await d1Counts(batchCid), { files: 5, cols: 1 });

  assert.equal((await fetch(`${BASE}/__scheduled?cron=0+*+*+*+*`)).status, 200);
  assert.deepEqual(await d1Counts(batchCid), { files: 0, cols: 0 });
  ok('20개 초과 컬렉션 삭제 즉시 404 및 cron 반복 정리');

  // 컬렉션 파일 200개 상한 (201개째 400)
  const { id: limitCid } = await (await post('/api/collections', { title: '상한 테스트' })).json();
  for (let start = 0; start < 200; start += 4) {
    const batch = Array.from({ length: 4 }, (_, j) =>
      post('/api/uploads', { name: `f${start + j}`, size: 1, collection: limitCid, path: `f${start + j}` }));
    const results = await Promise.all(batch);
    for (const r of results) assert.equal(r.status, 201, r.status === 201 ? '' : await r.text());
  }
  assert.equal((await post('/api/uploads', { name: 'f200', size: 1, collection: limitCid, path: 'f200' })).status, 400);
  assert.equal((await call(`/api/collections/${limitCid}`, { method: 'DELETE' })).status, 200);
  for (let i = 0; i < 9; i++) {
    assert.equal((await fetch(`${BASE}/__scheduled?cron=0+*+*+*+*`)).status, 200);
  }
  assert.deepEqual(await d1Counts(limitCid), { files: 0, cols: 0 });
  ok('컬렉션 파일 201개째 400 차단');

  // 컬렉션 페이지 /c/<id> (200 HTML, 잘못된 id는 404). 임시 파일 삭제 시 wrangler dev가 재시작되므로 마지막에 실행
  assert.equal((await fetch(`${BASE}/c/bad`)).status, 404);
  const colHtmlPath = 'public/collection.html';
  const hadColHtml = existsSync(colHtmlPath);
  if (!hadColHtml) writeFileSync(colHtmlPath, '<!doctype html><meta charset="utf-8"><title>collection</title>');
  try {
    let colPageRes;
    for (let i = 0; i < 25; i++) {
      colPageRes = await fetch(`${BASE}/c/${cid}`);
      if (hadColHtml || colPageRes.status !== 404) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(colPageRes.status, 200);
    assert.match(colPageRes.headers.get('content-type') || '', /text\/html/);
    assert.match(await colPageRes.text(), /<title>|<html|<!doctype/i);
  } finally {
    if (!hadColHtml && existsSync(colHtmlPath)) unlinkSync(colHtmlPath);
  }
  ok('컬렉션 페이지 /c/<id> 200 HTML·404');
}
