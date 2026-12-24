'use strict';
/* D007 — API CONFORMANCE LAYER (reference/api-v1.js). Database-free.
 *
 * Checks, against real servers started in-process:
 *
 *   0. the documents: docs/contracts/idauto-v1.openapi.json is OpenAPI 3.1,
 *      every $ref resolves, and the vendored FICHES v1 error schema
 *      (docs/contracts/fiches-error.schema.json) accepts the envelope and
 *      rejects what it must;
 *   1. R2 BOTH DIRECTIONS — every route in V1_ROUTES (read from the exported
 *      table AND from the source text) is documented, every documented
 *      operation is in V1_ROUTES; nothing undocumented answers under /v1/;
 *   2. R2/R3/R5 RESPONSES — every documented operation and status is
 *      exercised and its body validates (errors against the FICHES schema);
 *      readiness answers 503 with the real checks when PostgreSQL is absent;
 *   3. BACKWARD COMPATIBILITY — the same requests to reference/api.js alone
 *      and to the wrapped server get byte-identical answers;
 *   3b. R4 THROUGH THE REAL api.js — its own authentication and scope table
 *      decide before any replay: revoked credential, withdrawn scope, anonymous;
 *   4. R4 IDEMPOTENCY — replay without repeating the operation, 409 on reuse
 *      with another body, scoping per caller and per route, no storage of
 *      5xx/429, in-flight conflict, TTL and size bounds, the off-by-default
 *      "required" switch, excluded paths, request bodies reaching the handler
 *      intact.
 *
 * Why this file is in tests/conformance/ and not in package.json: at the time
 * of writing, open pull requests #42, #43, #46 and #56 each edit package.json,
 * and the D007 brief forbids touching a file an open PR touches. It is run by
 * its own step in .github/workflows/ci.yml. Once those PRs settle, move it to
 * tests/ and name it in test:offline (tests/test-script-coverage-test.js scans
 * only the top level of tests/).
 */
var http = require('http');
var fs = require('fs');
var path = require('path');
var BASE = path.join(__dirname, '..', '..');
var DOC_PATH = path.join(BASE, 'docs', 'contracts', 'idauto-v1.openapi.json');
var FICHES_PATH = path.join(BASE, 'docs', 'contracts', 'fiches-error.schema.json');

['IDAUTO_DB_HOST', 'IDAUTO_DB_PORT', 'IDAUTO_DB_USER', 'IDAUTO_DB_PASSWORD', 'IDAUTO_DB_NAME', 'IDAUTO_REQUIRE_IDEMPOTENCY_KEY']
  .forEach(function (v) { delete process.env[v]; });   // database-free by construction; readiness must see no database

var pass = 0, fail = 0;
// A broken layer must fail, never hang CI (the in-flight case waits on a held request).
setTimeout(function () { console.log('\nD007 API-V1 CONFORMANCE: TIMEOUT after 60 s'); process.exit(1); }, 60000).unref();
function ok(v, l) { if (v) { pass++; console.log('  PASS ' + l); } else { fail++; console.log('  FAIL ' + l); } }
function say(m) { console.log('\n' + m); }

var checker = require('../helpers/json-schema-lite.js').createChecker();
var doc = checker.load(DOC_PATH);
var fiches = checker.load(FICHES_PATH);
var v1 = require(path.join(BASE, 'reference', 'api-v1.js'));
var api = require(path.join(BASE, 'reference', 'api.js'));

function listen(listener) {
  var s = http.createServer(listener);
  return new Promise(function (r) { s.listen(0, '127.0.0.1', function () { r(s); }); });
}
function request(server, method, p, headers, body) {
  return new Promise(function (resolve, reject) {
    var payload = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    var h = Object.assign({ 'Content-Length': payload ? payload.length : 0 }, headers || {});
    if (payload && !h['Content-Type']) h['Content-Type'] = 'application/json';
    var req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: p, method: method, headers: h }, function (res) {
      var c = [];
      res.on('data', function (x) { c.push(x); });
      res.on('end', function () {
        var raw = Buffer.concat(c), parsed;
        try { parsed = JSON.parse(raw.toString('utf8')); } catch (_) { parsed = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, raw: raw, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
function fichesErrors(body) { return checker.validate(fiches, body, FICHES_PATH); }
function isFiches(res, code, retryable, label) {
  var errs = res.body === undefined ? ['not JSON'] : fichesErrors(res.body);
  ok(!errs.length, label + ': body validates against FICHES v1 error.schema.json' + (errs.length ? ' — ' + errs.join(' | ') : ''));
  ok(res.body && res.body.error && res.body.error.code === code, label + ': code ' + code + (res.body && res.body.error ? ' (got ' + res.body.error.code + ')' : ''));
  if (retryable !== undefined) ok(res.body && res.body.error && res.body.error.retryable === retryable, label + ': retryable ' + retryable);
}

var METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];
var ops = [];
Object.keys(doc.paths).forEach(function (p) {
  METHODS.forEach(function (m) { if (doc.paths[p][m]) ops.push({ path: p, method: m.toUpperCase(), op: doc.paths[p][m] }); });
});
function responseSchema(o, status) {
  var r = o.op.responses[String(status)];
  if (!r) return null;
  if (r.$ref) r = checker.resolveRef(r.$ref, DOC_PATH).schema;
  return r.content && r.content['application/json'] && r.content['application/json'].schema;
}
var exercised = {};
function expectDoc(o, res, label) {
  (exercised[o.op.operationId] = exercised[o.op.operationId] || {})[res.status] = true;
  var schema = responseSchema(o, res.status);
  if (!schema) { ok(false, label + ': status ' + res.status + ' is documented'); return; }
  var errs = res.body === undefined ? ['not JSON'] : checker.validate(schema, res.body, DOC_PATH);
  ok(!errs.length, label + ' -> ' + res.status + ' validates against the documented schema' + (errs.length ? ': ' + errs.join(' | ') : ''));
  ok(/^application\/json/.test(res.headers['content-type'] || ''), label + ': JSON content type');
  ok(/^[A-Za-z0-9._:-]{1,128}$/.test(res.headers['x-request-id'] || ''), label + ': X-Request-Id header');
}

async function main() {
  /* =================================================================== */
  say('0. THE DOCUMENTS');
  ok(doc.openapi === '3.1.0', 'idauto-v1.openapi.json declares openapi 3.1.0');
  ok(fiches.$id === 'https://raw.githubusercontent.com/othoth77/fiches/main/schemas/v1/error.schema.json', 'vendored FICHES schema keeps the canonical $id');
  ok(fiches.additionalProperties === false && fiches.properties.error.additionalProperties === false, 'FICHES schema is closed at both levels');
  ok(checker.resolveRef('#/components/schemas/Error', DOC_PATH).schema.$ref === 'fiches-error.schema.json', 'the documented Error is the FICHES schema itself');
  var good = { error: { code: 'not_ready', message: 'x', retryable: true, request_id: 'r', details: [{ field: 'a', issue: 'b' }] } };
  ok(fichesErrors(good).length === 0, 'checker accepts a full FICHES envelope');
  [
    [{ error: 'text' }, 'the legacy {"error":"text"} shape'],
    [{ error: { code: 'Bad-Code', message: 'x', retryable: false } }, 'a code outside ^[a-z][a-z0-9_]{1,63}$'],
    [{ error: { code: 'x_y', message: 'x' } }, 'a missing retryable'],
    [{ error: { code: 'x_y', message: '', retryable: false } }, 'an empty message'],
    [{ error: { code: 'x_y', message: 'x', retryable: false, extra: 1 } }, 'an extra property inside error'],
    [{ error: { code: 'x_y', message: 'x', retryable: false }, reason: 'r' }, 'an extra top-level property'],
    [{ error: { code: 'x_y', message: 'x', retryable: false, details: [{ field: 'f' }] } }, 'a detail without issue']
  ].forEach(function (c) { ok(fichesErrors(c[0]).length > 0, 'checker rejects ' + c[1]); });
  ['Health', 'Ready'].forEach(function (n) {
    var threw = null;
    try { checker.validate(doc.components.schemas[n], {}, DOC_PATH); } catch (e) { threw = e; }
    ok(!threw, 'schema ' + n + ' uses only keywords the checker implements');
  });

  /* =================================================================== */
  say('1. R2 — V1_ROUTES AND THE DOCUMENT AGREE IN BOTH DIRECTIONS');
  var src = fs.readFileSync(path.join(BASE, 'reference', 'api-v1.js'), 'utf8');
  var tableText = src.slice(src.indexOf('var V1_ROUTES = ['), src.indexOf('];', src.indexOf('var V1_ROUTES = [')));
  var parsed = [], re = /method:\s*'([A-Z]+)',\s*path:\s*'([^']+)',\s*operationId:\s*'([^']+)'/g, m;
  while ((m = re.exec(tableText)) !== null) parsed.push(m[1] + ' ' + m[2] + ' ' + m[3]);
  var exported = v1.V1_ROUTES.map(function (r) { return r.method + ' ' + r.path + ' ' + r.operationId; });
  ok(parsed.length > 0 && JSON.stringify(parsed.slice().sort()) === JSON.stringify(exported.slice().sort()), 'the source table and the exported table are the same (' + parsed.length + ' routes)');
  var documented = ops.map(function (o) { return o.method + ' ' + o.path + ' ' + o.op.operationId; });
  exported.forEach(function (r) { ok(documented.indexOf(r) !== -1, 'implemented ' + r + ' is documented'); });
  documented.forEach(function (d) { ok(exported.indexOf(d) !== -1, 'documented ' + d + ' is implemented'); });
  doc['x-idauto-contract'].prefixes.forEach(function (pre) {
    ok(v1.V1_ROUTES.every(function (r) { return r.path.indexOf(pre) === 0; }), 'every V1 route is under the documented prefix ' + pre);
  });

  /* =================================================================== */
  say('2. R2/R3/R5 — REAL RESPONSES VALIDATE');
  var plain = api.createServer();
  await new Promise(function (r) { plain.listen(0, '127.0.0.1', r); });
  var wrappedReal = v1.createServer();   // default readiness checks, no database configured
  await new Promise(function (r) { wrappedReal.listen(0, '127.0.0.1', r); });
  var okChecks = { database: function () { return Promise.resolve('ok'); }, media_storage: function () { return 'skipped'; } };
  var readyOk = await listen(v1.wrap(plain.listeners('request')[0], { authorize: function () { return { public: true }; }, readinessChecks: okChecks }));
  var hang = { database: function () { return new Promise(function () {}); }, media_storage: function () { return 'ok'; } };
  var readyHang = await listen(v1.wrap(plain.listeners('request')[0], { authorize: function () { return { public: true }; }, readinessChecks: hang, readyTimeoutMs: 100 }));

  var health = ops.filter(function (o) { return o.op.operationId === 'getV1Health'; })[0];
  var ready = ops.filter(function (o) { return o.op.operationId === 'getV1Ready'; })[0];
  var r = await request(wrappedReal, 'GET', '/v1/health');
  expectDoc(health, r, 'GET /v1/health (no database)');
  ok(r.status === 200, 'liveness answers 200 with no database: it touches no dependency');
  r = await request(wrappedReal, 'GET', '/v1/ready');
  expectDoc(ready, r, 'GET /v1/ready (real checks, no database)');
  ok(r.status === 503 && r.headers['retry-after'] === '5', 'readiness answers 503 + Retry-After when PostgreSQL is not configured');
  isFiches(r, 'not_ready', true, '503 not_ready');
  ok(r.body.error.details.some(function (d) { return d.field === 'database' && d.issue === 'unavailable'; }), 'the down dependency is named in details');
  ok(!/IDAUTO_DB|environment/.test(r.raw.toString()), 'no internal error text leaks');
  r = await request(readyOk, 'GET', '/v1/ready');
  expectDoc(ready, r, 'GET /v1/ready (dependencies up)');
  ok(r.status === 200 && r.body.checks.database === 'ok', 'readiness answers 200 when the dependencies answer');
  r = await request(readyHang, 'GET', '/v1/ready');
  ok(r.status === 503 && r.body.error.details[0].field === 'database', 'a hanging dependency times out to 503');
  var root = fs.mkdtempSync(path.join(process.env.TMPDIR || '/var/tmp', 'idauto-v1-'));
  process.env.IDAUTO_MEDIA_STORAGE_PATH = root;
  r = await request(wrappedReal, 'GET', '/v1/ready');
  ok(r.body.error.details.length === 1 && r.body.error.details[0].field === 'database', 'a configured, writable media root is not reported down');
  process.env.IDAUTO_MEDIA_STORAGE_PATH = path.join(root, 'missing');
  r = await request(wrappedReal, 'GET', '/v1/ready');
  ok(r.body.error.details.some(function (d) { return d.field === 'media_storage'; }), 'a configured but missing media root is reported down');
  delete process.env.IDAUTO_MEDIA_STORAGE_PATH;
  fs.rmdirSync(root);

  r = await request(wrappedReal, 'POST', '/v1/health', {}, {});
  expectDoc(health, r, 'POST /v1/health');
  ok(r.status === 405 && r.headers.allow === 'GET', '405 with Allow: GET');
  isFiches(r, 'method_not_allowed', false, '405');
  r = await request(wrappedReal, 'DELETE', '/v1/ready');
  expectDoc(ready, r, 'DELETE /v1/ready');
  for (var p of ['/v1', '/v1/', '/v1/nope', '/v1/health/x', '/v1/ready/', '/v1/vehicles']) {
    r = await request(wrappedReal, 'GET', p);
    ok(r.status === 404, 'REVERSE probe: undocumented GET ' + p + ' -> 404');
    isFiches(r, 'not_found', false, 'GET ' + p);
  }
  r = await request(wrappedReal, 'GET', '/v1/health', { 'X-Request-Id': 'caller-123' });
  ok(r.headers['x-request-id'] === 'caller-123', 'a well-formed caller X-Request-Id is echoed');
  r = await request(wrappedReal, 'GET', '/v1/nope', { 'X-Request-Id': 'bad id with spaces' });
  ok(r.body.error.request_id !== 'bad id with spaces' && /^req_/.test(r.body.error.request_id), 'a malformed X-Request-Id is replaced, never echoed');
  ops.forEach(function (o) {
    Object.keys(o.op.responses).forEach(function (s) {
      ok(exercised[o.op.operationId] && exercised[o.op.operationId][s], o.op.operationId + ' documented status ' + s + ' was exercised');
    });
  });

  /* =================================================================== */
  say('3. BACKWARD COMPATIBILITY — WRAPPED ANSWERS EQUAL UNWRAPPED ANSWERS');
  var legacy = [
    ['GET', '/health', null],
    ['GET', '/public/carte-grise-config', null],
    ['GET', '/does-not-exist', null],
    ['POST', '/api/vehicles', { vin: 'X' }],
    ['POST', '/api/plates', 'not json'],
    ['GET', '/api/vehicles/1', null],
    ['PUT', '/api/vehicles', { a: 1 }],
    ['GET', '/login', null]
  ];
  for (var c of legacy) {
    var a = await request(plain, c[0], c[1], {}, c[2] === null ? undefined : c[2]);
    var b = await request(wrappedReal, c[0], c[1], {}, c[2] === null ? undefined : c[2]);
    ok(a.status === b.status && a.raw.equals(b.raw) && a.headers['content-type'] === b.headers['content-type'],
      c[0] + ' ' + c[1] + ': same status (' + a.status + '), content type and body with and without the layer');
  }
  r = await request(wrappedReal, 'GET', '/health');
  ok(r.status === 401 && typeof r.body.error === 'string', 'legacy /health is still served by api.js, legacy error shape unchanged');

  /* =================================================================== */
  say('3b. R4 — THROUGH THE REAL api.js: AUTHENTICATION AND SCOPE BEFORE A REPLAY');
  var identity = require(path.join(BASE, 'reference', 'identity.js'));
  function identities(map) { process.env.IDAUTO_ADMIN_IDENTITIES = JSON.stringify(map); identity.clearIdentityCache(); }
  var ORG = { actor_ref: 'svc_test', org_id: 3, scopes: ['vehicle:write'] };
  identities({ 'tok-admin': 'usr_test', 'tok-org': ORG });
  var admin = { Authorization: 'Bearer tok-admin', 'Idempotency-Key': 'real-1' };
  var org = { Authorization: 'Bearer tok-org', 'Idempotency-Key': 'real-1' };
  var w1 = await request(wrappedReal, 'POST', '/api/vehicles', admin, 'not json');
  var w2 = await request(wrappedReal, 'POST', '/api/vehicles', admin, 'not json');
  var base = await request(plain, 'POST', '/api/vehicles', { Authorization: 'Bearer tok-admin' }, 'not json');
  ok(base.status === 400 && w1.status === base.status && w1.raw.equals(base.raw), 'real api.js: a keyed write gets the same answer as an unkeyed one (' + w1.status + ')');
  ok(w2.status === w1.status && w2.raw.equals(w1.raw) && w2.headers['idempotent-replayed'] === 'true', 'real api.js: the retry is the stored first answer (Idempotent-Replayed: true)');
  var w3 = await request(wrappedReal, 'POST', '/api/vehicles', admin, 'not json either');
  ok(w3.status === 409, 'real api.js: same key, other body -> 409');
  isFiches(w3, 'idempotency_key_reused', false, 'real api.js 409');
  await request(wrappedReal, 'POST', '/api/vehicles', org, 'not json');
  var o2 = await request(wrappedReal, 'POST', '/api/vehicles', org, 'not json');
  ok(o2.headers['idempotent-replayed'] === 'true', 'real api.js: an organisation credential with the scope gets its replay');

  identities({ 'tok-org': Object.assign({}, ORG, { scopes: ['vehicle:read'] }) });
  var gone = await request(wrappedReal, 'POST', '/api/vehicles', admin, 'not json');
  var goneBase = await request(plain, 'POST', '/api/vehicles', { Authorization: 'Bearer tok-admin' }, 'not json');
  ok(gone.status === 401 && gone.raw.equals(goneBase.raw) && !gone.headers['idempotent-replayed'], 'real api.js: a revoked credential gets the usual 401, never the stored answer');
  var o3 = await request(wrappedReal, 'POST', '/api/vehicles', org, 'not json');
  ok(o3.status === 403 && !o3.headers['idempotent-replayed'], 'real api.js: scope withdrawn -> 403, never the stored answer');
  isFiches(o3, 'forbidden', false, 'scope withdrawn');
  // The resolver and the database are replaced; authentication, scopes, handlers and the audit code are the real ones.
  var db = require(path.join(BASE, 'reference', 'db.js')), roles = require(path.join(BASE, 'reference', 'auth', 'principal.js'));
  var resolver = api._v12.resolver, real = Object.assign({}, resolver), realQuery = db.query;
  var VIN = 'VF1TESTVN00000001', ran = {}, audits = 0, auditFails = false;
  function count(name, answer) { resolver[name] = async function (a, b) { ran[name] = (ran[name] || 0) + 1; return answer(a, b); }; }
  count('resolveByVIN', function (v) { return { status: 'resolved', vin: { vin: v }, vehicle: { id: 'IV1', vin: v } }; });
  ['resolveByPlate', 'resolveByManualSelection', 'refresh'].forEach(function (n) { count(n, function (a, o) { return { status: 'resolved', vehicle: { id: 'IV1', vin: o.includeVin ? VIN : undefined } }; }); });
  count('confirm', function (i) { return { id: 'IV1', vin_present: !!i.vin, vin: i.includeVin ? i.vin || null : undefined }; });
  db.query = async function (sql) {
    if (!/^INSERT INTO idauto_audit_log/.test(sql)) throw new Error('unexpected query in this test');
    if (auditFails) throw new Error('audit store down');
    audits++; return { rows: [] };
  };
  function role(scopes) { identities({ 'tok-user': { actor_ref: 'usr_workshop', org_id: 3, scopes: scopes } }); }
  function user(p, key, body) { return request(wrappedReal, 'POST', p, { Authorization: 'Bearer tok-user', 'Idempotency-Key': key }, body); }
  function replayed(r) { return r.headers['idempotent-replayed'] === 'true'; }
  try {
    role(roles.MANAGER_SCOPES);
    var v1a = await user('/api/resolve/vin', 'vin-1', { vin: VIN }), v1b = await user('/api/resolve/vin', 'vin-1', { vin: VIN });
    ok(v1a.status === 200 && v1b.status === 200 && !replayed(v1b) && audits === 2, 'two keyed VIN lookups with one key: two answers, two audit rows');
    auditFails = true;
    var v1c = await user('/api/resolve/vin', 'vin-1', { vin: VIN });
    ok(v1c.status === 500 && v1c.raw.toString().indexOf(VIN) === -1, 'the audit row cannot be written: no VIN answer, also with a known key');
    auditFails = false;
    var lookups = [['/api/resolve/plate', 'resolveByPlate', { plate: '1' }], ['/api/resolve/manual', 'resolveByManualSelection', { manufacturer: 'M', model: 'N' }],
      ['/api/vehicles/IV1/identification/refresh', 'refresh', {}], ['/api/identify/registration-document', null, {}]];
    for (var li = 0; li < lookups.length; li++) {
      await user(lookups[li][0], 'look', lookups[li][2]);
      var again = await user(lookups[li][0], 'look', lookups[li][2]);
      ok(!replayed(again) && (!lookups[li][1] || (again.status === 200 && ran[lookups[li][1]] === 2)), lookups[li][0] + ' only reads and may show a VIN: run each time, never replayed');
    }

    var c1 = await user('/api/resolve/confirm', 'conf-vin', { vin: VIN }), c2 = await user('/api/resolve/confirm', 'conf-vin', { vin: VIN });
    ok(c1.status === 200 && c1.body.vehicle.vin === VIN && ran.confirm === 1, 'a write that answers a VIN runs once');
    ok(c2.status === 409 && c2.raw.toString().indexOf(VIN) === -1, 'its answer is not kept: the retry gets 409 without the VIN');
    isFiches(c2, 'idempotency_result_unavailable', false, 'VIN answer not kept');

    // a write without a VIN is replayed, but only to a caller who still has every scope of the first request
    var edit = { vehicle_ref: 'IV1', candidate: {} };
    var m1 = await user('/api/resolve/confirm', 'conf', edit), m2 = await user('/api/resolve/confirm', 'conf', edit);
    ok(m1.status === 200 && replayed(m2) && m2.raw.equals(m1.raw) && ran.confirm === 2, 'the same write without a VIN is replayed');
    role(roles.TECHNICIAN_SCOPES);
    var t1 = await user('/api/resolve/confirm', 'conf', edit);
    ok(t1.status === 403 && !replayed(t1) && ran.confirm === 2, 'a manager who became technician does not get the stored answer');
    isFiches(t1, 'forbidden', false, 'manager to technician');
    role(roles.MANAGER_SCOPES);
    ok(replayed(await user('/api/resolve/confirm', 'conf', edit)) && ran.confirm === 2, 'rights are not part of the key: manager again, still a replay');
  } finally { Object.assign(resolver, real); db.query = realQuery; }

  identities({ 'tok-new': 'usr_test' });
  var rot = await request(wrappedReal, 'POST', '/api/vehicles', { Authorization: 'Bearer tok-new', 'Idempotency-Key': 'real-1' }, 'not json');
  ok(rot.headers['idempotent-replayed'] === 'true', 'real api.js: the key belongs to the actor, so a retry after a new credential is a replay');
  var an1 = await request(wrappedReal, 'POST', '/api/vehicles', { 'Idempotency-Key': 'anon' }, 'not json');
  var an2 = await request(wrappedReal, 'POST', '/api/vehicles', { 'Idempotency-Key': 'anon' }, 'not json');
  ok(an1.status === 401 && an2.status === 401 && !an2.headers['idempotent-replayed'], 'real api.js: a 401 is never stored');
  delete process.env.IDAUTO_ADMIN_IDENTITIES; identity.clearIdentityCache();

  [plain, wrappedReal, readyOk, readyHang].forEach(function (s) { s.close(); });

  /* =================================================================== */
  say('4. R4 — IDEMPOTENCY-KEY ON A COUNTING HANDLER');
  var calls = 0, lastBody = null, mode = 'ok', clock = 1000000;
  var holds = [];
  function inner(req, res) {
    var chunks = [];
    req.on('data', function (x) { chunks.push(x); });
    req.on('end', function () {
      calls++;
      lastBody = Buffer.concat(chunks);
      var n = calls;
      function answer() {
        if (mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":"boom"}'); }
        if (mode === 'limited') { res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '3' }); return res.end('{"error":"slow down"}'); }
        if (mode === 'bad') { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"invalid"}'); }
        res.setHeader('X-Op', String(n));
        res.setHeader('Set-Cookie', 'sid=' + n);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.write('{"created":');
        res.end(String(n) + ',"bytes":' + lastBody.length + '}');
      }
      if (mode === 'hold') holds.push(answer); else answer();
    });
  }
  // stands in for api.js's authentication: /public/ is open, elsewhere the credential names the actor
  var revoked = {};
  function authorize(req, pathname) {
    var c = req.headers.authorization;
    if (pathname.indexOf('/public/') === 0) return { public: true };
    if (!c || revoked[c]) return { denied: { status: 401, headers: { 'Content-Type': 'application/json' }, body: '{"error":"unauthorized"}' } };
    return { actor: c, scopes: ['*'] };
  }
  function layer(o) { return listen(v1.wrap(inner, Object.assign({ authorize: authorize }, o))); }
  var noAuth = null; try { v1.wrap(inner, {}); } catch (e) { noAuth = e; }
  ok(noAuth, 'wrap() refuses to work without an authorizer');
  var srv = await layer({ now: function () { return clock; }, idempotencyTtlSeconds: 60, idempotencyMaxEntries: 3 });
  var A = { Authorization: 'Bearer caller-a' }, B = { Authorization: 'Bearer caller-b' };
  function H(base, key) { return Object.assign({ 'Idempotency-Key': key }, base); }

  var x1 = await request(srv, 'POST', '/api/vehicles', H(A, 'k1'), { vin: 'V1' });
  var x2 = await request(srv, 'POST', '/api/vehicles', H(A, 'k1'), { vin: 'V1' });
  ok(x1.status === 201 && calls === 1, 'first keyed write runs once');
  ok(x2.status === 201 && x2.raw.equals(x1.raw) && calls === 1, 'retry with same key and body: stored response, operation NOT repeated');
  ok(x2.headers['idempotent-replayed'] === 'true' && !x1.headers['idempotent-replayed'], 'only the replay carries Idempotent-Replayed: true');
  ok(x2.headers['x-op'] === '1' && x2.headers['content-type'] === 'application/json', 'stored headers (setHeader and writeHead) are replayed');
  ok(x1.headers['set-cookie'] && !x2.headers['set-cookie'], 'Set-Cookie is not replayed');
  var x3 = await request(srv, 'POST', '/api/vehicles', H(A, 'k1'), { vin: 'V2' });
  ok(x3.status === 409 && calls === 1, 'same key, different body -> 409, operation not run');
  isFiches(x3, 'idempotency_key_reused', false, '409 reused');
  var x4 = await request(srv, 'POST', '/api/vehicles?force=1', H(A, 'k1'), { vin: 'V1' });
  ok(x4.status === 409, 'same key, same path, different query -> 409 (the URL is part of the request)');
  var x5 = await request(srv, 'POST', '/api/vehicles', H(B, 'k1'), { vin: 'V1' });
  ok(x5.status === 201 && calls === 2 && !x5.headers['idempotent-replayed'], 'another caller with the same key is a separate scope');
  var x6 = await request(srv, 'POST', '/api/plates', H(A, 'k1'), { vin: 'V1' });
  ok(x6.status === 201 && calls === 3, 'the same caller and key on another route is a separate scope');
  var x7 = await request(srv, 'PATCH', '/api/vehicles', H(A, 'k1'), { vin: 'V1' });
  ok(x7.status === 201 && calls === 4, 'the same caller, key and path with another method is a separate scope');
  var anon1 = await request(srv, 'DELETE', '/public/x', { 'Idempotency-Key': 'ip', 'X-Real-IP': '192.0.2.1' });
  var anon2 = await request(srv, 'DELETE', '/public/x', { 'Idempotency-Key': 'ip', 'X-Real-IP': '192.0.2.2' });
  ok(anon1.status === 201 && anon2.status === 201 && calls === 6, 'without a credential the client address scopes the key');

  var alice = await request(srv, 'POST', '/public/deposit', { 'Idempotency-Key': 'ck', Authorization: 'Basic shared', Cookie: 's=alice' }, {});
  var bob = await request(srv, 'POST', '/public/deposit', { 'Idempotency-Key': 'ck', Authorization: 'Basic shared', Cookie: 's=bob' }, {});
  ok(alice.status === 201 && bob.status === 201 && calls === 8 && !bob.headers['idempotent-replayed'], 'same Authorization, other cookie: a separate scope');
  var meta1 = await request(srv, 'POST', '/api/photos', Object.assign({ 'X-IDauto-Photo-Meta': '1' }, H(A, 'pm')), {});
  var meta2 = await request(srv, 'POST', '/api/photos', Object.assign({ 'X-IDauto-Photo-Meta': '2' }, H(A, 'pm')), {});
  ok(meta1.status === 201 && meta2.status === 409 && calls === 9, 'same key, other X-IDauto-* header -> 409 (handlers read them)');

  calls = 0;
  var n1 = await request(srv, 'POST', '/api/vehicles', A, { vin: 'V1' });
  var n2 = await request(srv, 'POST', '/api/vehicles', A, { vin: 'V1' });
  ok(n1.status === 201 && n2.status === 201 && calls === 2 && !n2.headers['idempotent-replayed'], 'no key: every write reaches the handler, as before');
  var g1 = await request(srv, 'GET', '/api/vehicles', H(A, 'g'));
  var g2 = await request(srv, 'GET', '/api/vehicles', H(A, 'g'));
  ok(calls === 4 && !g2.headers['idempotent-replayed'], 'reads ignore the key');
  var bin = Buffer.alloc(200000); for (var i = 0; i < bin.length; i++) bin[i] = i % 251;
  var bx = await request(srv, 'POST', '/api/observations/1/media', H(A, 'bin'), bin);
  ok(bx.status === 201 && lastBody.equals(bin), 'a keyed binary body reaches the handler byte for byte (' + bin.length + ' bytes)');
  var auth = await request(srv, 'POST', '/api/auth/sign-in/email', H(A, 'auth'), { a: 1 });
  var auth2 = await request(srv, 'POST', '/api/auth/sign-in/email', H(A, 'auth'), { a: 1 });
  ok(!auth2.headers['idempotent-replayed'] && calls === 7, '/api/auth/ is excluded (Better Auth reads the request itself)');
  var ing1 = await request(srv, 'POST', '/api/ingest/observations', H(A, 'ing'), { a: 1 });
  var ing2 = await request(srv, 'POST', '/api/ingest/observations', H(A, 'ing'), { a: 1 });
  ok(!ing2.headers['idempotent-replayed'] && calls === 9, '/api/ingest/observations keeps its own persistent idempotency');

  var bad = await request(srv, 'POST', '/api/vehicles', H(A, 'x'.repeat(256)), {});
  ok(bad.status === 400, 'a 256-character key -> 400');
  isFiches(bad, 'invalid_idempotency_key', false, '400');
  bad = await request(srv, 'POST', '/api/vehicles', H(A, 'has space'), {});
  ok(bad.status === 400 && calls === 9, 'a key with a space -> 400, handler not reached');

  calls = 0; mode = 'fail';
  await request(srv, 'POST', '/api/vehicles', H(A, 'f'), {});
  await request(srv, 'POST', '/api/vehicles', H(A, 'f'), {});
  ok(calls === 2, 'a 5xx answer is not stored: the retry runs again');
  mode = 'limited';
  await request(srv, 'POST', '/api/vehicles', H(A, 'l'), {});
  var l2 = await request(srv, 'POST', '/api/vehicles', H(A, 'l'), {});
  ok(calls === 4 && l2.status === 429 && !l2.headers['idempotent-replayed'], 'a 429 answer is not stored: the retry runs again');
  mode = 'bad';
  await request(srv, 'POST', '/api/vehicles', H(A, 'b'), {});
  var b2 = await request(srv, 'POST', '/api/vehicles', H(A, 'b'), {});
  ok(calls === 5 && b2.status === 400 && b2.headers['idempotent-replayed'] === 'true', 'a 4xx answer is stored and replayed');

  mode = 'hold'; calls = 0;
  var first = request(srv, 'POST', '/api/vehicles', H(A, 'h'), { h: 1 });
  while (!holds.length) await new Promise(function (res) { setTimeout(res, 5); });
  var during = await request(srv, 'POST', '/api/vehicles', H(A, 'h'), { h: 1 });
  ok(during.status === 409 && during.headers['retry-after'] === '1', 'a retry while the first is still running -> 409 + Retry-After');
  isFiches(during, 'idempotency_key_in_progress', true, '409 in progress');
  clock += 20000;
  ok((await request(srv, 'POST', '/api/vehicles', H(A, 'h'), { h: 1 })).headers['retry-after'] === '20', 'running for 20 s -> Retry-After: 20');
  clock += 35000;
  ok((await request(srv, 'POST', '/api/vehicles', H(A, 'h'), { h: 1 })).headers['retry-after'] === '5', 'never later than the end of the key (TTL 60 s)');
  clock -= 55000;
  mode = 'ok'; holds.shift()();
  var firstRes = await first;
  var after = await request(srv, 'POST', '/api/vehicles', H(A, 'h'), { h: 1 });
  ok(firstRes.status === 201 && after.headers['idempotent-replayed'] === 'true' && calls === 1, 'after it finishes, the retry is replayed');

  // the client disconnects while the operation runs
  function abandon(server, p, headers) {
    return new Promise(function (resolve) {
      var q = http.request({ hostname: '127.0.0.1', port: server.address().port, path: p, method: 'POST', headers: Object.assign({ 'Content-Length': 2, 'Content-Type': 'application/json' }, headers) });
      q.on('error', function () {}); q.on('close', function () { setTimeout(resolve, 50); });
      q.end('{}');
      var had = holds.length;
      (function wait() { if (holds.length > had) q.destroy(); else setTimeout(wait, 5); })();
    });
  }
  mode = 'hold'; calls = 0;
  await abandon(srv, '/api/vehicles', H(A, 'gone'));
  var running = await Promise.race([request(srv, 'POST', '/api/vehicles', H(A, 'gone'), Buffer.from('{}')),
    new Promise(function (res) { setTimeout(function () { res({ status: 'none: the retry was run', headers: {} }); }, 2000); })]);
  ok(running.status === 409 && calls === 1, 'client gone, operation still running: the retry gets 409, the operation is not run again');
  isFiches(running, 'idempotency_key_in_progress', true, 'client gone');
  mode = 'ok'; while (holds.length) holds.shift()();
  var found = await request(srv, 'POST', '/api/vehicles', H(A, 'gone'), Buffer.from('{}'));
  ok(found.status === 201 && found.headers['idempotent-replayed'] === 'true' && found.body.created === 1 && calls === 1, 'client gone, operation finished: the retry gets its stored result');

  calls = 0;
  await request(srv, 'POST', '/api/vehicles', H(A, 'rv'), {});
  revoked[A.Authorization] = true;
  var rv = await request(srv, 'POST', '/api/vehicles', H(A, 'rv'), {});
  ok(rv.status === 401 && !rv.headers['idempotent-replayed'] && calls === 1, 'credential revoked: 401, neither replayed nor run');
  delete revoked[A.Authorization];
  ok((await request(srv, 'POST', '/api/vehicles', H(A, 'rv'), {})).headers['idempotent-replayed'] === 'true', 'credential valid again: replayed');
  for (var j = 0; j < 5; j++) {
    await request(srv, 'POST', '/api/vehicles', { 'Idempotency-Key': 'junk' + j }, {});
    await request(srv, 'POST', '/public/deposit', { 'Idempotency-Key': 'junk' + j }, {});
  }
  ok((await request(srv, 'POST', '/api/vehicles', H(A, 'rv'), {})).headers['idempotent-replayed'] === 'true', 'callers without a credential cannot push out an entry');

  mode = 'hold'; calls = 0;
  var full = await layer({ idempotencyMaxEntries: 1 });
  var held = request(full, 'POST', '/api/vehicles', H(A, 'f1'), {});
  while (!holds.length) await new Promise(function (res) { setTimeout(res, 5); });
  var f2 = await request(full, 'POST', '/api/vehicles', H(B, 'f2'), {});
  ok(f2.status === 503 && calls === 1, 'a running entry is never evicted: a full store answers 503 before the operation');
  isFiches(f2, 'idempotency_store_full', true, '503 full');
  mode = 'ok'; holds.shift()(); await held; full.close();

  calls = 0;
  await request(srv, 'POST', '/api/vehicles', H(A, 'ttl'), {});
  clock += 61 * 1000;
  var t2 = await request(srv, 'POST', '/api/vehicles', H(A, 'ttl'), {});
  ok(calls === 2 && !t2.headers['idempotent-replayed'], 'after the TTL the key is forgotten');
  var store = v1.createMemoryIdempotencyStore({ maxEntries: 3, ttlSeconds: 60, now: function () { return 0; } });
  ['a', 'b', 'c'].forEach(function (s) { store.claim(s, 'f'); store.complete(s, 'f', { status: 200, headers: {}, body: Buffer.alloc(0) }); });
  ok(store.claim('d', 'f') === null && store.size() === 3 && store.claim('b', 'f').state === 'done' && store.claim('a', 'f') === null, 'the store is bounded: the oldest finished entry is evicted first');
  store = v1.createMemoryIdempotencyStore({ maxBytes: 250 });
  ['a', 'b', 'c'].forEach(function (s) { store.claim(s, 'f'); store.complete(s, 'f', { status: 200, headers: {}, body: Buffer.alloc(98) }); });
  ok(store.bytes() === 200 && store.size() === 3 && store.claim('a', 'f').response === null && store.claim('c', 'f').response, 'over the byte limit the oldest response is dropped, its entry stays');
  ok(v1._storable(201) && v1._storable(409) && !v1._storable(500) && !v1._storable(503) && !v1._storable(429) && !v1._storable(408) && !v1._storable(401) && !v1._storable(403), 'storable statuses: < 500 except 401, 403, 408 and 429');

  var big = await listen(v1.wrap(inner, { authorize: authorize, maxBufferedBodyBytes: 1000 }));
  calls = 0;
  var tb = await request(big, 'POST', '/api/vehicles', H(A, 'big'), Buffer.alloc(2000));
  ok(tb.status === 413 && calls === 0, 'a keyed body above the buffer cap -> 413 before the handler');
  isFiches(tb, 'payload_too_large', false, '413');
  big.close();
  var small = await listen(v1.wrap(inner, { authorize: authorize, maxStoredResponseBytes: 5 }));
  calls = 0;
  await request(small, 'POST', '/api/vehicles', H(A, 'sm'), {});
  var sm = await request(small, 'POST', '/api/vehicles', H(A, 'sm'), {});
  ok(calls === 1 && sm.status === 409, 'a response too large to store: the retry is told so, the operation is not repeated');
  isFiches(sm, 'idempotency_result_unavailable', false, '409 result unavailable');
  small.close();
  srv.close();

  /* =================================================================== */
  say('5. R4 — THE "REQUIRED" SWITCH IS OFF BY DEFAULT');
  calls = 0;
  var req1 = await listen(v1.wrap(inner, { authorize: authorize, requireIdempotencyKey: true }));
  var q = await request(req1, 'POST', '/api/vehicles', A, {});
  ok(q.status === 428 && calls === 0, 'switch on: a write without a key -> 428, handler not reached');
  isFiches(q, 'idempotency_key_required', false, '428');
  q = await request(req1, 'GET', '/api/vehicles', A);
  ok(q.status === 201 && calls === 1, 'switch on: reads are unaffected');
  q = await request(req1, 'POST', '/api/auth/sign-in/email', A, {});
  ok(q.status === 201 && calls === 2, 'switch on: excluded paths are unaffected');
  q = await request(req1, 'POST', '/api/vehicles', H(A, 'ok'), {});
  ok(q.status === 201, 'switch on: a keyed write passes');
  req1.close();
  process.env.IDAUTO_REQUIRE_IDEMPOTENCY_KEY = '1';
  var envOn = await listen(v1.wrap(inner, { authorize: authorize }));
  q = await request(envOn, 'PUT', '/api/vehicles/1', A, {});
  ok(q.status === 428, 'IDAUTO_REQUIRE_IDEMPOTENCY_KEY=1 turns it on');
  envOn.close();
  delete process.env.IDAUTO_REQUIRE_IDEMPOTENCY_KEY;
  var envOff = await listen(v1.wrap(inner, { authorize: authorize }));
  calls = 0;
  q = await request(envOff, 'PUT', '/api/vehicles/1', A, {});
  ok(q.status === 201 && calls === 1, 'default (unset): a write without a key passes, as before');
  envOff.close();

  /* =================================================================== */
  say('6. R4 — WRITES WITHOUT A KEY ARE COUNTED, WITHOUT PERSONAL DATA');
  mode = 'ok'; calls = 0;
  var lines = [];
  var who = { admin: { actor_ref: 'user:77', kind: 'admin', role: 'admin', user: { id: 77, name: 'Person Example', email: 'person@example.test' } },
    service: { actor_ref: 'svc-example', kind: 'organisation', org_id: 5 } };
  var counted = await listen(v1.wrap(function (req, res) {
    req.principal = who[req.headers['x-test-who']];
    if (req.principal) req.mythosIdentity = req.principal.actor_ref;
    inner(req, res);
  }, { authorize: authorize, describeWrite: v1._apiWriteDescriber(api), log: function (l) { lines.push(l); } }));
  async function countedCall(method, p, headers) {
    var before = lines.length;
    await request(counted, method, p, headers, method === 'GET' ? undefined : { secret: 'BODY-VALUE' });
    for (var i = 0; i < 20 && lines.length === before; i++) await new Promise(function (r) { setTimeout(r, 5); });
    return lines.slice(before).map(function (l) { return JSON.parse(l); });
  }
  var c1 = await countedCall('POST', '/api/vehicles/PLATE-123/facts?q=QUERY-VALUE', { 'X-Test-Who': 'admin' });
  ok(c1.length === 1 && c1[0].event === 'write_without_idempotency_key' && c1[0].caller === 'user:admin' && c1[0].method === 'POST' &&
    c1[0].route === '/api/vehicles/{id}/facts' && c1[0].status === 201, 'a signed-in person: role, method, route pattern and status');
  var c2 = await countedCall('POST', '/api/vehicles', { 'X-Test-Who': 'service', Authorization: 'Bearer TOKEN-VALUE' });
  ok(c2.length === 1 && /^credential:[0-9a-f]{12}$/.test(c2[0].caller), 'a service credential: a short hash');
  var c3 = await countedCall('POST', '/public/vehicles/PLATE-123/carte-grise', {});
  ok(c3.length === 1 && c3[0].caller === 'anonymous' && c3[0].route === '/public/vehicles/{id}/carte-grise', 'a public write: anonymous');
  var tk = 'TOKENabcdefghijklmnopqrstuvwxyz0';
  var pub = [['POST', '/public/vehicle-analysis', '/public/vehicle-analysis'], ['POST', '/public/scans', '/public/scans'], ['PUT', '/public/scans/' + tk, '/public/scans/{token}'],
    ['POST', '/public/scans/' + tk + '/attach', '/public/scans/{token}/attach'], ['POST', '/public/scans/' + tk + '/vehicle', '/public/scans/{token}/vehicle']];
  for (var k = 0; k < pub.length; k++) {
    var cp = await countedCall(pub[k][0], pub[k][1], {});
    ok(cp.length === 1 && cp[0].caller === 'anonymous' && cp[0].method === pub[k][0] && cp[0].route === pub[k][2], pub[k][0] + ' ' + pub[k][2] + ' is counted, without the token');
  }
  ok((await countedCall('POST', '/public/scans/' + tk, {})).length === 0, 'a method the scan route does not know is not counted');
  ok(api._allRoutes.every(function (r) { return r.method === 'GET' || /^(\/([a-z0-9-]+|\{id\}))+$/.test(v1._routeLabel(r.pattern)); }), 'every write route has a clean label');
  ok((await countedCall('GET', '/api/vehicles/PLATE-123', { 'X-Test-Who': 'admin' })).length === 0, 'a read is not counted');
  ok((await countedCall('POST', '/api/vehicles', H(A, 'counted-key'))).length === 0, 'a write with a key is not counted');
  ok((await countedCall('POST', '/api/vehicles', {})).length === 0, 'a request without a recognised caller is not counted');
  ok((await countedCall('POST', '/api/no-such-route/PLATE-123', { 'X-Test-Who': 'admin' })).length === 0, 'an unknown route is not counted');
  ok((await countedCall('POST', '/api/resolve/vin', { 'X-Test-Who': 'admin' })).length === 0, 'an excluded path is not counted');
  ok(!/TOKENabc|PLATE-123|QUERY-VALUE|BODY-VALUE|TOKEN-VALUE|Person|person@|svc-example|user:77/.test(lines.join('\n')), 'no path value, query, body, token, name or id in the log');
  counted.close();
  var broken = await listen(v1.wrap(inner, { authorize: authorize, describeWrite: function () { throw new Error('boom'); } }));
  ok((await request(broken, 'POST', '/api/vehicles', A, {})).status === 201, 'a failing counter does not disturb the write');
  broken.close();
}

main().then(function () {
  console.log('\nD007 API-V1 CONFORMANCE: ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail === 0 ? 0 : 1);
}, function (err) {
  console.error(err && err.stack || err);
  console.log('\nD007 API-V1 CONFORMANCE: ' + pass + ' passed, ' + (fail + 1) + ' failed');
  process.exit(1);
});
