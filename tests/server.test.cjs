const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('protocol 4 settings, readiness, pause and legacy fallback', async t => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.cjs'], {
    cwd: __dirname + '/..', env: { ...process.env, PORT: String(port) }, stdio: 'ignore'
  });
  t.after(() => child.kill());
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) { ready = true; break; } }
    catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(ready, 'local test server starts');
  const post = async value => (await fetch(`http://127.0.0.1:${port}/game`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value)
  })).json();

  const host = await post({ type: 'create', protocol: 4, pause: true,
    rules: { mode: 'respawn', width: 24, shape: 'clipped', speed: 80, bonuses: true, traps: true } });
  assert.equal(host.rules.width, 24);
  const configured = await post({ type: 'configure', token: host.token, round: host.round,
    rules: { mode: 'respawn', width: 18, shape: 'rectangle', speed: 100, bonuses: false } });
  assert.equal(configured.rules.mode, 'respawn');
  const guest = await post({ type: 'join', protocol: 4, pause: true, code: host.code });
  assert.equal(guest.status, 'ready');
  assert.equal(guest.protocol, 4);
  await post({ type: 'ready', token: host.token, round: guest.round, seq: 1 });
  const started = await post({ type: 'ready', token: guest.token, round: guest.round, seq: 1 });
  assert.equal(started.status, 'running');
  const paused = await post({ type: 'pause', token: host.token, round: guest.round, seq: 2 });
  assert.equal(paused.status, 'paused');
  const pausedStep = paused.step;
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal((await post({ type: 'poll', token: guest.token, round: guest.round })).step, pausedStep);
  await post({ type: 'resume', token: guest.token, round: guest.round, seq: 2 });
  assert.equal((await post({ type: 'poll', token: host.token, round: guest.round })).status, 'running');
  await post({ type: 'leave', token: host.token });

  const oldHost = await post({ type: 'create', protocol: 4, pause: true,
    rules: { mode: 'respawn', width: 30, shape: 'island', bonuses: true } });
  const oldGuest = await post({ type: 'join', pause: true, code: oldHost.code });
  assert.equal(oldGuest.status, 'running');
  assert.equal(oldGuest.protocol, 3);
  assert.equal(oldGuest.rules.mode, 'classic');
  assert.equal(oldGuest.rules.width, 18);
  assert.equal(oldGuest.features.respawn, false);
  await post({ type: 'leave', token: oldHost.token });
});
