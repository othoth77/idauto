'use strict';
// =====================================================
// MYTHOS — ID Auto API — reference/api-v1.js
//
// D007 (hub decisions/ADR-0007-api-standards.md, standards/STD-003) API
// conformance layer. A WRAPPER around the request listener of
// reference/api.js: it adds, and only adds,
//
//   R5  GET /v1/health   liveness — the process answers; touches nothing.
//       GET /v1/ready    readiness — checks the real dependencies (the
//                        PostgreSQL pool; the media storage root when it is
//                        configured) and answers 503 when one is down.
//       The legacy GET /health (authenticated, inside api.js) is untouched
//       and stays an alias of "alive and the database answers".
//   R3  Every error THIS layer produces uses the FICHES v1 error envelope
//       (othoth77/fiches schemas/v1/error.schema.json, vendored as
//       docs/contracts/fiches-error.schema.json). The legacy routes inside
//       api.js keep their `{"error":"text"}` bodies unchanged — existing
//       clients parse them (docs/API_V1_CONFORMANCE.md, migration item M-1).
//   R4  Idempotency-Key on writes (POST/PUT/PATCH/DELETE) of EVERY existing
//       route: honoured when the caller sends it; never required unless the
//       operator sets IDAUTO_REQUIRE_IDEMPOTENCY_KEY=1. A retried write with
//       the same key and the same body gets the stored first response
//       (header Idempotent-Replayed: true) and the business operation is NOT
//       repeated; the same key with a different body is 409
//       idempotency_key_reused (retryable false). Keys are scoped per caller
//       (credential, else client address) AND per method + path. The store
//       is IN MEMORY, bounded by TTL and entry count: it is per process and
//       does not survive a restart (documented; see docs/API_V1_CONFORMANCE.md).
//   R2  docs/contracts/idauto-v1.openapi.json documents V1_ROUTES; the suite
//       tests/conformance/api-v1-conformance-test.js checks both directions.
//
// Requests without an Idempotency-Key, and every path outside /v1/, reach
// api.js EXACTLY as before: same request object, same response. That is the
// backward-compatibility guarantee, and the suite compares wrapped and
// unwrapped answers to prove it.
//
// Activation: this file is a separate entry point (`node reference/api-v1.js`,
// same IDAUTO_API_PORT and environment as api.js). Nothing runs it until the
// operator points the service at it; reference/api.js is not modified.
// =====================================================

var http = require('http');
var url = require('url');
var crypto = require('crypto');
var fs = require('fs');
var Readable = require('stream').Readable;

// The routes this layer implements. docs/contracts/idauto-v1.openapi.json
// documents exactly these; the conformance suite checks both directions.
var V1_ROUTES = [
  { method: 'GET', path: '/v1/health', operationId: 'getV1Health' },
  { method: 'GET', path: '/v1/ready', operationId: 'getV1Ready' }
];
var V1_PREFIX = '/v1/';

var WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

// Paths the idempotency layer never touches:
//   /api/auth/   Better Auth reads the request itself (sign-in, sign-out).
//   /api/ingest/observations already REQUIRES Idempotency-Key and implements
//                it persistently in PostgreSQL (reference/ingestion.js).
var IDEMPOTENCY_EXCLUDED = [/^\/api\/auth\//, /^\/api\/ingest\/observations$/];

var DEFAULTS = {
  idempotencyTtlSeconds: 24 * 3600,
  idempotencyMaxEntries: 10000,
  maxStoredResponseBytes: 1024 * 1024,
  // storage.js caps uploads at 20 MB; a little headroom for multipart framing.
  maxBufferedBodyBytes: 21 * 1024 * 1024,
  readyTimeoutMs: 2000
};

// Responses that are NOT stored: a retry of these may succeed.
function storable(status) { return status < 500 && status !== 408 && status !== 429; }

// Never replayed: per-connection or per-response framing, and cookies (a
// replay must not re-issue a session).
var NOT_REPLAYED = ['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'date', 'set-cookie'];

// ---------------------------------------------------------------- errors (R3)

var CODE_RE = /^[a-z][a-z0-9_]{1,63}$/;

function requestId(req) {
  var given = req.headers['x-request-id'];
  if (typeof given === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(given)) return given;
  return 'req_' + crypto.randomBytes(12).toString('hex');
}

function fichesError(code, message, retryable, extra) {
  if (!CODE_RE.test(code)) throw new Error('api-v1: invalid FICHES error code ' + code);
  var e = { code: code, message: String(message).slice(0, 500) || code, retryable: !!retryable };
  if (extra && extra.request_id) e.request_id = extra.request_id;
  if (extra && extra.details && extra.details.length) e.details = extra.details.slice(0, 50);
  return { error: e };
}

function sendJson(res, status, body, headers) {
  var h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  Object.keys(headers || {}).forEach(function (k) { h[k] = headers[k]; });
  res.writeHead(status, h);
  res.end(JSON.stringify(body));
}

function sendError(res, status, rid, code, message, retryable, opts) {
  var headers = { 'X-Request-Id': rid };
  Object.keys((opts && opts.headers) || {}).forEach(function (k) { headers[k] = opts.headers[k]; });
  sendJson(res, status, fichesError(code, message, retryable, { request_id: rid, details: opts && opts.details }), headers);
}

// ---------------------------------------------------------------- store (R4)

function createMemoryIdempotencyStore(opts) {
  opts = opts || {};
  var ttlMs = 1000 * (opts.ttlSeconds || DEFAULTS.idempotencyTtlSeconds);
  var max = opts.maxEntries || DEFAULTS.idempotencyMaxEntries;
  var now = opts.now || Date.now;
  var map = new Map();   // insertion order = age order

  function purge() {
    var t = now();
    map.forEach(function (v, k) { if (v.expires <= t) map.delete(k); });
    while (map.size > max) map.delete(map.keys().next().value);
  }
  return {
    kind: 'memory',
    get: function (k) {
      var v = map.get(k);
      if (v && v.expires <= now()) { map.delete(k); return null; }
      return v || null;
    },
    begin: function (k, fingerprint) {
      map.delete(k);
      map.set(k, { state: 'pending', fingerprint: fingerprint, expires: now() + ttlMs });
      purge();
    },
    complete: function (k, fingerprint, response) {
      map.delete(k);
      map.set(k, { state: 'done', fingerprint: fingerprint, response: response, expires: now() + ttlMs });
      purge();
    },
    release: function (k) { map.delete(k); },
    size: function () { return map.size; }
  };
}

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function clientAddress(req) {
  var real = req.headers['x-real-ip'];
  return typeof real === 'string' && real ? real : (req.socket && req.socket.remoteAddress) || '';
}

// Who is calling: the credential if there is one, else the client address.
// Hashed — no credential is ever kept in the store.
function callerScope(req) {
  if (typeof req.headers.authorization === 'string' && req.headers.authorization) return sha256('auth:' + req.headers.authorization);
  if (typeof req.headers.cookie === 'string' && req.headers.cookie) return sha256('cookie:' + req.headers.cookie);
  return sha256('ip:' + clientAddress(req));
}

function readWholeBody(req, cap) {
  return new Promise(function (resolve, reject) {
    var chunks = [], size = 0, over = false;
    req.on('data', function (c) {
      size += c.length;
      if (size > cap) { over = true; chunks = []; return; }
      if (!over) chunks.push(c);
    });
    req.on('end', function () { resolve(over ? null : Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

// A fresh readable request carrying the already-read body, so api.js reads it
// exactly as it would read the socket.
function replayableRequest(req, body) {
  var r = new Readable({ read: function () {} });
  ['headers', 'rawHeaders', 'trailers', 'rawTrailers', 'method', 'url', 'httpVersion', 'httpVersionMajor', 'httpVersionMinor', 'socket']
    .forEach(function (k) { r[k] = req[k]; });
  r.connection = req.socket;
  r.complete = true;
  if (body.length) r.push(body);
  r.push(null);
  return r;
}

// Records what api.js writes, without changing it.
function captureResponse(res, maxBytes, onDone) {
  var chunks = [], size = 0, overflow = false, headHeaders = {}, settled = false;
  var origWriteHead = res.writeHead, origWrite = res.write, origEnd = res.end;
  function keep(chunk, enc) {
    if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
    var b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8');
    size += b.length;
    if (size > maxBytes) { overflow = true; chunks = []; } else if (!overflow) chunks.push(b);
  }
  res.writeHead = function (status, a, b) {
    var h = a && typeof a === 'object' ? a : b;
    if (h && !Array.isArray(h)) Object.keys(h).forEach(function (k) { headHeaders[k.toLowerCase()] = h[k]; });
    return origWriteHead.apply(this, arguments);
  };
  res.write = function (chunk, enc) { keep(chunk, enc); return origWrite.apply(this, arguments); };
  res.end = function (chunk, enc) {
    keep(chunk, enc);
    var out = origEnd.apply(this, arguments);
    if (!settled) {
      settled = true;
      var headers = {};
      var current = res.getHeaders();
      Object.keys(current).forEach(function (k) { headers[k.toLowerCase()] = current[k]; });
      Object.keys(headHeaders).forEach(function (k) { headers[k] = headHeaders[k]; });
      NOT_REPLAYED.forEach(function (k) { delete headers[k]; });
      onDone({ status: res.statusCode, headers: headers, body: overflow ? null : Buffer.concat(chunks) });
    }
    return out;
  };
  res.on('close', function () { if (!settled) { settled = true; onDone(null); } });
}

// ---------------------------------------------------------------- readiness (R5)

function withTimeout(p, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('timeout')); }, ms);
    Promise.resolve().then(function () { return p(); }).then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
  });
}

// The real dependencies. 'skipped' is reported for an optional one that is
// not configured; any thrown error is "down". Error text is never returned.
function defaultReadinessChecks() {
  return {
    database: function () { return require('./db.js').query('SELECT 1').then(function () { return 'ok'; }); },
    media_storage: function () {
      var root = process.env.IDAUTO_MEDIA_STORAGE_PATH;
      if (!root) return 'skipped';
      return fs.promises.access(root, fs.constants.R_OK | fs.constants.W_OK).then(function () { return 'ok'; });
    }
  };
}

async function readiness(checks, timeoutMs) {
  var out = {}, down = [];
  await Promise.all(Object.keys(checks).map(async function (name) {
    try { out[name] = (await withTimeout(checks[name], timeoutMs)) === 'skipped' ? 'skipped' : 'ok'; }
    catch (_) { out[name] = 'down'; down.push(name); }
  }));
  return { checks: out, down: down.sort() };
}

// ---------------------------------------------------------------- the wrapper

function envFlag(name) { return process.env[name] === '1' || process.env[name] === 'true'; }
function envInt(name, dflt) { var n = parseInt(process.env[name] || '', 10); return n > 0 ? n : dflt; }

function wrap(inner, opts) {
  opts = opts || {};
  var requireKey = opts.requireIdempotencyKey !== undefined ? !!opts.requireIdempotencyKey : envFlag('IDAUTO_REQUIRE_IDEMPOTENCY_KEY');
  var store = opts.store || createMemoryIdempotencyStore({
    ttlSeconds: opts.idempotencyTtlSeconds || envInt('IDAUTO_IDEMPOTENCY_TTL_SECONDS', DEFAULTS.idempotencyTtlSeconds),
    maxEntries: opts.idempotencyMaxEntries || envInt('IDAUTO_IDEMPOTENCY_MAX_ENTRIES', DEFAULTS.idempotencyMaxEntries),
    now: opts.now
  });
  var checks = opts.readinessChecks || defaultReadinessChecks();
  var readyTimeout = opts.readyTimeoutMs || DEFAULTS.readyTimeoutMs;
  var maxStored = opts.maxStoredResponseBytes || DEFAULTS.maxStoredResponseBytes;
  var maxBody = opts.maxBufferedBodyBytes || DEFAULTS.maxBufferedBodyBytes;

  async function handleV1(req, res, pathname) {
    var rid = requestId(req);
    var same = V1_ROUTES.filter(function (r) { return r.path === pathname; });
    if (!same.length) return sendError(res, 404, rid, 'not_found', 'no such route', false);
    var route = same.filter(function (r) { return r.method === req.method; })[0];
    if (!route) return sendError(res, 405, rid, 'method_not_allowed', 'method not allowed', false, { headers: { Allow: same.map(function (r) { return r.method; }).join(', ') } });
    if (route.operationId === 'getV1Health') return sendJson(res, 200, { status: 'ok' }, { 'X-Request-Id': rid });
    var r = await readiness(checks, readyTimeout);
    if (!r.down.length) return sendJson(res, 200, { status: 'ready', checks: r.checks }, { 'X-Request-Id': rid });
    return sendError(res, 503, rid, 'not_ready', 'not ready: ' + r.down.join(', ') + ' unavailable', true, {
      headers: { 'Retry-After': '5' },
      details: r.down.map(function (n) { return { field: n, issue: 'unavailable' }; })
    });
  }

  async function handleIdempotent(req, res, pathname, key) {
    var rid = requestId(req);
    if (!/^[\x21-\x7e]{1,255}$/.test(key)) {
      return sendError(res, 400, rid, 'invalid_idempotency_key', 'Idempotency-Key must be 1 to 255 visible ASCII characters', false, { details: [{ field: 'Idempotency-Key', issue: 'invalid' }] });
    }
    var body = await readWholeBody(req, maxBody);
    if (body === null) return sendError(res, 413, rid, 'payload_too_large', 'request body too large', false);
    var storeKey = sha256(callerScope(req) + '\n' + req.method + ' ' + pathname + '\n' + key);
    var fingerprint = sha256(req.method + ' ' + req.url + '\n' + (req.headers['content-type'] || '') + '\n' + body.toString('base64'));
    var prior = await store.get(storeKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        return sendError(res, 409, rid, 'idempotency_key_reused', 'this Idempotency-Key was already used with a different request', false, { details: [{ field: 'Idempotency-Key', issue: 'reused_with_different_request' }] });
      }
      if (prior.state === 'pending') {
        return sendError(res, 409, rid, 'idempotency_key_in_progress', 'a request with this Idempotency-Key is still being processed', true, { headers: { 'Retry-After': '1' } });
      }
      var h = {};
      Object.keys(prior.response.headers).forEach(function (k) { h[k] = prior.response.headers[k]; });
      h['idempotent-replayed'] = 'true';
      res.writeHead(prior.response.status, h);
      return res.end(prior.response.body);
    }
    await store.begin(storeKey, fingerprint);
    captureResponse(res, maxStored, function (captured) {
      Promise.resolve().then(function () {
        if (captured && captured.body !== null && storable(captured.status)) return store.complete(storeKey, fingerprint, captured);
        return store.release(storeKey);
      }).catch(function () {});
    });
    return inner(replayableRequest(req, body), res);
  }

  return function apiV1Listener(req, res) {
    var pathname = url.parse(req.url).pathname || '/';
    Promise.resolve().then(function () {
      if (pathname === '/v1' || pathname.indexOf(V1_PREFIX) === 0) return handleV1(req, res, pathname);
      var key = req.headers['idempotency-key'];
      var write = WRITE_METHODS.indexOf(req.method) !== -1 && !IDEMPOTENCY_EXCLUDED.some(function (re) { return re.test(pathname); });
      if (write && typeof key === 'string') return handleIdempotent(req, res, pathname, key);
      if (write && requireKey) {
        return sendError(res, 428, requestId(req), 'idempotency_key_required', 'this server requires an Idempotency-Key header on writes', false, { details: [{ field: 'Idempotency-Key', issue: 'missing' }] });
      }
      return inner(req, res);   // unchanged path: the original request, untouched
    }).catch(function () {
      if (res.headersSent) { req.socket.destroy(); return; }
      sendError(res, 500, requestId(req), 'internal_error', 'internal error', true);
    });
  };
}

// The api.js server, wrapped.
function createServer(opts) {
  var base = require('./api.js').createServer();
  var inner = base.listeners('request')[0];
  base.removeAllListeners('request');
  base.on('request', wrap(inner, opts));
  return base;
}

if (require.main === module) {
  var port = parseInt(process.env.IDAUTO_API_PORT || '3001', 10);
  createServer().listen(port, '127.0.0.1', function () {
    console.log('ID Auto API (D007 v1 layer) listening on 127.0.0.1:' + port);
  });
  // Same background job api.js starts when it is the entry point.
  require('./replica/haddad-replica.js').start();
}

module.exports = {
  V1_ROUTES: V1_ROUTES,
  IDEMPOTENCY_EXCLUDED: IDEMPOTENCY_EXCLUDED,
  wrap: wrap,
  createServer: createServer,
  createMemoryIdempotencyStore: createMemoryIdempotencyStore,
  fichesError: fichesError,
  _storable: storable
};
