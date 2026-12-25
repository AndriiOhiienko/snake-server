'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function harness(ladder=null) {
  let now = 100_000;
  const file = join(__dirname, '../server.cjs');
  const serverRequire = createRequire(file);
  const context = {
    process: { env: {} },
    Date: { now: () => now },
    console,
    setInterval: () => {},
    require(name) {
      if (name === 'node:http') return { createServer: () => ({ listen() {} }) };
      if (name === './ladder.cjs') return { createLadder: () => ladder };
      return serverRequire(name);
    }
  };
  const api = vm.runInNewContext(readFileSync(file, 'utf8') +
    '\n;({tick, snapshot, normalizeRules, action, sessions});', context, { filename: file });
  return { ...api, now: () => now, forward: ms => { now += ms; } };
}

test('ordinary online solo records the server-calculated result for the signed-in player', async () => {
  const records = [];
  const env = harness({ready:Promise.resolve(), record:async result=>records.push(result)});
  const room = fixedRoom(env,{mode:'classic'});
  room.kind='solo';
  room.autoSolo=true;
  room.ranked=true;
  room.matchId='ordinary-solo';
  room.players.splice(1);
  const [player]=room.players;
  player.account={id:'signed-in'};
  player.body=[cell(16,4),cell(15,4),cell(14,4),cell(13,4)];
  room.food=cell(17,4);
  env.tick(room);
  assert.equal(player.score,10);
  assert.equal(records.length,0);
  env.forward(100);
  env.tick(room);
  assert.equal(room.status,'finished');
  assert.equal(records.length,0);
  env.sessions.set('solo', {r:room, p:player});
  env.action({type:'poll',token:'solo'});
  env.action({type:'poll',token:'solo'});
  assert.equal(records.length,1);
  assert.equal(records[0].mode,'solo');
  assert.equal(records[0].accountIds[0],'signed-in');
  assert.equal(records[0].score,10);
});

function cell(x, y) { return {x, y}; }

function fixedRoom(env, rawRules = {}) {
  const rules = env.normalizeRules({ mode:'respawn', speed:100, ...rawRules });
  const player = (body, dir) => ({ body, dir, turns: [], score: 0, grow: 0, pause: true, v4: true });
  return {
    kind: 'online', rules, status: 'running', rev: 0, step: 0, begin: env.now(), nextTick: env.now(),
    items: [], food: cell(10, 4), players: [
      player([cell(9,4),cell(8,4),cell(7,4),cell(6,4)], 'RIGHT'),
      player([cell(12,9),cell(13,9),cell(14,9),cell(15,9)], 'LEFT'),
    ]
  };
}

test('score condition ends once, after a legitimate apple pickup', () => {
  const env = harness();
  const room = fixedRoom(env, {endCondition:'score', targetScore:10});
  env.tick(room);
  assert.equal(room.status, 'finished');
  assert.equal(room.result.reason, 'score');
  assert.equal(room.result.winner, 0);
  assert.equal(room.players[0].score, 10);
  const revision = room.rev;
  env.forward(500);
  env.tick(room);
  assert.equal(room.rev, revision);
});

test('an apple remains in place when both snakes collide on its cell', () => {
  const env = harness();
  const room = fixedRoom(env);
  const [host, rival] = room.players;
  rival.body = [cell(11,4),cell(12,4),cell(13,4),cell(14,4)];
  rival.dir = 'LEFT';
  const apple = room.food;

  env.tick(room);

  assert.equal(host.body.length, 0);
  assert.equal(rival.body.length, 0);
  assert.equal(host.score + rival.score, 0);
  assert.equal(room.food, apple);
});

test('golden apple gives three cells and thirty points towards a score win', () => {
  const env = harness();
  const room = fixedRoom(env, {endCondition:'score', targetScore:30});
  room.food = cell(0,0);
  room.items.push({cell:cell(10,4), kind:'apple', expires:env.now()+1000});
  env.tick(room);
  assert.equal(room.players[0].score,30);
  assert.equal(room.players[0].body.length,5);
  assert.equal(room.players[0].grow,2);
  assert.equal(room.result.reason,'score');
  assert.equal(room.result.winner,0);
});

for (const [label, body, dir] of [
  ['head-on', [cell(11,4),cell(12,4),cell(13,4),cell(14,4)], 'LEFT'],
  ['opponent body', [cell(10,2),cell(10,3),cell(10,4),cell(10,5)], 'UP']
]) {
  test(`shield is spent to avoid a collision with the ${label}`, () => {
    const env = harness();
    const room = fixedRoom(env, {mode:'classic'});
    const [host, rival] = room.players;
    room.food = cell(0,0);
    rival.body = body;
    rival.dir = dir;
    host.shield = true;
    host.shieldUntil = env.now()+1000;
    env.tick(room);
    assert.equal(room.status,'running');
    assert.equal(host.shield,false);
    assert.equal(host.body.length,4);
    assert.notEqual(host.dir,'RIGHT');
  });
}

test('timed condition stays frozen on pause and includes the resume hold', () => {
  const env = harness();
  const room = fixedRoom(env, {endCondition:'time', timeLimitSeconds:30});
  const [host] = room.players;
  room.endsAt = env.now()+30_000;
  env.sessions.set('host', {r:room, p:host});
  env.action({type:'pause',token:'host'});
  env.forward(5_000);
  env.tick(room);
  assert.equal(room.status, 'paused');
  assert.equal(env.snapshot(room,host).remainingMs, 30_000);
  env.action({type:'resume',token:'host'});
  assert.equal(env.snapshot(room,host).remainingMs, 30_000);
  env.forward(30_450);
  env.tick(room);
  assert.equal(room.status,'finished');
  assert.equal(room.result.reason,'time');
  assert.equal(env.snapshot(room,host).remainingMs,0);
});

test('shield pickup exposes a countdown and expiry makes a wall collision lethal', () => {
  const env = harness();
  const room = fixedRoom(env, {bonuses:true});
  const [host] = room.players;
  room.food = cell(11,15);
  room.items.push({cell:cell(10,4),kind:'shield',expires:env.now()+20_000});
  env.tick(room);
  const pickedUp = env.snapshot(room,host).players[0];
  assert.equal(pickedUp.shield,true);
  assert.ok(pickedUp.shieldMs > 0);
  env.forward(pickedUp.shieldMs);
  host.body = [cell(17,4),cell(16,4),cell(15,4),cell(14,4)];
  env.tick(room);
  const after = env.snapshot(room,host).players[0];
  assert.equal(after.shield,false);
  assert.equal(after.shieldMs,0);
  assert.equal(after.body.length,0);
});

test('respawn preview is a four-cell ghost before the new body appears', () => {
  const env = harness();
  const room = fixedRoom(env, {respawnSeconds:2});
  const [host,opponent] = room.players;
  host.body = [cell(17,4),cell(16,4),cell(15,4),cell(14,4)];
  env.tick(room);
  const dead = env.snapshot(room,host).players[0];
  assert.equal(dead.body.length,0);
  assert.equal(dead.respawnMs,2000);
  assert.equal(dead.respawnBody.length,4);
  env.forward(1500);
  assert.equal(env.snapshot(room,host).players[0].body.length,0);
  opponent.body = [];
  env.forward(500);
  env.tick(room);
  const alive = env.snapshot(room,host).players[0];
  assert.equal(alive.body.length,4);
  assert.equal(alive.respawnBody.length,0);
  assert.equal(alive.respawnMs,0);
});
