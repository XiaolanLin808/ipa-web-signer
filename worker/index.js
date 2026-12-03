/**
 * Cloudflare Worker - API Gateway for Serverless IPA Signer
 *
 * Handles:
 * - R2 uploads (chunked multipart) and downloads
 * - Backblaze B2 downloads (the games collection)
 * - R2 file listing
 * - Build registry (metadata for every signed build)
 * - Admin area (login, list every signed build, publish to the Games tab)
 * - GitHub API proxy (trigger workflow, get status)
 * - Storage usage report (how full R2 and B2 are)
 * - CORS handling
 *
 * Storage split:
 *
 *   R2 (Cloudflare, 10 GB free) - the IPA signer
 *     - korridor-staging/    the user uploads (unsigned IPAs + dylibs), in a
 *                            private bucket. The signing runner downloads
 *                            them from here: the R2 egress is free, while a
 *                            download from B2 runs into the B2 bandwidth cap.
 *     - korridor-private/    the hub page (the web UI)
 *
 *   B2 (Backblaze, 10 GB free, private) - the games collection
 *     - signed/              the approved apps: the signed IPA, the OTA
 *                            manifest and the install page
 *     - builds-registry/     the metadata of every signed build
 *     - admin/               the publish state
 *
 * The approved apps are stored in B2 and are downloaded from there: the
 * Worker streams them out of the bucket (the /games/<key> route). Backblaze
 * only allows a public bucket once the account has a payment history, so
 * until then the Worker is the public face of the collection.
 *
 * Every game that is downloaded is copied into the Cloudflare edge cache
 * (caches.default). A repeat install is then served from the edge and does
 * not use the daily B2 download cap. The edge cache is a separate storage
 * system: it does not use any R2 space.
 *
 * It also runs a scheduled cleanup (see the cron trigger in wrangler.toml):
 * every hour it removes the staged uploads and the unfinished multipart
 * uploads that nobody finished, so the buckets do not fill up with files
 * that are never used.
 */

// How long a staged upload (the unsigned IPAs in the R2 staging bucket) may
// stay in the bucket.
const STAGED_UPLOAD_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
// How long an unfinished multipart upload may keep its parts.
const OPEN_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
// How long a staged dylib stays in the staging bucket. The dylibs are small
// and reading them from R2 is free, so they are kept a little longer than
// the staged IPAs.
const STAGING_DYLIB_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
// The free tier of both providers.
const FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB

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

      // The staging bucket: the private copy of the user uploads on their way
      // to the signing runner. The runner downloads from here, because the
      // R2 egress is free while a B2 download runs into the B2 bandwidth cap.
      if (path.startsWith('/api/staging/')) {
        return await handleStaging(request, env, path, corsHeaders);
      }

      // How much space is used in R2 (the IPA signer) and in B2 (the games)
      if (path === '/api/storage') {
        return await handleStorage(request, env, corsHeaders);
      }

      // GitHub API Proxy
      if (path.startsWith('/api/github/')) {
        return await handleGitHub(request, env, path, corsHeaders);
      }

      // Admin area (login + build registry management)
      if (path.startsWith('/api/admin/')) {
        return await handleAdmin(request, env, path, corsHeaders);
      }

      // The signing certificates: the whole catalogue and the status of the
      // one that is used for the next build.
      if (path === '/api/certs' || path === '/api/cert/status') {
        return await handleCerts(request, env, path, corsHeaders);
      }

      // Public list of builds that were published to the Games tab
      if (path === '/api/games') {
        return await handleGames(request, env, corsHeaders);
      }

      // The approved apps themselves: GET /games/<key> streams the object
      // out of the B2 games bucket. Backblaze only hands out a public bucket
      // once the account has a payment history, so the Worker is the public
      // face of the collection. A copy of every download is kept in the
      // Cloudflare edge cache, so a repeat install does not use the B2
      // download cap.
      if (path.startsWith('/games/')) {
        return await handleGameFile(request, env, ctx, path, corsHeaders);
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
   * - the parts of multipart uploads that were never completed,
   * - the same two things in B2, where the user uploads live.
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
    try {
      // The certificate service changes its certificates from time to time
      // (and revokes them), so the list is refreshed every hour.
      const catalogue = await buildCertificateCatalogue(env);
      if (catalogue) {
        const usable = catalogue.certificates.filter((c) => c.p12Available).length;
        const valid = catalogue.certificates.filter((c) => !c.revoked).length;
        console.log(`certificate catalogue: ${usable} usable, ${valid} not revoked`);
      }
    } catch (e) {
      console.error('certificate refresh failed:', e);
    }
  },
};

/**
 * Delete the staged uploads and abort the unfinished multipart uploads.
 *
 * The limits can be overridden with the STAGED_UPLOAD_MAX_AGE_MS (the staged
 * IPAs), STAGING_DYLIB_MAX_AGE_MS (the dylibs) and OPEN_UPLOAD_MAX_AGE_MS
 * (the unfinished multipart uploads) variables (milliseconds).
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

  // The staging bucket: the user uploads that no signing run picked up (or
  // did not finish with) are removed after the staged upload time. The
  // dylibs are kept a little longer: they are small and reading them from
  // R2 is free, while a B2 download uses the B2 bandwidth.
  const staging = env.R2_STAGING_BUCKET;
  if (staging) {
    const dylibMaxAge = Number(env.STAGING_DYLIB_MAX_AGE_MS || STAGING_DYLIB_MAX_AGE_MS);
    for (const prefix of ['uploads/ipas/', 'uploads/dylibs/']) {
      const maxAge = prefix === 'uploads/dylibs/' ? dylibMaxAge : stagedMaxAge;
      let cursor;
      for (let round = 0; round < 10; round++) {
        const listed = await staging.list({ prefix, limit: 1000, cursor });
        for (const object of listed.objects || []) {
          const uploaded = object.uploaded ? object.uploaded.getTime() : 0;
          if (uploaded && now - uploaded > maxAge) {
            await staging.delete(object.key);
            deletedObjects.push(object.key);
          }
        }
        if (!listed.truncated || !listed.cursor) break;
        cursor = listed.cursor;
      }
    }
  }

  // Unfinished multipart uploads: their parts take up space until R2 aborts
  // them a week later.
  const uploads = await listMultipartUploads(r2Target(env), 'builds/u');
  for (const upload of uploads) {
    const started = upload.initiated ? upload.initiated.getTime() : 0;
    if (!started || now - started > openMaxAge) {
      const ok = await abortMultipartUpload(r2Target(env), upload.key, upload.uploadId);
      if (ok) abortedUploads.push(upload.key);
    }
  }

  // The same for the unfinished uploads in the staging bucket.
  if (staging) {
    const stagingTarget = r2StagingTarget(env);
    const stagingUploads = await listMultipartUploads(stagingTarget, 'uploads/');
    for (const upload of stagingUploads) {
      const started = upload.initiated ? upload.initiated.getTime() : 0;
      if (!started || now - started > openMaxAge) {
        const ok = await abortMultipartUpload(stagingTarget, upload.key, upload.uploadId);
        if (ok) abortedUploads.push(upload.key);
      }
    }
  }

  // The same cleanup for the user uploads in B2.
  const b2 = cleanupB2Uploads(env, now);
  deletedObjects.push(...b2.deletedObjects);
  abortedUploads.push(...b2.abortedUploads);

  return {
    deletedObjects: deletedObjects.length,
    abortedUploads: abortedUploads.length,
  };
}

/**
 * Clean up the B2 games bucket.
 *
 * The approved apps stay in B2 for good, so nothing is deleted here. What
 * can pile up are the parts of multipart uploads that were never finished:
 * the workflow uploads the signed IPA with 'aws s3 cp', which uses a
 * multipart upload for the big files.
 */
async function cleanupB2Uploads(env, now) {
  const target = b2GamesTarget(env);
  const deletedObjects = [];
  const abortedUploads = [];

  if (!target.accessKeyId || !target.secretAccessKey) {
    // B2 is not configured (yet) - nothing to clean.
    return { deletedObjects, abortedUploads };
  }

  const openMaxAge = Number(env.OPEN_UPLOAD_MAX_AGE_MS || OPEN_UPLOAD_MAX_AGE_MS);

  // Multipart uploads that were started but never finished.
  const uploads = await listMultipartUploads(target, '');
  for (const upload of uploads) {
    const started = upload.initiated ? upload.initiated.getTime() : 0;
    if (!started || now - started > openMaxAge) {
      const ok = await abortMultipartUpload(target, upload.key, upload.uploadId);
      if (ok) abortedUploads.push(upload.key);
    }
  }

  return { deletedObjects, abortedUploads };
}

/**
 * The two R2 buckets are served by the same code:
 *
 *   /api/r2/       the games bucket (public through its r2.dev URL)
 *   /api/staging/  the staging bucket (private: the user uploads live here
 *                  while the signing runner picks them up)
 */
async function handleR2(request, env, path, corsHeaders) {
  return handleR2Bucket(request, env, path, corsHeaders, {
    bucket: env.R2_BUCKET,
    target: r2Target(env),
    base: '/api/r2/',
    label: 'R2',
  });
}

async function handleStaging(request, env, path, corsHeaders) {
  return handleR2Bucket(request, env, path, corsHeaders, {
    bucket: env.R2_STAGING_BUCKET,
    target: r2StagingTarget(env),
    base: '/api/staging/',
    label: 'R2 staging',
  });
}

async function handleR2Bucket(request, env, path, corsHeaders, options) {
  const url = new URL(request.url);
  const action = path.replace(options.base, '');
  const bucket = options.bucket;
  const target = options.target;

  if (!bucket) {
    return jsonResponse(
      { error: `${options.label} bucket not configured` },
      { status: 500, headers: corsHeaders }
    );
  }

  // GET /api/r2/presign?key=...&action=put|get&expires=3600
  if (action === 'presign') {
    const key = url.searchParams.get('key');
    const actionType = url.searchParams.get('action') || 'put';
    const expires = parseInt(url.searchParams.get('expires') || '3600');

    if (!key) {
      return jsonResponse({ error: 'key parameter required' }, { status: 400, headers: corsHeaders });
    }

    const signedUrl = await createPresignedUrl(target, key, actionType, expires);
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

    const uploadId = await createMultipartUpload(target, key, contentType);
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
    const urls = await presignUploadParts(target, key, uploadId, 1, Math.min(20, partCount));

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
    const urls = await presignUploadParts(target, key, uploadId, from, count);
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
    const ok = await completeMultipartUpload(target, key, uploadId, parts);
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
    await abortMultipartUpload(target, key, uploadId);
    return jsonResponse({ success: true, key }, corsHeaders);
  }

  return jsonResponse({ error: 'Invalid R2 action' }, { status: 400, headers: corsHeaders });
}

/* ------------------------------------------------------- B2 games bucket */

// The Cloudflare edge cache holds a copy of every game that is downloaded.
// A repeat install is then served from the edge and does not touch B2, so
// it does not use the daily B2 download cap.
//
// The edge cache is its own storage system: it does not use any R2 space
// and it is not billed like R2 either.
//
// The Cache API refuses objects bigger than 512 MB, so files above that
// size are always streamed straight from B2.
const EDGE_CACHE_MAX_BYTES = 500 * 1024 * 1024;

/**
 * The approved apps, served out of the Backblaze bucket.
 *
 * Backblaze only hands out a public bucket once the account has a payment
 * history, so the Worker streams the files: the bytes come from B2, the URL
 * is permanent and the bucket itself stays private.
 *
 * Every answer is copied into the Cloudflare edge cache. The next download
 * of the same file is served from the edge (X-Edge-Cache: HIT) and does not
 * count towards the B2 download cap.
 */
async function handleGameFile(request, env, ctx, path, corsHeaders) {
  const key = decodeURIComponent(path.replace('/games/', ''));
  if (!key || key.includes('..')) {
    return jsonResponse({ error: 'Not Found' }, { status: 404, headers: corsHeaders });
  }

  const range = request.headers.get('Range');
  const cache = caches.default;

  // The cache key is the address of the file without the query string (the
  // answer does not depend on it). The Range header stays on the key: when
  // the whole file is in the cache, Cloudflare slices out the part that the
  // client asked for.
  const cacheKey = new Request(canonicalCacheUrl(request.url), {
    method: 'GET',
    headers: range ? { Range: range } : {},
  });

  const cached = await cache.match(cacheKey);
  if (cached) {
    // HIT: the bytes come from the edge, B2 is not touched at all.
    return withEdgeCacheState(cached, 'HIT');
  }

  const target = b2GamesTarget(env);
  if (!targetConfigured(target)) {
    return jsonResponse(
      { error: 'B2 is not configured. Set B2_ACCESS_KEY_ID and B2_SECRET_ACCESS_KEY.' },
      { status: 500, headers: corsHeaders }
    );
  }

  const object = await b2GetObject(target, key, range);
  if (!object.ok) {
    return jsonResponse(
      { error: object.error || 'Object not found', key },
      { status: object.status || 404, headers: corsHeaders }
    );
  }

  const headers = new Headers(corsHeaders);
  headers.set('Content-Type', object.contentType || 'application/octet-stream');
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'public,max-age=31536000,immutable');
  if (object.contentLength) headers.set('Content-Length', String(object.contentLength));
  if (object.contentRange) headers.set('Content-Range', object.contentRange);

  // A partial answer (206) and a file that is bigger than the cache limit
  // cannot be put into the cache: those downloads always come from B2.
  const cacheable = !range && edgeCacheFits(object.contentLength);
  headers.set('X-Edge-Cache', cacheable ? 'MISS' : 'BYPASS');

  // 206 when the client asked for a part of the file, 200 for the whole one.
  const response = new Response(object.body, { status: object.status || 200, headers });
  if (cacheable) {
    // The copy in the cache is written in the background: the download of
    // the client does not wait for it.
    ctx.waitUntil(
      cache.put(cacheKey, response.clone()).catch((e) => {
        console.warn('edge cache put failed:', key, e && e.message ? e.message : e);
      })
    );
  }
  return response;
}

/**
 * The cache key of a game file: its address without the query string.
 */
function canonicalCacheUrl(rawUrl) {
  const url = new URL(rawUrl);
  return `${url.origin}${url.pathname}`;
}

/**
 * Is a file small enough for the edge cache? The Cache API refuses objects
 * bigger than 512 MB.
 */
function edgeCacheFits(contentLength) {
  const size = Number(contentLength || 0);
  if (!size) return true; // unknown size: try it, cache.put complains if it is too big
  return size <= EDGE_CACHE_MAX_BYTES;
}

/**
 * Mark a response with where the bytes came from:
 *   HIT    - they came from the edge cache,
 *   MISS   - they came from B2 and are copied into the cache now,
 *   BYPASS - they came from B2 and are too big (or partial) for the cache.
 */
function withEdgeCacheState(response, state) {
  const headers = new Headers(response.headers);
  headers.set('X-Edge-Cache', state);
  return new Response(response.body, { status: response.status, headers });
}

/**
 * Remove a game file from the edge cache.
 *
 * A rejected build has to disappear from the edge as well, otherwise its
 * files would still be downloadable from the cache for the rest of the
 * cache lifetime. The origin of the request is used, because that is the
 * address the file was cached under.
 */
async function purgeEdgeCache(origin, key) {
  if (!origin || !key) return;
  try {
    await caches.default.delete(new Request(`${origin}/games/${key}`));
  } catch (e) {
    console.warn('edge cache purge failed:', key, e && e.message ? e.message : e);
  }
}

/**
 * Read an object from a B2 bucket.
 *
 * The S3 API is used directly (the R2 binding cannot read B2). A Range
 * header is passed through, so the admin can probe the central directory of
 * a big IPA without downloading the whole file. The body is streamed back,
 * so a 600 MB IPA does not have to fit into the memory of the Worker.
 */
async function b2GetObject(target, key, range) {
  const extra = {};
  if (range) extra.Range = range;

  const resp = await s3Fetch(target, 'GET', key, [], '', extra);
  if (!resp.ok && resp.status !== 206) {
    const text = await resp.text();
    return { ok: false, status: resp.status, error: text.slice(0, 300) };
  }
  return {
    ok: true,
    status: resp.status,
    body: resp.body,
    contentType: resp.headers.get('Content-Type') || '',
    contentLength: resp.headers.get('Content-Length') || '',
    contentRange: resp.headers.get('Content-Range') || '',
  };
}

/** Read a small object (a JSON document) from a B2 bucket. */
async function b2GetJson(target, key) {
  const object = await b2GetObject(target, key);
  if (!object.ok) return null;
  try {
    const text = await new Response(object.body).text();
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Write a small object (a JSON document) to a B2 bucket. */
async function b2PutJson(target, key, value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value, null, 2));
  const result = await s3Request(
    target, 'PUT', key, [], bytes, { 'Content-Type': 'application/json' }
  );
  return result.ok;
}

/** The size of an object in a B2 bucket (0 when it does not exist). */
async function b2ObjectSize(target, key) {
  const resp = await s3Fetch(target, 'HEAD', key, [], '', {});
  if (!resp.ok) return 0;
  return Number(resp.headers.get('Content-Length') || 0);
}

/**
 * List the objects in a B2 bucket (ListObjectsV2).
 *
 * The R2 binding cannot be used for B2, so the objects are read through the
 * S3 API and the XML answer is parsed here.
 */
async function listB2Objects(target, prefix, limit, cursor) {
  const objects = [];
  let token = cursor;
  let truncated = false;
  let nextToken = null;

  const maxKeys = Math.min(1000, Math.max(1, limit || 100));

  do {
    const pairs = [['list-type', '2'], ['max-keys', String(maxKeys)]];
    if (prefix) pairs.push(['prefix', prefix]);
    if (token) pairs.push(['continuation-token', token]);

    const result = await s3Request(target, 'GET', '', pairs, '', {});
    if (!result.ok) {
      console.error('B2 list failed:', result.error);
      return { objects, truncated: false, cursor: null, error: result.error };
    }

    const body = result.body || '';
    const re = /<Contents>([\s\S]*?)<\/Contents>/g;
    let match;
    while ((match = re.exec(body)) !== null) {
      const block = match[1];
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(block);
      if (!key) continue;
      const size = /<Size>([\s\S]*?)<\/Size>/.exec(block);
      const etag = /<ETag>([\s\S]*?)<\/ETag>/.exec(block);
      const uploaded = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block);
      objects.push({
        key: decodeXml(key[1]),
        size: size ? Number(size[1]) : 0,
        etag: etag ? decodeXml(etag[1]) : '',
        uploaded: uploaded ? uploaded[1] : '',
      });
    }

    const isTruncated = /<IsTruncated>([\s\S]*?)<\/IsTruncated>/.exec(body);
    truncated = !!(isTruncated && isTruncated[1].trim().toLowerCase() === 'true');
    const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(body);
    nextToken = next ? next[1] : null;
    token = nextToken;
  } while (truncated && token && objects.length < maxKeys);

  return {
    objects: objects.slice(0, maxKeys),
    truncated,
    cursor: truncated ? nextToken : null,
  };
}

/** Delete one object from B2. */
async function deleteB2Object(target, key) {
  const result = await s3Request(target, 'DELETE', key, [], '', {});
  return result.ok;
}

/* --------------------------------------------------------------- storage */

/**
 * GET /api/storage - how much space is used where.
 *
 * R2 is the IPA signer (the user uploads in the staging bucket) and B2 is
 * the games collection. Both are shown with their free tier so the page can
 * point out when a bucket is running full.
 */
async function handleStorage(request, env, corsHeaders) {
  const r2 = await r2Usage(env);
  const b2 = await b2Usage(env);
  return jsonResponse({ r2, b2, freeTierBytes: FREE_TIER_BYTES }, corsHeaders);
}

/**
 * How much of R2 is used.
 *
 * R2 is the IPA signer: the user uploads wait in the staging bucket until
 * the signing runner picks them up, and the hub page lives in the second
 * bucket.
 */
async function r2Usage(env) {
  const usage = {
    configured: !!env.R2_STAGING_BUCKET,
    bucket: env.R2_STAGING_BUCKET_NAME || 'korridor-staging',
    bytes: 0,
    objects: 0,
    ipas: 0,
    ipasBytes: 0,
    dylibs: 0,
    dylibsBytes: 0,
    error: '',
  };

  const buckets = [
    { bucket: env.R2_STAGING_BUCKET, prefix: 'uploads/' },
    { bucket: env.R2_BUCKET, prefix: '' },
  ];

  for (const entry of buckets) {
    if (!entry.bucket) continue;
    try {
      let cursor;
      for (let round = 0; round < 10; round++) {
        const listed = await entry.bucket.list({
          prefix: entry.prefix,
          limit: 1000,
          cursor,
        });
        for (const object of listed.objects || []) {
          usage.bytes += object.size || 0;
          usage.objects++;
          if (object.key.startsWith('uploads/ipas/')) {
            usage.ipas++;
            usage.ipasBytes += object.size || 0;
          } else if (object.key.startsWith('uploads/dylibs/')) {
            usage.dylibs++;
            usage.dylibsBytes += object.size || 0;
          }
        }
        if (!listed.truncated || !listed.cursor) break;
        cursor = listed.cursor;
      }
    } catch (e) {
      usage.error = e.message;
    }
  }
  return usage;
}

/** How much of the B2 bucket is used by the games collection. */
async function b2Usage(env) {
  const target = b2GamesTarget(env);
  const usage = {
    configured: targetConfigured(target),
    bucket: target.bucket,
    region: target.region,
    bytes: 0,
    objects: 0,
    games: 0,
    gamesBytes: 0,
    error: '',
  };
  if (!usage.configured) return usage;

  const folders = new Set();
  try {
    let cursor;
    for (let round = 0; round < 20; round++) {
      const listed = await listB2Objects(target, '', 1000, cursor);
      if (listed.error) {
        usage.error = listed.error;
        break;
      }
      for (const object of listed.objects) {
        usage.bytes += object.size || 0;
        usage.objects++;
        if (object.key.startsWith('signed/')) {
          usage.gamesBytes += object.size || 0;
          const parts = object.key.split('/');
          if (parts.length >= 3) folders.add(parts[0] + '/' + parts[1]);
        }
      }
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }
  } catch (e) {
    usage.error = e.message;
  }
  usage.games = folders.size;
  return usage;
}

/* --------------------------------------------------------- S3 (R2 + B2) */

/**
 * The two storage backends are both talked to with the S3 API, so one
 * implementation covers Cloudflare R2 and Backblaze B2.
 *
 * R2:
 *   endpoint  https://<account-id>.r2.cloudflarestorage.com
 *   region    auto
 * B2:
 *   endpoint  https://s3.<region>.backblazeb2.com   (e.g. us-west-004)
 *   region    <region>
 */
function r2Target(env) {
  const accountId = env.R2_ACCOUNT_ID;
  return {
    label: 'R2',
    bucket: env.R2_BUCKET_NAME || 'korridor-private',
    endpoint: accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '',
    region: 'auto',
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    // R2 is happy with the trailing slash on a bucket level request.
    listUri: accountId ? `/${env.R2_BUCKET_NAME || 'korridor-private'}/` : '',
  };
}

/**
 * The staging bucket is the second R2 bucket of this project. It is private
 * (no r2.dev URL) and holds the user uploads while the signing runner picks
 * them up: the runner downloads them from R2, which costs nothing, while a
 * download from B2 runs into the B2 bandwidth cap.
 */
function r2StagingTarget(env) {
  const accountId = env.R2_ACCOUNT_ID;
  const bucket = env.R2_STAGING_BUCKET_NAME || 'korridor-staging';
  return {
    label: 'R2 staging',
    bucket,
    endpoint: accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '',
    region: 'auto',
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    listUri: accountId ? `/${bucket}/` : '',
  };
}

/**
 * The Backblaze bucket with the games collection.
 *
 * The approved apps, the build registry and the publish state live here.
 * The bucket is private: the Worker streams the files out of it (see the
 * /games/<key> route).
 */
function b2GamesTarget(env) {
  const region = env.B2_REGION || 'us-east-005';
  const bucket = env.B2_GAMES_BUCKET_NAME || 'korridor-games';
  const endpoint = (env.B2_S3_ENDPOINT || `https://s3.${region}.backblazeb2.com`).replace(/\/$/, '');
  return {
    label: 'B2',
    bucket,
    endpoint,
    region,
    accessKeyId: env.B2_ACCESS_KEY_ID,
    secretAccessKey: env.B2_SECRET_ACCESS_KEY,
    // The B2 gateway signs a bucket level request without the trailing slash.
    listUri: `/${bucket}`,
  };
}

function targetConfigured(target) {
  return !!(target && target.endpoint && target.accessKeyId && target.secretAccessKey);
}

/**
 * Sign an S3 API request with SigV4 header authentication.
 *
 * The multipart upload is driven through the S3 API because the browser has
 * to PUT the parts itself; the R2 binding's multipart handles cannot be
 * addressed from outside the Worker.
 */
async function s3Request(target, method, key, pairs, body, extraHeaders) {
  if (!targetConfigured(target)) {
    return { ok: false, error: `${target.label} credentials are not configured` };
  }

  const resp = await s3Fetch(target, method, key, pairs, body, extraHeaders);
  const text = await resp.text();
  if (!resp.ok) {
    return { ok: false, status: resp.status, error: text.slice(0, 800) };
  }
  return { ok: true, status: resp.status, body: text, headers: resp.headers };
}

/**
 * Sign an S3 API request and send it.
 *
 * The answer is handed back as it is: a GET of a big file has to be
 * streamed, not read into a string.
 */
async function s3Fetch(target, method, key, pairs, body, extraHeaders) {
  const accessKeyId = target.accessKeyId;
  const secretAccessKey = target.secretAccessKey;
  const region = target.region;
  const service = 's3';
  const algorithm = 'AWS4-HMAC-SHA256';

  const host = new URL(target.endpoint).host;
  const canonicalUri = key
    ? `/${target.bucket}/${key.split('/').map(awsEncode).join('/')}`
    : target.listUri;
  const canonicalQuery = canonicalQueryString(pairs);
  const payloadBytes = toBytes(body);
  const payloadHash = await sha256Hex(payloadBytes);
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

  const url = `${target.endpoint}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  const withoutBody = method === 'GET' || method === 'HEAD' || method === 'DELETE';
  return fetch(url, {
    method,
    headers,
    body: withoutBody ? undefined : payloadBytes,
  });
}

/** Turn a request body into bytes so it can be hashed and sent as-is. */
function toBytes(body) {
  if (body === undefined || body === null) return new Uint8Array(0);
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return new TextEncoder().encode(String(body));
}

async function createMultipartUpload(target, key, contentType) {
  const result = await s3Request(
    target, 'POST', key, [['uploads', '']], '', { 'Content-Type': contentType }
  );
  if (!result.ok) {
    console.error('CreateMultipartUpload failed:', result.error);
    return null;
  }
  const match = /<UploadId>([^<]+)<\/UploadId>/.exec(result.body || '');
  return match ? match[1] : null;
}

async function completeMultipartUpload(target, key, uploadId, parts) {
  const xml =
    '<CompleteMultipartUpload>' +
    parts
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
      .join('') +
    '</CompleteMultipartUpload>';
  const result = await s3Request(
    target, 'POST', key, [['uploadId', uploadId]], xml,
    { 'Content-Type': 'application/xml' }
  );
  if (!result.ok) {
    console.error('CompleteMultipartUpload failed:', result.error);
    return false;
  }
  return true;
}

async function abortMultipartUpload(target, key, uploadId) {
  const result = await s3Request(
    target, 'DELETE', key, [['uploadId', uploadId]], '', {}
  );
  return result.ok;
}

/**
 * List the multipart uploads that were started but never finished.
 *
 * The parts of an open upload still take up space in the bucket, so the
 * cleanup job aborts the ones that are left over.
 */
async function listMultipartUploads(target, prefix) {
  const pairs = [];
  if (prefix) pairs.push(['prefix', prefix]);
  pairs.push(['uploads', '']);

  const result = await s3Request(target, 'GET', '', pairs, '', {});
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
 * The browser can then PUT the parts straight to R2 or B2 without the Worker
 * seeing a single byte of the file.
 */
async function presignUploadParts(target, key, uploadId, from, count) {
  const urls = [];
  const now = new Date();
  const dateStamp = now.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const shortDate = dateStamp.slice(0, 8);
  const credential = `${target.accessKeyId}/${shortDate}/${target.region}/s3/aws4_request`;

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
      target, key, 'PUT', [...operationParams, ...authParams], dateStamp
    );

    urls.push({
      partNumber,
      url:
        `${target.endpoint}/` +
        `${target.bucket}/${key.split('/').map(awsEncode).join('/')}` +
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
async function signPresignedQuery(target, key, method, pairs, dateStamp) {
  const algorithm = 'AWS4-HMAC-SHA256';
  const region = target.region;
  const service = 's3';
  const host = new URL(target.endpoint).host;
  const canonicalUri = `/${target.bucket}/${key.split('/').map(awsEncode).join('/')}`;

  const canonicalQuery = canonicalQueryString(pairs);
  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\nhost\nUNSIGNED-PAYLOAD`;

  const shortDate = dateStamp.slice(0, 8);
  const credentialScope = `${shortDate}/${region}/${service}/aws4_request`;
  const stringToSign = `${algorithm}\n${dateStamp}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

  const kDate = await hmac('AWS4' + target.secretAccessKey, shortDate);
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
  const bucket = b2GamesTarget(env);

  // The admin area belongs to the local server, not to the public page.
  // A browser sends the origin of the page it is on, so the public hub can
  // not use the admin API even with the right password.
  if (!isLocalAdminOrigin(request)) {
    return jsonResponse(
      { error: 'The admin area is only available on the local server (localhost:8080).' },
      { status: 403, headers: corsHeaders }
    );
  }

  if (!targetConfigured(bucket)) {
    return jsonResponse(
      { error: 'B2 is not configured. Set B2_ACCESS_KEY_ID and B2_SECRET_ACCESS_KEY.' },
      { status: 500, headers: corsHeaders }
    );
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
  //  approve   - the build stays in B2 and is shown in the Games tab
  //  reject    - every object of the build is deleted from B2 to free storage
  //  unpublish - the build stays in B2 but is hidden from the Games tab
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

    const state = await readPublishedState(bucket);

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
    const removed = await deleteBuild(bucket, id, new URL(request.url).origin);
    delete state[id];
    await writePublishedState(bucket, state);
    dylibCache.clear();
    return jsonResponse({ success: true, decision, id, published: false, removed }, corsHeaders);
  }

  // POST /api/admin/rotate-cert -> use another signing certificate.
  //
  // Every certificate allows exactly one bundle id, so a new certificate is
  // also a new app id: two games signed with two certificates live side by
  // side on one iPhone instead of replacing each other.
  if (action === 'rotate-cert' && request.method === 'POST') {
    const result = await rotateCertificate(env, bucket);
    if (!result.ok) {
      return jsonResponse({ error: result.error }, { status: 500, headers: corsHeaders });
    }
    return jsonResponse(
      { success: true, certificate: result.certificate, previous: result.previous },
      corsHeaders
    );
  }

  return jsonResponse({ error: 'Invalid admin action' }, { status: 400, headers: corsHeaders });
}

/* ----------------------------------------------------------- certificates */

/**
 * The certificates that the signing service offers.
 *
 * The service publishes two lists:
 *
 *   /api/certificates/list/all          the certificates whose private key
 *                                       is published as a p12 file
 *   /api/certificates/list/missingP12   the certificates whose profile is
 *                                       published but whose key is not
 *
 * Both lists are checked against Apple's OCSP responder by the service
 * itself: the status in the list says whether Apple still considers the
 * certificate valid.
 *
 * Every certificate allows exactly one bundle id (the app id of its
 * provisioning profile). That is why a new certificate is needed for every
 * game: two apps with the same bundle id replace each other on the phone.
 */

// The service and its old address (both serve the same endpoints).
const CERT_SERVICE_URLS = ['https://sideloading.net', 'https://api.sideloading.net'];
// Where the catalogue is kept.
const CERT_CATALOGUE_KEY = 'admin/certs.json';
const CERT_CURRENT_KEY = 'admin/cert.json';
// How long the catalogue is used before it is fetched again.
const CERT_CATALOGUE_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
// The certificate that the repository holds (certs/): it is the fallback when
// the service cannot be reached.
const CERT_DEFAULT_KEY = 'download:19';
// The same certificate, with the values that are known without asking the
// service. It is used when the service cannot be reached at all.
const CERT_REPO_CERTIFICATE = {
  key: CERT_DEFAULT_KEY,
  source: 'download',
  id: '19',
  name: 'Ecolab Inc (epiddev)',
  team: '3YYH3MTSSU',
  appId: '3YYH3MTSSU.com.apps.epid',
  bundleId: 'com.apps.epid',
  profileExpiresAt: '2027-09-06T00:00:00Z',
  p12Available: true,
};
// How many profiles are downloaded in one request. A Worker may only make a
// limited number of subrequests, so the values are read a few at a time and
// kept in the catalogue.
const CERT_RESOLVE_BUDGET = 8;
// The admin area belongs to the local server.
const ADMIN_LOCAL_ORIGINS = [
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://[::1]:8080',
  'http://xlin-1:8080',
];

/**
 * Is this request from the local server?
 *
 * A browser always sends the origin of the page it is on, so the public hub
 * is turned away even when it knows the password. A request without an
 * origin is not a browser request (curl, a script): it still needs the
 * admin token, so it is allowed.
 */
function isLocalAdminOrigin(request) {
  const origin = (request.headers.get('Origin') || '').trim().toLowerCase();
  if (!origin) return true;
  return ADMIN_LOCAL_ORIGINS.includes(origin);
}

/** Fetch a JSON document from the certificate service. */
async function fetchCertJson(path) {
  for (const base of CERT_SERVICE_URLS) {
    try {
      const response = await fetch(base + path, {
        headers: { 'User-Agent': 'korridor-ipa-signer' },
      });
      if (!response.ok) continue;
      const data = await response.json();
      if (Array.isArray(data)) return data;
    } catch (e) {
      // Try the next address.
    }
  }
  return [];
}

/** Fetch a file from the certificate service (null when it is not there). */
async function fetchCertBytes(path) {
  for (const base of CERT_SERVICE_URLS) {
    try {
      const response = await fetch(base + path, {
        headers: { 'User-Agent': 'korridor-ipa-signer' },
      });
      if (!response.ok) continue;
      const buffer = await response.arrayBuffer();
      if (!buffer || buffer.byteLength < 32) continue;
      return new Uint8Array(buffer);
    } catch (e) {
      // Try the next address.
    }
  }
  return null;
}

/**
 * The values of a provisioning profile that matter here.
 *
 * The profile is a signed blob with a property list inside it. The list is
 * read with a few regular expressions: the Worker has no property list
 * parser, and only four values are needed.
 */
function readProfileValues(bytes) {
  const text = new TextDecoder().decode(bytes);
  const start = text.indexOf('<?xml');
  const end = text.indexOf('</plist>');
  const xml = start >= 0 && end > start ? text.slice(start, end) : text;

  const stringValue = (key) => {
    const match = new RegExp(`<key>${key}</key>\\s*<(string|date)>([\\s\\S]*?)</\\1>`).exec(xml);
    return match ? match[2].trim() : '';
  };

  const teamMatch = /<key>TeamIdentifier<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(xml);
  const appId = stringValue('application-identifier');
  const team = teamMatch ? teamMatch[1].trim() : (appId.includes('.') ? appId.split('.')[0] : '');
  const bundleId = team && appId.startsWith(`${team}.`) ? appId.slice(team.length + 1) : appId;

  return {
    profileName: stringValue('Name'),
    team,
    appId,
    bundleId,
    profileExpiresAt: stringValue('ExpirationDate'),
  };
}

/**
 * Fetch the whole catalogue from the service.
 *
 * The two lists tell which certificates exist and whether Apple still
 * considers them valid. The profile of a certificate (which holds its bundle
 * id) is only read when it is really needed: one request per certificate
 * keeps every run below the subrequest limit of the Worker.
 */
async function buildCertificateCatalogue(env) {
  const bucket = b2GamesTarget(env);
  if (!targetConfigured(bucket)) return null;

  const downloadable = await fetchCertJson('/api/certificates/list/all');
  const withoutKey = await fetchCertJson('/api/certificates/list/missingP12');
  const certificates = [];

  for (const item of downloadable) {
    certificates.push({
      key: `download:${item.id}`,
      source: 'download',
      id: String(item.id),
      name: item.name || '',
      status: item.status || '',
      revoked: /revok/i.test(item.status || ''),
      team: '',
      appId: '',
      bundleId: '',
      profileExpiresAt: '',
      validTo: item.valid_to || '',
      p12Available: true,
    });
  }

  for (const item of withoutKey) {
    certificates.push({
      key: `missingP12:${item.id}`,
      source: 'missingP12',
      id: String(item.id),
      name: item.name || '',
      status: item.status || '',
      revoked: /revok/i.test(item.status || ''),
      team: '',
      appId: '',
      bundleId: '',
      profileExpiresAt: '',
      validTo: item.valid_to || '',
      p12Available: false,
    });
  }

  // The service did not answer: the certificate of the repository is used.
  if (!certificates.length) {
    certificates.push(Object.assign({}, CERT_REPO_CERTIFICATE, {
      status: 'unknown',
      revoked: false,
    }));
  }

  // The bundle ids that were read earlier are kept: a profile is only
  // downloaded once. A certificate with a new name has a new profile, so
  // its bundle id is read again.
  const previous = await b2GetJson(bucket, CERT_CATALOGUE_KEY);
  if (previous && Array.isArray(previous.certificates)) {
    for (const certificate of certificates) {
      const entry = previous.certificates.find((c) => c.key === certificate.key);
      if (!entry) continue;
      if (entry.name && certificate.name && entry.name !== certificate.name) continue;
      certificate.team = certificate.team || entry.team || '';
      certificate.appId = certificate.appId || entry.appId || '';
      certificate.bundleId = certificate.bundleId || entry.bundleId || '';
      certificate.profileExpiresAt = certificate.profileExpiresAt || entry.profileExpiresAt || '';
    }
  }

  const catalogue = { certificates, updatedAt: new Date().toISOString() };
  await b2PutJson(bucket, CERT_CATALOGUE_KEY, catalogue);
  return catalogue;
}

/** Keep the catalogue (with the bundle ids that were read) in the bucket. */
async function saveCertificateCatalogue(env, catalogue) {
  const bucket = b2GamesTarget(env);
  if (!targetConfigured(bucket) || !catalogue) return false;
  return b2PutJson(bucket, CERT_CATALOGUE_KEY, catalogue);
}

/**
 * The bundle id of a certificate.
 *
 * It is in the provisioning profile of the certificate. The value is kept in
 * the catalogue, so the profile is only downloaded once per certificate.
 */
async function resolveBundleId(env, certificate, catalogue) {
  if (!certificate || certificate.bundleId) return certificate;
  if (certificate.source !== 'download') return certificate;

  const bytes = await fetchCertBytes(
    `/api/certificates/download/${certificate.id}/cert.mobileprovision`
  );
  if (!bytes) return certificate;
  const profile = readProfileValues(bytes);
  certificate.team = profile.team || certificate.team;
  certificate.appId = profile.appId || certificate.appId;
  certificate.bundleId = profile.bundleId || certificate.bundleId;
  certificate.profileExpiresAt = profile.profileExpiresAt || certificate.profileExpiresAt;

  // Keep it for the next request.
  if (catalogue && Array.isArray(catalogue.certificates)) {
    const entry = catalogue.certificates.find((c) => c.key === certificate.key);
    if (entry) {
      entry.team = certificate.team;
      entry.appId = certificate.appId;
      entry.bundleId = certificate.bundleId;
      entry.profileExpiresAt = certificate.profileExpiresAt;
    }
  }
  return certificate;
}

/** The catalogue, from the bucket (or a fresh one when it is too old). */
async function getCertificateCatalogue(env) {
  const bucket = b2GamesTarget(env);
  if (!targetConfigured(bucket)) return { certificates: [], updatedAt: '' };
  const stored = await b2GetJson(bucket, CERT_CATALOGUE_KEY);
  const updatedAt = stored && stored.updatedAt ? Date.parse(stored.updatedAt) : 0;
  if (stored && Date.now() - updatedAt < CERT_CATALOGUE_MAX_AGE_MS) return stored;
  const fresh = await buildCertificateCatalogue(env);
  return fresh || stored || { certificates: [], updatedAt: '' };
}

/** The certificate the admin picked (the repository certificate by default). */
async function getCurrentCertificate(env) {
  const bucket = b2GamesTarget(env);
  if (!targetConfigured(bucket)) return null;
  const stored = await b2GetJson(bucket, CERT_CURRENT_KEY);
  if (stored && stored.key) return stored;
  return { key: CERT_DEFAULT_KEY, source: 'download', id: CERT_DEFAULT_KEY.split(':')[1], selectedBy: 'default' };
}

/** Remember the certificate the admin picked. */
async function setCurrentCertificate(env, certificate, selectedBy) {
  const bucket = b2GamesTarget(env);
  if (!targetConfigured(bucket)) return false;
  const record = {
    key: certificate.key,
    source: certificate.source,
    id: certificate.id,
    name: certificate.name,
    team: certificate.team,
    bundleId: certificate.bundleId,
    status: certificate.status,
    revoked: certificate.revoked,
    profileExpiresAt: certificate.profileExpiresAt,
    selectedBy: selectedBy || 'admin',
    selectedAt: new Date().toISOString(),
  };
  return b2PutJson(bucket, CERT_CURRENT_KEY, record);
}

/**
 * The certificate that the next build is signed with.
 *
 * The picked certificate is used as long as no other build uses its bundle
 * id. As soon as a game is signed with it, the next build moves to a
 * certificate with a free bundle id: that is what keeps two games on the
 * phone apart instead of letting the second one replace the first.
 */
async function pickSigningCertificate(env, catalogue, pickedKey, usedBundleIds) {
  const usable = (catalogue.certificates || []).filter((c) => c.p12Available);
  if (!usable.length) return null;
  const isFree = (c) => c.bundleId && !usedBundleIds.has(c.bundleId);
  const picked = usable.find((c) => c.key === pickedKey);

  // The picked certificate first, then the others (newest first).
  const order = picked
    ? [picked].concat(usable.filter((c) => c !== picked))
    : usable;

  let budget = CERT_RESOLVE_BUDGET;
  let known = null;
  for (const candidate of order) {
    if (!candidate.bundleId && budget > 0) {
      // The bundle id is in the profile of the certificate.
      await resolveBundleId(env, candidate, catalogue);
      budget -= 1;
    }
    if (!candidate.bundleId) continue;
    if (!known) known = candidate;
    if (isFree(candidate)) return candidate;
  }

  // Every certificate whose bundle id is known is in use already: the picked
  // one is used anyway and the admin sees the warning.
  return known || picked || usable[0];
}

/** The certificate in the shape the page uses. */
function publicCertificate(certificate) {
  if (!certificate) return null;
  const expires = certificate.profileExpiresAt ? Date.parse(certificate.profileExpiresAt) : 0;
  return {
    key: certificate.key,
    id: certificate.id,
    source: certificate.source,
    name: certificate.name || '',
    team: certificate.team || '',
    appId: certificate.appId || '',
    bundleId: certificate.bundleId || '',
    status: certificate.status || '',
    revoked: !!certificate.revoked,
    profileExpiresAt: certificate.profileExpiresAt || '',
    daysLeft: expires ? Math.round((expires - Date.now()) / (24 * 60 * 60 * 1000)) : null,
    p12Available: !!certificate.p12Available,
    selectedBy: certificate.selectedBy || '',
    // The certificate of the repository is also kept in certs/, so the
    // signing runner can use it when the service cannot be reached.
    repoFallback: certificate.key === CERT_DEFAULT_KEY,
  };
}

/**
 * GET /api/certs       the catalogue and the certificate for the next build
 * GET /api/cert/status the same, but only what the page badge needs
 */
async function handleCerts(request, env, path, corsHeaders) {
  const bucket = b2GamesTarget(env);
  if (!targetConfigured(bucket)) {
    return jsonResponse(
      { error: 'B2 is not configured. Set B2_ACCESS_KEY_ID and B2_SECRET_ACCESS_KEY.' },
      { status: 500, headers: corsHeaders }
    );
  }

  const catalogue = await getCertificateCatalogue(env);
  const builds = await collectBuilds(bucket, env);
  const usedBundleIds = new Set(builds.map((b) => b.bundleId).filter(Boolean));
  const picked = await getCurrentCertificate(env);
  const next = await pickSigningCertificate(env, catalogue, picked && picked.key, usedBundleIds);

  // The bundle ids that were read are kept for the next request.
  await saveCertificateCatalogue(env, catalogue);

  // The picked certificate is filled up with the values of the catalogue, so
  // the admin sees the name and the bundle id of it.
  if (picked && !picked.bundleId) {
    const entry = (catalogue.certificates || []).find((c) => c.key === picked.key);
    if (entry) Object.assign(picked, entry);
  }

  const certificates = (catalogue.certificates || []).map(publicCertificate);
  const usable = certificates.filter((c) => c.p12Available);
  const valid = usable.filter((c) => !c.revoked);

  if (path === '/api/cert/status') {
    return jsonResponse({
      certificate: publicCertificate(next),
      picked: publicCertificate(picked),
      usable: usable.length,
      valid: valid.length,
      updatedAt: catalogue.updatedAt || '',
    }, corsHeaders);
  }

  return jsonResponse({
    certificate: publicCertificate(next),
    picked: publicCertificate(picked),
    certificates,
    usedBundleIds: Array.from(usedBundleIds),
    usable: usable.length,
    valid: valid.length,
    updatedAt: catalogue.updatedAt || '',
  }, corsHeaders);
}

/**
 * Move to another certificate.
 *
 * The button in the admin area rotates through the certificates of the
 * service. Certificates whose bundle id is already used by a build are
 * skipped, so the next game is a new app on the phone.
 */
async function rotateCertificate(env, bucket) {
  const catalogue = await getCertificateCatalogue(env);
  const usable = (catalogue.certificates || []).filter((c) => c.p12Available);
  if (!usable.length) {
    return { ok: false, error: 'The certificate service does not offer any certificate with a private key.' };
  }

  const builds = await collectBuilds(bucket, env);
  const usedBundleIds = new Set(builds.map((b) => b.bundleId).filter(Boolean));
  const current = await getCurrentCertificate(env);
  const start = Math.max(0, usable.findIndex((c) => c.key === (current && current.key)));

  let chosen = null;
  let budget = CERT_RESOLVE_BUDGET;
  for (let step = 1; step <= usable.length && !chosen; step++) {
    const candidate = usable[(start + step) % usable.length];
    if (!candidate.bundleId && budget > 0) {
      await resolveBundleId(env, candidate, catalogue);
      budget -= 1;
    }
    if (candidate.bundleId && usedBundleIds.has(candidate.bundleId)) continue;
    // The private key has to be there: the signing runner downloads it.
    const p12 = await fetchCertBytes(`/api/certificates/download/${candidate.id}/cert.p12`);
    if (!p12) continue;
    chosen = candidate;
  }
  if (!chosen) {
    // Every bundle id is in use already: rotate anyway, the admin sees the
    // warning in the certificate list.
    chosen = usable[(start + 1) % usable.length];
  }

  await saveCertificateCatalogue(env, catalogue);
  await setCurrentCertificate(env, chosen, 'admin');
  return {
    ok: true,
    certificate: publicCertificate(chosen),
    previous: publicCertificate(current),
  };
}

/* ------------------------------------------------------------------ games */

// GET /api/games -> the builds an admin published to the Games tab.
async function handleGames(request, env, corsHeaders) {
  const bucket = b2GamesTarget(env);
  if (!targetConfigured(bucket)) {
    return jsonResponse(
      { error: 'B2 is not configured. Set B2_ACCESS_KEY_ID and B2_SECRET_ACCESS_KEY.' },
      { status: 500, headers: corsHeaders }
    );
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
  const registry = await listB2Objects(bucket, REGISTRY_PREFIX, 1000);
  for (const obj of registry.objects) {
    if (!obj.key.endsWith('.json')) continue;
    const doc = await b2GetJson(bucket, obj.key);
    if (!doc) continue;
    const id = String(doc.id || obj.key.slice(REGISTRY_PREFIX.length).replace(/\.json$/, ''));
    registryDocs.set(id, Object.assign({}, doc, { id }));
  }

  const publishedState = await readPublishedState(bucket);

  // Group the published objects by their folder: signed/<version>-<build>-<tag>/
  const folders = new Map();
  const signed = await listB2Objects(bucket, SIGNED_PREFIX, 1000);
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
      certId: doc.certId || '',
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

/**
 * The public URL of a game file.
 *
 * The games live in the B2 bucket. As long as Backblaze does not allow a
 * public bucket for this account (it wants a payment history first), the
 * Worker streams the files out of B2, so the link is the Worker route. When
 * B2_GAMES_PUBLIC_BASE_URL is set (for example
 * https://f005.backblazeb2.com/file/korridor-games), the links point
 * straight at Backblaze instead.
 */
function publicUrl(env, key) {
  if (!key) return '';
  const direct = env.B2_GAMES_PUBLIC_BASE_URL || '';
  if (direct) return `${direct.replace(/\/$/, '')}/${key}`;
  const worker = env.GAMES_PUBLIC_BASE_URL || '';
  if (!worker) return '';
  return `${worker.replace(/\/$/, '')}/${key}`;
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
  const doc = await b2GetJson(bucket, PUBLISHED_KEY);
  if (doc === null) return {};      // nothing has been published yet
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    if (strict) throw new Error('admin/published.json is broken: it is not a JSON object');
    return {};
  }
  return doc;
}

async function writePublishedState(bucket, state) {
  await b2PutJson(bucket, PUBLISHED_KEY, state);
}

/**
 * Delete every object that belongs to a build so a rejected build stops
 * occupying storage: the published objects under signed/<id>/ and the
 * registry entry itself. The copies in the edge cache go away with them.
 */
async function deleteBuild(bucket, id, origin) {
  const removed = [];

  // The published objects.
  const signed = await listB2Objects(bucket, `${SIGNED_PREFIX}${id}/`, 1000);
  for (const obj of signed.objects) {
    const ok = await deleteB2Object(bucket, obj.key);
    if (ok) {
      removed.push(obj.key);
      await purgeEdgeCache(origin, obj.key);
    }
  }

  // The registry entry.
  const registryKey = `${REGISTRY_PREFIX}${id}.json`;
  const size = await b2ObjectSize(bucket, registryKey);
  if (size) {
    const ok = await deleteB2Object(bucket, registryKey);
    if (ok) removed.push(registryKey);
  }

  return removed;
}

/**
 * Read the central directory of a zip archive straight out of B2 and report
 * which `.dylib` files it contains. Uses range requests, so only a few
 * kilobytes are transferred instead of the whole IPA.
 */
async function probeZipDylibs(bucket, key) {
  try {
    const size = await b2ObjectSize(bucket, key);
    if (!size) return { known: false, dylibs: [] };

    const tailLength = Math.min(size, 1024 * 1024);
    const tailOffset = size - tailLength;
    const tailObject = await b2GetObject(bucket, key, `bytes=${tailOffset}-${size - 1}`);
    if (!tailObject.ok) return { known: false, dylibs: [] };
    const tail = new Uint8Array(await new Response(tailObject.body).arrayBuffer());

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
      const cdObject = await b2GetObject(bucket, key, `bytes=${cdOffset}-${cdOffset + cdSize - 1}`);
      if (!cdObject.ok) return { known: false, dylibs: [] };
      cdBytes = new Uint8Array(await new Response(cdObject.body).arrayBuffer());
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

// Presigned URL generation (AWS SigV4) - works for R2 and B2
async function createPresignedUrl(target, key, action, expires) {
  if (!targetConfigured(target)) {
    throw new Error(`${target.label} credentials are not configured`);
  }
  const accessKeyId = target.accessKeyId;
  const secretAccessKey = target.secretAccessKey;
  const region = target.region;
  const service = 's3';
  const algorithm = 'AWS4-HMAC-SHA256';
  const now = new Date();
  const dateStamp = now.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const shortDate = dateStamp.slice(0, 8);

  const method = action === 'get' ? 'GET' : 'PUT';
  // SigV4 canonical URI: URI-encode each path segment but keep '/' unencoded.
  // encodeURIComponent() on the whole key would produce %2F and break the signature.
  const canonicalUri = `/${target.bucket}/${key.split('/').map(awsEncode).join('/')}`;
  const canonicalQueryString = `X-Amz-Algorithm=${algorithm}&X-Amz-Credential=${encodeURIComponent(`${accessKeyId}/${shortDate}/${region}/${service}/aws4_request`)}&X-Amz-Date=${dateStamp}&X-Amz-Expires=${expires}&X-Amz-SignedHeaders=host`;
  const host = new URL(target.endpoint).host;
  const canonicalHeaders = `host:${host}\n`;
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

  return `${target.endpoint}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signatureHex}`;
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
