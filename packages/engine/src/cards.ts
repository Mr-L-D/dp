/**
 * 52 张牌的基础表示。
 *
 * 一张牌用 0..51 的整数表示：`(rank - 2) * 4 + suit`。
 * rank 取 2..14（11=J、12=Q、13=K、14=A），suit 取 0..3（♣ ♦ ♥ ♠）。
 *
 * 用整数而不是对象，是为了让引擎可以复制、比较、序列化，且不产生对象分配开销。
 */

export type Suit = 0 | 1 | 2 | 3;
export type Card = number;

export const MIN_RANK = 2;
export const MAX_RANK = 14;
export const DECK_SIZE = 52;

export const SUIT_CHARS = ['c', 'd', 'h', 's'] as const;
export const SUIT_SYMBOLS = ['♣', '♦', '♥', '♠'] as const;
export const RANK_CHARS = [
  '2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A',
] as const;

const RANK_LOOKUP: readonly string[] = RANK_CHARS;
const SUIT_LOOKUP: readonly string[] = SUIT_CHARS;

export function makeCard(rank: number, suit: Suit): Card {
  if (!Number.isInteger(rank) || rank < MIN_RANK || rank > MAX_RANK) {
    throw new RangeError(`rank 必须是 ${MIN_RANK}..${MAX_RANK} 的整数，收到 ${rank}`);
  }
  if (suit !== 0 && suit !== 1 && suit !== 2 && suit !== 3) {
    throw new RangeError(`suit 必须是 0..3，收到 ${suit}`);
  }
  return (rank - MIN_RANK) * 4 + suit;
}

export function rankOf(card: Card): number {
  return (card >> 2) + MIN_RANK;
}

export function suitOf(card: Card): Suit {
  return (card & 3) as Suit;
}

export function cardToString(card: Card): string {
  return `${RANK_CHARS[rankOf(card) - MIN_RANK]}${SUIT_CHARS[suitOf(card)]}`;
}

export function cardsToString(cards: readonly Card[]): string {
  return cards.map(cardToString).join(' ');
}

/** 解析 "As" / "TD" / "9c" 这类两字符写法（大小写不敏感）。 */
export function parseCard(text: string): Card {
  const raw = text.trim();
  if (raw.length !== 2) {
    throw new Error(`无法解析牌面 "${text}"，应为 "As" 这样的两字符格式`);
  }
  const rankIndex = RANK_LOOKUP.indexOf(raw[0]!.toUpperCase());
  const suitIndex = SUIT_LOOKUP.indexOf(raw[1]!.toLowerCase());
  if (rankIndex < 0 || suitIndex < 0) {
    throw new Error(`无法解析牌面 "${text}"`);
  }
  return makeCard(rankIndex + MIN_RANK, suitIndex as Suit);
}

export function parseCards(text: string): Card[] {
  return text.split(/\s+/).filter(Boolean).map(parseCard);
}

/** 未洗的整副牌，顺序固定（2c 2d 2h 2s 3c ... Ah As）。 */
export function fullDeck(): Card[] {
  return Array.from({ length: DECK_SIZE }, (_, index) => index);
}

/** 返回 [0, 1) 的随机数。 */
export type Rng = () => number;

/** 基于系统 CSPRNG 的随机源；发牌必须用它，不要用 Math.random。 */
export function cryptoRng(): Rng {
  const buffer = new Uint32Array(1);
  return () => {
    globalThis.crypto.getRandomValues(buffer);
    return buffer[0]! / 0x1_0000_0000;
  };
}

/** 可复现的伪随机源，仅用于测试和回放重算。 */
export function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

/** Fisher–Yates，返回新数组，不修改入参。 */
export function shuffle<T>(items: readonly T[], rng: Rng = cryptoRng()): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}
