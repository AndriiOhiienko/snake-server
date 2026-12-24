const http = require('node:http');
const {randomUUID,randomInt} = require('node:crypto');
const rooms = new Map(), sessions = new Map();
const W=18,H=22, dirs={UP:[0,-1],DOWN:[0,1],LEFT:[-1,0],RIGHT:[1,0]};
const eq=(a,b)=>a.x===b.x && a.y===b.y;
function food(r) {
  const cells=[];
  for(let y=0;y<H;y++) for(let x=0;x<W;x++)
    if(!r.players.some(p=>p.body.some(c=>eq(c,{x,y})))) cells.push({x,y});
  return cells.length?cells[randomInt(cells.length)]:null;
}
function spawnPair() {
  const directions=Object.keys(dirs), margin=4;
  const opposite={UP:'DOWN',DOWN:'UP',LEFT:'RIGHT',RIGHT:'LEFT'};
  for(let attempt=0;attempt<20000;attempt++) {
    const dirName=directions[randomInt(directions.length)],[dx,dy]=dirs[dirName];
    const side=[[dx,dy],[-dy,dx],[dy,-dx]][randomInt(3)];
    const head={x:randomInt(margin,W-margin),y:randomInt(margin,H-margin)};
    const body=[head,
      {x:head.x-dx,y:head.y-dy},
      {x:head.x-dx-side[0],y:head.y-dy-side[1]},
      {x:head.x-dx-2*side[0],y:head.y-dy-2*side[1]}];
    if(!body.every(c=>c.x>=margin&&c.y>=margin&&c.x<W-margin&&c.y<H-margin)) continue;
    const mirror=c=>({x:W-1-c.x,y:H-1-c.y});
    const other=body.map(mirror);
    if(!body.every(a=>other.every(b=>Math.abs(a.x-b.x)+Math.abs(a.y-b.y)>=4))) continue;
    const path=Array.from({length:margin},(_,i)=>({x:head.x+(i+1)*dx,y:head.y+(i+1)*dy}));
    if(path.some(c=>other.some(b=>eq(c,b))||path.some(b=>eq(c,mirror(b))))) continue;
    return {bodies:[body,other],directions:[dirName,opposite[dirName]]};
  }
  throw new Error('Не удалось подобрать безопасную стартовую позицию');
}
function reset(r) {
  r.round++;
  r.step=0;
  r.begin=Date.now()+950;
  const pair=r.players.length===2?spawnPair():null;
  r.players.forEach((p,i)=>{
    p.body=pair?pair.bodies[i]:[];
    p.dir=pair?pair.directions[i]:'RIGHT'; p.turns=[]; p.score=0; p.applied=p.seq;
  });
  r.food=food(r); r.status=r.players.length===2?'running':'waiting';
}
function remove(r) {
  rooms.delete(r.code);
  for(const p of r.players) {
    sessions.delete(p.token);
    p.stream?.end('data: '+JSON.stringify({type:'ended',message:'Комната закрыта'})+'\n\n');
  }
}
function tick(r) {
  if(r.status!=='running'||Date.now()<r.begin) return;
  r.step++;
  const n=r.players.map(p=>{
    const turn=p.turns.shift();
    if(turn){p.dir=turn.direction;p.applied=turn.seq}
    const [x,y]=dirs[p.dir];
    return {x:p.body[0].x+x,y:p.body[0].y+y};
  });
  const eat=n.map(c=>r.food&&eq(c,r.food));
  const dead=n.map(c=>c.x<0||c.y<0||c.x>=W||c.y>=H);
  if(eq(n[0],n[1]) || (eq(n[0],r.players[1].body[0])&&eq(n[1],r.players[0].body[0]))) dead.fill(true);
  n.forEach((c,i)=>r.players.forEach((p,j)=>{
    if(p.body.slice(0,p.body.length-(eat[j]?0:1)).some(b=>eq(b,c))) dead[i]=true;
  }));
  if(dead.some(Boolean)) {r.status='finished';publish(r);return}
  r.players.forEach((p,i)=>{
    p.body.unshift(n[i]);
    if(eat[i]) p.score+=10; else p.body.pop();
  });
  if(eat.some(Boolean)) {r.food=food(r);if(!r.food) r.status='finished'}
  publish(r);
}
function snapshot(r,p) {
  return {type:'state',code:r.code,you:r.players.indexOf(p),status:r.status,food:r.food,
    stream:true,rev:r.rev,round:r.round,canPause:r.players.length===2&&r.players.every(q=>q.pause),
    step:r.step,applied:p.applied,hold:Math.max(0,r.begin-Date.now()),
    players:r.players.map(q=>({body:q.body,score:q.score}))};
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
  p.seen=Date.now();
  p.stream?.end();
  p.stream=res;
  res.socket.setNoDelay(true);
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8',
    'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});
  res.on('close',()=>{if(p.stream===res) p.stream=null});
  res.on('drain',()=>{if(p.stream===res) pushState(r,p)});
  pushState(r,p);
}
function action(m) {
  if(m.type==='create' || m.type==='join') {
    let r;
    if(m.type==='create') {
      if(rooms.size>=200) return {type:'error',message:'Сервер занят'};
      let code; do {code=String(randomInt(100000,1000000))} while(rooms.has(code));
      r={code,players:[],rev:0,round:0};rooms.set(code,r);
    } else {
      r=rooms.get(String(m.code));
      if(!r||r.players.length!==1) return {type:'error',message:'Комната не найдена или занята'};
    }
    const p={token:randomUUID(),seen:Date.now(),pause:m.pause===true,seq:0};
    r.players.push(p);sessions.set(p.token,{r,p});reset(r);
    publish(r);
    return {...snapshot(r,p),token:p.token};
  }
  const session=sessions.get(m.token);
  if(!session) return {type:'ended',message:'Комната закрыта'};
  const {r,p}=session;p.seen=Date.now();
  if(m.type==='leave') {remove(r);return {type:'ended'}}
  if(m.type==='ping') return {type:'pong'};
  if(m.round!=null && m.round!==r.round) return snapshot(r,p);
  if(m.type==='turn' && r.status==='running' && Object.hasOwn(dirs,m.direction)) {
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
  if(m.type==='restart' && r.status==='finished') {reset(r);publish(r)}
  if(m.type==='pause' && r.status==='running' && r.players.every(q=>q.pause)) {
    r.status='paused';
    for(const q of r.players) {q.turns=[];q.applied=q.seq;}
    publish(r);
  }
  if(m.type==='resume' && r.status==='paused') {
    r.status='running';r.begin=Date.now()+450;r.step=0;publish(r);
  }
  return snapshot(r,p);
}
setInterval(()=>{
  const now=Date.now();
  for(const r of rooms.values()) {
    if(r.players.some(p=>now-p.seen>6000)) remove(r); else tick(r);
  }
},100);
const server=http.createServer((req,res)=>{
  const reply=(obj,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(obj))};
  if(req.method==='GET' && req.url==='/') return reply({game:'Snake',status:'online',protocol:3,region:process.env.RENDER_REGION});
  if(req.method!=='POST' || req.url!=='/game') return reply({type:'error',message:'Not found'},404);
  let body='';req.setEncoding('utf8');
  req.on('data',d=>{body+=d;if(body.length>2048) req.destroy()});
  req.on('end',()=>{
    try {
      const m=JSON.parse(body);
      if(m.type==='stream' && sessions.has(m.token)) return subscribe(sessions.get(m.token),res);
      reply(action(m));
    } catch {reply({type:'error',message:'Ошибка запроса'},400)}
  });
});
setInterval(()=>{
  for(const {p} of sessions.values()) {
    if(p.stream && !p.stream.destroyed && !p.stream.writableNeedDrain) p.stream.write(': ping\n\n');
  }
},1500);
server.listen(Number(process.env.PORT||10000),'0.0.0.0',()=>console.log('Snake server ready on '+server.address().port));
