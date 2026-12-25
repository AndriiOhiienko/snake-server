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
    '\n;({tick, snapshot, normalizeRules, action, sessions, maintainRoom, portalPair});', context, { filename: file });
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

test('a portal preserves heading and points and checks collisions on both cells', () => {
  for (const blocked of [null,'entry','exit']) {
    const env = harness();
    const room = fixedRoom(env,{mode:'classic',shape:'portals'});
    room.portals = env.portalPair(room.rules);
    const [entry, exit] = room.portals;
    const [host, rival] = room.players;
    host.body = [1,0].map(x=>cell(x,entry.y));
    if (blocked) {
      const {x,y}=blocked==='entry'?entry:exit;
      rival.body=[cell(x,y-2),cell(x,y-1),cell(x,y),cell(x,y+1)];
      rival.dir='UP';
    }

    env.tick(room);

    if(blocked){
      assert.equal(room.result.reason,'collision');
      assert.equal(room.result.winner,1);
    }else{
      assert.equal(room.status,'running');
      assert.equal(host.body[0],exit);
      assert.equal(host.body[1].x,1);
      assert.equal(host.score,0);
      assert.equal(env.snapshot(room,host).players[0].direction,'RIGHT');
    }
  }
});

function connectedMatch(env) {
  const room=fixedRoom(env,{endCondition:'time',timeLimitSeconds:30});
  room.endsAt=env.now()+30_000;
  room.round=1;
  room.players.forEach((p,i)=>{
    Object.assign(p,{seen:env.now(),reconnects:true,seq:0});
    env.sessions.set(i===0?'host':'rival',{r:room,p});
  });
  return room;
}

test('a lost stream freezes the board immediately, and resumed input uses a new epoch', () => {
  const env = harness();
  const room = connectedMatch(env);
  const [host,rival]=room.players;
  host.shield=true;
  host.shieldUntil=env.now()+10_000;
  rival.streamClosed=true;

  env.maintainRoom(room,env.now());
  const frozen=env.snapshot(room,host);
  assert.equal(frozen.status,'reconnecting');
  assert.equal(frozen.reconnectSeconds,15);
  assert.equal(frozen.step,0);
  assert.equal(frozen.inputEpoch,1);
  env.forward(1_500);
  env.action({type:'poll',token:'host'});
  env.maintainRoom(room,env.now());
  assert.equal(env.snapshot(room,host).remainingMs,30_000);
  assert.equal(env.snapshot(room,host).players[0].shieldMs,10_000);
  assert.equal(env.snapshot(room,host).reconnectSeconds,14);
  assert.equal(room.step,0);

  env.action({type:'poll',token:'rival'});
  env.maintainRoom(room,env.now());
  const resumed=env.snapshot(room,host);
  assert.equal(resumed.status,'running');
  assert.equal(resumed.hold,450);
  assert.equal(resumed.remainingMs,30_000);
  assert.equal(resumed.round,frozen.round);
  assert.equal(room.step,0);
  env.action({type:'turn',token:'host',round:1,inputEpoch:0,seq:1,direction:'UP'});
  assert.equal(host.turns.length,0);
  env.action({type:'turn',token:'host',round:1,inputEpoch:1,seq:2,direction:'UP'});
  assert.equal(host.turns[0].direction,'UP');
});

test('the remaining player can finish the match as soon as reconnection begins', () => {
  const env = harness();
  const room = connectedMatch(env);
  room.players[1].streamClosed=true;
  env.maintainRoom(room,env.now());
  const result=env.action({type:'endWait',token:'host',round:1,inputEpoch:1,seq:1});
  assert.equal(result.status,'finished');
  assert.equal(result.result.reason,'disconnect');
  assert.equal(result.result.winner,0);
  assert.equal(env.action({type:'restart',token:'host',round:1,inputEpoch:1,seq:2}).status,'finished');
});

test('reconnecting during the start countdown does not extend the match timer', () => {
  const env = harness();
  const room = connectedMatch(env);
  room.begin=env.now()+950;
  room.nextTick=room.begin+room.rules.speed;
  room.endsAt=room.begin+30_000;
  room.players[1].streamClosed=true;

  env.maintainRoom(room,env.now());
  assert.equal(env.snapshot(room,room.players[0]).remainingMs,30_000);
  env.forward(1500);
  env.action({type:'poll',token:'rival'});
  env.maintainRoom(room,env.now());

  const resumed=env.snapshot(room,room.players[0]);
  assert.equal(resumed.status,'running');
  assert.equal(resumed.hold,450);
  assert.equal(resumed.remainingMs,30_000);
  assert.equal(resumed.step,0);
});

test('a player returning after the reconnect deadline cannot change the result', () => {
  const env = harness();
  const room = connectedMatch(env);
  room.players[1].streamClosed=true;
  env.maintainRoom(room,env.now());
  for (let i=0;i<15;i++) {
    env.forward(1000);
    if (i<14) env.action({type:'poll',token:'host'});
  }
  const result=env.action({type:'poll',token:'rival'});
  assert.equal(result.status,'finished');
  assert.equal(result.result.winner,0);
});

test('declining a return after closing the app ends the same round for the other player', () => {
  const env=harness();
  const room=connectedMatch(env);
  room.players.forEach(p=>{p.resumeReady=true});
  assert.equal(env.action({type:'detach',token:'rival'}).type,'detached');
  assert.equal(env.action({type:'checkReturn',token:'rival'}).type,'returnAvailable');
  assert.equal(env.action({type:'leave',token:'rival'}).type,'ended');
  const result=env.action({type:'poll',token:'host'});
  assert.equal(result.status,'finished');
  assert.equal(result.result.winner,0);
  assert.equal(result.result.reason,'disconnect');
  assert.equal(env.action({type:'checkReturn',token:'rival'}).type,'ended');
});

test('heartbeat loss notifies the other player and a returning player must confirm', () => {
  const env=harness();
  const room=connectedMatch(env);
  const [host,rival]=room.players;
  room.players.forEach(p=>{p.resumeReady=true});
  const hostMessages=[];
  host.stream={write:data=>hostMessages.push(JSON.parse(data.slice(6)))};
  env.forward(2650);
  env.action({type:'ping',token:'host'});
  env.maintainRoom(room,env.now());
  const stopped=hostMessages.at(-1);
  assert.equal(stopped.status,'reconnecting');
  assert.equal(stopped.confirmResume,true);
  assert.equal(stopped.ready[stopped.you],true);
  assert.equal(stopped.reconnectSeconds,45);
  const returned=env.action({type:'poll',token:'rival'});
  env.maintainRoom(room,env.now());
  assert.equal(returned.ready[returned.you],false);
  assert.equal(room.status,'reconnecting');
  assert.equal(room.step,0);
  assert.equal(env.action({type:'resumeReady',token:'rival',inputEpoch:returned.inputEpoch}).status,'running');
});

test('a late server tick waits a full interval before taking another step', () => {
  const env=harness();
  const room=fixedRoom(env,{speed:140});
  env.forward(380);
  env.tick(room);
  assert.equal(room.step,1);
  assert.equal(room.nextTick,env.now()+140);
  env.forward(20);
  env.tick(room);
  assert.equal(room.step,1);
});

test('online round completion sends each player score to the leaderboard', () => {
  const records=[];
  const env=harness({ready:Promise.resolve(),record:async result=>records.push(result)});
  const room=fixedRoom(env,{endCondition:'score',targetScore:100});
  room.ranked=true;
  room.matchId='scores-from-round';
  room.players[0].account={id:'host'};
  room.players[1].account={id:'guest'};
  room.players[0].score=90;
  room.players[1].score=30;
  env.tick(room);
  assert.equal(room.status,'finished');
  assert.equal(records.length,1);
  assert.equal(records[0].scores.join(','),'100,30');
});

test('all four edges wrap; an occupied destination still collides', () => {
  for (const [dir,x,y,dx,dy] of [
    ['RIGHT',17,8,1,0],['LEFT',0,8,-1,0],['UP',8,0,0,-1],['DOWN',8,21,0,1]
  ]) {
    for (const blocked of [false,true]) {
      const env=harness();
      const room=fixedRoom(env,{mode:'classic',shape:'wrap'});
      const [host,rival]=room.players;
      const exit=cell((x+dx+18)%18,(y+dy+22)%22);
      host.dir=dir;
      host.body=[cell(x,y),cell(x-dx,y-dy)];
      if(blocked)host.body.push(exit,cell(10,10));
      rival.dir='LEFT';
      rival.body=[cell(13,15),cell(14,15)];
      room.food=cell(10,4);
      env.tick(room);
      if(blocked)assert.equal(room.result.reason,'collision');
      else{
        assert.equal(room.status,'running');
        assert.equal(host.body[0].x,exit.x);
        assert.equal(host.body[0].y,exit.y);
        assert.equal(host.dir,dir);
      }
    }
  }
});
