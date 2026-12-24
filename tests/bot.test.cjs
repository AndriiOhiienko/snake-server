const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chooseBotDirection } = require('../bot.cjs');

const dirs = { UP: [0,-1], DOWN: [0,1], LEFT: [-1,0], RIGHT: [1,0] };
const cell = (x, y) => ({ x, y });
const inBounds = ({rules}, {x, y}) => x >= 0 && y >= 0 && x < rules.width && y < rules.height;

function fixture(difficulty) {
  const bot = { body: [cell(4,4),cell(3,4),cell(2,4),cell(1,4)], dir: 'RIGHT', grow: 0, turns: [] };
  const rival = { body: [cell(5,5),cell(5,6),cell(5,7),cell(5,8)], dir: 'UP', grow: 0, turns: [] };
  const room = { rules: { width: 18, height: 22, speed: 100 }, players: [rival,bot],
    botDifficulty: difficulty, food: cell(10,4), items: [] };
  return { room, bot, rival };
}

for (const [level, chance] of Object.entries({ easy: .40, medium: .20, hard: .05 })) {
  test(`${level}: one roll at the specified threshold on a sudden cut-in`, () => {
    for (const [roll, crashes] of [[chance - .001, true], [chance, false]]) {
      const {room, bot, rival} = fixture(level);
      rival.body = [cell(5,5),cell(6,5),cell(7,5),cell(8,5)];
      rival.dir = 'LEFT';
      rival.turns = [{ direction: 'UP' }];
      room.items = [{ kind: 'bomb', cell: cell(4,3) }];
      let rolls = 0;
      const direction = chooseBotDirection(room,bot,dirs,inBounds,new Set(),() => {
        rolls++;
        return rolls === 1 ? roll : .9;
      });
      assert.equal(direction === 'RIGHT', crashes);
      assert.equal(rolls, 1);
    }
  });
}

test('a rival already heading to the collision is avoided without a surprise failure', () => {
  const {room, bot} = fixture('easy');
  assert.notEqual(chooseBotDirection(room,bot,dirs,inBounds,new Set(),() => 0), 'RIGHT');
});

test('a fresh trail crossing is a surprise only within one second', () => {
  for (const [speed, crashes] of [[100, true], [120, false]]) {
    const {room, bot, rival} = fixture('easy');
    room.rules.speed = speed;
    bot.body = [cell(4,4),cell(3,4),cell(2,4),cell(1,4)];
    rival.body = [cell(13,13),cell(14,13),cell(15,13),cell(16,13)];
    rival.dir = 'LEFT';
    rival.turns = [{ direction: 'UP' }];
    room.food = cell(16,4);
    // Both reach (13,4) on step 9 after the rival turns north.
    for (let i = 0; i < 8; i++) {
      assert.equal(chooseBotDirection(room,bot,dirs,inBounds,new Set(),() => .1), 'RIGHT');
      bot.body.unshift(cell(5+i,4)); bot.body.pop();
      rival.body.unshift(cell(13,12-i)); rival.body.pop();
      rival.dir = 'UP';
      rival.turns = [];
    }
    assert.equal(chooseBotDirection(room,bot,dirs,inBounds,new Set(),() => .1) === 'RIGHT', crashes);
  }
});

test('turning into the rival’s fresh trail two steps later can also fail', () => {
  const {room, bot, rival} = fixture('easy');
  rival.body = [cell(6,5),cell(7,5),cell(8,5),cell(9,5)];
  rival.dir = 'LEFT';
  rival.turns = [{ direction: 'UP' }];
  assert.equal(chooseBotDirection(room,bot,dirs,inBounds,new Set(),() => .1), 'RIGHT');
  bot.body.unshift(cell(5,4)); bot.body.pop();
  rival.body.unshift(cell(6,4)); rival.body.pop();
  rival.dir = 'UP';
  rival.turns = [];
  assert.equal(chooseBotDirection(room,bot,dirs,inBounds,new Set(),() => .1), 'RIGHT');
});

test('hard finds the shorter route around a wall', () => {
  const {room, bot, rival} = fixture('hard');
  bot.body = [cell(4,2),cell(3,2),cell(2,2),cell(1,2)];
  rival.body = [];
  room.food = cell(7,2);
  const wall = (room, c) => inBounds(room,c) && !(c.x === 5 && c.y <= 3);
  assert.equal(chooseBotDirection(room,bot,dirs,wall,new Set(),() => .5), 'DOWN');
});

test('easy uses a limited wider route, hard heads straight for the food', () => {
  for (const [level, expected] of [['hard','LEFT'],['easy','UP']]) {
    const {room, bot, rival} = fixture(level);
    bot.body = [cell(4,2),cell(4,3),cell(4,4),cell(4,5)];
    bot.dir = 'UP';
    rival.body = [];
    room.food = cell(2,2);
    assert.equal(chooseBotDirection(room,bot,dirs,inBounds,new Set(),() => .5), expected);
    bot.brain.detour = 0;
    assert.equal(chooseBotDirection(room,bot,dirs,inBounds,new Set(),() => .5), 'LEFT');
  }
});
