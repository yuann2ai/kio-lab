// 파일 저장소. index.js는 R2 바인딩의 메서드 모양(createMultipartUpload, resumeMultipartUpload, get, delete)만 쓴다.
// - S3_ENDPOINT가 있으면 S3 호환 API(Oracle Object Storage 등)를 쓴다.
// - 없으면 R2 바인딩 env.FILES를 그대로 쓴다 (로컬 개발·테스트용 시뮬레이터).
//
// S3 설정 (wrangler.jsonc vars + secret):
//   S3_ENDPOINT   예: https://<namespace>.compat.objectstorage.ap-tokyo-1.oraclecloud.com (path-style)
//   S3_REGION     예: ap-tokyo-1
//   S3_BUCKET     예: file-share
//   S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY  (secret으로 등록)
//
// 조각 업로드 본문은 Worker CPU 시간(무료 10ms)을 아끼려고 해시하지 않는다 (UNSIGNED-PAYLOAD).

export function storage(env) {
  return env.S3_ENDPOINT ? s3(env) : env.FILES;
}

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (data) => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
async function hmacRaw(key, text) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(text));
}
// RFC 3986 인코딩 (S3 SigV4 규칙)
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const xmlEscape = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
const xmlTag = (xml, tag) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];

function s3(env) {
  const endpoint = new URL(env.S3_ENDPOINT);
  const region = env.S3_REGION;
  const bucket = env.S3_BUCKET;

  // SigV4 서명 요청. query는 [이름, 값] 배열, body는 문자열·ReadableStream·null
  async function request(method, key, { query = [], body = null, headers = {}, unsigned = false } = {}) {
    const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = amzDate.slice(0, 8);
    // key가 빈 문자열이면 버킷 자체 (HeadBucket)
    const path = `${endpoint.pathname.replace(/\/$/, '')}/${rfc3986(bucket)}` + (key ? `/${key.split('/').map(rfc3986).join('/')}` : '');
    const qs = query
      .map(([k, v]) => [rfc3986(k), rfc3986(v ?? '')])
      .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    const payloadHash = unsigned ? 'UNSIGNED-PAYLOAD' : await sha256(body ?? '');
    const h = { host: endpoint.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v).trim();
    const names = Object.keys(h).sort();
    const canonical = [method, path, qs, names.map((n) => `${n}:${h[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
    const scope = `${day}/${region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256(canonical)].join('\n');
    let k = await hmacRaw('AWS4' + env.S3_SECRET_ACCESS_KEY, day);
    for (const part of [region, 's3', 'aws4_request']) k = await hmacRaw(k, part);
    const signature = hex(await hmacRaw(k, toSign));
    h.authorization = `AWS4-HMAC-SHA256 Credential=${env.S3_ACCESS_KEY_ID}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
    delete h.host;
    return fetch(`${endpoint.origin}${path}${qs ? '?' + qs : ''}`, { method, headers: h, body });
  }

  async function check(res, what) {
    if (res.ok) return res;
    const text = await res.text().catch(() => '');
    throw new Error(`S3 ${what} ${res.status}: ${(xmlTag(text, 'Code') || '')} ${(xmlTag(text, 'Message') || text).slice(0, 200)}`);
  }

  function multipart(key, uploadId) {
    return {
      key,
      uploadId,
      // body: 길이가 고정된 ReadableStream(FixedLengthStream) 또는 ArrayBuffer·Uint8Array
      async uploadPart(n, body) {
        const res = await check(
          await request('PUT', key, { query: [['partNumber', String(n)], ['uploadId', uploadId]], body, unsigned: true }),
          'UploadPart'
        );
        return { partNumber: n, etag: res.headers.get('ETag') };
      },
      async complete(parts) {
        const xml =
          '<CompleteMultipartUpload>' +
          parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`).join('') +
          '</CompleteMultipartUpload>';
        const res = await check(
          await request('POST', key, { query: [['uploadId', uploadId]], body: xml, headers: { 'content-type': 'application/xml' } }),
          'CompleteMultipartUpload'
        );
        // S3는 200 응답 본문에 오류를 담을 수 있다
        const text = await res.text();
        if (text.includes('<Error>')) throw new Error(`S3 CompleteMultipartUpload: ${xmlTag(text, 'Code')} ${xmlTag(text, 'Message')}`);
        const head = await check(await request('HEAD', key), 'HeadObject');
        return { key, size: Number(head.headers.get('Content-Length')) };
      },
      async abort() {
        const res = await request('DELETE', key, { query: [['uploadId', uploadId]] });
        if (!res.ok && res.status !== 404) await check(res, 'AbortMultipartUpload');
      },
    };
  }

  return {
    async createMultipartUpload(key) {
      const res = await check(await request('POST', key, { query: [['uploads', '']] }), 'CreateMultipartUpload');
      const uploadId = xmlTag(await res.text(), 'UploadId');
      if (!uploadId) throw new Error('S3 CreateMultipartUpload: UploadId 없음');
      return multipart(key, uploadId);
    },
    resumeMultipartUpload: (key, uploadId) => multipart(key, uploadId),
    // options.range = { offset, length } (R2 바인딩과 같은 모양). size는 R2처럼 객체 전체 크기
    async get(key, options = {}) {
      const r = options.range;
      const headers = r ? { range: `bytes=${r.offset}-${r.offset + r.length - 1}` } : {};
      const res = await request('GET', key, { headers });
      if (res.status === 404) return null;
      await check(res, 'GetObject');
      const total = /\/(\d+)$/.exec(res.headers.get('Content-Range') || '')?.[1];
      return { key, body: res.body, size: Number(total ?? res.headers.get('Content-Length')) };
    },
    // 상태 점검: 버킷에 접근할 수 있는지 (HeadBucket)
    async check() {
      await check(await request('HEAD', ''), 'HeadBucket');
      return true;
    },
    async delete(key) {
      const res = await request('DELETE', key);
      if (!res.ok && res.status !== 404) await check(res, 'DeleteObject');
    },
  };
}
