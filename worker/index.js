/**
 * Cloudflare Worker - API Gateway for Serverless IPA Signer
 * 
 * Handles:
 * - R2 presigned URLs (upload/download)
 * - R2 file listing
 * - GitHub API proxy (trigger workflow, get status)
 * - CORS handling
 */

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
      // R2 Presigned URLs
      if (path.startsWith('/api/r2/')) {
        // await is required: otherwise a rejection inside handleR2 escapes this try/catch
        return await handleR2(request, env, path, corsHeaders);
      }

      // GitHub API Proxy
      if (path.startsWith('/api/github/')) {
        return await handleGitHub(request, env, path, corsHeaders);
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
  }
};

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

  return jsonResponse({ error: 'Invalid R2 action' }, { status: 400, headers: corsHeaders });
}

async function handleGitHub(request, env, path, corsHeaders) {
  const url = new URL(request.url);
  const action = path.replace('/api/github/', '');
  const githubToken = request.headers.get('X-GitHub-Token') || env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPO || 'XiaolanLin808/KORRIDOR-iOS';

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
  const signatureHex = Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');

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