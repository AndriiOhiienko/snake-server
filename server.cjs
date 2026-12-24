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
  const directions=Object.keys(dirs), sides=[[-1,0],[1,0],[0,-1],[0,1]];
  const opposite={UP:'DOWN',DOWN:'UP',LEFT:'RIGHT',RIGHT:'LEFT'};
  for(let attempt=0;attempt<20000;attempt++) {
    const dirName=directions[randomInt(directions.length)],[dx,dy]=dirs[dirName];
    const side=sides[randomInt(sides.length)];
    if(dx*side[0]+dy*side[1]!==0) continue;
    const head={x:randomInt(W),y:randomInt(H)};
    const body=[head,
      {x:head.x-dx,y:head.y-dy},
      {x:head.x-dx-side[0],y:head.y-dy-side[1]},
      {x:head.x-dx-2*side[0],y:head.y-dy-2*side[1]}];
    if(!body.every(c=>c.x>=0&&c.y>=0&&c.x<W&&c.y<H)) continue;
    // Both players get at least three clear cells before a wall.
    if(head.x+dx*3<0||head.x+dx*3>=W||head.y+dy*3<0||head.y+dy*3>=H) continue;
    const mirror=c=>({x:W-1-c.x,y:H-1-c.y});
    const other=body.map(mirror);
    if(!body.every(a=>other.every(b=>Math.abs(a.x-b.x)+Math.abs(a.y-b.y)>=4))) continue;
    return {bodies:[body,other],directions:[dirName,opposite[dirName]]};
  }
  throw new Error('Не удалось подобрать безопасную стартовую позицию');
}
function reset(r) {
  const pair=r.players.length===2?spawnPair():null;
  r.players.forEach((p,i)=>{
    p.body=pair?pair.bodies[i]:[];
    p.dir=p.next=pair?pair.directions[i]:'RIGHT'; p.queued=false; p.score=0;
  });
  r.food=food(r); r.status=r.players.length===2?'running':'waiting';
}
function remove(r) {
  rooms.delete(r.code);
  for(const p of r.players) sessions.delete(p.token);
}
function tick(r) {
  if(r.status!=='running') return;
  const n=r.players.map(p=>{const [x,y]=dirs[p.next];return {x:p.body[0].x+x,y:p.body[0].y+y}});
  const eat=n.map(c=>r.food&&eq(c,r.food));
  const dead=n.map(c=>c.x<0||c.y<0||c.x>=W||c.y>=H);
  if(eq(n[0],n[1]) || (eq(n[0],r.players[1].body[0])&&eq(n[1],r.players[0].body[0]))) dead.fill(true);
  n.forEach((c,i)=>r.players.forEach((p,j)=>{
    if(p.body.slice(0,p.body.length-(eat[j]?0:1)).some(b=>eq(b,c))) dead[i]=true;
  }));
  if(dead.some(Boolean)) {r.status='finished';return}
  r.players.forEach((p,i)=>{
    p.dir=p.next;p.queued=false;p.body.unshift(n[i]);
    if(eat[i]) p.score+=10; else p.body.pop();
  });
  if(eat.some(Boolean)) {r.food=food(r);if(!r.food) r.status='finished'}
}
function snapshot(r,p) {
  return {type:'state',code:r.code,you:r.players.indexOf(p),status:r.status,food:r.food,
    players:r.players.map(q=>({body:q.body,score:q.score}))};
}
function action(m) {
  if(m.type==='create' || m.type==='join') {
    let r;
    if(m.type==='create') {
      if(rooms.size>=200) return {type:'error',message:'Сервер занят'};
      let code; do {code=String(randomInt(100000,1000000))} while(rooms.has(code));
      r={code,players:[]};rooms.set(code,r);
    } else {
      r=rooms.get(String(m.code));
      if(!r||r.players.length!==1) return {type:'error',message:'Комната не найдена или занята'};
    }
    const p={token:randomUUID(),seen:Date.now()};
    r.players.push(p);sessions.set(p.token,{r,p});reset(r);
    return {...snapshot(r,p),token:p.token};
  }
  const session=sessions.get(m.token);
  if(!session) return {type:'ended',message:'Комната закрыта'};
  const {r,p}=session;p.seen=Date.now();
  if(m.type==='leave') {remove(r);return {type:'ended'}}
  if(m.type==='turn' && r.status==='running' && Object.hasOwn(dirs,m.direction)) {
    const [x,y]=dirs[m.direction],[a,b]=dirs[p.dir];
    if(!p.queued && !(x===-a&&y===-b) && m.direction!==p.dir) {p.next=m.direction;p.queued=true}
  }
  if(m.type==='restart' && r.status==='finished') reset(r);
  return snapshot(r,p);
}
setInterval(()=>{
  const now=Date.now();
  for(const r of rooms.values()) {
    if(r.players.some(p=>now-p.seen>30000)) remove(r); else tick(r);
  }
},100);
const server=http.createServer((req,res)=>{
  const reply=(obj,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(obj))};
  if(req.method==='GET' && req.url==='/') return reply({game:'Snake',status:'online'});
  if(req.method!=='POST' || req.url!=='/game') return reply({type:'error',message:'Not found'},404);
  let body='';req.setEncoding('utf8');
  req.on('data',d=>{body+=d;if(body.length>2048) req.destroy()});
  req.on('end',()=>{try {reply(action(JSON.parse(body)))} catch {reply({type:'error',message:'Ошибка запроса'},400)}});
});
server.listen(Number(process.env.PORT||10000),'0.0.0.0',()=>console.log('Snake server ready on '+server.address().port));
