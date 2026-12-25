'use strict';
const assert = require('node:assert/strict');
const { createLadder } = require('../../ladder.cjs');

async function run(file) {
  let now = Date.now();
  let ladder = createLadder({ path:file, clock:()=>now });
  const first = await ladder.register('Змей_1', 'first-game-pass');
  const second = await ladder.register('Змей_2', 'second-game-pass');
  assert.deepEqual(Object.keys(first.account).sort(), ['id', 'username']);
  await assert.rejects(() => ladder.register('змей_1', 'another-password'), { status: 409 });
  await assert.rejects(() => ladder.login('Змей_1', 'incorrect-password'), { status: 401 });
  const otherSession = await ladder.login('змей_1', 'first-game-pass');
  assert.equal(otherSession.account.id, first.account.id);
  assert.notEqual(otherSession.token, first.token);
  await ladder.logout(first.token);
  assert.equal(await ladder.lookupAccount(first.token), null);
  assert.deepEqual(await ladder.lookupAccount(otherSession.token), first.account);

  const accountIds = [first.account.id, second.account.id];
  assert.equal(await ladder.record({ id: 'ranked-match', mode: 'online', accountIds, winner: 0, scores:[40,100] }), true);
  assert.equal(await ladder.record({ id: 'ranked-match', mode: 'online', accountIds, winner: 1, scores:[80,160] }), false);
  assert.equal(await ladder.record({ id: 'second-match', mode: 'online', accountIds, winner: 0, scores:[60,30] }), true);
  await assert.rejects(() => ladder.record({ id: 'self-match', mode: 'online', accountIds: [accountIds[0], accountIds[0]], winner: 0, scores:[0,0] }));
  await assert.rejects(() => ladder.record({ id: 'unknown-account', mode: 'online', accountIds: [accountIds[0], 'missing'], winner: 0, scores:[0,0] }));
  await ladder.record({ id: 'solo-1', mode: 'solo', accountIds: [accountIds[0]], score: 40 });
  await ladder.record({ id: 'solo-2', mode: 'solo', accountIds: [accountIds[0]], score: 10 });
  await ladder.record({ id: 'bot-1', mode: 'bot', accountIds: [accountIds[1]], winner: 0 });

  ladder.close();
  ladder = createLadder({ path: file, clock: () => now });
  assert.deepEqual(await ladder.lookupAccount(otherSession.token), first.account);
  const online=await ladder.list('online');
  assert.deepEqual(online.map(row => [row.username,row.bestScore,row.played]), [['Змей_2',100,2],['Змей_1',60,2]]);
  assert.ok(online[0].rating<online[1].rating);
  assert.deepEqual((await ladder.list('solo')).map(row => [row.bestScore, row.played]), [[40, 2]]);
  assert.deepEqual((await ladder.list('bot')).map(row => [row.username, row.wins]), [['Змей_2', 1]]);
  const day = 24 * 60 * 60 * 1000;
  for (let visit = 0; visit < 2; visit++) {
    now += 6 * day;
    assert.deepEqual(await ladder.lookupAccount(otherSession.token), first.account);
  }
  now += 7 * day;
  assert.equal(await ladder.lookupAccount(otherSession.token), null);
  assert.equal(await ladder.lookupAccount(first.token), null);
  ladder.close();
}

run(process.argv[2]).catch(error=>{console.error(error);process.exitCode=1;});
