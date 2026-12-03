/**
 * Cloudflare Worker - API Gateway for Serverless IPA Signer
 *
 * Handles:
 * - R2 uploads (chunked multipart) and downloads
 * - R2 file listing
 * - Build registry (metadata for every signed build)
 * - Admin area (login, list every signed build, publish to the Games tab)
 * - GitHub API proxy (trigger workflow, get status)
 * - CORS handling
 *
 * It also runs a scheduled cleanup (see the cron trigger in wrangler.toml):
 * every hour it removes the staged uploads and the unfinished multipart
 * uploads that nobody finished, so the bucket does not fill up with files
 * that are never used.
 */

// How long a staged upload (builds/u...) may stay in the bucket.
const STAGED_UPLOAD_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
// How long an unfinished multipart upload may keep its parts.
const OPEN_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-GitHub-Token',
      'Access-Control-Max-Age': '86400',
    };

    if (method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // R2 uploads / downloads
      if (path.startsWith('/api/r2/')) {
        // await is required: otherwise a rejection inside handleR2 escapes this try/catch
        return await handleR2(request, env, path, corsHeaders);
      }

      // GitHub API Proxy
      if (path.startsWith('/api/github/')) {
        return await handleGitHub(request, env, path, corsHeaders);
      }

      // Admin area (login + build registry management)
      if (path.startsWith('/api/admin/')) {
        return await handleAdmin(request, env, path, corsHeaders);
      }

      // Public list of builds that were published to the Games tab
      if (path === '/api/games') {
        return await handleGames(request, env, corsHeaders);
      }

      // Health check
      if (path === '/api/health') {
        return jsonResponse({ ok: true, timestamp: Date.now() }, corsHeaders);
      }

      return new Response('Not Found', { status: 404, headers: corsHeaders });
    } catch (e) {
      console.error('Worker error:', e);
      return jsonResponse({ error: e.message }, { status: 500, headers: corsHeaders });
    }
  },

  /**
   * Runs once an hour (cron trigger).
   *
   * Removes what an upload leaves behind when it is not finished:
   * - the staged objects under builds/u... that were never signed,
   * - the parts of multipart uploads that were never completed.
   *
   * Signed builds under signed/ are never touched: they are the published
   * builds and an admin removes them with the Reject button.
   */
  async scheduled(event, env, ctx) {
    try {
      const result = await cleanupStagedUploads(env);
      console.log('cleanup finished:', JSON.stringify(result));
    } catch (e) {
      console.error('cleanup failed:', e);
    }
  },
};

/**
 * Delete the staged uploads and abort the unfinished multipart uploads.
 *
 * The limits can be overridden with the STAGED_UPLOAD_MAX_AGE_MS and
 * OPEN_UPLOAD_MAX_AGE_MS variables (milliseconds).
 */
async function cleanupStagedUploads(env) {
  const bucket = env.R2_BUCKET;
  const bucketName = env.R2_BUCKET_NAME || 'korridor-private';
  const now = Date.now();
  const stagedMaxAge = Number(env.STAGED_UPLOAD_MAX_AGE_MS || STAGED_UPLOAD_MAX_AGE_MS);
  const openMaxAge = Number(env.OPEN_UPLOAD_MAX_AGE_MS || OPEN_UPLOAD_MAX_AGE_MS);
  const deletedObjects = [];
  const abortedUploads = [];

  if (bucket) {
    // Staged objects: an IPA that was uploaded but never signed (or whose
    // signing run already published the signed copy).
    let cursor;
    for (let round = 0; round < 10; round++) {
      const listed = await bucket.list({ prefix: 'builds/u', limit: 1000, cursor });
      for (const object of listed.objects || []) {
        const uploaded = object.uploaded ? object.uploaded.getTime() : 0;
        if (now - uploaded > stagedMaxAge) {
          await bucket.delete(object.key);
          deletedObjects.push(object.key);
        }
      }
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }
  }

  // Unfinished multipart uploads: their parts take up space until R2 aborts
  // them a week later.
  const uploads = await listMultipartUploads(env, bucketName, 'builds/u');
  for (const upload of uploads) {
    const started = upload.initiated ? upload.initiated.getTime() : 0;
    if (!started || now - started > openMaxAge) {
      const ok = await abortMultipartUpload(env, bucketName, upload.key, upload.uploadId);
      if (ok) abortedUploads.push(upload.key);
    }
  }

  return {
    deletedObjects: deletedObjects.length,
    abortedUploads: abortedUploads.length,
  };
}

async function handleR2(request, env, path, corsHeaders) {
  const url = new URL(request.url);
  const action = path.replace('/api/r2/', '');
  const bucket = env.R2_BUCKET;
  const bucketName = env.R2_BUCKET_NAME || 'korridor-private';

  if (!bucket) {
    return jsonResponse({ error: 'R2 bucket not configured' }, { status: 500, headers: corsHeaders });
  }

  // GET /api/r2/presign?key=...&action=put|get&expires=3600
  if (action === 'presign') {
    const key = url.searchParams.get('key');
    const actionType = url.searchParams.get('action') || 'put';
    const expires = parseInt(url.searchParams.get('expires') || '3600');

    if (!key) {
      return jsonResponse({ error: 'key parameter required' }, { status: 400, headers: corsHeaders });
    }

    const signedUrl = await createPresignedUrl(bucketName, key, actionType, expires, env);
    return jsonResponse({ url: signedUrl, key, action: actionType, expires }, corsHeaders);
  }

  // GET /api/r2/list?prefix=...&limit=100
  if (action === 'list') {
    const prefix = url.searchParams.get('prefix') || '';
    const limit = parseInt(url.searchParams.get('limit') || '100');
    const cursor = url.searchParams.get('cursor');

    const objects = await listR2Objects(bucket, prefix, limit, cursor, env);
    return jsonResponse(objects, corsHeaders);
  }

  // DELETE /api/r2/delete?key=...
  if (action === 'delete' && request.method === 'DELETE') {
    const key = url.searchParams.get('key');
    if (!key) {
      return jsonResponse({ error: 'key parameter required' }, { status: 400, headers: corsHeaders });
    }
    await bucket.delete(key);
    return jsonResponse({ success: true }, corsHeaders);
  }

  // GET /api/r2/object?key=... - stream an object through the R2 binding.
  // Used as a download fallback when S3 presigning is unavailable.
  if (action === 'object' && request.method === 'GET') {
    const key = url.searchParams.get('key');
    if (!key) {
      return jsonResponse({ error: 'key parameter required' }, { status: 400, headers: corsHeaders });
    }
    // R2 expects an explicit { offset, length } range object.
    let getOptions;
    const rangeHeader = request.headers.get('Range');
    const rangeMatch = rangeHeader && /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
    if (rangeMatch) {
      const offset = Number(rangeMatch[1]);
      const end = rangeMatch[2] ? Number(rangeMatch[2]) : undefined;
      getOptions = { range: { offset, length: end !== undefined ? end - offset + 1 : undefined } };
    }
    const object = await bucket.get(key, getOptions);
    if (!object) {
      return jsonResponse({ error: 'Object not found', key }, { status: 404, headers: corsHeaders });
    }
    const headers = new Headers(corsHeaders);
    headers.set('Content-Type', (object.httpMetadata && object.httpMetadata.contentType) || 'application/octet-stream');
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Cache-Control', 'no-cache');
    if (object.httpMetadata && object.httpMetadata.contentDisposition) {
      headers.set('Content-Disposition', object.httpMetadata.contentDisposition);
    }
    if (object.range) {
      const start = object.range.offset;
      const length = object.range.length;
      headers.set('Content-Range', `bytes ${start}-${start + length - 1}/${object.size}`);
      headers.set('Content-Length', String(length));
    } else {
      headers.set('Content-Length', String(object.size));
    }
    return new Response(object.body, { headers });
  }

  // POST /api/r2/upload?key=... - upload through the R2 binding.
  // Note: Workers cap the request body at 100 MB, so this endpoint is only
  // used for small files. Large IPAs go through the multipart endpoints below.
  if (action === 'upload' && request.method === 'POST') {
    const key = url.searchParams.get('key');
    if (!key) {
      return jsonResponse({ error: 'key parameter required' }, { status: 400, headers: corsHeaders });
    }
    if (!request.body) {
      return jsonResponse({ error: 'request body required' }, { status: 400, headers: corsHeaders });
    }
    await bucket.put(key, request.body, {
      httpMetadata: { contentType: request.headers.get('Content-Type') || 'application/octet-stream' },
    });
    return jsonResponse({ success: true, key }, corsHeaders);
  }

  // ---------------------------------------------------------------------
  // Multipart upload - used for files larger than the 100 MB body limit.
  //
  // The browser talks to the Worker only twice: once to create the upload
  // and to collect a batch of presigned part URLs, and once at the end to
  // complete it. The parts themselves go straight from the browser to R2,
  // so the Worker never handles the file data.
  //
  //   POST   /api/r2/multipart/init?key=...        -> { uploadId, key, partSize, partCount, urls }
  //   POST   /api/r2/multipart/presign?key=...&uploadId=...&from=1&count=20
  //                                                -> { urls: [{ partNumber, url }] }
  //   POST   /api/r2/multipart/complete?key=...&uploadId=...  body: { parts: [...] }
  //   DELETE /api/r2/multipart/abort?key=...&uploadId=...
  //   POST   /api/r2/multipart/abort?key=...&uploadId=...  (same thing, so
  //           the browser can send it with sendBeacon when the page closes)
  // ---------------------------------------------------------------------
  if (action === 'multipart/init' && request.method === 'POST') {
    const key = url.searchParams.get('key');
    if (!key) {
      return jsonResponse({ error: 'key parameter required' }, { status: 400, headers: corsHeaders });
    }
    const contentType = url.searchParams.get('contentType') || 'application/octet-stream';
    const size = parseInt(url.searchParams.get('size') || '0', 10);

    const uploadId = await createMultipartUpload(env, bucketName, key, contentType);
    if (!uploadId) {
      return jsonResponse({ error: 'Could not start the multipart upload' }, { status: 502, headers: corsHeaders });
    }

    // 8 MiB per part: above R2's 5 MiB minimum for every part except the
    // last, and small enough for a responsive progress bar.
    const requestedPartSize = parseInt(url.searchParams.get('partSize') || '0', 10);
    const partSize = requestedPartSize >= 5 * 1024 * 1024
      ? requestedPartSize
      : 8 * 1024 * 1024;
    const partCount = size > 0 ? Math.ceil(size / partSize) : 1;

    // Hand out the first batch of part URLs right away so the client can
    // start uploading without a second round trip.
    const urls = await presignUploadParts(env, bucketName, key, uploadId, 1, Math.min(20, partCount));

    return jsonResponse({
      uploadId,
      key,
      partSize,
      partCount,
      urls,
    }, corsHeaders);
  }

  if (action === 'multipart/presign' && request.method === 'POST') {
    const key = url.searchParams.get('key');
    const uploadId = url.searchParams.get('uploadId');
    if (!key || !uploadId) {
      return jsonResponse({ error: 'key and uploadId are required' }, { status: 400, headers: corsHeaders });
    }
    const from = parseInt(url.searchParams.get('from') || '1', 10);
    const count = Math.min(100, parseInt(url.searchParams.get('count') || '20', 10));
    const urls = await presignUploadParts(env, bucketName, key, uploadId, from, count);
    return jsonResponse({ urls }, corsHeaders);
  }

  if (action === 'multipart/complete' && request.method === 'POST') {
    const key = url.searchParams.get('key');
    const uploadId = url.searchParams.get('uploadId');
    if (!key || !uploadId) {
      return jsonResponse({ error: 'key and uploadId are required' }, { status: 400, headers: corsHeaders });
    }
    const body = await request.json();
    const parts = Array.isArray(body.parts) ? body.parts : [];
    if (!parts.length) {
      return jsonResponse({ error: 'parts are required' }, { status: 400, headers: corsHeaders });
    }
    parts.sort((a, b) => a.partNumber - b.partNumber);
    const ok = await completeMultipartUpload(env, bucketName, key, uploadId, parts);
    if (!ok) {
      return jsonResponse({ error: 'Could not complete the multipart upload' }, { status: 502, headers: corsHeaders });
    }
    return jsonResponse({ success: true, key }, corsHeaders);
  }

  if (action === 'multipart/abort' && (request.method === 'DELETE' || request.method === 'POST')) {
    const key = url.searchParams.get('key');
    const uploadId = url.searchParams.get('uploadId');
    if (!key || !uploadId) {
      return jsonResponse({ error: 'key and uploadId are required' }, { status: 400, headers: corsHeaders });
    }
    await abortMultipartUpload(env, bucketName, key, uploadId);
    return jsonResponse({ success: true, key }, corsHeaders);
  }

  return jsonResponse({ error: 'Invalid R2 action' }, { status: 400, headers: corsHeaders });
}

/* -------------------------------------------------------- R2 multipart */

/**
 * Sign an S3 API request with SigV4 header authentication.
 *
 * The multipart upload is driven through the S3 API because the browser has
 * to PUT the parts itself; the R2 binding's multipart handles cannot be
 * addressed from outside the Worker.
 */
async function s3Request(env, bucketName, method, key, pairs, body, extraHeaders) {
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  const region = 'auto';
  const service = 's3';
  const algorithm = 'AWS4-HMAC-SHA256';

  if (!accountId || !accessKeyId || !secretAccessKey) {
    return { ok: false, error: 'R2 credentials are not configured' };
  }

  const host = `${accountId}.r2.cloudflarestorage.com`;
  const endpoint = `https://${host}`;
  const canonicalUri = `/${bucketName}/${key.split('/').map(awsEncode).join('/')}`;
  const canonicalQuery = canonicalQueryString(pairs);
  const payload = body === undefined || body === null ? '' : String(body);
  const payloadHash = await sha256Hex(payload);
  const dateStamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

  // Every header that is signed must be listed in signedHeaders, sorted.
  const headerMap = {
    'host': host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': dateStamp,
  };
  for (const [name, value] of Object.entries(extraHeaders || {})) {
    headerMap[name.toLowerCase()] = value;
  }
  const signedHeaderNames = Object.keys(headerMap).sort();
  const canonicalHeaders = signedHeaderNames.map((n) => `${n}:${headerMap[n]}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const shortDate = dateStamp.slice(0, 8);
  const credentialScope = `${shortDate}/${region}/${service}/aws4_request`;
  const stringToSign = `${algorithm}\n${dateStamp}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

  const kDate = await hmac('AWS4' + secretAccessKey, shortDate);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  const kSigning = await hmac(kService, 'aws4_request');
  const signature = toHex(await hmac(kSigning, stringToSign));

  const authorization =
    `${algorithm} Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers = { ...headerMap, 'Authorization': authorization };
  delete headers.host; // fetch sets the Host header itself

  const url = `${endpoint}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  const resp = await fetch(url, {
    method,
    headers,
    body: method === 'GET' || method === 'DELETE' ? undefined : payload,
  });
  const text = await resp.text();
  if (!resp.ok) {
    return { ok: false, status: resp.status, error: text.slice(0, 800) };
  }
  return { ok: true, status: resp.status, body: text };
}

async function createMultipartUpload(env, bucketName, key, contentType) {
  const result = await s3Request(
    env, bucketName, 'POST', key, [['uploads', '']], '', { 'Content-Type': contentType }
  );
  if (!result.ok) {
    console.error('CreateMultipartUpload failed:', result.error);
    return null;
  }
  const match = /<UploadId>([^<]+)<\/UploadId>/.exec(result.body || '');
  return match ? match[1] : null;
}

async function completeMultipartUpload(env, bucketName, key, uploadId, parts) {
  const xml =
    '<CompleteMultipartUpload>' +
    parts
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
      .join('') +
    '</CompleteMultipartUpload>';
  const result = await s3Request(
    env, bucketName, 'POST', key, [['uploadId', uploadId]], xml,
    { 'Content-Type': 'application/xml' }
  );
  if (!result.ok) {
    console.error('CompleteMultipartUpload failed:', result.error);
    return false;
  }
  return true;
}

async function abortMultipartUpload(env, bucketName, key, uploadId) {
  const result = await s3Request(
    env, bucketName, 'DELETE', key, [['uploadId', uploadId]], '', {}
  );
  return result.ok;
}

/**
 * List the multipart uploads that were started but never finished.
 *
 * The parts of an open upload still take up space in the bucket, so the
 * cleanup job aborts the ones that are left over.
 */
async function listMultipartUploads(env, bucketName, prefix) {
  const pairs = [];
  if (prefix) pairs.push(['prefix', prefix]);
  pairs.push(['uploads', '']);

  const result = await s3Request(env, bucketName, 'GET', '', pairs, '', {});
  if (!result.ok) {
    console.error('ListMultipartUploads failed:', result.error);
    return [];
  }

  const uploads = [];
  const re = /<Upload>([\s\S]*?)<\/Upload>/g;
  let match;
  while ((match = re.exec(result.body || '')) !== null) {
    const block = match[1];
    const key = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    const uploadId = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(block);
    const initiated = /<Initiated>([\s\S]*?)<\/Initiated>/.exec(block);
    if (!key || !uploadId) continue;
    uploads.push({
      key: decodeXml(key[1]),
      uploadId: uploadId[1],
      initiated: initiated ? new Date(initiated[1]) : null,
    });
  }
  return uploads;
}

/**
 * Undo the XML escaping of a key that came back from the S3 API.
 */
function decodeXml(value) {
  const LT = String.fromCharCode(60);  // <
  const GT = String.fromCharCode(62);  // >
  const AMP = String.fromCharCode(38); // &
  return String(value)
    .split('&' + 'lt;').join(LT)
    .split('&' + 'gt;').join(GT)
    .split('&' + 'quot;').join('"')
    .split('&' + 'apos;').join("'")
    .split('&' + 'amp;').join(AMP);
}

/**
 * Presign a batch of UploadPart URLs.
 *
 * The browser can then PUT the parts straight to R2 without the Worker
 * seeing a single byte of the file.
 */
async function presignUploadParts(env, bucketName, key, uploadId, from, count) {
  const urls = [];
  const now = new Date();
  const dateStamp = now.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const shortDate = dateStamp.slice(0, 8);
  const credential = `${env.R2_ACCESS_KEY_ID}/${shortDate}/auto/s3/aws4_request`;

  for (let i = 0; i < count; i++) {
    const partNumber = from + i;

    // The operation parameters come first in the URL, then the auth
    // parameters. The canonical query string used for signing is sorted
    // separately (see signPresignedQuery).
    const operationParams = [
      ['partNumber', String(partNumber)],
      ['uploadId', uploadId],
    ];
    const authParams = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', credential],
      ['X-Amz-Date', dateStamp],
      ['X-Amz-Expires', '3600'],
      ['X-Amz-SignedHeaders', 'host'],
    ];

    const queryString =
      encodeQueryPairs(operationParams) + '&' + encodeQueryPairs(authParams);

    const signature = await signPresignedQuery(
      env, bucketName, key, 'PUT', [...operationParams, ...authParams], dateStamp
    );

    urls.push({
      partNumber,
      url:
        `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/` +
        `${bucketName}/${key.split('/').map(awsEncode).join('/')}` +
        `?${queryString}&X-Amz-Signature=${signature}`,
    });
  }
  return urls;
}

/** Encode name/value pairs into a query string, preserving their order. */
function encodeQueryPairs(pairs) {
  return pairs
    .map(([name, value]) => `${awsEncode(name)}=${awsEncode(value)}`)
    .join('&');
}

/**
 * Build the canonical query string SigV4 signs.
 *
 * SigV4 requires the URI-encoded parameters to be sorted by name; the order
 * they appear in the actual URL does not matter.
 */
function canonicalQueryString(pairs) {
  const encoded = pairs.map(([name, value]) => [awsEncode(name), awsEncode(value)]);
  encoded.sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
  );
  return encoded.map(([name, value]) => `${name}=${value}`).join('&');
}

/**
 * Sign a presigned query string.
 *
 * SigV4 requires the canonical query string to have its URI-encoded
 * parameters sorted by name; the order they appear in the URL does not
 * matter.
 */
async function signPresignedQuery(env, bucketName, key, method, pairs, dateStamp) {
  const algorithm = 'AWS4-HMAC-SHA256';
  const region = 'auto';
  const service = 's3';
  const host = `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${bucketName}/${key.split('/').map(awsEncode).join('/')}`;

  const canonicalQuery = canonicalQueryString(pairs);
  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\nhost\nUNSIGNED-PAYLOAD`;

  const shortDate = dateStamp.slice(0, 8);
  const credentialScope = `${shortDate}/${region}/${service}/aws4_request`;
  const stringToSign = `${algorithm}\n${dateStamp}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

  const kDate = await hmac('AWS4' + env.R2_SECRET_ACCESS_KEY, shortDate);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  const kSigning = await hmac(kService, 'aws4_request');
  return toHex(await hmac(kSigning, stringToSign));
}

/** RFC 3986 encoding as SigV4 expects it. */
function awsEncode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

function escapeXml(value) {
  // The entity names are assembled at run time so that no tooling can
  // rewrite them while this file is being edited.
  const amp = String.fromCharCode(38);
  const quot = String.fromCharCode(34);
  const apos = String.fromCharCode(39);
  const lt = String.fromCharCode(60);
  const gt = String.fromCharCode(62);
  return String(value)
    .split(amp).join(amp + 'amp' + ';')
    .split(lt).join(amp + 'lt' + ';')
    .split(gt).join(amp + 'gt' + ';')
    .split(quot).join(amp + 'quot' + ';')
    .split(apos).join(amp + 'apos' + ';');
}

/* ------------------------------------------------------------------ admin */

async function handleAdmin(request, env, path, corsHeaders) {
  const url = new URL(request.url);
  const action = path.replace('/api/admin/', '');
  const bucket = env.R2_BUCKET;

  if (!bucket) {
    return jsonResponse({ error: 'R2 bucket not configured' }, { status: 500, headers: corsHeaders });
  }

  // POST /api/admin/login { password } -> { token, expiresAt }
  if (action === 'login' && request.method === 'POST') {
    let password = '';
    try {
      const body = await request.json();
      password = String(body.password || '');
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, { status: 400, headers: corsHeaders });
    }
    if (!env.ADMIN_PASSWORD || !env.ADMIN_TOKEN_SECRET) {
      return jsonResponse({ error: 'Admin login is not configured' }, { status: 500, headers: corsHeaders });
    }
    if (!timingSafeEqual(password, env.ADMIN_PASSWORD)) {
      return jsonResponse({ error: 'Wrong password' }, { status: 401, headers: corsHeaders });
    }
    const expiresAt = Date.now() + 1000 * 60 * 60 * 12;
    const token = await signAdminToken(expiresAt, env.ADMIN_TOKEN_SECRET);
    return jsonResponse({ token, expiresAt }, corsHeaders);
  }

  // Everything below needs a valid admin token.
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!(await verifyAdminToken(token, env.ADMIN_TOKEN_SECRET))) {
    return jsonResponse({ error: 'Not authorised' }, { status: 401, headers: corsHeaders });
  }

  // GET /api/admin/builds -> every build that was ever signed
  if (action === 'builds' && request.method === 'GET') {
    const builds = await collectBuilds(bucket, env);
    return jsonResponse({ builds }, corsHeaders);
  }

  // POST /api/admin/review { id, decision: 'approve' | 'reject' | 'unpublish' }
  //
  //  approve   - the build stays on R2 and is shown in the Games tab
  //  reject    - every object of the build is deleted from R2 to free storage
  //  unpublish - the build stays on R2 but is hidden from the Games tab
  if (action === 'review' && request.method === 'POST') {
    const body = await request.json();
    const id = String(body.id || '');
    const decision = String(body.decision || '').toLowerCase();
    if (!id) {
      return jsonResponse({ error: 'id is required' }, { status: 400, headers: corsHeaders });
    }
    if (!['approve', 'reject', 'unpublish'].includes(decision)) {
      return jsonResponse(
        { error: "decision must be 'approve', 'reject' or 'unpublish'" },
        { status: 400, headers: corsHeaders }
      );
    }
    const name = body.name ? String(body.name).slice(0, 80) : '';

    const state = await readPublishedState(bucket, true);

    if (decision === 'approve') {
      state[id] = { publishedAt: new Date().toISOString(), name };
      await writePublishedState(bucket, state);
      return jsonResponse({ success: true, decision, id, published: true }, corsHeaders);
    }

    if (decision === 'unpublish') {
      delete state[id];
      await writePublishedState(bucket, state);
      return jsonResponse({ success: true, decision, id, published: false }, corsHeaders);
    }

    // decision === 'reject' -> free the storage: remove every published object
    // of this build, its registry entry and its published state.
    const removed = await deleteBuild(bucket, id);
    delete state[id];
    await writePublishedState(bucket, state);
    dylibCache.clear();
    return jsonResponse({ success: true, decision, id, published: false, removed }, corsHeaders);
  }

  return jsonResponse({ error: 'Invalid admin action' }, { status: 400, headers: corsHeaders });
}

/* ------------------------------------------------------------------ games */

// GET /api/games -> the builds an admin published to the Games tab.
async function handleGames(request, env, corsHeaders) {
  const bucket = env.R2_BUCKET;
  if (!bucket) {
    return jsonResponse({ error: 'R2 bucket not configured' }, { status: 500, headers: corsHeaders });
  }
  const builds = await collectBuilds(bucket, env);
  const games = builds
    .filter((b) => b.published)
    .map((b) => ({
      id: b.id,
      name: b.publishedName || b.name,
      version: b.version,
      buildNumber: b.buildNumber,
      bundleId: b.bundleId,
      size: b.size,
      hasDylib: b.hasDylib,
      dylibs: b.dylibs,
      requester: b.requester,
      signedAt: b.signedAt,
      ipaUrl: b.ipaUrl,
      manifestUrl: b.manifestUrl,
      pageUrl: b.pageUrl,
    }));
  return jsonResponse({ games }, corsHeaders);
}

/* ------------------------------------------------------- build registry */

const REGISTRY_PREFIX = 'builds-registry/';
const PUBLISHED_KEY = 'admin/published.json';
const SIGNED_PREFIX = 'signed/';

// Cache for the dylib probe so the admin list does not re-read every IPA.
const dylibCache = new Map();

/**
 * Collect every signed build.
 *
 * Two sources are merged:
 *  1. `builds-registry/*.json` - written by the signing workflow. Holds the
 *     full metadata (requester, bundle id, dylib flag, ...).
 *  2. `signed/` - the published objects themselves. Builds that were signed
 *     before the registry existed only exist here, so they are synthesised
 *     into records as well.
 */
async function collectBuilds(bucket, env) {
  const registryDocs = new Map();
  const registry = await listR2Objects(bucket, REGISTRY_PREFIX, 1000);
  for (const obj of registry.objects) {
    if (!obj.key.endsWith('.json')) continue;
    const doc = await readJson(bucket, obj.key);
    if (!doc) continue;
    const id = String(doc.id || obj.key.slice(REGISTRY_PREFIX.length).replace(/\.json$/, ''));
    registryDocs.set(id, Object.assign({}, doc, { id }));
  }

  const publishedState = await readPublishedState(bucket);

  // Group the published objects by their folder: signed/<version>-<build>-<tag>/
  const folders = new Map();
  const signed = await listR2Objects(bucket, SIGNED_PREFIX, 1000);
  for (const obj of signed.objects) {
    const parts = obj.key.split('/');
    if (parts.length < 3) continue;
    const folder = parts[0] + '/' + parts[1];
    if (!folders.has(folder)) {
      folders.set(folder, { folder, files: new Map(), uploaded: 0 });
    }
    const entry = folders.get(folder);
    entry.files.set(parts.slice(2).join('/'), obj);
    const when = Date.parse(obj.uploaded || '') || 0;
    if (when > entry.uploaded) entry.uploaded = when;
  }

  const builds = [];

  for (const [id, doc] of registryDocs) {
    const folder = doc.prefix ? String(doc.prefix) : null;
    const entry = folder ? folders.get(folder) : null;
    const files = entry ? entry.files : new Map();
    const ipaObj = findFile(files, /\.ipa$/i);
    const manifestObj = files.get('manifest.plist');
    const pageObj = files.get('index.html');

    const size = doc.size || (ipaObj ? ipaObj.size : 0);
    const hasDylib = typeof doc.hasDylib === 'boolean' ? doc.hasDylib : null;
    const publishedInfo = publishedState[id] || null;

    builds.push({
      id,
      name: doc.displayName || doc.name || id,
      version: doc.version || guessVersion(id),
      buildNumber: doc.buildNumber || guessBuildNumber(id),
      bundleId: doc.bundleId || '',
      requester: doc.requester || '',
      requestId: doc.requestId || '',
      runId: doc.runId || '',
      requested: doc.requestGames === true,
      hasDylib,
      dylibs: Array.isArray(doc.dylibs) ? doc.dylibs : [],
      size,
      signedAt: doc.signedAt || (entry ? new Date(entry.uploaded).toISOString() : ''),
      published: !!publishedInfo,
      publishedName: publishedInfo ? publishedInfo.name || '' : '',
      publishedAt: publishedInfo ? publishedInfo.publishedAt : null,
      ipaKey: ipaObj ? ipaObj.key : (doc.ipaKey || ''),
      manifestKey: manifestObj ? manifestObj.key : (doc.manifestKey || ''),
      pageKey: pageObj ? pageObj.key : (doc.pageKey || ''),
      ipaUrl: publicUrl(env, ipaObj ? ipaObj.key : doc.ipaKey || ''),
      manifestUrl: publicUrl(env, manifestObj ? manifestObj.key : doc.manifestKey || ''),
      pageUrl: publicUrl(env, pageObj ? pageObj.key : doc.pageKey || ''),
      legacy: false,
    });
  }

  // Builds signed before the registry existed: synthesise a record from the
  // published objects so the admin still sees them.
  for (const [folder, entry] of folders) {
    const id = folder.slice(SIGNED_PREFIX.length);
    if (registryDocs.has(id)) continue;
    const ipaObj = findFile(entry.files, /\.ipa$/i);
    const manifestObj = entry.files.get('manifest.plist');
    const pageObj = entry.files.get('index.html');
    if (!ipaObj) continue;

    let hasDylib = null;
    let dylibs = [];
    const cached = dylibCache.get(ipaObj.key);
    if (cached) {
      hasDylib = cached.hasDylib;
      dylibs = cached.dylibs;
    } else {
      const probe = await probeZipDylibs(bucket, ipaObj.key);
      hasDylib = probe.known ? probe.dylibs.length > 0 : null;
      dylibs = probe.dylibs;
      dylibCache.set(ipaObj.key, { hasDylib, dylibs });
    }

    const publishedInfo = publishedState[id] || null;
    builds.push({
      id,
      name: id,
      version: guessVersion(id),
      buildNumber: guessBuildNumber(id),
      bundleId: '',
      requester: '',
      requestId: '',
      runId: '',
      requested: false,
      hasDylib,
      dylibs,
      size: ipaObj.size,
      signedAt: new Date(entry.uploaded).toISOString(),
      published: !!publishedInfo,
      publishedName: publishedInfo ? publishedInfo.name || '' : '',
      publishedAt: publishedInfo ? publishedInfo.publishedAt : null,
      ipaKey: ipaObj.key,
      manifestKey: manifestObj ? manifestObj.key : '',
      pageKey: pageObj ? pageObj.key : '',
      ipaUrl: publicUrl(env, ipaObj.key),
      manifestUrl: publicUrl(env, manifestObj ? manifestObj.key : ''),
      pageUrl: publicUrl(env, pageObj ? pageObj.key : ''),
      legacy: true,
    });
  }

  builds.sort((a, b) => (Date.parse(b.signedAt || '') || 0) - (Date.parse(a.signedAt || '') || 0));
  return builds;
}

function findFile(files, pattern) {
  for (const [name, obj] of files) {
    if (pattern.test(name)) return obj;
  }
  return null;
}

function guessVersion(id) {
  const m = String(id).match(/^(\d+(?:\.\d+)*)/);
  return m ? m[1] : '';
}

function guessBuildNumber(id) {
  const m = String(id).match(/^\d+(?:\.\d+)*-(\d+)/);
  return m ? m[1] : '';
}

function publicUrl(env, key) {
  if (!key) return '';
  const base = env.R2_PUBLIC_BASE_URL || '';
  if (!base) return '';
  return `${base.replace(/\/$/, '')}/${key}`;
}

async function readJson(bucket, key) {
  const object = await bucket.get(key);
  if (!object) return null;
  try {
    return await object.json();
  } catch {
    return null;
  }
}

/**
 * The state of the Games tab: which builds are published.
 *
 * The file must never be replaced by accident: if it is there but broken, the
 * strict read throws instead of pretending that nothing is published. A silent
 * empty list would make every game disappear from the Games tab the next time
 * an admin approves something.
 */
async function readPublishedState(bucket, strict = false) {
  const object = await bucket.get(PUBLISHED_KEY);
  if (!object) return {};           // nothing has been published yet
  let doc = null;
  try {
    doc = await object.json();
  } catch {
    doc = null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    if (strict) throw new Error('admin/published.json is broken: it is not a JSON object');
    return {};
  }
  return doc;
}

async function writePublishedState(bucket, state) {
  await bucket.put(PUBLISHED_KEY, JSON.stringify(state, null, 2), {
    httpMetadata: { contentType: 'application/json' },
  });
}

/**
 * Delete every object that belongs to a build so a rejected build stops
 * occupying storage: the published objects under signed/<id>/ and the
 * registry entry itself.
 */
async function deleteBuild(bucket, id) {
  const removed = [];

  // The published objects.
  const signed = await listR2Objects(bucket, `${SIGNED_PREFIX}${id}/`, 1000);
  for (const obj of signed.objects) {
    await bucket.delete(obj.key);
    removed.push(obj.key);
  }

  // The registry entry.
  const registryKey = `${REGISTRY_PREFIX}${id}.json`;
  const registry = await bucket.head(registryKey);
  if (registry) {
    await bucket.delete(registryKey);
    removed.push(registryKey);
  }

  return removed;
}

/**
 * Read the central directory of a zip archive straight out of R2 and report
 * which `.dylib` files it contains. Uses range requests, so only a few
 * kilobytes are transferred instead of the whole IPA.
 */
async function probeZipDylibs(bucket, key) {
  try {
    const head = await bucket.head(key);
    if (!head || !head.size) return { known: false, dylibs: [] };
    const size = head.size;

    const tailLength = Math.min(size, 1024 * 1024);
    const tailOffset = size - tailLength;
    const tailObject = await bucket.get(key, { range: { offset: tailOffset, length: tailLength } });
    if (!tailObject) return { known: false, dylibs: [] };
    const tail = new Uint8Array(await tailObject.arrayBuffer());

    // End of central directory record: PK\x05\x06
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return { known: false, dylibs: [] };

    const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    const cdSize = tailView.getUint32(eocd + 12, true);
    const cdOffset = tailView.getUint32(eocd + 16, true);
    if (!cdSize) return { known: false, dylibs: [] };

    let cdBytes;
    if (cdOffset >= tailOffset && cdOffset + cdSize <= size) {
      cdBytes = tail.subarray(cdOffset - tailOffset, cdOffset - tailOffset + cdSize);
    } else {
      const cdObject = await bucket.get(key, { range: { offset: cdOffset, length: cdSize } });
      if (!cdObject) return { known: false, dylibs: [] };
      cdBytes = new Uint8Array(await cdObject.arrayBuffer());
    }

    const names = [];
    const view = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
    const decoder = new TextDecoder();
    let p = 0;
    while (p + 46 <= cdBytes.length) {
      if (view.getUint32(p, true) !== 0x02014b50) break;
      const nameLength = view.getUint16(p + 28, true);
      const extraLength = view.getUint16(p + 30, true);
      const commentLength = view.getUint16(p + 32, true);
      const nameStart = p + 46;
      if (nameStart + nameLength > cdBytes.length) break;
      const name = decoder.decode(cdBytes.subarray(nameStart, nameStart + nameLength));
      if (/\.dylib$/i.test(name)) names.push(name.split('/').pop());
      p = nameStart + nameLength + extraLength + commentLength;
    }
    return { known: true, dylibs: names };
  } catch (e) {
    console.error('dylib probe failed', key, e);
    return { known: false, dylibs: [] };
  }
}

/* ------------------------------------------------------------ admin auth */

async function signAdminToken(expiresAt, secret) {
  const payload = `admin:${expiresAt}`;
  const signature = await hmac(secret, payload);
  return `${expiresAt}.${toHex(signature)}`;
}

async function verifyAdminToken(token, secret) {
  if (!token || !secret) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const expiresAt = Number(token.slice(0, dot));
  const signature = token.slice(dot + 1);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;
  const expected = toHex(await hmac(secret, `admin:${expiresAt}`));
  return timingSafeEqual(signature, expected);
}

function timingSafeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  let mismatch = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    mismatch |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return mismatch === 0;
}

/* --------------------------------------------------------------- github */

async function handleGitHub(request, env, path, corsHeaders) {
  const url = new URL(request.url);
  const action = path.replace('/api/github/', '');
  const githubToken = request.headers.get('X-GitHub-Token') || env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPO || 'XiaolanLin808/ipa-web-signer';

  if (!githubToken) {
    return jsonResponse({ error: 'GitHub token not configured' }, { status: 500, headers: corsHeaders });
  }

  const headers = {
    'Authorization': `Bearer ${githubToken}`,
    'Accept': 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'korridor-ipa-signer',
  };

  // POST /api/github/workflow/dispatch - Trigger workflow
  if (action === 'workflow/dispatch' && request.method === 'POST') {
    const body = await request.json();
    const { workflow_id, ref, inputs } = body;

    // Guard against a malformed signing script reaching CI (e.g. the 'unziq' typo).
    const scriptB64 = inputs && inputs.signing_script_b64;
    if (typeof scriptB64 === 'string' && scriptB64.length > 0) {
      let decoded = '';
      try {
        decoded = atob(scriptB64);
      } catch {
        return jsonResponse({ error: 'signing_script_b64 is not valid base64' }, { status: 400, headers: corsHeaders });
      }
      if (decoded.includes('unziq')) {
        return jsonResponse({ error: "signing_script_b64 contains the typo 'unziq' (expected 'unzip')" }, { status: 400, headers: corsHeaders });
      }
      if (!decoded.includes('unzip')) {
        return jsonResponse({ error: "signing_script_b64 does not use 'unzip' to extract the IPA" }, { status: 400, headers: corsHeaders });
      }
    }

    const resp = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow_id}/dispatches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: ref || 'master', inputs: inputs || {} }),
    });

    if (!resp.ok) {
      const err = await resp.text();
      return jsonResponse({ error: `GitHub API error: ${resp.status} ${err}` }, { status: resp.status, headers: corsHeaders });
    }

    return jsonResponse({ success: true, message: 'Workflow dispatched' }, corsHeaders);
  }

  // GET /api/github/workflow/runs?workflow_id=...&per_page=10
  if (action === 'workflow/runs' && request.method === 'GET') {
    const workflowId = url.searchParams.get('workflow_id') || 'custom-sign.yml';
    const perPage = url.searchParams.get('per_page') || '10';

    const resp = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflowId}/runs?per_page=${perPage}`, {
      headers,
    });

    if (!resp.ok) {
      const err = await resp.text();
      return jsonResponse({ error: `GitHub API error: ${resp.status} ${err}` }, { status: resp.status, headers: corsHeaders });
    }

    const data = await resp.json();
    return jsonResponse(data, corsHeaders);
  }

  // GET /api/github/workflow/run/:run_id
  if (action.startsWith('workflow/run/') && request.method === 'GET') {
    const runId = action.replace('workflow/run/', '');
    const resp = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${runId}`, { headers });

    if (!resp.ok) {
      const err = await resp.text();
      return jsonResponse({ error: `GitHub API error: ${resp.status} ${err}` }, { status: resp.status, headers: corsHeaders });
    }

    const data = await resp.json();
    return jsonResponse(data, corsHeaders);
  }

  // GET /api/github/workflow/run/:run_id/logs
  if (action.startsWith('workflow/run/') && action.endsWith('/logs')) {
    const runId = action.replace('workflow/run/', '').replace('/logs', '');
    const resp = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${runId}/logs`, {
      headers: { ...headers, 'Accept': 'application/vnd.github+json' },
    });

    if (!resp.ok) {
      const err = await resp.text();
      return jsonResponse({ error: `GitHub API error: ${resp.status} ${err}` }, { status: resp.status, headers: corsHeaders });
    }

    // Logs are returned as a zip file - return as base64 or redirect
    const arrayBuffer = await resp.arrayBuffer();
    return new Response(arrayBuffer, {
      headers: { ...corsHeaders, 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="run-${runId}-logs.zip"` },
    });
  }

  return jsonResponse({ error: 'Invalid GitHub action' }, { status: 400, headers: corsHeaders });
}

// R2 Presigned URL Generation (AWS SigV4)
async function createPresignedUrl(bucketName, key, action, expires, env) {
  const accountId = env.R2_ACCOUNT_ID || 'ACCOUNT_ID_NOT_SET';
  const accessKeyId = env.R2_ACCESS_KEY_ID || 'ACCESS_KEY_NOT_SET';
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY || 'SECRET_KEY_NOT_SET';
  const region = 'auto';

  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const service = 's3';
  const algorithm = 'AWS4-HMAC-SHA256';
  const now = new Date();
  const dateStamp = now.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const shortDate = dateStamp.slice(0, 8);

  const method = action === 'get' ? 'GET' : 'PUT';
  // SigV4 canonical URI: URI-encode each path segment but keep '/' unencoded.
  // encodeURIComponent() on the whole key would produce %2F and break the signature.
  const canonicalUri = `/${bucketName}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const canonicalQueryString = `X-Amz-Algorithm=${algorithm}&X-Amz-Credential=${encodeURIComponent(`${accessKeyId}/${shortDate}/${region}/${service}/aws4_request`)}&X-Amz-Date=${dateStamp}&X-Amz-Expires=${expires}&X-Amz-SignedHeaders=host`;
  const canonicalHeaders = `host:${accountId}.r2.cloudflarestorage.com\n`;
  const signedHeaders = 'host';
  const payloadHash = 'UNSIGNED-PAYLOAD';

  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQueryString}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;

  const credentialScope = `${shortDate}/${region}/${service}/aws4_request`;
  const stringToSign = `${algorithm}\n${dateStamp}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

  const kDate = await hmac('AWS4' + secretAccessKey, shortDate);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  const kSigning = await hmac(kService, 'aws4_request');
  const signature = await hmac(kSigning, stringToSign);
  const signatureHex = toHex(signature);

  const authorization = `${algorithm} Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signatureHex}`;

  const signedUrl = `${endpoint}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signatureHex}`;
  return signedUrl;
}

async function listR2Objects(bucket, prefix, limit, cursor, env) {
  const objects = [];
  let returned = 0;
  let currentCursor = cursor;

  try {
    do {
      const listOpts = {
        prefix,
        limit: Math.min(1000, limit - returned),
      };
      if (currentCursor) listOpts.cursor = currentCursor;

      const listResult = await bucket.list(listOpts);

      for (const obj of listResult.objects) {
        objects.push({
          key: obj.key,
          size: obj.size,
          etag: obj.etag,
          uploaded: obj.uploaded,
          httpMetadata: obj.httpMetadata,
          customMetadata: obj.customMetadata,
        });
        returned++;
        if (returned >= limit) break;
      }

      currentCursor = listResult.cursor;
    } while (currentCursor && returned < limit);
  } catch (e) {
    console.error('R2 list error:', e);
    throw e;
  }

  return { objects, truncated: objects.length >= limit, cursor: currentCursor };
}

// Crypto helpers
async function sha256Hex(data) {
  const buffer = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmac(key, data) {
  const keyBuffer = typeof key === 'string' ? new TextEncoder().encode(key) : key;
  const dataBuffer = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const cryptoKey = await crypto.subtle.importKey('raw', keyBuffer, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return await crypto.subtle.sign('HMAC', cryptoKey, dataBuffer);
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Build a JSON Response.
 *
 * Callers pass either a full ResponseInit (`{ status, headers }`) or a plain
 * headers object (the shared `corsHeaders` map). Passing a bare headers map
 * into `new Response(body, options)` silently drops every header, because
 * `Access-Control-Allow-Origin` is not a ResponseInit field - it has to live
 * inside `options.headers`. Normalise both shapes here so CORS is always sent.
 */
function jsonResponse(data, options = {}) {
  const isResponseInit =
    Object.prototype.hasOwnProperty.call(options, 'status') ||
    Object.prototype.hasOwnProperty.call(options, 'statusText') ||
    Object.prototype.hasOwnProperty.call(options, 'headers');

  const init = isResponseInit ? { ...options } : { headers: { ...options } };
  init.headers = { 'Content-Type': 'application/json', ...(init.headers || {}) };

  return new Response(JSON.stringify(data), init);
}
