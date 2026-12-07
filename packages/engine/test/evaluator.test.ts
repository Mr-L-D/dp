import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cardsToString,
  cardToString,
  fullDeck,
  mulberry32,
  parseCard,
  parseCards,
  shuffle,
  type Card,
} from '../src/cards.ts';
import {
  CATEGORY,
  bestFive,
  compareHands,
  describeHand,
  evaluate,
  type HandValue,
} from '../src/evaluator.ts';

test('牌面解析与整副牌', () => {
  const deck = fullDeck();
  assert.equal(deck.length, 52);
  assert.equal(new Set(deck).size, 52);
  assert.equal(parseCard('2c'), 0);
  assert.equal(parseCard('As'), 51);
  assert.equal(cardsToString([parseCard('As'), parseCard('td'), parseCard('9c')]), 'As Td 9c');
  assert.throws(() => parseCard('1s'));
  assert.throws(() => parseCard('A'));
});

test('牌型从大到小严格有序', () => {
  const ladder = [
    '9s 8s 7s 6s 5s 2c 2d', // 同花顺
    '9s 9h 9d 9c 5s 2c 2d', // 四条
    '9s 9h 9d 5s 5h 2c 2d', // 葫芦
    'As Ks 9s 7s 3s 2c 2d', // 同花
    '9s 8h 7d 6c 5s 2c 2d', // 顺子
    '9s 9h 9d Ks Qh 2c 3d', // 三条
    '9s 9h 5d 5c Ks 2c 3d', // 两对
    '9s 9h Ks Qh 5c 2c 3d', // 一对
    'As Kh Qd Jc 9s 2c 3d', // 高牌
  ];
  const values = ladder.map((text) => evaluate(parseCards(text)));
  values.forEach((value, index) => {
    assert.equal(value.category, 8 - index, `${ladder[index]} 的牌型等级不对`);
  });
  for (let i = 1; i < values.length; i += 1) {
    assert.equal(
      compareHands(values[i - 1]!, values[i]!),
      1,
      `${ladder[i - 1]} 应该大于 ${ladder[i]}`,
    );
  }
});

test('A2345 是 5 高顺子，输给 6 高顺子', () => {
  const wheel = evaluate(parseCards('As 2h 3d 4c 5s 9c 9d'));
  const sixHigh = evaluate(parseCards('2s 3h 4d 5c 6s 9c 9d'));
  assert.equal(wheel.category, CATEGORY.STRAIGHT);
  assert.deepEqual(wheel.tiebreak, [5]);
  assert.equal(compareHands(wheel, sixHigh), -1);
});

test('A 高顺子与皇家同花顺', () => {
  assert.deepEqual(evaluate(parseCards('Ts Js Qs Ks As 2c 2d')), {
    category: CATEGORY.STRAIGHT_FLUSH,
    tiebreak: [14],
  });
  assert.deepEqual(evaluate(parseCards('Ts Jh Qd Kc As 2c 2d')), {
    category: CATEGORY.STRAIGHT,
    tiebreak: [14],
  });
});

test('高牌靠踢脚分胜负', () => {
  const aceKing = evaluate(parseCards('As Kh Qd Jc 9s 2c 3d'));
  const aceKingLower = evaluate(parseCards('As Kh Qd Jc 8s 2c 3d'));
  assert.equal(aceKing.category, CATEGORY.HIGH_CARD);
  assert.equal(compareHands(aceKing, aceKingLower), 1);
});

test('同一手牌同时有同花和顺子时，同花赢', () => {
  const value = evaluate(parseCards('Ah Kh Qh 9h 5h Jc Td'));
  assert.equal(value.category, CATEGORY.FLUSH);
});

test('葫芦先比三条再比对子', () => {
  const nines = evaluate(parseCards('9s 9h 9d 5s 5h 2c 3d'));
  const eights = evaluate(parseCards('8s 8h 8d As Ah 2c 3d'));
  assert.equal(nines.category, CATEGORY.FULL_HOUSE);
  assert.equal(compareHands(nines, eights), 1);
});

test('两个三条按葫芦处理，大三条在前', () => {
  const value = evaluate(parseCards('9s 9h 9d 5s 5h 5c 2d'));
  assert.deepEqual(value, { category: CATEGORY.FULL_HOUSE, tiebreak: [9, 5] });
});

test('公共牌最大时平分底池', () => {
  const board = parseCards('As Ks Qs Js Ts');
  const first = evaluate([...board, ...parseCards('2c 3d')]);
  const second = evaluate([...board, ...parseCards('4h 5h')]);
  assert.equal(first.category, CATEGORY.STRAIGHT_FLUSH);
  assert.equal(compareHands(first, second), 0);
});

test('7 张牌评估与 5 张暴力枚举结果一致', () => {
  const deck = fullDeck();
  for (let seed = 0; seed < 500; seed += 1) {
    const cards = shuffle(deck, mulberry32(seed * 2654435761 + 7)).slice(0, 7);
    const direct = evaluate(cards);
    let best: HandValue | null = null;
    for (const combo of combos5(cards)) {
      const value = evaluate(combo);
      if (best === null || compareHands(value, best) > 0) best = value;
    }
    assert.deepEqual(direct, best, `手牌 ${cardsToString(cards)}`);
  }
});

test('输入张数校验', () => {
  assert.throws(() => evaluate(fullDeck().slice(0, 4)), RangeError);
  assert.throws(() => evaluate(fullDeck().slice(0, 8)), RangeError);
  assert.equal(typeof evaluate(fullDeck().slice(0, 5)).category, 'number');
});

test('中文描述', () => {
  assert.equal(describeHand(evaluate(parseCards('9s 9h 9d 5s 5h 2c 3d'))), '葫芦（9 5）');
});

test('bestFive 返回真正组成牌型的五张牌', () => {
  const cards = parseCards('As Ah Ad Kc Ks 2h 3d');
  const best = bestFive(cards);
  assert.equal(best.value.category, CATEGORY.FULL_HOUSE);
  assert.equal(best.cards.length, 5);
  assert.deepEqual(
    best.cards.map(cardToString).sort(),
    ['Ad', 'Ah', 'As', 'Kc', 'Ks'].sort(),
  );
  assert.deepEqual(best.value, evaluate(cards));
});

function combos5(cards: readonly Card[]): Card[][] {
  const out: Card[][] = [];
  for (let a = 0; a < cards.length - 4; a += 1) {
    for (let b = a + 1; b < cards.length - 3; b += 1) {
      for (let c = b + 1; c < cards.length - 2; c += 1) {
        for (let d = c + 1; d < cards.length - 1; d += 1) {
          for (let e = d + 1; e < cards.length; e += 1) {
            out.push([cards[a]!, cards[b]!, cards[c]!, cards[d]!, cards[e]!]);
          }
        }
      }
    }
  }
  return out;
}
