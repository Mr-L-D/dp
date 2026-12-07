import assert from 'node:assert/strict';
import test from 'node:test';

import { mulberry32, parseCards, type Card, type Rng } from '../src/cards.ts';
import { CATEGORY, compareHands, evaluate } from '../src/evaluator.ts';
import {
  act,
  createHand,
  legalActions,
  potTotal,
  type Action,
  type HandState,
  type LegalActions,
} from '../src/hand.ts';
import { buildPots } from '../src/pot.ts';

function stacks(values: readonly number[]): { id: string; seat: number; stack: number }[] {
  return values.map((stack, seat) => ({ id: `p${seat}`, seat, stack }));
}

function deck(spec: string): Card[] {
  return parseCards(spec);
}

function errorCode(code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof Error);
    return (error as { code?: string }).code === code;
  };
}

test('单挑：按钮是小盲，翻牌前按钮先行动', () => {
  const hand = createHand({
    handId: 'hu',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: stacks([10000, 10000]),
    rng: mulberry32(1),
  });
  assert.equal(hand.smallBlindSeat, 0);
  assert.equal(hand.bigBlindSeat, 1);
  assert.equal(hand.players[0]!.stack, 9950);
  assert.equal(hand.players[1]!.stack, 9900);
  assert.equal(hand.actingSeat, 0);
  assert.equal(potTotal(hand), 150);
});

test('三人桌：盲注位置与枪口位正确', () => {
  const hand = createHand({
    handId: 'three',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: stacks([10000, 10000, 10000]),
    rng: mulberry32(2),
  });
  assert.equal(hand.smallBlindSeat, 1);
  assert.equal(hand.bigBlindSeat, 2);
  assert.equal(hand.actingSeat, 0);
});

test('大盲有选项，翻牌后从按钮左侧开始行动', () => {
  let hand = createHand({
    handId: 'option',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: stacks([10000, 10000, 10000]),
    rng: mulberry32(3),
  });
  hand = act(hand, 0, { type: 'call' });
  hand = act(hand, 1, { type: 'call' });
  assert.equal(hand.actingSeat, 2, '大盲还没行动，应保留选项');
  hand = act(hand, 2, { type: 'check' });
  assert.equal(hand.street, 'flop');
  assert.equal(hand.board.length, 3);
  assert.equal(hand.actingSeat, 1);
});

test('最小加注：加注到 150 不合法，200 合法', () => {
  let hand = createHand({
    handId: 'minraise',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: stacks([10000, 10000]),
    rng: mulberry32(4),
  });
  assert.throws(() => act(hand, 0, { type: 'raise', to: 150 }), errorCode('MIN_RAISE'));
  hand = act(hand, 0, { type: 'raise', to: 200 });
  assert.equal(hand.currentBet, 200);
  assert.equal(hand.minRaiseTo, 300);
  assert.equal(hand.players[0]!.stack, 9800);
});

test('不足最小加注的全下不重开行动权', () => {
  let hand = createHand({
    handId: 'short',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: [
      { id: 'a', seat: 0, stack: 10000 },
      { id: 'b', seat: 1, stack: 10000 },
      { id: 'c', seat: 2, stack: 150 },
    ],
    rng: mulberry32(5),
  });
  hand = act(hand, 0, { type: 'call' });
  hand = act(hand, 1, { type: 'call' });
  hand = act(hand, 2, { type: 'allin' });

  assert.equal(hand.currentBet, 150);
  assert.equal(hand.players[2]!.allIn, true);
  assert.equal(hand.actingSeat, 0);
  const legal = legalActions(hand, 0);
  assert.equal(legal.canRaise, false, '只能跟注或弃牌');
  assert.equal(legal.callAmount, 50);

  hand = act(hand, 0, { type: 'call' });
  hand = act(hand, 1, { type: 'call' });
  assert.equal(hand.street, 'flop');
  assert.equal(potTotal(hand), 450);
});

test('三人不同筹码全下：主池与边池按牌力分配', () => {
  // 逐张发牌，从小盲（座位 1）开始两轮；随后三条街各烧一张。
  // 底牌：b 拿 KK、c 拿 QQ、a 拿 AA；公共牌 2c 7d 9s Jd 3h。
  let hand = createHand({
    handId: 'sidepots',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: [
      { id: 'a', seat: 0, stack: 1000 },
      { id: 'b', seat: 1, stack: 2000 },
      { id: 'c', seat: 2, stack: 3000 },
    ],
    deck: deck('Ks Qs As Kh Qh Ah 5c 2c 7d 9s 5d Jd 5h 3h'),
  });
  hand = act(hand, 0, { type: 'allin' });
  hand = act(hand, 1, { type: 'allin' });
  hand = act(hand, 2, { type: 'call' });

  assert.equal(hand.street, 'complete');
  assert.equal(hand.result?.type, 'showdown');
  assert.equal(hand.board.length, 5);
  assert.equal(hand.players[0]!.stack, 3000, 'AA 赢主池 3000');
  assert.equal(hand.players[1]!.stack, 2000, 'KK 赢边池 2000');
  assert.equal(hand.players[2]!.stack, 1000, 'QQ 只拿回未被跟注的 1000');
});

test('平局分池：奇数筹码给按钮左侧第一位', () => {
  // 公共牌是皇家同花顺，a 和 c 平局；b 弃牌留下 1 个筹码。
  let hand = createHand({
    handId: 'oddchip',
    buttonSeat: 0,
    smallBlind: 1,
    bigBlind: 2,
    seats: stacks([10000, 10000, 10000]),
    deck: deck('2c 3d Kc Kd 4h 5h 6c As Ks Qs 6d Js 6h Ts'),
  });
  hand = act(hand, 0, { type: 'call' });
  hand = act(hand, 1, { type: 'fold' });
  hand = act(hand, 2, { type: 'raise', to: 6 });
  hand = act(hand, 0, { type: 'call' });

  // 翻牌后 c 是按钮左侧第一位，两条街都过牌到河牌。
  for (let street = 0; street < 3; street += 1) {
    assert.equal(hand.actingSeat, 2);
    hand = act(hand, 2, { type: 'check' });
    assert.equal(hand.actingSeat, 0);
    hand = act(hand, 0, { type: 'check' });
  }

  assert.equal(hand.result?.type, 'showdown');
  assert.equal(potTotal(hand), 13);
  assert.equal(hand.burned.length, 3, '翻牌/转牌/河牌前各烧一张');
  assert.equal(hand.result?.pots[0]?.amount, 13);
  assert.deepEqual(hand.result?.payouts, { p2: 7, p0: 6 });
  assert.equal(hand.players[0]!.stack, 10000);
  assert.equal(hand.players[1]!.stack, 9999);
  assert.equal(hand.players[2]!.stack, 10001);
});

test('弃牌后剩余玩家直接收池', () => {
  let hand = createHand({
    handId: 'foldwin',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: stacks([10000, 10000]),
    rng: mulberry32(6),
  });
  hand = act(hand, 0, { type: 'fold' });
  assert.equal(hand.street, 'complete');
  assert.equal(hand.result?.type, 'fold');
  assert.equal(hand.players[1]!.stack, 10050);
  assert.equal(hand.players[0]!.stack, 9950);
});

test('单挑翻牌后由大盲先行动', () => {
  let hand = createHand({
    handId: 'hu-postflop',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: stacks([10000, 10000]),
    rng: mulberry32(7),
  });
  hand = act(hand, 0, { type: 'call' });
  hand = act(hand, 1, { type: 'check' });
  assert.equal(hand.street, 'flop');
  assert.equal(hand.actingSeat, 1);
});

test('边池分层计算', () => {
  const pots = buildPots([
    { id: 'a', committed: 100, folded: false },
    { id: 'b', committed: 300, folded: true },
    { id: 'c', committed: 300, folded: false },
  ]);
  assert.deepEqual(pots, [
    { amount: 300, eligible: ['a', 'c'] },
    { amount: 400, eligible: ['c'] },
  ]);
});

test('随机对局：筹码守恒、无非法状态', () => {
  for (let index = 0; index < 200; index += 1) {
    const rng = mulberry32(1000 + index);
    const startStacks = [1000, 1000, 1000];
    const total = startStacks.reduce((sum, value) => sum + value, 0);
    let hand: HandState = createHand({
      handId: `fuzz-${index}`,
      buttonSeat: index % 3,
      smallBlind: 5,
      bigBlind: 10,
      seats: stacks(startStacks),
      rng,
    });

    let guard = 0;
    while (hand.street !== 'complete') {
      guard += 1;
      assert.ok(guard < 400, `第 ${index} 手牌没有在合理步数内结束`);
      const seat = hand.actingSeat;
      assert.ok(seat !== null, '牌局未结束却没有行动者');
      hand = act(hand, seat, chooseAction(rng, legalActions(hand, seat), hand));
      const chips = hand.players.reduce((sum, player) => sum + player.stack, 0);
      if (hand.street === 'complete') {
        // 摊牌/弃牌后底池已派发，筹码应当回到初始总额。
        assert.equal(chips, total, `第 ${index} 手牌结算后筹码不守恒`);
      } else {
        assert.equal(chips + potTotal(hand), total, `第 ${index} 手牌筹码不守恒`);
      }
    }

    const finalChips = hand.players.reduce((sum, player) => sum + player.stack, 0);
    assert.equal(finalChips, total);
    for (const player of hand.players) {
      assert.ok(player.stack >= 0);
    }
  }
});

function chooseAction(rng: Rng, legal: LegalActions, hand: HandState): Action {
  const actions: Action[] = [];
  if (legal.canCheck) actions.push({ type: 'check' });
  if (legal.canCall) actions.push({ type: 'call' });
  if (legal.canBet) {
    const low = Math.max(legal.minRaiseTo, 1);
    const high = legal.maxRaiseTo;
    if (high >= low) {
      actions.push({ type: 'bet', to: low });
      actions.push({ type: 'bet', to: high });
      if (high > low) actions.push({ type: 'bet', to: low + Math.floor(rng() * (high - low + 1)) });
    }
  }
  if (legal.canRaise) {
    const low = Math.max(legal.minRaiseTo, hand.currentBet + 1);
    const high = legal.maxRaiseTo;
    if (high >= low) {
      actions.push({ type: 'raise', to: low });
      actions.push({ type: 'raise', to: high });
      if (high > low) actions.push({ type: 'raise', to: low + Math.floor(rng() * (high - low + 1)) });
    }
  }
  actions.push({ type: 'allin' });
  actions.push({ type: 'fold' });
  return actions[Math.floor(rng() * actions.length)]!;
}

test('验收：AA + AKK23 是葫芦 A 带 K，不是四条', () => {
  const value = evaluate(parseCards('As Ah Ad Kc Ks 2h 3d'));
  assert.deepEqual(value, { category: CATEGORY.FULL_HOUSE, tiebreak: [14, 13] });
});

test('验收：同花比较全部五张', () => {
  const high = evaluate(parseCards('As Js 9s 7s 5s 2c 3d'));
  const low = evaluate(parseCards('Ah Jh 9h 7h 4h 2c 3d'));
  assert.equal(high.category, CATEGORY.FLUSH);
  assert.equal(compareHands(high, low), 1);
});

test('验收：两对先比大对再比踢脚', () => {
  const queen = evaluate(parseCards('As Ah Ks Kh Qd 2c 3d'));
  const jack = evaluate(parseCards('As Ah Ks Kh Jd 2c 3d'));
  assert.equal(queen.category, CATEGORY.TWO_PAIR);
  assert.equal(compareHands(queen, jack), 1);
});

test('验收：加注到 300 后最少加注到 500，499 非法', () => {
  let hand = createHand({
    handId: 'acc-raise',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: stacks([10000, 10000]),
    rng: mulberry32(11),
  });
  hand = act(hand, 0, { type: 'raise', to: 300 });
  assert.equal(hand.minRaiseTo, 500);
  assert.throws(() => act(hand, 1, { type: 'raise', to: 499 }), errorCode('MIN_RAISE'));
  hand = act(hand, 1, { type: 'raise', to: 500 });
  assert.equal(hand.currentBet, 500);
});

test('验收：短全下 400 后，原加注者只能跟注', () => {
  let hand = createHand({
    handId: 'acc-short',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: [
      { id: 'a', seat: 0, stack: 10000 },
      { id: 'b', seat: 1, stack: 400 },
      { id: 'c', seat: 2, stack: 10000 },
    ],
    rng: mulberry32(12),
  });
  hand = act(hand, 0, { type: 'raise', to: 300 });
  hand = act(hand, 1, { type: 'allin' });
  hand = act(hand, 2, { type: 'call' });

  const legal = legalActions(hand, 0);
  assert.equal(legal.callAmount, 100);
  assert.equal(legal.canRaise, false);
});

test('验收：短全下后又有人完整加注到 600，原加注者可以再加注', () => {
  let hand = createHand({
    handId: 'acc-reopen',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: [
      { id: 'a', seat: 0, stack: 10000 },
      { id: 'b', seat: 1, stack: 400 },
      { id: 'c', seat: 2, stack: 10000 },
    ],
    rng: mulberry32(13),
  });
  hand = act(hand, 0, { type: 'raise', to: 300 });
  hand = act(hand, 1, { type: 'allin' });
  hand = act(hand, 2, { type: 'raise', to: 600 });

  const legal = legalActions(hand, 0);
  assert.equal(legal.canRaise, true);
  assert.equal(legal.minRaiseTo, 800);
});

test('验收：翻牌后短全下 30，最小加注补齐到 BB 100', () => {
  let hand = createHand({
    handId: 'acc-shortbet',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: [
      { id: 'a', seat: 0, stack: 1000 },
      { id: 'b', seat: 1, stack: 130 },
    ],
    rng: mulberry32(14),
  });
  hand = act(hand, 0, { type: 'call' });
  hand = act(hand, 1, { type: 'check' });
  assert.equal(hand.street, 'flop');
  assert.equal(hand.actingSeat, 1);

  hand = act(hand, 1, { type: 'allin' });
  assert.equal(hand.currentBet, 30);

  const legal = legalActions(hand, 0);
  assert.equal(legal.minRaiseTo, 100);
  assert.equal(legal.canRaise, true);
  assert.throws(() => act(hand, 0, { type: 'raise', to: 99 }), errorCode('MIN_RAISE'));
  hand = act(hand, 0, { type: 'raise', to: 100 });
  assert.equal(hand.street, 'complete', '加注到 100 后对手已全下，本手直接发完摊牌');
});

test('验收：多次短全下累计也不重开加注权', () => {
  let hand = createHand({
    handId: 'acc-cumulative',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: [
      { id: 'a', seat: 0, stack: 10000 },
      { id: 'b', seat: 1, stack: 250 },
      { id: 'c', seat: 2, stack: 300 },
    ],
    rng: mulberry32(16),
  });
  hand = act(hand, 0, { type: 'raise', to: 200 });
  hand = act(hand, 1, { type: 'allin' }); // 到 250，短全下 +50
  hand = act(hand, 2, { type: 'allin' }); // 到 300，再 +50，累计刚好 100

  const legal = legalActions(hand, 0);
  assert.equal(hand.currentBet, 300);
  assert.equal(legal.callAmount, 100);
  assert.equal(legal.canRaise, false, '累计到一次完整加注的额度也不重开');
});

test('验收：过牌后面对短全下仍可加注', () => {
  let hand = createHand({
    handId: 'acc-check-raise',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: [
      { id: 'a', seat: 0, stack: 10000 },
      { id: 'b', seat: 1, stack: 10000 },
      { id: 'c', seat: 2, stack: 120 },
    ],
    rng: mulberry32(15),
  });
  hand = act(hand, 0, { type: 'call' });
  hand = act(hand, 1, { type: 'call' });
  hand = act(hand, 2, { type: 'check' });
  assert.equal(hand.street, 'flop');

  hand = act(hand, 1, { type: 'check' });
  hand = act(hand, 2, { type: 'allin' });
  assert.equal(hand.currentBet, 20);
  hand = act(hand, 0, { type: 'call' });

  const legal = legalActions(hand, 1);
  assert.equal(legal.canRaise, true, '过牌不算放弃加注权');
  assert.equal(legal.minRaiseTo, 100);
});

test('操作记录包含盲注、跟注、过牌与换街', () => {
  let hand = createHand({
    handId: 'log',
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    seats: stacks([10000, 10000]),
    rng: mulberry32(3),
  });

  hand = act(hand, 0, { type: 'call' });
  hand = act(hand, 1, { type: 'check' });

  const types = hand.log.map((entry) => entry.type);
  assert.ok(types.includes('blinds'), '盲注要记录');
  assert.ok(types.includes('call'), '跟注要记录');
  assert.ok(types.includes('check'), '过牌要记录');
  assert.ok(types.includes('deal'), '换街要记录');

  const call = hand.log.find((entry) => entry.type === 'call');
  assert.equal(call?.total, 100, '跟注记录本轮总投入');
});
