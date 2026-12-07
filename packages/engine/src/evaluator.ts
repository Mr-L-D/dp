/**
 * 牌型评估：把 5..7 张牌折算成可比较的 HandValue。
 *
 * 规则见《德州扑克规则.md》第 3 节。这里不枚举 21 种组合再取最大，
 * 而是直接从 7 张牌里识别牌型——7 张牌里每种牌型至多出现一次同级别形态，
 * 识别逻辑比组合枚举快一个数量级，也更容易推理。
 */

import { MAX_RANK, RANK_CHARS, rankOf, suitOf, type Card } from './cards.ts';

export const CATEGORY = {
  HIGH_CARD: 0,
  PAIR: 1,
  TWO_PAIR: 2,
  TRIPS: 3,
  STRAIGHT: 4,
  FLUSH: 5,
  FULL_HOUSE: 6,
  QUADS: 7,
  STRAIGHT_FLUSH: 8,
} as const;

export type Category = (typeof CATEGORY)[keyof typeof CATEGORY];

export const CATEGORY_NAMES: Record<Category, string> = {
  [CATEGORY.HIGH_CARD]: '高牌',
  [CATEGORY.PAIR]: '一对',
  [CATEGORY.TWO_PAIR]: '两对',
  [CATEGORY.TRIPS]: '三条',
  [CATEGORY.STRAIGHT]: '顺子',
  [CATEGORY.FLUSH]: '同花',
  [CATEGORY.FULL_HOUSE]: '葫芦',
  [CATEGORY.QUADS]: '四条',
  [CATEGORY.STRAIGHT_FLUSH]: '同花顺',
};

export interface HandValue {
  readonly category: Category;
  /**
   * 从大到小排列的比较键：
   * - 同花顺 / 顺子：[最高张]
   * - 四条：[四条点数, 踢脚]
   * - 葫芦：[三条点数, 对子点数]
   * - 同花 / 高牌：五张点数降序
   * - 三条：[三条点数, 踢脚1, 踢脚2]
   * - 两对：[大对, 小对, 踢脚]
   * - 一对：[对子点数, 踢脚1, 踢脚2, 踢脚3]
   */
  readonly tiebreak: readonly number[];
}

/** 评估 5..7 张牌，返回本手最好的牌型。 */
export function evaluate(cards: readonly Card[]): HandValue {
  if (cards.length < 5 || cards.length > 7) {
    throw new RangeError(`evaluate 只接受 5..7 张牌，收到 ${cards.length} 张`);
  }

  const ranks = cards.map(rankOf);
  const suits = cards.map(suitOf);

  const rankCount = new Map<number, number>();
  for (const rank of ranks) {
    rankCount.set(rank, (rankCount.get(rank) ?? 0) + 1);
  }

  const suitCount = [0, 0, 0, 0];
  for (const suit of suits) {
    suitCount[suit]! += 1;
  }

  // 同花顺：先找同花，再看有没有顺子。
  const flushSuit = suitCount.findIndex((count) => count >= 5);
  let flushRanks: number[] | null = null;
  if (flushSuit >= 0) {
    flushRanks = ranks.filter((_, index) => suits[index] === flushSuit).sort(desc);
    const high = straightHigh(flushRanks);
    if (high !== null) {
      return { category: CATEGORY.STRAIGHT_FLUSH, tiebreak: [high] };
    }
  }

  const groups = [...rankCount.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const tripRanks = groups.filter(([, count]) => count === 3).map(([rank]) => rank);
  const pairRanks = groups.filter(([, count]) => count === 2).map(([rank]) => rank);

  const quads = groups.find(([, count]) => count === 4);
  if (quads) {
    return {
      category: CATEGORY.QUADS,
      tiebreak: [quads[0], highestOutside(ranks, [quads[0]])],
    };
  }

  // 葫芦：三条 + 对子；两个三条时，小的那个当对子。
  if (tripRanks.length > 0) {
    const pairRank = tripRanks[1] ?? pairRanks[0];
    if (pairRank !== undefined) {
      return { category: CATEGORY.FULL_HOUSE, tiebreak: [tripRanks[0]!, pairRank] };
    }
  }

  if (flushRanks !== null) {
    return { category: CATEGORY.FLUSH, tiebreak: flushRanks.slice(0, 5) };
  }

  const straight = straightHigh(ranks);
  if (straight !== null) {
    return { category: CATEGORY.STRAIGHT, tiebreak: [straight] };
  }

  if (tripRanks.length > 0) {
    const kickers = uniqueDesc(ranks.filter((rank) => rank !== tripRanks[0])).slice(0, 2);
    return { category: CATEGORY.TRIPS, tiebreak: [tripRanks[0]!, ...kickers] };
  }

  if (pairRanks.length >= 2) {
    const [top, second] = pairRanks;
    const kicker = highestOutside(ranks, [top!, second!]);
    return { category: CATEGORY.TWO_PAIR, tiebreak: [top!, second!, kicker] };
  }

  if (pairRanks.length === 1) {
    const kickers = uniqueDesc(ranks.filter((rank) => rank !== pairRanks[0])).slice(0, 3);
    return { category: CATEGORY.PAIR, tiebreak: [pairRanks[0]!, ...kickers] };
  }

  return { category: CATEGORY.HIGH_CARD, tiebreak: uniqueDesc(ranks).slice(0, 5) };
}

/** 比较两手牌：正数表示 a 更大，负数表示 b 更大，0 表示平局。 */
export function compareHands(a: HandValue, b: HandValue): number {
  if (a.category !== b.category) {
    return a.category - b.category;
  }
  const length = Math.min(a.tiebreak.length, b.tiebreak.length);
  for (let i = 0; i < length; i += 1) {
    const diff = a.tiebreak[i]! - b.tiebreak[i]!;
    if (diff !== 0) return diff;
  }
  return a.tiebreak.length - b.tiebreak.length;
}

/** 给界面用的中文描述，例如 "葫芦（K 9）"。 */
export function describeHand(value: HandValue): string {
  const ranks = value.tiebreak.map((rank) => RANK_CHARS[rank - 2] ?? String(rank)).join(' ');
  return `${CATEGORY_NAMES[value.category]}（${ranks}）`;
}

/**
 * 从 5..7 张牌里找出最强的 5 张，返回牌型与具体是哪 5 张。
 * 摊牌高亮要用到"哪几张牌组成了赢牌"，所以需要真实牌张而不只是比较键。
 */
export function bestFive(cards: readonly Card[]): { value: HandValue; cards: Card[] } {
  if (cards.length < 5 || cards.length > 7) {
    throw new RangeError(`bestFive 只接受 5..7 张牌，收到 ${cards.length} 张`);
  }

  let best: { value: HandValue; cards: Card[] } | null = null;
  for (const combo of combinations(cards, 5)) {
    const value = evaluate(combo);
    if (best === null || compareHands(value, best.value) > 0) {
      best = { value, cards: combo };
    }
  }
  return best!;
}

function combinations(cards: readonly Card[], size: number): Card[][] {
  const result: Card[][] = [];
  const pick = (start: number, acc: Card[]): void => {
    if (acc.length === size) {
      result.push(acc.slice());
      return;
    }
    for (let index = start; index <= cards.length - (size - acc.length); index += 1) {
      acc.push(cards[index]!);
      pick(index + 1, acc);
      acc.pop();
    }
  };
  pick(0, []);
  return result;
}

function desc(a: number, b: number): number {
  return b - a;
}

function uniqueDesc(ranks: readonly number[]): number[] {
  return [...new Set(ranks)].sort(desc);
}

function highestOutside(ranks: readonly number[], excluded: readonly number[]): number {
  const blocked = new Set(excluded);
  let best = -1;
  for (const rank of ranks) {
    if (!blocked.has(rank) && rank > best) best = rank;
  }
  return best;
}

/**
 * 从若干点数中找出最大顺子的最高张，没有顺子返回 null。
 * A2345 视为 5 高顺子（"轮子"），所以 A 同时当作 1 处理。
 */
function straightHigh(ranks: readonly number[]): number | null {
  const unique = [...new Set(ranks)].sort(desc);
  if (unique[0] === MAX_RANK) {
    unique.push(1);
  }
  let run = 1;
  for (let i = 1; i < unique.length; i += 1) {
    if (unique[i]! === unique[i - 1]! - 1) {
      run += 1;
      if (run >= 5) return unique[i]! + 4;
    } else {
      run = 1;
    }
  }
  return null;
}
