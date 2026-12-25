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
  assert.equal(serverInfo.release,'1.7.0');
  assert.equal(serverInfo.protocol,6);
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
  const password=randomUUID();
  const account=await post({type:'register',username:'SmokePlayer',password});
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

  const second=await post({type:'register',username:'SmokeRival',password:randomUUID()});
  const otherToken=second.accountToken;
  const duplicate=await post({type:'login',username:'SmokePlayer',password});
  assert.notEqual(duplicate.accountToken,account.accountToken);
  assert.equal(duplicate.account.username,account.account.username);
  const ordinaryLobby=await post({type:'create',protocol:6,pause:true,public:true,
    rules:{width:24,speed:80},accountToken:account.accountToken});
  assert.match((await post({type:'join',protocol:6,code:ordinaryLobby.code,accountToken:duplicate.accountToken})).message,/своего аккаунта/);
  const opponent=await post({type:'join',protocol:6,pause:true,code:ordinaryLobby.code,accountToken:otherToken});
  assert.equal(opponent.ranked,true);
  assert.equal(opponent.rules.width,24);
  assert.equal(opponent.rules.speed,80);
  await post({type:'ready',token:ordinaryLobby.token});
  await post({type:'ready',token:opponent.token});
  await post({type:'detach',token:opponent.token});
  assert.equal((await post({type:'checkReturn',token:opponent.token})).type,'returnAvailable');
  const returning=await post({type:'rejoin',token:opponent.token});
  assert.equal(returning.status,'reconnecting');
  assert.equal(returning.confirmResume,true);
  assert.equal(returning.ready[returning.you],false);
  assert.equal((await post({type:'poll',token:ordinaryLobby.token})).step,0);
  const continued=await post({type:'resumeReady',token:opponent.token,round:returning.round,inputEpoch:returning.inputEpoch});
  assert.equal(continued.status,'running');
  assert.deepEqual(continued.players.map(p=>p.body),returning.players.map(p=>p.body));

  async function onlineStandings(played) {
    for(let i=0;i<30;i++){
      const {rows}=await post({type:'leaderboard',mode:'online'});
      if(rows.length===2&&rows.every(row=>row.played===played))return rows;
      await new Promise(resolve=>setTimeout(resolve,35));
    }
    assert.fail('Completed games did not appear in the online rankings');
  }
  await post({type:'leave',token:opponent.token});
  const lobbyRows=await onlineStandings(1);
  assert.equal(lobbyRows.find(row=>row.username==='SmokePlayer').wins,1);
  assert.equal(lobbyRows.find(row=>row.username==='SmokeRival').wins,0);
  await post({type:'leave',token:ordinaryLobby.token});

  const quickHost=await post({type:'findMatch',protocol:6,accountToken:account.accountToken,
    rules:{width:30,speed:60,shape:'portals'}});
  assert.match((await post({type:'findMatch',protocol:6,accountToken:duplicate.accountToken})).message,/уже идёт поиск/);
  assert.equal((await post({type:'configure',token:quickHost.token,rules:{width:30,speed:60}})).rules.speed,100);
  const quickGuest=await post({type:'findMatch',protocol:6,pause:true,accountToken:otherToken});
  assert.equal(quickGuest.ranked,true);
  assert.equal(quickGuest.rules.width,18);
  assert.equal(quickGuest.rules.shape,'rectangle');
  assert.equal(quickGuest.rules.speed,100);
  await post({type:'ready',token:quickHost.token});
  await post({type:'ready',token:quickGuest.token});
  let state;
  for(let i=0;i<42;i++){
    await post({type:'poll',token:quickHost.token});
    state=await post({type:'poll',token:quickGuest.token});
    if(state.status==='finished')break;
    await new Promise(resolve=>setTimeout(resolve,125));
  }
  assert.equal(state.status,'finished');
  assert.equal(state.result.reason,'collision');
  await onlineStandings(2);
  await post({type:'leave',token:quickHost.token});
});
