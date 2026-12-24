'use strict';

/* reference/db.js handles a lost database connection. Offline: PostgreSQL is
 * played by a small TCP server inside this file. */

var net = require('net');
var path = require('path');
var db = require(path.join(__dirname, '..', 'reference', 'db.js'));

var pass = 0, fail = 0;
function ok(v, l) { if (v) { pass++; console.log('  PASS ' + l); } else { fail++; console.log('  FAIL ' + l); } }

/* Speaks just enough of the PostgreSQL protocol for pg to connect and to run simple queries. */
function fakePostgres() {
  var sockets = [], ready = message('Z', Buffer.from('I')), started = 0;
  function message(type, body) { var head = Buffer.alloc(5); head.write(type); head.writeInt32BE(body.length + 4, 1); return Buffer.concat([head, body]); }
  var server = net.createServer(function (s) {
    started++; sockets.push(s); s.on('error', function () {});
    s.once('data', function () {
      s.write(Buffer.concat([message('R', Buffer.alloc(4)), ready])); // authenticated
      s.on('data', function (d) { if (d[0] === 0x51) s.write(Buffer.concat([message('C', Buffer.from('SELECT 0\0')), ready])); });
    });
  });
  return { server: server, started: function () { return started; }, drop: function () { sockets.splice(0).forEach(function (s) { s.destroy(); }); } };
}

(async function () {
  var pg = fakePostgres();
  await new Promise(function (done) { pg.server.listen(0, '127.0.0.1', done); });
  var env = { HOST: '127.0.0.1', PORT: String(pg.server.address().port), USER: 'test', PASSWORD: 'test', NAME: 'test' };
  Object.keys(env).forEach(function (k) { process.env['IDAUTO_DB_' + k] = env[k]; });

  var client = await db.getClientForTransaction();
  await client.query('BEGIN');
  // Not events.once(): it would add the 'error' listener that is tested here.
  var ended = new Promise(function (done) { client.once('end', done); });
  pg.drop();
  await ended;
  var failed = false;
  try { await client.query('SELECT 1'); } catch (_) { failed = true; }
  client.release();
  ok(failed, 'a query on the lost connection fails');

  await db.query('SELECT 1');
  ok(pg.started() === 2, 'the next query uses a new connection');

  pg.drop(); // now the connection is idle in the pool
  await new Promise(function (done) { setTimeout(done, 50); });
  await db.query('SELECT 1');
  ok(pg.started() === 3, 'a connection lost while idle is replaced');

  await db.closePool();
  pg.drop(); pg.server.close();
  console.log('\nIDA-DB-CONNECTION-LOSS: ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
