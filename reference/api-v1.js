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
//       (the authenticated actor and organisation; on routes without
//       authentication: credentials sent, else client address) AND per method
//       + path. Every keyed request to an authenticated route, a replay
//       included, passes api.js's own authentication first, and a replay needs
//       every scope the caller had when the first request ran. The operation
//       keeps its key when the client disconnects. The store is IN MEMORY,
//       bounded by TTL, entry count and bytes: it is per process and does not
//       survive a restart (documented; see docs/API_V1_CONFORMANCE.md).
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
var principalHasScope = require('./identity.js').principalHasScope;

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
//   /session     sets or clears the owner cookie, which is never replayed.
//   lookups      read only: they create and change no record, so repeating one is safe. Not replayed.
var IDEMPOTENCY_EXCLUDED = [/^\/api\/auth\//, /^\/api\/ingest\/observations$/, /^\/session(\/|$)/,
  /^\/api\/resolve\/(plate|vin|manual)$/, /^\/api\/identify\/registration-document$/, /^\/api\/vehicles\/[^/]+\/identification\/refresh$/];

// An answer that contains a VIN is not kept. For a write the key is, so the write still runs once. A VIN is a filled
// field named vin (or *_vin), a vin fact, or any 17-character VIN shape. A false match only costs the replay.
var VIN_IN_ANSWER = /"[a-z_]*vin"\s*:\s*["{[\d]|"fact_key"\s*:\s*"\s*vin\s*"|(^|[^a-z0-9])[a-hj-npr-z0-9]{17}([^a-z0-9]|$)/i;
function mayBeKept(body) { return body !== null && !VIN_IN_ANSWER.test(body.toString('latin1')); }

var DEFAULTS = {
  idempotencyTtlSeconds: 24 * 3600,
  idempotencyMaxEntries: 10000,
  idempotencyMaxBytes: 64 * 1024 * 1024,   // all stored responses together
  maxStoredResponseBytes: 1024 * 1024,
  // storage.js caps uploads at 20 MB; a little headroom for multipart framing.
  maxBufferedBodyBytes: 21 * 1024 * 1024,
  readyTimeoutMs: 2000
};

// Responses that are NOT stored: a retry of these may succeed (401/403: once
// the caller has signed in or been granted the right).
function storable(status) { return status < 500 && [401, 403, 408, 429].indexOf(status) === -1; }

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

// claim(key, fingerprint) is atomic: null = the key is ours, run the operation;
// otherwise the earlier entry, or { state: 'full' }.
// A running entry is never evicted. Over maxBytes the oldest responses are
// dropped but their entries stay, so a retry is told that the operation is
// done instead of running it again.
function createMemoryIdempotencyStore(opts) {
  opts = opts || {};
  var ttlMs = 1000 * (opts.ttlSeconds || DEFAULTS.idempotencyTtlSeconds);
  var max = opts.maxEntries || DEFAULTS.idempotencyMaxEntries;
  var maxBytes = opts.maxBytes || DEFAULTS.idempotencyMaxBytes;
  var now = opts.now || Date.now;
  var map = new Map();   // insertion order = age order
  var bytes = 0;

  function sizeOf(v) { return v.response ? v.response.body.length + JSON.stringify(v.response.headers).length : 0; }
  function drop(k) { var v = map.get(k); if (v) { bytes -= sizeOf(v); map.delete(k); } }
  function oldestDone(withResponse) {
    for (var e of map) if (e[1].state === 'done' && (!withResponse || e[1].response)) return e[0];
    return null;
  }
  function expire() { var t = now(); map.forEach(function (v, k) { if (v.expires <= t) drop(k); }); }
  return {
    kind: 'memory',
    claim: function (k, fingerprint, scopes) {
      expire();
      if (map.has(k)) return map.get(k);
      if (map.size >= max) {
        var victim = oldestDone(false);
        if (victim === null) return { state: 'full' };
        drop(victim);
      }
      map.set(k, { state: 'pending', fingerprint: fingerprint, scopes: scopes, response: null, since: now(), expires: now() + ttlMs });
      return null;
    },
    // response null: the operation is done, but its answer is not kept (too large, or it shows a VIN)
    complete: function (k, fingerprint, response, scopes) {
      drop(k);
      var v = { state: 'done', fingerprint: fingerprint, scopes: scopes, response: response, expires: now() + ttlMs };
      map.set(k, v);
      bytes += sizeOf(v);
      while (bytes > maxBytes) { var o = map.get(oldestDone(true)); bytes -= sizeOf(o); o.response = null; }
    },
    release: drop,
    size: function () { return map.size; },
    bytes: function () { return bytes; }
  };
}

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function clientAddress(req) {
  var real = req.headers['x-real-ip'];
  return typeof real === 'string' && real ? real : (req.socket && req.socket.remoteAddress) || '';
}

// Who is calling a route WITHOUT authentication: whatever credentials were
// sent (both headers), else the client address. Hashed: none is kept.
function callerScope(req) {
  var a = req.headers.authorization || '', c = req.headers.cookie || '';
  return sha256(a || c ? 'sent:' + JSON.stringify([a, c]) : 'ip:' + clientAddress(req));
}

// The headers a handler reads besides the body, so another value is another request.
function requestFingerprint(req, body) {
  var own = Object.keys(req.headers).filter(function (k) { return k === 'content-type' || k.indexOf('x-idauto-') === 0; }).sort()
    .map(function (k) { return [k, req.headers[k]]; });
  return sha256(req.method + ' ' + req.url + '\n' + JSON.stringify(own) + '\n' + sha256(body));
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
    // the client left before the request was complete (perhaps while it was being authenticated)
    req.on('close', function () { reject(new Error('request aborted')); });
    if (req.destroyed) reject(new Error('request aborted'));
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

// Records what api.js writes, without changing it. onDone runs when api.js ends
// the response, also when the client is gone by then: the operation went on, and
// its result is what the retry needs. If the response never ends, the outcome is
// unknown and the key stays "in progress" until its TTL.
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
  // authorize(req, pathname) -> { public: true } | { denied: {status, headers, body} } | { actor, scopes }
  // `actor` is part of the key. `scopes` are kept with the entry, not in the key: a replay needs all of them again,
  // because a handler may check, or show, more than the scope of its route covers.
  var authorize = opts.authorize;
  if (typeof authorize !== 'function') throw new Error('api-v1: wrap() needs opts.authorize');
  // describeWrite(req, pathname) -> { caller, route } | null. Asked when a write without a key has ended; one log line
  // each, so the callers that send no key are known before the key is required.
  var describeWrite = opts.describeWrite;
  var log = opts.log || function (line) { console.log(line); };
  var requireKey = opts.requireIdempotencyKey !== undefined ? !!opts.requireIdempotencyKey : envFlag('IDAUTO_REQUIRE_IDEMPOTENCY_KEY');
  var limits = {
    ttlSeconds: opts.idempotencyTtlSeconds || envInt('IDAUTO_IDEMPOTENCY_TTL_SECONDS', DEFAULTS.idempotencyTtlSeconds),
    maxEntries: opts.idempotencyMaxEntries || envInt('IDAUTO_IDEMPOTENCY_MAX_ENTRIES', DEFAULTS.idempotencyMaxEntries),
    maxBytes: opts.idempotencyMaxBytes || envInt('IDAUTO_IDEMPOTENCY_MAX_BYTES', DEFAULTS.idempotencyMaxBytes),
    now: opts.now
  };
  var store = opts.store || createMemoryIdempotencyStore(limits);
  // Callers of routes without authentication get a tenth of the space, apart: they can never push out the others' entries.
  var publicStore = opts.publicStore || createMemoryIdempotencyStore(Object.assign({}, limits, {
    maxEntries: Math.ceil(limits.maxEntries / 10), maxBytes: Math.ceil(limits.maxBytes / 10) }));
  var checks = opts.readinessChecks || defaultReadinessChecks();
  var readyTimeout = opts.readyTimeoutMs || DEFAULTS.readyTimeoutMs;
  var now = opts.now || Date.now;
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
    var who = await authorize(req, pathname);
    if (who.denied) { res.writeHead(who.denied.status, who.denied.headers); return res.end(who.denied.body); }
    var keys = who.public ? publicStore : store;
    var body = await readWholeBody(req, maxBody);
    if (body === null) return sendError(res, 413, rid, 'payload_too_large', 'request body too large', false);
    var storeKey = sha256((who.public ? callerScope(req) : 'actor:' + who.actor) + '\n' + req.method + ' ' + pathname + '\n' + key);
    var fingerprint = requestFingerprint(req, body);
    var prior = await keys.claim(storeKey, fingerprint, who.scopes);
    if (prior) {
      if (prior.state === 'full') {
        return sendError(res, 503, rid, 'idempotency_store_full', 'too many writes are in progress', true, { headers: { 'Retry-After': '1' } });
      }
      if (!who.public && !prior.scopes.every(function (s) { return principalHasScope(who, s); })) {
        return sendError(res, 403, rid, 'forbidden', 'this caller no longer has every right the first request had', false);
      }
      if (prior.fingerprint !== fingerprint) {
        return sendError(res, 409, rid, 'idempotency_key_reused', 'this Idempotency-Key was already used with a different request', false, { details: [{ field: 'Idempotency-Key', issue: 'reused_with_different_request' }] });
      }
      if (prior.state === 'pending') {
        // Wait as long again as it has already run, at most until the key expires: 1 s for a fresh request, and no
        // polling every second for one whose result never comes.
        var wait = Math.max(1, Math.ceil(Math.min(now() - prior.since, prior.expires - now()) / 1000));
        return sendError(res, 409, rid, 'idempotency_key_in_progress', 'a request with this Idempotency-Key is still being processed', true, { headers: { 'Retry-After': String(wait) } });
      }
      if (!prior.response) {
        return sendError(res, 409, rid, 'idempotency_result_unavailable', 'this request was already completed; its stored response is no longer available', false);
      }
      var h = Object.assign({}, prior.response.headers, { 'idempotent-replayed': 'true' });
      res.writeHead(prior.response.status, h);
      return res.end(prior.response.body);
    }
    captureResponse(res, maxStored, function (captured) {
      Promise.resolve().then(function () {
        if (!storable(captured.status)) return keys.release(storeKey);
        return keys.complete(storeKey, fingerprint, mayBeKept(captured.body) ? captured : null, who.scopes);
      }).catch(function () {});
    });
    return inner(replayableRequest(req, body), res);
  }

  function reportMissingKey(req, res, pathname) {
    res.on('close', function () {
      try {
        var who = describeWrite(req, pathname);
        if (!who) return;
        log(JSON.stringify({ at: new Date().toISOString(), event: 'write_without_idempotency_key',
          caller: who.caller, method: req.method, route: who.route, status: res.headersSent ? res.statusCode : null }));
      } catch (_) { /* counting must never disturb a request */ }
    });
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
      if (write && describeWrite) reportMissingKey(req, res, pathname);
      return inner(req, res);   // unchanged path: the original request, untouched
    }).catch(function () {
      if (res.headersSent) { req.socket.destroy(); return; }
      sendError(res, 500, requestId(req), 'internal_error', 'internal error', true);
    });
  };
}

// api.js's own authentication, asked before a keyed write is
// looked up. Its 401/403 answer is passed on as it is. (api.js authenticates
// the request again when it runs it, so a keyed write logs two decisions.)
function apiAuthorizer(api) {
  return async function (req, pathname) {
    // Paths outside the authenticated route table (public deposits, assets, unknown paths): api.js decides alone.
    if (!api._allRoutes.some(function (r) { return r.pattern.test(pathname); })) return { public: true };
    var denied = { status: 401, headers: {}, body: '' };
    var asked = Object.create(req);   // api.js writes the identity on its request object
    var ok = await api._authenticate(asked, {
      writeHead: function (status, headers) { denied.status = status; denied.headers = headers; },
      end: function (body) { denied.body = body; }
    });
    if (!ok) return { denied: denied };
    var p = asked.principal;
    return { actor: JSON.stringify([p.kind, asked.mythosIdentity, p.org_id]), scopes: p.scopes };
  };
}

// Who wrote where, without personal data: a person is only a role, a service credential only a short hash of its
// name, and the route is api.js's own pattern, never the path that was asked (it can hold a plate or a VIN).
// null: not a known write route, or refused before anyone was recognised.
var PUBLIC_WRITES = [
  { method: 'POST', pattern: /^\/public\/vin$/, route: '/public/vin' },
  { method: 'POST', pattern: /^\/public\/carte-grise\/intake$/, route: '/public/carte-grise/intake' },
  { method: 'POST', pattern: /^\/public\/vehicles\/[^/]+\/carte-grise$/, route: '/public/vehicles/{id}/carte-grise' },
  { method: 'POST', pattern: /^\/public\/vehicle-analysis$/, route: '/public/vehicle-analysis' },
  { method: 'POST', pattern: /^\/public\/scans$/, route: '/public/scans' },
  { method: 'PUT', pattern: /^\/public\/scans\/[A-Za-z0-9_-]{32}$/, route: '/public/scans/{token}' },
  { method: 'POST', pattern: /^\/public\/scans\/[A-Za-z0-9_-]{32}\/attach$/, route: '/public/scans/{token}/attach' },
  { method: 'POST', pattern: /^\/public\/scans\/[A-Za-z0-9_-]{32}\/vehicle$/, route: '/public/scans/{token}/vehicle' }
];
// The pattern as text: every path segment that holds a group or a class is a value, so it becomes {id}.
function routeLabel(pattern) {
  return pattern.source.replace(/^\^|\$$/g, '').replace(/\[\^\/\]/g, '[^]').split('\\/').map(function (part) {
    return /[[(\\]/.test(part) ? '{id}' : part;
  }).join('/');
}
function apiWriteDescriber(api) {
  return function (req, pathname) {
    if (pathname.indexOf('/public/') === 0) {
      var open = PUBLIC_WRITES.filter(function (r) { return r.method === req.method && r.pattern.test(pathname); })[0];
      return open ? { caller: 'anonymous', route: open.route } : null;
    }
    var p = req.principal;
    var route = api._allRoutes.filter(function (r) { return r.method === req.method && r.pattern.test(pathname); })[0];
    if (!p || !route) return null;
    var caller = p.user ? 'user:' + p.role
      : req.headers.authorization ? 'credential:' + sha256(String(req.mythosIdentity)).slice(0, 12) : 'owner_session';
    return { caller: caller, route: routeLabel(route.pattern) };
  };
}

// The api.js server, wrapped.
function createServer(opts) {
  var api = require('./api.js');
  var base = api.createServer();
  var inner = base.listeners('request')[0];
  base.removeAllListeners('request');
  base.on('request', wrap(inner, Object.assign({ authorize: apiAuthorizer(api), describeWrite: apiWriteDescriber(api) }, opts)));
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
  _apiWriteDescriber: apiWriteDescriber,
  _routeLabel: routeLabel,
  _storable: storable
};
