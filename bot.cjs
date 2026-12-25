const { portalExit, wrapCell } = require('./portals.cjs');

const difficulties = {
  easy: { detour: 8, turnDelay: 0.25, surpriseMiss: 0.40 },
  medium: { detour: 4, turnDelay: 0.10, surpriseMiss: 0.20 },
  hard: { detour: 0, turnDelay: 0, surpriseMiss: 0.05 }
};

function normalizeBotDifficulty(value) {
  return typeof value === 'string' && Object.hasOwn(difficulties, value) ? value : 'medium';
}

const sameCell = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y;
const advance = (head, [dx, dy], steps = 1) => ({ x: head.x + dx * steps, y: head.y + dy * steps });

function chooseBotDirection(room, bot, dirs, isOpen, spawned, random = Math.random) {
  const { width, height, speed } = room.rules;
  const settings = difficulties[normalizeBotDifficulty(room.botDifficulty)];
  const brain = bot.brain ??= { tick: 0, lastTurn: -Infinity };
  brain.tick++;
  if (brain.food !== room.food) {
    brain.food = room.food;
    brain.detour = settings.detour;
  }

  const rival = room.players.find(player => player !== bot);
  const rivalHead = rival?.body[0];
  const rivalMoves = rivalHead && !spawned.has(rival);
  const portals = room.portals ?? [];
  const entryFor = (cell, delta) => wrapCell(room.rules, advance(cell, delta));
  const move = (cell, delta) => portalExit(portals, entryFor(cell, delta));
  const visibleNext = rivalMoves ? move(rivalHead, dirs[rival.dir]) : null;
  const queuedDirection = rival?.turns[0]?.direction;
  const actualNext = rivalMoves ? move(rivalHead, dirs[queuedDirection ?? rival.dir]) : null;
  const head = bot.body[0];
  const key = cell => cell.y * width + cell.x;
  const isApple = cell => sameCell(cell, room.food) ||
    room.items.some(item => item.kind === 'apple' && sameCell(cell, item.cell));
  const hitsRival = (cell, next) => {
    if (!rivalHead) return false;
    if (sameCell(cell, next) || (sameCell(cell, rivalHead) && sameCell(next, head))) return true;
    const tailLeaves = next && !rival.grow && !isApple(next);
    const retained = rival.body.length - (tailLeaves ? 1 : 0);
    for (let i = 0; i < retained; i++) if (sameCell(cell, rival.body[i])) return true;
    return false;
  };

  const terrain = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!isOpen(room, { x, y })) terrain[y * width + x] = 1;
  }
  const ownBody = new Set(bot.body.slice(0, bot.grow ? undefined : -1).map(key));
  const ownTail = bot.body.at(-1);
  const walkable = terrain.slice();
  for (const cell of ownBody) walkable[cell] = 1;
  walkable[key(head)] = 1; // A route cannot backtrack through the head after its first move.
  for (const cell of rival?.body ?? []) walkable[key(cell)] = 1;
  for (const item of room.items) if (item.kind === 'bomb') walkable[key(item.cell)] = 1;

  const queue = new Int16Array(walkable.length);
  const moves = Object.values(dirs);
  const outgoing = (portals.length || room.rules.shape==='wrap') ? Array.from(walkable,()=>[]) : null;
  const incoming = (portals.length || room.rules.shape==='wrap') ? Array.from(walkable,()=>[]) : null;
  if(outgoing && incoming) for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const from={x,y}, index=key(from);
    if(walkable[index])continue;
    for(const delta of moves){
      const entry=entryFor(from,delta);
      if(!isOpen(room,entry)||walkable[key(entry)])continue;
      const to=key(portalExit(portals,entry));
      if(walkable[to])continue;
      outgoing[index].push(to);incoming[to].push(index);
    }
  }
  const offsets = [-1, 1, -width, width];
  function flood(start, distances, edges) {
    if (walkable[start]) return 0;
    distances.fill(-1);
    queue[0] = start;
    distances[start] = 0;
    let tail = 1;
    for (let front = 0; front < tail; front++) {
      const current = queue[front];
      if(edges){
        for(const next of edges[current])if(distances[next]<0){
          distances[next]=distances[current]+1;
          queue[tail++]=next;
        }
        continue;
      }
      const x = current % width;
      for (const offset of offsets) {
        if ((offset === -1 && x === 0) || (offset === 1 && x === width - 1)) continue;
        const next = current + offset;
        if (next < 0 || next >= walkable.length || walkable[next] || distances[next] >= 0) continue;
        distances[next] = distances[current] + 1;
        queue[tail++] = next;
      }
    }
    return tail;
  }

  const distances = new Int16Array(walkable.length).fill(-1);
  if (room.food) flood(key(room.food), distances, incoming);
  const fallbackDistances = new Int16Array(walkable.length);
  const [dx, dy] = dirs[bot.dir];
  const candidates = [];
  for (const [direction, delta] of Object.entries(dirs)) {
    if (delta[0] * dx + delta[1] * dy < 0) continue;
    const entry = entryFor(head, delta);
    const cell = portalExit(portals,entry);
    const index = key(cell);
    if (!isOpen(room, entry) || ownBody.has(key(entry)) || ownBody.has(index) ||
        (sameCell(cell, ownTail) && isApple(cell))) continue;
    const distance = distances[index];
    candidates.push({ direction, delta, cell, entry, distance,
      visibleSafe: !hitsRival(cell, visibleNext)&&!hitsRival(entry, visibleNext),
      area: distance < 0 ? flood(index, fallbackDistances, outgoing) : 0 });
  }

  const observedSafe = candidates.filter(option => option.visibleSafe);
  const actualSafe = candidates.filter(option => !hitsRival(option.cell, actualNext)&&!hitsRival(option.entry, actualNext));
  const rivalDirection = queuedDirection ?? rival?.dir;
  const suddenTurn = rivalMoves && rivalDirection !== rival.dir;

  function timeToMeet(option, otherDirection) {
    let ours = head;
    let theirs = rivalHead;
    const trail = [];
    for (let step = 1; step * speed < 1000; step++) {
      const next = move(ours, option.delta);
      const otherNext = move(theirs, dirs[otherDirection]);
      if (!isOpen(room, next) || !isOpen(room, otherNext)) break;
      if (sameCell(next, otherNext) || (sameCell(next, theirs) && sameCell(otherNext, ours)) ||
          trail.some((cell, index) => step - index - 1 < rival.body.length && sameCell(next, cell))) return step;
      trail.push(otherNext);
      ours = next;
      theirs = otherNext;
    }
    return Infinity;
  }
  function pick(options, detour) {
    const reachable = options.filter(option => option.distance >= 0);
    if (!reachable.length) {
      return options.reduce((best, option) => !best || option.area > best.area ||
        (option.area === best.area && option.direction === bot.dir) ? option : best, null);
    }
    const shortest = Math.min(...reachable.map(option => option.distance));
    const direct = reachable.find(option => option.direction === bot.dir && option.distance === shortest);
    if (direct) return direct;
    const straight = reachable.find(option => option.direction === bot.dir && option.distance - shortest <= Math.min(detour, 2));
    if (straight && detour > 0) return straight;
    const tied = reachable.filter(option => option.distance === shortest);
    return tied.length === 1 ? tied[0] : tied[Math.floor(random() * tied.length)];
  }

  let choice = pick(observedSafe, brain.detour);
  const forward = observedSafe.find(option => option.direction === bot.dir);
  const justDelayed = brain.delayed;
  brain.delayed = false;
  if (choice && forward && choice !== forward && actualSafe.includes(forward) && !justDelayed && settings.turnDelay > 0 &&
      (brain.tick - brain.lastTurn) * speed < 1000) {
    const later = move(forward.cell, choice.delta);
    if (isOpen(room, later) && !walkable[key(later)] && random() < settings.turnDelay) {
      brain.delayed = true;
      choice = forward;
    }
  }

  const committed = brain.surprise;
  const collisionNow = choice && !actualSafe.includes(choice);
  const continuing = committed && rivalMoves && committed.rivalDirection === rivalDirection;
  const committedCollision = continuing && committed.tick === brain.tick
    ? candidates.find(option => option.direction === committed.direction && !actualSafe.includes(option))
    : null;
  const threatened = collisionNow ? choice : committedCollision;
  if (threatened) {
    const surprise = !!committedCollision || (collisionNow && suddenTurn && speed < 1000);
    // Sample once when the collision is due and an escape still exists.
    const misses = surprise && actualSafe.length > 0 && random() < settings.surpriseMiss;
    choice = misses ? threatened : pick(actualSafe, 0) ?? threatened;
    brain.surprise = null;
  } else if (!choice) {
    choice = pick(actualSafe, 0);
    brain.surprise = null;
  } else {
    if (!continuing || committed.tick <= brain.tick || committed.direction !== choice.direction) brain.surprise = null;
    if (suddenTurn && !brain.surprise) {
      const steps = timeToMeet(choice, rivalDirection);
      if (Number.isFinite(steps) && timeToMeet(choice, rival.dir) > steps) {
        brain.surprise = { tick: brain.tick + steps - 1, direction: choice.direction, rivalDirection };
      }
    }
  }
  if (!choice) return bot.dir;

  const shortest = Math.min(...observedSafe.filter(option => option.distance >= 0).map(option => option.distance));
  if (choice.distance >= 0 && Number.isFinite(shortest)) {
    brain.detour = Math.max(0, brain.detour - Math.max(0, choice.distance - shortest));
  }
  if (choice.direction !== bot.dir) brain.lastTurn = brain.tick;
  return choice.direction;
}

module.exports = { chooseBotDirection, normalizeBotDifficulty };
