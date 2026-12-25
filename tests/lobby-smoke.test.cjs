const {test}=require('node:test');
const {randomUUID}=require('node:crypto');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
test('new clients: lobbies, bot, and account-backed ranked solo over HTTP',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'snake-next-'));
  const child=spawn(process.execPath,['server.cjs'],{
    cwd:join(__dirname,'..'),env:{...process.env,PORT:'0',SNAKE_LADDER_DB:join(dir,'ladder.sqlite')},stdio:['ignore','pipe','inherit']
  });
  t.after(async()=>{if(child.exitCode==null){const exit=once(child,'exit');child.kill();await exit;}rmSync(dir,{recursive:true,force:true});});
  const [data]=await once(child.stdout,'data');
  const port=String(data).trim().match(/ready on (\d+)/)[1];
  const root='http://127.0.0.1:'+port;
  const post=async payload=>(await fetch(root+'/game',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)
  })).json();
  const serverInfo=await (await fetch(root)).json();
  assert.equal(serverInfo.release,'1.6.6');
  assert.equal(serverInfo.protocol,5);
  const cancelled=await post({type:'findMatch',protocol:5});
  assert.equal(cancelled.searching,true);
  assert.deepEqual((await post({type:'list'})).lobbies,[]);
  assert.equal((await post({type:'join',protocol:5,code:cancelled.code})).type,'error');
  await post({type:'leave',token:cancelled.token});
  assert.equal((await post({type:'poll',token:cancelled.token})).type,'ended');
  const host=await post({type:'findMatch',protocol:5,pause:true});
  const guest=await post({type:'findMatch',protocol:5,pause:true});
  assert.equal(host.status,'waiting');
  assert.equal(guest.status,'ready');
  assert.equal(guest.protocol,5);
  assert.equal(guest.code,host.code);
  assert.equal((await post({type:'poll',token:host.token})).status,'ready');
  await post({type:'leave',token:host.token});

  const portalRoom=await post({type:'create',protocol:5,public:true,rules:{shape:'portals'}});
  const invitation=await fetch(root+'/invite/'+portalRoom.code);
  assert.match(invitation.headers.get('content-type'),/^text\/html/);
  const page=await invitation.text();
  assert.ok(page.includes('snakeduel://join/'+portalRoom.code));
  assert.ok(page.includes('https://privetlak.itch.io/snake-duel#download'));
  assert.equal((await post({type:'join',protocol:4,code:portalRoom.code})).type,'error');
  assert.equal((await post({type:'join',protocol:5,code:portalRoom.code})).rules.shape,'portals');
  await post({type:'leave',token:portalRoom.token});

  const open=await post({type:'create',protocol:4,public:true,rules:{width:24}});
  const closed=await post({type:'create',protocol:4});
  const bot=await post({type:'createBot',protocol:4,pause:true,public:true});
  assert.equal(bot.opponent,'bot');
  assert.equal(bot.botDifficulty,'medium');
  assert.equal(open.botDifficulty,undefined);
  for(const [difficulty,expected] of [['easy','easy'],['hard','hard'],['wrong','medium']]){
    const pacedBot=await post({type:'createBot',protocol:4,botDifficulty:difficulty});
    assert.equal(pacedBot.botDifficulty,expected);
    await post({type:'leave',token:pacedBot.token});
  }
  assert.equal(bot.status,'ready');
  assert.deepEqual((await post({type:'list'})).lobbies.map(r=>r.code),[open.code]);
  assert.equal((await post({type:'join',protocol:4,code:bot.code})).type,'error');
  assert.equal((await post({type:'ready',token:bot.token})).status,'running');
  assert.equal((await post({type:'join',protocol:4,code:open.code})).status,'ready');
  assert.deepEqual((await post({type:'list'})).lobbies,[]);
  assert.equal((await post({type:'join',protocol:4,code:closed.code})).status,'ready');
  assert.equal((await post({type:'createSolo',protocol:4})).type,'error');
  const account=await post({type:'register',username:'SmokePlayer',password:randomUUID()});
  assert.equal(account.account.username,'SmokePlayer');
  const rankedBot=await post({type:'createBot',protocol:4,ranked:true,botDifficulty:'easy',accountToken:account.accountToken});
  assert.equal(rankedBot.botDifficulty,'medium');
  assert.equal(rankedBot.ranked,true);
  await post({type:'leave',token:rankedBot.token});
  const solo=await post({type:'createSolo',protocol:4,pause:true,accountToken:account.accountToken});
  assert.equal(solo.kind,'solo');
  assert.equal(solo.players.length,1);
  assert.equal(solo.canPause,true);
  const soloRules={width:24,shape:'island',speed:140,bonuses:true,itemMin:10,itemMax:15};
  assert.equal((await post({type:'createSolo',protocol:4,autoSolo:true,rules:soloRules})).type,'error');
  const ordinary=await post({type:'createSolo',protocol:4,autoSolo:true,pause:true,accountToken:account.accountToken,rules:soloRules});
  assert.equal(ordinary.autoSolo,true);
  assert.equal(ordinary.ranked,true);
  for(const [key,value] of Object.entries(soloRules))assert.equal(ordinary.rules[key],value);
  assert.equal(ordinary.players[0].body[0].y,10);
  assert.deepEqual((await post({type:'list'})).lobbies,[]);
  await post({type:'leave',token:ordinary.token});
  for(const mode of ['solo','online','bot'])assert.deepEqual((await post({type:'leaderboard',mode})).rows,[]);

  const local={type:'submitLocalSolo',roundId:randomUUID().replaceAll('-',''),score:290};
  assert.equal((await post(local)).type,'error');
  const signedLocal={...local,accountToken:account.accountToken};
  assert.equal((await post({...signedLocal,score:291})).type,'error');
  assert.deepEqual(await post(signedLocal),{type:'soloSaved',rank:1,bestScore:290});
  assert.deepEqual(await post(signedLocal),{type:'soloSaved',rank:1,bestScore:290});
  assert.deepEqual(await post({...signedLocal,roundId:randomUUID().replaceAll('-',''),score:270}),
    {type:'soloSaved',rank:1,bestScore:290});
  const [standing]=(await post({type:'leaderboard',mode:'solo'})).rows;
  assert.equal(standing.bestScore,290);
  assert.equal(standing.played,2);
  for(const mode of ['online','bot'])assert.deepEqual((await post({type:'leaderboard',mode})).rows,[]);
});
