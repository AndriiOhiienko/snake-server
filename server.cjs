const http = require('node:http');
const {randomUUID,randomInt} = require('node:crypto');
const {createLadder, LadderError} = require('./ladder.cjs');
const {chooseBotDirection, normalizeBotDifficulty} = require('./bot.cjs');
const {portalPair,isPortal,portalExit,wrapCell} = require('./portals.cjs');
const ladder = createLadder({
  path:process.env.SNAKE_LADDER_DB,
  url:process.env.TURSO_DATABASE_URL,
  authToken:process.env.TURSO_AUTH_TOKEN
});
const rooms = new Map(), sessions = new Map();
const authAttempts=new Map();
function allowAuth(req,name){
  const now=Date.now();
  for(const [key,value] of authAttempts)if(value.until<=now)authAttempts.delete(key);
  const keys=['source:'+req.socket.remoteAddress,'account:'+String(name??'').slice(0,64).normalize('NFKC').trim().toLowerCase()];
  if(authAttempts.size>=10000||keys.some((key,i)=>(authAttempts.get(key)?.count||0)>=[30,8][i]))return false;
  for(const key of keys){
    const bucket=authAttempts.get(key)||{count:0,until:now+60000};
    bucket.count++;
    authAttempts.set(key,bucket);
  }
  return true;
}
const W=18,H=22, dirs={UP:[0,-1],DOWN:[0,1],LEFT:[-1,0],RIGHT:[1,0]};
const eq=(a,b)=>a.x===b.x && a.y===b.y;
function isOpen(r,c) {
  const {width:W,height:H,shape}=r.rules;
  if(c.x<0||c.y<0||c.x>=W||c.y>=H)return false;
  if(shape==='clipped' && ((c.x<2||c.x>=W-2)&&(c.y<2||c.y>=H-2)))return false;
  if(shape==='island' && Math.abs(c.x-(W-1)/2)<=1 && Math.abs(c.y-(H-1)/2)<=1)return false;
  return true;
}
function occupied(r,c,ignore=[]) {
  return isPortal(r.portals??[],c) || r.players.some(p=>!ignore.includes(p)&&p.body.some(b=>eq(b,c))) ||
    (r.items||[]).some(i=>eq(i.cell,c)) || (r.food&&eq(r.food,c));
}
function food(r) {
  const cells=[];
  for(let y=0;y<r.rules.height;y++) for(let x=0;x<r.rules.width;x++) {
    const c={x,y}; if(isOpen(r,c)&&!occupied(r,c)) cells.push(c);
  }
  return cells.length?cells[randomInt(cells.length)]:null;
}
const defaults={mode:'classic',respawnSeconds:3,speed:100,width:18,height:22,shape:'rectangle',bonuses:false,traps:false,itemMin:15,itemMax:25};
const quickRules={...defaults,speed:140};
function normalizeRules(raw={}) {
  const allowed=[...Object.keys(defaults),'endCondition','targetScore','timeLimitSeconds'];
  const input=raw&&typeof raw==='object'?raw:{};
  const r={...defaults,...Object.fromEntries(allowed.filter(key=>Object.hasOwn(input,key)).map(key=>[key,input[key]]))};
  r.mode=r.mode==='respawn'?'respawn':'classic';
  r.respawnSeconds=Math.max(1,Math.min(10,Number(r.respawnSeconds)||3));
  r.speed=Math.max(60,Math.min(250,Number(r.speed)||100));
  r.width=[18,24,30].includes(Number(r.width))?Number(r.width):18;
  r.height=({18:22,24:28,30:36})[r.width];
  r.shape=['rectangle','clipped','island','portals','wrap'].includes(r.shape)?r.shape:'rectangle';
  r.bonuses=!!r.bonuses; r.traps=!!r.traps;
  r.itemMin=Math.max(5,Math.min(60,Math.round(Number(r.itemMin)||15)));
  r.itemMax=Math.max(r.itemMin,Math.min(90,Math.round(Number(r.itemMax)||25)));
  r.endCondition=['score','time'].includes(r.endCondition)?r.endCondition:'space';
  r.targetScore=Math.max(10,Math.min(1000,Math.round((Number(r.targetScore)||100)/10)*10));
  r.timeLimitSeconds=Math.max(30,Math.min(1800,Math.round(Number(r.timeLimitSeconds)||120)));
  return r;
}
function spawnPair(r) {
  const {width:W,height:H}=r.rules, directions=Object.keys(dirs), margin=4;
  const opposite={UP:'DOWN',DOWN:'UP',LEFT:'RIGHT',RIGHT:'LEFT'};
  for(let attempt=0;attempt<20000;attempt++) {
    const dirName=directions[randomInt(directions.length)],[dx,dy]=dirs[dirName];
    const side=[[dx,dy],[-dy,dx],[dy,-dx]][randomInt(3)];
    const head={x:randomInt(margin,W-margin),y:randomInt(margin,H-margin)};
    const body=[head,
      {x:head.x-dx,y:head.y-dy},
      {x:head.x-dx-side[0],y:head.y-dy-side[1]},
      {x:head.x-dx-2*side[0],y:head.y-dy-2*side[1]}];
    if(!body.every(c=>isOpen(r,c)&&!isPortal(r.portals??[],c)&&c.x>=margin&&c.x<W-margin&&c.y>=margin&&c.y<H-margin)) continue;
    const mirror=c=>({x:W-1-c.x,y:H-1-c.y});
    const other=body.map(mirror);
    if(!body.every(a=>other.every(b=>Math.abs(a.x-b.x)+Math.abs(a.y-b.y)>=4))) continue;
    const path=Array.from({length:margin},(_,i)=>({x:head.x+(i+1)*dx,y:head.y+(i+1)*dy}));
    if(path.some(c=>!isOpen(r,c)||isPortal(r.portals??[],c)||other.some(b=>eq(c,b))||path.some(b=>eq(c,mirror(b))))) continue;
    return {bodies:[body,other],directions:[dirName,opposite[dirName]]};
  }
  throw new Error('Не удалось подобрать безопасную стартовую позицию');
}
function areaClear(r,head,ignore,otherItems=r.items||[]) {
  for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)if(dx*dx+dy*dy<=4){
    const c={x:head.x+dx,y:head.y+dy};if(!isOpen(r,c))return false;
    if(r.players.some(p=>!ignore.includes(p)&&p.body.some(b=>eq(b,c))))return false;
    if(r.food&&eq(r.food,c))return false;
    if(otherItems.some(i=>eq(i.cell,c)))return false;
  }
  return true;
}
function safePath(r,head,dir,ignore) {
  const [dx,dy]=dirs[dir];
  const opponent=r.players.find(p=>!ignore.includes(p)&&p.body.length);
  const portals=r.portals??[];
  let approaching=opponent?.body[0];
  for(let step=1;step<=3;step++){
    const c=wrapCell(r.rules,{x:head.x+dx*step,y:head.y+dy*step});
    if(!isOpen(r,c)||isPortal(portals,c)||r.players.some(p=>!ignore.includes(p)&&p.body.some(b=>eq(b,c))))return false;
    if(r.food&&eq(r.food,c)||(r.items||[]).some(i=>eq(i.cell,c)))return false;
    if(opponent){
      const [ox,oy]=dirs[opponent.dir];
      approaching=portalExit(portals,wrapCell(r.rules,{x:approaching.x+ox,y:approaching.y+oy}));
      for(let j=0;j<=3;j++)if(eq(approaching,wrapCell(r.rules,{x:head.x+dx*j,y:head.y+dy*j})))return false;
    }
  }
  return true;
}
function candidates(r,p,ignoredPlayers=[]) {
  const ignore=[p,...ignoredPlayers], out=[];
  for(let y=0;y<r.rules.height;y++)for(let x=0;x<r.rules.width;x++){
    const head={x,y};if(!areaClear(r,head,ignore))continue;
    for(const dir of Object.keys(dirs)){
      const [dx,dy]=dirs[dir],body=[head,{x:x-dx,y:y-dy},{x:x-2*dx,y:y-2*dy},{x:x-3*dx,y:y-3*dy}];
      if(!body.every(c=>isOpen(r,c)&&!occupied(r,c,ignore)))continue;
      if(r.players.some(q=>!ignore.includes(q)&&q.body.some(b=>body.some(c=>eq(b,c)))))continue;
      if(!safePath(r,head,dir,ignore))continue;
      out.push({head,dir,body});
    }
  }
  return out;
}
function respawnSpot(r,p) {
  const path=c=>{
    const [dx,dy]=dirs[c.dir];
    return [...c.body,...[1,2,3].map(i=>({x:c.head.x+dx*i,y:c.head.y+dy*i}))];
  };
  const list=candidates(r,p).filter(c=>r.players.every(q=>q===p||!q.spawnPreview||
    (!path(c).some(a=>path(q.spawnPreview).some(b=>eq(a,b))) &&
     Math.max(Math.abs(c.head.x-q.spawnPreview.head.x),Math.abs(c.head.y-q.spawnPreview.head.y))>4)));
  return list.length?list[randomInt(list.length)]:null;
}
function canUsePreview(r,p,c) {
  return c && c.body.every(cell=>!occupied(r,cell,[p])) &&
    areaClear(r,c.head,[p]) && safePath(r,c.head,c.dir,[p]);
}
function finishByLength(r,lengths,reason) {
  const winner=lengths[0]===lengths[1]?null:lengths[0]>lengths[1]?0:1;
  finish(r,{reason,winner,lengths});
}
function finish(r,result) {
  r.status='finished';
  r.result=result;
  if(!r.autoSolo) saveRankedResult(r);
}
function saveRankedResult(r) {
  const result=r.result;
  if(!ladder || !r.ranked || !result || r.savedMatchId===r.matchId) return;
  r.savedMatchId=r.matchId;
  const accountIds=r.players.filter(p=>!p.bot).map(p=>p.account.id);
  const entry={id:r.matchId,mode:r.kind,accountIds,winner:result.winner,score:r.players[0].score,
    scores:r.kind==='online'?r.players.map(p=>p.score):null};
  result.saving=true;
  void (async()=>{
    for(let i=0;i<3;i++){
      try { await ladder.record(entry); return; }
      catch {
        if(i<2)await new Promise(resolve=>setTimeout(resolve,300*(2**i)));
      }
    }
    result.saveFailed=true;
    console.error('Could not save a ranked Snake result');
  })().finally(()=>{
    delete result.saving;
    if(rooms.get(r.code)===r&&r.result===result)publish(r);
  });
}
function finishNoSpawn(r,p) {
  const lengths=r.players.map(q=>q.body.length||q.deathLength||0);
  finishByLength(r,lengths,'no-safe-respawn');
}
function findRespawnPair(r) {
  const first=candidates(r,r.players[0]), second=candidates(r,r.players[1]);
  if(!first.length||!second.length)return null;
  const firstStart=randomInt(first.length),secondStart=randomInt(second.length);
  for(let ai=0;ai<first.length;ai++)for(let bi=0;bi<second.length;bi++){
    const a=first[(firstStart+ai)%first.length],b=second[(secondStart+bi)%second.length];
    if(a.body.some(c=>b.body.some(d=>eq(c,d))))continue;
    const circlesOverlap=Math.abs(a.head.x-b.head.x)<=4&&Math.abs(a.head.y-b.head.y)<=4;
    if(circlesOverlap)continue;
    const [adx,ady]=dirs[a.dir],[bdx,bdy]=dirs[b.dir];
    const path=(p,dx,dy)=>p.body.concat([1,2,3].map(k=>({x:p.head.x+dx*k,y:p.head.y+dy*k})));
    const bp=path(b,bdx,bdy);
    if(path(a,adx,ady).some(c=>bp.some(d=>eq(c,d))))continue;
    return [a,b];
  }
  return null;
}
function reset(r) {
  r.portals=portalPair(r.rules);
  r.reconnect=null;
  r.round++;
  r.inputEpoch=0;
  r.matchId=randomUUID();
  r.step=0;
  r.begin=Date.now()+950;
  r.endsAt=r.rules.endCondition==='time'?r.begin+r.rules.timeLimitSeconds*1000:0;
  r.nextTick=r.begin+r.rules.speed;
  r.items=[]; r.nextItem=Date.now()+randomInt(r.rules.itemMin*1000,r.rules.itemMax*1000+1);
  const pair=r.players.length===2?spawnPair(r):null;
  r.players.forEach((p,i)=>{
    const x=Math.floor(r.rules.width/2),y=Math.floor(r.rules.height/2)-(r.rules.shape==='island'?4:0);
    p.body=pair?pair.bodies[i]:r.kind==='solo'?[0,1,2,3].map(offset=>({x:x-offset,y})):[];
    p.dir=pair?pair.directions[i]:'RIGHT'; p.turns=[]; p.score=0; p.applied=p.seq;
    p.grow=0; p.respawnsAt=0; p.spawnPreview=null; p.shield=false; p.deathLength=0;
    if(p.bot)p.brain=null;
  });
  r.food=null;r.food=food(r); r.status=r.players.length===2||r.kind==='solo'?'running':'waiting'; r.result=null;
  r.players.forEach(p=>p.ready=!!p.bot);
}
function remove(r) {
  rooms.delete(r.code);
  for(const p of r.players) {
    if(p.bot)continue;
    sessions.delete(p.token);
    p.stream?.end('data: '+JSON.stringify({type:'ended',message:'Комната закрыта'})+'\n\n');
  }
}
const heartbeatTimeout = 6000;
const liveHeartbeatTimeout = 2600;
const reconnectWindow = 15000;
const canReconnect = r => r.kind==='online'&&r.players.length===2&&r.players.every(p=>p.reconnects);
const usesResumeReady = r => canReconnect(r)&&r.players.every(p=>p.resumeReady);
const disconnected = (r, now) => r.players.map(p=>p.detached||p.streamClosed||now-p.seen>liveHeartbeatTimeout);

function beginReconnect(r,now,missing) {
  const manual=usesResumeReady(r);
  const window=manual?45000:reconnectWindow;
  r.reconnect={from:r.status,at:now,until:now+window,seconds:window/1000,manual};
  r.status='reconnecting';
  r.inputEpoch=(r.inputEpoch??0)+1;
  r.players.forEach((p,i)=>{
    p.turns=[];p.applied=p.seq;
    if(manual)p.ready=!missing[i];
  });
  publish(r);
}

function resumeRound(r, pausedAt, now) {
  const shift=now-Math.max(pausedAt,r.begin)+450;
  if(r.endsAt)r.endsAt+=shift;
  for(const p of r.players)if(p.respawnsAt)p.respawnsAt+=shift;
  for(const item of r.items)item.expires+=shift;
  for(const p of r.players)if(p.shield)p.shieldUntil+=shift;
  r.nextItem+=shift;r.status='running';r.begin=now+450;r.nextTick=r.begin+r.rules.speed;r.step=0;
}

function endDisconnectedRound(r, missing) {
  r.reconnect=null;
  const winner=missing[0]===missing[1]?null:missing[0]?1:0;
  if(winner===null){
    r.status='finished';
    r.result={reason:'disconnect',winner,lengths:r.players.map(p=>p.body.length)};
  }else finish(r,{reason:'disconnect',winner,lengths:r.players.map(p=>p.body.length)});
  publish(r);
}

function maintainRoom(r, now) {
  if(r.reconnect){
    const missing=disconnected(r,now);
    if(now>=r.reconnect.until){
      endDisconnectedRound(r,r.reconnect.manual?missing.map((value,i)=>value||!r.players[i].ready):missing);
    }else if(!missing.some(Boolean)&&(!r.reconnect.manual||r.players.every(p=>p.ready))){
      const {from,at}=r.reconnect;
      r.reconnect=null;
      if(from==='running') resumeRound(r,at,now);
      else r.status='paused';
      publish(r);
    }else{
      let changed=false;
      if(r.reconnect.manual)r.players.forEach((p,i)=>{
        if(missing[i]&&p.ready){p.ready=false;changed=true;}
      });
      const seconds=Math.ceil((r.reconnect.until-now)/1000);
      if(changed||seconds!==r.reconnect.seconds){r.reconnect.seconds=seconds;publish(r);}
    }
    return;
  }
  if(canReconnect(r)&&['running','paused'].includes(r.status)){
    const missing=disconnected(r,now);
    if(missing.some(Boolean)){
      beginReconnect(r,now,missing);
      return;
    }
  }
  if(!r.players.some(p=>!p.bot&&now-p.seen>heartbeatTimeout)){tick(r);return;}
  if(r.result?.reason==='disconnect'&&r.players.some(p=>now-p.seen<=heartbeatTimeout)){
    // Let the remaining player read the result, even if the other client never returns.
    return;
  }else remove(r);
}
const pointsPerCell = 10;
const goldenAppleCells = 3;

function keepsTail(r, player, next) {
  return !next || player.grow > 0 || (r.food && eq(next, r.food)) ||
    r.items.some(item => item.kind === 'apple' && eq(next, item.cell));
}

function collisions(r, next, entries=next) {
  const dead = next.map(cell => !!cell && !isOpen(r, cell));
  if (next[0] && next[1] && (eq(next[0], next[1]) ||
      (eq(next[0], r.players[1].body[0]) && eq(next[1], r.players[0].body[0])))) dead.fill(true);
  const bodies = r.players.map((player, index) =>
    keepsTail(r, player, next[index]) ? player.body : player.body.slice(0, -1));
  next.forEach((cell, index) => {
    if (cell && bodies.some(body => body.some(segment => eq(cell, segment)||eq(entries[index],segment)))) dead[index] = true;
  });
  return dead;
}

function tick(r) {
  if(r.status!=='running'||Date.now()<r.begin) return;
  const now=Date.now();
  if(r.endsAt&&now>=r.endsAt){
    finishByLength(r,r.players.map(p=>p.body.length),'time');
    publish(r);
    return;
  }
  if(now<(r.nextTick||r.begin))return;
  r.nextTick=now-r.nextTick>=r.rules.speed?now+r.rules.speed:r.nextTick+r.rules.speed;
  r.items=r.items.filter(i=>i.expires>now);
  for(const p of r.players) if(p.shield && p.shieldUntil<=now)p.shield=false;
  if((r.rules.bonuses||r.rules.traps) && now>=r.nextItem) {
    const cells=[];
    for(let y=0;y<r.rules.height;y++)for(let x=0;x<r.rules.width;x++){
      const c={x,y};if(isOpen(r,c)&&!occupied(r,c))cells.push(c);
    }
    if(cells.length){
      const heads=r.players.filter(p=>p.body.length).map(p=>p.body[0]);
      const near=r.rules.traps?cells.filter(c=>{
        const d=Math.min(...heads.map(h=>Math.abs(h.x-c.x)+Math.abs(h.y-c.y)));
        return d>=2 && d<=5;
      }):[];
      const kinds=r.rules.bonuses?['apple']:[];
      if(r.rules.bonuses && !r.players.some(p=>p.shield) && !r.items.some(i=>i.kind==='shield'))kinds.push('shield');
      if(near.length)kinds.push('bomb');
      if(kinds.length){
        const kind=kinds[randomInt(kinds.length)], pool=kind==='bomb'?near:cells;
        r.items.push({cell:pool[randomInt(pool.length)],kind,expires:now+6000});
      }
    }
    r.nextItem=now+randomInt(r.rules.itemMin*1000,r.rules.itemMax*1000+1);
  }
  const spawned=new Set();
  for(const p of r.players) if(p.respawnsAt && now>=p.respawnsAt) {
    if(!canUsePreview(r,p,p.spawnPreview)){
      p.spawnPreview=respawnSpot(r,p);
      if(!p.spawnPreview){finishNoSpawn(r,p);publish(r);return;}
      p.respawnsAt=now+1000;
      continue;
    }
    const candidate=p.spawnPreview;
    p.body=candidate.body;p.dir=candidate.dir;p.respawnsAt=0;p.spawnPreview=null;p.turns=[];p.applied=p.seq;
    if(p.bot)p.brain=null;
    spawned.add(p);
  }
  const bot=r.players.find(p=>p.bot);
  if(bot?.body.length&&!spawned.has(bot)){
    const direction=chooseBotDirection(r,bot,dirs,isOpen,spawned);
    if(direction!==bot.dir)bot.turns.push({direction,seq:++bot.seq});
  }
  r.step++;
  const entries=r.players.map(p=>{
    if(!p.body.length||spawned.has(p))return null;
    const turn=p.turns.shift();
    if(turn){p.dir=turn.direction;p.applied=turn.seq}
    const [x,y]=dirs[p.dir];
    return wrapCell(r.rules,{x:p.body[0].x+x,y:p.body[0].y+y});
  });
  const n=entries.map(cell=>cell&&portalExit(r.portals??[],cell));
  let dead=collisions(r,n,entries);
  // Spend a shield on any collision. Recheck both snakes after each deflection.
  for(const [i,p] of r.players.entries()){
    if(!p.shield||!dead[i])continue;
    p.shield=false;p.turns=[];p.applied=p.seq;
    const h=p.body[0], [dx,dy]=dirs[p.dir];
    let best=0, turn=null;
    for(const [dir,[x,y]] of Object.entries(dirs)){
      if(x*dx+y*dy!==0)continue;
      const entry=wrapCell(r.rules,{x:h.x+x,y:h.y+y}),next=portalExit(r.portals??[],entry);
      const trial=n.slice();trial[i]=next;
      const trialEntries=entries.slice();trialEntries[i]=entry;
      if(collisions(r,trial,trialEntries)[i])continue;
      let distance=1;
      for(let j=1;j<=3;j++){
        const c=wrapCell(r.rules,{x:next.x+j*x,y:next.y+j*y});
        if(!isOpen(r,c)||(j>1&&r.players.some(q=>q.body.some(b=>eq(b,c))))||
           (n[1-i]&&eq(n[1-i],c))||r.items.some(it=>it.kind==='bomb'&&eq(it.cell,c)))break;
        distance++;
      }
      if(distance>best){best=distance;turn={dir,next,entry};}
    }
    if(turn)p.dir=turn.dir;
    n[i]=turn?.next??null;
    entries[i]=turn?.entry??null;
    dead=collisions(r,n,entries);
  }
  const eat=n.map((c,i)=>!dead[i]&&c&&r.food&&eq(c,r.food));
  for(let i=0;i<2;i++) if(!dead[i]&&n[i]&&r.players[i].body.length) for(const item of r.items) if(eq(n[i],item.cell)) {
    if(item.kind==='apple') {
      r.players[i].grow+=goldenAppleCells;
      r.players[i].score+=goldenAppleCells*pointsPerCell;
    }
    if(item.kind==='shield'){r.players[i].shield=true;r.players[i].shieldUntil=now+12000;}
    if(item.kind==='bomb') {
      if(r.players[i].shield) r.players[i].shield=false;
      else r.players[i].body.splice(Math.max(2,r.players[i].body.length-3));
    }
    r.items=r.items.filter(q=>q!==item);
  }
  if(dead.some(Boolean)) {
    if(r.rules.mode!=='respawn') {finish(r,{reason:'collision',winner:r.kind==='solo'||dead.every(Boolean)?null:dead[0]?1:0,lengths:r.players.map(p=>p.body.length)});publish(r);return}
    const before=r.players.map(p=>p.body.length);
    for(let i=0;i<2;i++)if(dead[i]){r.players[i].grow=0;r.players[i].shield=false;r.players[i].deathLength=before[i];r.players[i].body=[];r.players[i].turns=[];r.players[i].applied=r.players[i].seq;r.players[i].respawnsAt=now+r.rules.respawnSeconds*1000;}
  }
  r.players.forEach((p,i)=>{
    if(!p.body.length||!n[i])return;
    p.body.unshift(n[i]);
    if(eat[i]) p.score+=pointsPerCell;
    else if(p.grow>0)p.grow--;else p.body.pop();
  });
  if(eat.some(Boolean)) {r.food=food(r);if(!r.food) {if(r.items.length){r.food=r.items.pop().cell}else if(r.kind==='solo')finish(r,{reason:'board-full',winner:0,lengths:[r.players[0].body.length]});else finishByLength(r,r.players.map(p=>p.body.length||p.deathLength),'board-full')}}
  if(r.status==='running'&&r.rules.endCondition==='score'){
    const reached=r.players.findIndex(p=>p.score>=r.rules.targetScore);
    if(reached>=0)finish(r,{reason:'score',winner:reached,lengths:r.players.map(p=>p.body.length)});
  }
  if(r.status==='running'&&dead.some(Boolean)){
    if(dead.every(Boolean)){
      const pair=findRespawnPair(r);
      if(pair)r.players.forEach((p,i)=>{p.spawnPreview=pair[i];});
    }else{
      const player=r.players[dead.findIndex(Boolean)];
      player.spawnPreview=respawnSpot(r,player);
    }
  }
  publish(r);
}
function snapshot(r,p) {
  const snapshotNow=r.reconnect?(r.reconnect.from==='paused'?r.pausedAt:r.reconnect.at):
    r.status==='paused'?(r.pausedAt||Date.now()):Date.now();
  const modern=r.kind==='solo'||(r.players.length===2&&r.players.every(q=>q.v4));
  return {type:'state',code:r.code,you:r.players.indexOf(p),status:r.status,food:r.food,
    protocol:modern?(usesResumeReady(r)?6:r.players.every(q=>q.reconnects||q.bot)?5:4):3,
    features:{respawn:modern,items:modern,settings:true},rules:r.rules,items:modern?r.items:[],result:r.result,
    stream:true,rev:r.rev,round:r.round,canPause:(r.players.length===2||r.kind==='solo')&&r.players.every(q=>q.pause),
    kind:r.kind,opponent:r.kind==='bot'?'bot':undefined,botDifficulty:r.botDifficulty,ranked:r.ranked||undefined,autoSolo:r.autoSolo||undefined,
    searching:r.quick&&r.status==='waiting'||undefined,reconnectSeconds:r.reconnect?.seconds,
    confirmResume:r.reconnect?.manual||undefined,sequence:p.seq,
    remainingMs:r.endsAt?(['waiting','ready'].includes(r.status)?r.rules.timeLimitSeconds*1000:
      Math.max(0,r.endsAt-Math.max(snapshotNow,r.begin))):undefined,
    step:r.step,applied:p.applied,inputEpoch:r.inputEpoch??0,hold:Math.max(0,r.begin-Date.now()),
    ready:r.players.map(q=>!!q.ready),players:r.players.map(q=>({body:q.body,score:q.score,skin:q.skin||'emerald',direction:q.dir,
      respawnMs:Math.max(0,(q.respawnsAt||0)-snapshotNow),respawnBody:r.result?[]:q.spawnPreview?.body||[],
      shield:!!q.shield,shieldMs:q.shield?Math.max(0,q.shieldUntil-snapshotNow):0,deathLength:q.deathLength||0,
      growth:r.autoSolo?q.grow:undefined}))};
}
function pushState(r,p) {
  if(!p.stream || p.stream.destroyed || p.stream.writableNeedDrain) return;
  p.stream.write('data: '+JSON.stringify(snapshot(r,p))+'\n\n');
}
function publish(r) {
  r.rev++;
  for(const p of r.players) pushState(r,p);
}
function subscribe({r,p},res) {
  const now=Date.now();
  if(r.reconnect&&now>=r.reconnect.until)maintainRoom(r,now);
  if(p.detached) return res.writeHead(409).end();
  p.seen=now;
  p.streamClosed=false;
  p.stream?.end();
  p.stream=res;
  res.socket.setNoDelay(true);
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8',
    'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});
  res.on('close',()=>{
    if(p.stream!==res)return;
    p.stream=null;
    p.streamClosed=true;
  });
  res.on('drain',()=>{if(p.stream===res) pushState(r,p)});
  pushState(r,p);
}
function action(m,account=null,searchMatch=false) {
  if(m.type==='findMatch'){
    if(!(m.protocol>=5))return {type:'error',message:'Обнови игру, чтобы найти соперника'};
    const now=Date.now();
    const candidates=[...rooms.values()].filter(r=>r.quick&&r.status==='waiting'&&
      r.players.length===1&&!r.players[0].streamClosed&&now-r.players[0].seen<=heartbeatTimeout);
    const room=candidates.find(r=>!account||account.id!==r.players[0].account?.id);
    if(room)return action({...m,type:'join',code:room.code},account,true);
    if(account&&candidates.some(r=>r.players[0].account?.id===account.id))
      return {type:'error',message:'С этого аккаунта уже идёт поиск соперника'};
    return action({type:'create',protocol:m.protocol,skin:m.skin,pause:true},account,true);
  }
  if(m.type==='list'){
    const now=Date.now();
    return {type:'lobbies',lobbies:[...rooms.values()].filter(r=>
      r.public&&r.status==='waiting'&&r.players.length===1&&now-r.players[0].seen<=6000
    ).slice(0,30).map(r=>({code:r.code,mode:r.rules.mode,width:r.rules.width,height:r.rules.height,ranked:r.ranked}))};
  }
  if(['create','join','createBot','createSolo'].includes(m.type)) {
    let r;
    if(m.type!=='join') {
      if(rooms.size>=200) return {type:'error',message:'Сервер занят'};
      const kind=m.type==='createBot'?'bot':m.type==='createSolo'?'solo':'online';
      const ranked=kind==='solo'||m.ranked===true;
      const autoSolo=kind==='solo'&&m.autoSolo===true;
      if(ranked&&!account)return {type:'error',message:'Для рейтинга войди в аккаунт'};
      if((ranked||kind==='bot')&&!(m.protocol>=4))return {type:'error',message:'Обнови игру для этого режима'};
      let code; do {code=String(randomInt(100000,1000000))} while(rooms.has(code));
      const rules=normalizeRules(searchMatch?quickRules:ranked&&!autoSolo?{}:m.rules);
      if(rules.shape==='wrap'&&!(m.protocol>=7))return {type:'error',message:'Для сквозных стен обнови игру'};
      if(rules.shape==='portals'&&!(m.protocol>=5))
        return {type:'error',message:'Для арены с порталами обнови игру'};
      if(autoSolo){
        rules.mode='classic';
        rules.endCondition='space';
        if(![80,100,140].includes(rules.speed))rules.speed=100;
        const range=[[10,15],[15,25],[20,30]].find(([min,max])=>min===rules.itemMin&&max===rules.itemMax);
        [rules.itemMin,rules.itemMax]=range??[15,25];
      }
      r={code,kind,ranked,autoSolo,quick:searchMatch,public:kind==='online'&&m.public===true,
        players:[],rev:0,round:0,rules,items:[],v4:m.protocol>=4};
      if(kind==='bot')r.botDifficulty=normalizeBotDifficulty(ranked?null:m.botDifficulty);
      rooms.set(code,r);
    } else {
      r=rooms.get(String(m.code));
      if(!r||r.kind!=='online'||r.status!=='waiting'||r.players.length!==1||Date.now()-r.players[0].seen>6000)
        return {type:'error',message:'Комната не найдена или занята'};
      if(account&&r.players[0].account?.id===account.id)
        return {type:'error',message:'Нельзя играть против своего аккаунта'};
      if(r.ranked&&(!account||!(m.protocol>=4)))
        return {type:'error',message:'Для рейтингового матча нужны два разных аккаунта и обновлённая игра'};
      if(r.quick&&!searchMatch)return {type:'error',message:'Эта комната доступна через поиск соперника'};
      if(r.rules.shape==='wrap'&&!(m.protocol>=7))return {type:'error',message:'Для сквозных стен обнови игру'};
      if(r.rules.shape==='portals'&&!(m.protocol>=5))
        return {type:'error',message:'Для арены с порталами обнови игру'};
    }
    const skins=['emerald','ocean','sunset','violet'];
    const p={token:randomUUID(),seen:Date.now(),pause:m.pause===true,seq:0,skin:skins.includes(m.skin)?m.skin:'emerald'};
    p.v4=m.protocol>=4;
    p.reconnects=m.protocol>=5;
    p.resumeReady=m.protocol>=6;
    p.wraps=m.protocol>=7;
    if(account)p.account=account;
    r.players.push(p);sessions.set(p.token,{r,p});
    if(r.kind==='online'&&r.players.length===2)r.ranked=r.players.every(q=>q.v4&&q.account);
    if(r.kind==='bot')r.players.push({bot:true,v4:true,pause:true,seq:0,skin:p.skin==='ocean'?'violet':'ocean'});
    reset(r);
    if(r.players.length===2 && r.players.every(q=>q.v4))r.status='ready';
    else if(r.players.length===2){r.rules=normalizeRules({});reset(r);r.status='running';}
    publish(r);
  return {...snapshot(r,p),token:p.token};
  }
  const session=sessions.get(m.token);
  if(!session) return {type:'ended',message:'Комната закрыта'};
  const {r,p}=session;
  const now=Date.now();
  if(r.reconnect&&now>=r.reconnect.until)maintainRoom(r,now);
  if(m.type==='checkReturn'||m.type==='rejoin'){
    const canReturn=r.reconnect?.manual&&p.ready===false;
    if(!canReturn)return {type:'ended',message:'Матч уже завершён'};
    if(m.type==='checkReturn')return {type:'returnAvailable',code:r.code,seconds:r.reconnect.seconds};
    p.detached=false;
    p.seen=now;
    p.streamClosed=false;
    return {...snapshot(r,p),token:p.token};
  }
  if(m.type==='detach'&&usesResumeReady(r)&&['running','paused','reconnecting'].includes(r.status)){
    p.detached=true;
    const stream=p.stream;
    p.stream=null;
    stream?.end();
    if(!r.reconnect)beginReconnect(r,now,disconnected(r,now));
    else {p.ready=false;publish(r);}
    return {type:'detached'};
  }
  if(m.type==='leave'&&(r.reconnect?.manual||(usesResumeReady(r)&&['running','paused'].includes(r.status)))){
    endDisconnectedRound(r,r.players.map(q=>q===p));
    return {type:'ended'};
  }
  if(p.detached)return {type:'ended',message:'Вернись в матч, чтобы продолжить'};
  p.seen=now;
  p.streamClosed=false;
  // An ordinary solo run only counts if the client is still exchanging messages after it ends.
  if(r.autoSolo && r.status==='finished')saveRankedResult(r);
  if(m.type==='leave') {remove(r);return {type:'ended'}}
  if(m.type==='configure' && !r.quick && !r.ranked && r.players[0]===p && r.players.length===1 && r.status==='waiting') {
    const rules=normalizeRules(m.rules);
    if(rules.shape==='wrap'&&!p.wraps)return {type:'error',message:'Для сквозных стен обнови игру'};
    if(rules.shape==='portals'&&!p.reconnects)return {type:'error',message:'Для арены с порталами обнови игру'};
    r.rules=rules;reset(r);publish(r);return snapshot(r,p);
  }
  if(m.type==='ready' && r.players.length===2 && r.status==='ready' && p.v4) {
    p.ready=true;
    if(r.players.every(q=>q.ready)){r.status='running';r.begin=Date.now()+950;r.nextTick=r.begin+r.rules.speed;
      if(r.endsAt)r.endsAt=r.begin+r.rules.timeLimitSeconds*1000;
      r.nextItem=r.begin+randomInt(r.rules.itemMin*1000,r.rules.itemMax*1000+1);}
    publish(r);return snapshot(r,p);
  }
  if(m.type==='ping') return {type:'pong'};
  if(m.round!=null && m.round!==r.round) return snapshot(r,p);
  if(r.inputEpoch&&m.type!=='poll'&&m.inputEpoch!==r.inputEpoch)return snapshot(r,p);
  if(m.type==='turn' && p.body.length && r.status==='running' && Object.hasOwn(dirs,m.direction)) {
    // Include a preceding unacknowledged turn when two commands cross in flight.
    const inputs=[m.prior,m];
    for(const input of inputs){
      if(!input || !Object.hasOwn(dirs,input.direction)) continue;
      if(input!==m && !(Number.isSafeInteger(input.seq)&&input.seq===m.seq-1)) continue;
      if(Number.isSafeInteger(input.seq)){
        if(input.seq<=p.seq)continue;
        p.seq=input.seq;
      }
      const [x,y]=dirs[input.direction],[a,b]=dirs[p.turns.at(-1)?.direction??p.dir];
      if(p.turns.length<2 && x*a+y*b===0) p.turns.push({direction:input.direction,seq:p.seq});
    }
    return snapshot(r,p);
  }
  if(Number.isSafeInteger(m.seq)) {
    if(m.seq<=p.seq) return snapshot(r,p);
    p.seq=m.seq;
  }
  if(m.type==='resumeReady'&&r.reconnect?.manual){
    p.ready=true;
    publish(r);
    maintainRoom(r,now);
    return snapshot(r,p);
  }
  if(m.type==='endWait'&&r.reconnect){
    const missing=disconnected(r,Date.now());
    if(r.reconnect.manual)missing[1-r.players.indexOf(p)]||=!r.players[1-r.players.indexOf(p)].ready;
    if(missing[1-r.players.indexOf(p)])endDisconnectedRound(r,missing);
    return snapshot(r,p);
  }
  if(m.type==='restart' && r.status==='finished' && r.result?.reason!=='disconnect') {reset(r);publish(r)}
  if(m.type==='pause' && r.status==='running' && r.players.every(q=>q.pause)) {
    r.status='paused';
    r.pausedAt=Date.now();
    for(const q of r.players) {q.turns=[];q.applied=q.seq;}
    publish(r);
  }
  if(m.type==='resume' && r.status==='paused') {
    resumeRound(r,r.pausedAt||now,now);
    publish(r);
  }
  return snapshot(r,p);
}
setInterval(()=>{
  const now=Date.now();
  for(const r of rooms.values()) maintainRoom(r,now);
},20);
const server=http.createServer((req,res)=>{
  const reply=(obj,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(obj))};
  if(req.method==='GET' && req.url==='/') return reply({game:'Snake',status:'online',release:'1.7.2',revision:process.env.RENDER_GIT_COMMIT,protocol:6,lobbies:true,bot:true,portals:true,quickMatch:true,reconnect:true,invites:true,accounts:!!ladder,region:process.env.RENDER_REGION});
  const invite=req.method==='GET'&&/^\/invite\/([0-9]{6})$/.exec(req.url);
  if(invite){
    const code=invite[1];
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    return res.end(`<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Приглашение в Змейку</title>
<style>body{background:#121c2c;color:#eef4ff;font:18px system-ui;margin:0;padding:24px}
main{max-width:440px;margin:12vh auto;padding:24px;border:1px solid #405672;border-radius:20px;background:#1a293f}
a{display:block;color:#9be8bd;margin:20px 0}a:first-of-type{background:#7de5a8;color:#11271e;padding:12px;border-radius:10px;text-align:center;font-weight:700}</style>
<main><h1>Змейка: Дуэль</h1><p>Код лобби <strong>${code}</strong></p>
<a href="snakeduel://join/${code}">Открыть в игре</a>
<a href="https://privetlak.itch.io/snake-duel#download">Скачать игру для Windows или Android</a>
<p>После скачивания запусти игру. В меню «Играть по сети» можно войти по коду из этой ссылки.</p></main></html>`);
  }
  if(req.method!=='POST' || req.url!=='/game') return reply({type:'error',message:'Not found'},404);
  let body='';req.setEncoding('utf8');
  req.on('data',d=>{body+=d;if(body.length>2048) req.destroy()});
  req.on('end',async()=>{
    try {
      const m=JSON.parse(body);
      if(m.type==='refreshAccount'){
        const account=await ladder?.lookupAccount(m.accountToken);
        if(!account)return reply({type:'error',message:'Сессия истекла. Войди снова.'});
        return reply({type:'accountRefreshed',account});
      }
      if(m.type==='submitLocalSolo'){
        const account=await ladder?.lookupAccount(m.accountToken);
        if(!account)return reply({type:'error',message:'Войди в аккаунт, чтобы сохранять очки'});
        const {roundId,score}=m;
        if(typeof roundId!=='string'||!/^[a-f0-9]{32}$/.test(roundId)||
           !Number.isSafeInteger(score)||score<0||score>2147483640||score%10!==0)
          return reply({type:'error',message:'Некорректный результат партии'});
        await ladder.record({id:'local:'+account.id+':'+roundId,mode:'solo',accountIds:[account.id],score});
        const standing=await ladder.getSoloStanding(account.id);
        return reply({type:'soloSaved',...standing});
      }
      if(['register','login','logout','leaderboard'].includes(m.type)){
        if(!ladder)return reply({type:'error',message:'Аккаунты и рейтинги пока недоступны'});
        if(m.type==='leaderboard') return reply({type:'leaderboard',mode:m.mode,rows:await ladder.list(m.mode)});
        if(m.type==='logout'){await ladder.logout(m.accountToken);return reply({type:'logout'});}
        if(!allowAuth(req,m.username))return reply({type:'error',message:'Слишком много попыток. Попробуй через минуту'});
        const {account,token}=await ladder[m.type](m.username,m.password);
        return reply({type:'account',account,accountToken:token});
      }
      if(m.type==='stream' && sessions.has(m.token)) return subscribe(sessions.get(m.token),res);
      const entering=['create','join','createBot','createSolo','findMatch'].includes(m.type);
      const account=entering&&m.accountToken?await ladder?.lookupAccount(m.accountToken):null;
      if(entering&&m.accountToken&&!account)return reply({type:'error',message:'Сессия истекла. Войди снова.'});
      reply(action(m,account));
    } catch(error) {
      if(error instanceof LadderError)return reply({type:'error',message:error.message});
      reply({type:'error',message:'Ошибка запроса'},400);
    }
  });
});
setInterval(()=>{
  for(const {p} of sessions.values()) {
    if(p.stream && !p.stream.destroyed && !p.stream.writableNeedDrain) p.stream.write(': ping\n\n');
  }
},750);
function listen(){
  server.listen(Number(process.env.PORT||10000),'0.0.0.0',()=>console.log('Snake server ready on '+server.address().port));
}
if(ladder)ladder.ready.then(listen,()=>{
  console.error('Snake account storage did not initialize. Check the database endpoint and credentials.');
  process.exit(1);
});
else listen();
