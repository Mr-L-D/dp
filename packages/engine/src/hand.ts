/**
 * 一手牌的下注状态机。
 *
 * 状态全部是纯数据：每次 act() 先结构化克隆，再在副本上修改，返回新状态。
 * 这样服务端可以随时保留历史快照，客户端也能安全地做乐观渲染。
 *
 * 金额语义：所有金额都是"本轮总投入"（加注到多少），不是增量。
 */

import { cryptoRng, fullDeck, shuffle, type Card, type Rng } from './cards.ts';
import { bestFive, compareHands, describeHand, type HandValue } from './evaluator.ts';
import { buildPots } from './pot.ts';

export type Street = 'preflop' | 'flop' | 'turn' | 'river' | 'showdown' | 'complete';
export type ActionType = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

export interface Action {
  readonly type: ActionType;
  /** bet / raise 时的目标金额（本轮总投入）。allin 可以省略。 */
  readonly to?: number;
}

export class EngineError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
  }
}

export interface HandSeat {
  readonly id: string;
  readonly seat: number;
  readonly stack: number;
}

export interface CreateHandOptions {
  readonly handId: string;
  readonly buttonSeat: number;
  readonly smallBlind: number;
  readonly bigBlind: number;
  readonly seats: readonly HandSeat[];
  /** 测试/回放用固定牌堆；不传则用 CSPRNG 洗一副新牌。 */
  readonly deck?: readonly Card[];
  readonly rng?: Rng;
}

export interface HandPlayer {
  id: string;
  seat: number;
  stack: number;
  /** 本手累计投入（用于边池）。 */
  committed: number;
  /** 本轮（街）投入，换街时清零。 */
  streetCommitted: number;
  cards: Card[];
  folded: boolean;
  allIn: boolean;
  hasActed: boolean;
  /** 本街最后一次动作类型，用于判断"过牌后仍可加注"。 */
  lastAction: ActionType | null;
  /** 上一次完整加注发生时的 raiseCount，用来判断加注权是否被短全下收回。 */
  raiseCountAtAction: number;
}

export interface LogEntry {
  readonly street: Street;
  readonly seat: number | null;
  readonly type: ActionType | 'blinds' | 'deal';
  /** 本次实际投入的筹码。 */
  readonly amount?: number;
  /** 本次动作后，该玩家本轮的总投入。 */
  readonly total?: number;
  readonly to?: number;
}

export interface PotAward {
  readonly playerId: string;
  readonly amount: number;
}

export interface PotResult {
  readonly amount: number;
  readonly winners: readonly PotAward[];
}

export interface HandResult {
  readonly type: 'fold' | 'showdown';
  readonly pots: readonly PotResult[];
  readonly payouts: Readonly<Record<string, number>>;
  readonly winners: readonly string[];
  /** 摊牌时每个未弃牌玩家的中文牌型描述。 */
  readonly hands: Readonly<Record<string, string>> | null;
  /** 摊牌时组成最终牌型的 5 张牌（用于界面高亮）。 */
  readonly handCards: Readonly<Record<string, readonly Card[]>> | null;
}

export interface HandState {
  handId: string;
  smallBlind: number;
  bigBlind: number;
  buttonSeat: number;
  smallBlindSeat: number;
  bigBlindSeat: number;
  street: Street;
  board: Card[];
  /** 烧掉的牌（背面展示，不参与比牌）。 */
  burned: Card[];
  deck: Card[];
  /** 按座位号升序排列，索引在整手牌内稳定。 */
  players: HandPlayer[];
  /** 本轮最高投入。 */
  currentBet: number;
  /** 上一次完整下注/加注的增量，决定最小加注。 */
  lastRaiseSize: number;
  /** 完整下注/加注的次数；只有它增加才会重开加注权。 */
  raiseCount: number;
  /** 下一次加注至少要加到的金额。 */
  minRaiseTo: number;
  actingSeat: number | null;
  lastAggressorSeat: number | null;
  log: LogEntry[];
  result: HandResult | null;
}

export interface LegalActions {
  readonly canFold: boolean;
  readonly canCheck: boolean;
  readonly canCall: boolean;
  readonly callAmount: number;
  readonly canBet: boolean;
  readonly canRaise: boolean;
  readonly canAllIn: boolean;
  readonly minRaiseTo: number;
  readonly maxRaiseTo: number;
}

const NEXT_STREET: Partial<Record<Street, Street>> = {
  preflop: 'flop',
  flop: 'turn',
  turn: 'river',
};

const BOARD_SIZE: Partial<Record<Street, number>> = {
  flop: 3,
  turn: 1,
  river: 1,
};

export function createHand(options: CreateHandOptions): HandState {
  const seats = [...options.seats].sort((a, b) => a.seat - b.seat);
  if (seats.length < 2 || seats.length > 9) {
    throw new EngineError('INVALID_SEATS', `一手牌需要 2..9 名玩家，收到 ${seats.length} 名`);
  }
  if (!Number.isInteger(options.smallBlind) || options.smallBlind <= 0) {
    throw new EngineError('INVALID_BLIND', '小盲必须是正整数');
  }
  if (!Number.isInteger(options.bigBlind) || options.bigBlind < options.smallBlind) {
    throw new EngineError('INVALID_BLIND', '大盲必须是不小于小盲的正整数');
  }

  const usedSeats = new Set<number>();
  for (const entry of seats) {
    if (!Number.isInteger(entry.seat) || entry.seat < 0 || entry.seat > 8) {
      throw new EngineError('INVALID_SEAT', `座位号必须是 0..8 的整数，收到 ${entry.seat}`);
    }
    if (usedSeats.has(entry.seat)) {
      throw new EngineError('DUPLICATE_SEAT', `座位 ${entry.seat} 重复`);
    }
    usedSeats.add(entry.seat);
    if (!Number.isInteger(entry.stack) || entry.stack <= 0) {
      throw new EngineError('INVALID_STACK', `玩家 ${entry.id} 的筹码必须是正整数`);
    }
  }

  const count = seats.length;
  const buttonIndex = seats.findIndex((entry) => entry.seat === options.buttonSeat);
  if (buttonIndex < 0) {
    throw new EngineError('BAD_BUTTON', `按钮座位 ${options.buttonSeat} 上没有玩家`);
  }

  const deck = options.deck !== undefined ? [...options.deck] : shuffle(fullDeck(), options.rng ?? cryptoRng());
  if (deck.length < count * 2 + 8) {
    throw new EngineError('DECK_TOO_SHORT', `牌堆至少需要 ${count * 2 + 8} 张（含 3 张烧牌）`);
  }
  if (new Set(deck).size !== deck.length) {
    throw new EngineError('DUPLICATE_CARD', '牌堆里有重复的牌');
  }

  // 单挑：按钮就是小盲；三人及以上：按钮左边小盲、再左边大盲。
  const smallBlindIndex = count === 2 ? buttonIndex : (buttonIndex + 1) % count;
  const bigBlindIndex = count === 2 ? (buttonIndex + 1) % count : (smallBlindIndex + 1) % count;

  const players: HandPlayer[] = seats.map((entry) => ({
    id: entry.id,
    seat: entry.seat,
    stack: entry.stack,
    committed: 0,
    streetCommitted: 0,
    cards: [],
    folded: false,
    allIn: false,
    hasActed: false,
    lastAction: null,
    raiseCountAtAction: 0,
  }));

  // 逐张发牌：从小盲开始顺时针，先每人一张，再转一圈每人一张。
  for (let round = 0; round < 2; round += 1) {
    for (let offset = 0; offset < count; offset += 1) {
      const player = players[(smallBlindIndex + offset) % count]!;
      player.cards.push(deck.shift()!);
    }
  }

  const smallBlindSeat = players[smallBlindIndex]!.seat;
  const bigBlindSeat = players[bigBlindIndex]!.seat;

  const state: HandState = {
    handId: options.handId,
    smallBlind: options.smallBlind,
    bigBlind: options.bigBlind,
    buttonSeat: options.buttonSeat,
    smallBlindSeat,
    bigBlindSeat,
    street: 'preflop',
    board: [],
    burned: [],
    deck,
    players,
    currentBet: options.bigBlind,
    lastRaiseSize: options.bigBlind,
    raiseCount: 0,
    minRaiseTo: options.bigBlind * 2,
    actingSeat: null,
    lastAggressorSeat: null,
    log: [],
    result: null,
  };

  const smallPost = payInto(players[smallBlindIndex]!, Math.min(options.smallBlind, players[smallBlindIndex]!.stack));
  const bigPost = payInto(players[bigBlindIndex]!, Math.min(options.bigBlind, players[bigBlindIndex]!.stack));
  state.log.push({ street: 'preflop', seat: smallBlindSeat, type: 'blinds', amount: smallPost });
  state.log.push({ street: 'preflop', seat: bigBlindSeat, type: 'blinds', amount: bigPost });

  const firstIndex = findNeedingAction(state, (bigBlindIndex + 1) % count);
  if (firstIndex === null) return proceed(state, (bigBlindIndex + 1) % count);
  state.actingSeat = players[firstIndex]!.seat;
  return state;
}

/** 执行一个动作，返回新的手牌状态；非法动作抛 EngineError。 */
export function act(state: HandState, seat: number, action: Action): HandState {
  if (state.street === 'complete' || state.street === 'showdown') {
    throw new EngineError('HAND_ENDED', '本手已经结束');
  }
  const actorIndex = state.players.findIndex((player) => player.seat === seat);
  if (actorIndex < 0) {
    throw new EngineError('NOT_SEATED', `座位 ${seat} 没有玩家`);
  }
  if (state.actingSeat !== seat) {
    throw new EngineError('NOT_YOUR_TURN', '还没轮到你行动');
  }

  const next = structuredClone(state);
  const player = next.players[actorIndex]!;
  const paidBefore = player.streetCommitted;

  switch (action.type) {
    case 'fold': {
      player.folded = true;
      break;
    }
    case 'check': {
      if (player.streetCommitted !== next.currentBet) {
        throw new EngineError('MUST_CALL', `需要先跟注 ${next.currentBet - player.streetCommitted}`);
      }
      break;
    }
    case 'call': {
      const need = next.currentBet - player.streetCommitted;
      if (need <= 0) throw new EngineError('NOTHING_TO_CALL', '当前无需跟注');
      payInto(player, need);
      break;
    }
    case 'bet': {
      if (next.currentBet !== 0) {
        throw new EngineError('BET_NOT_ALLOWED', '本轮已有人下注，请使用加注');
      }
      applyBet(next, player, requireTo(action));
      break;
    }
    case 'raise': {
      if (next.currentBet === 0) {
        throw new EngineError('RAISE_NOT_ALLOWED', '本轮还没有下注，请使用下注');
      }
      applyRaise(next, player, requireTo(action));
      break;
    }
    case 'allin': {
      const to = player.streetCommitted + player.stack;
      if (to <= next.currentBet) {
        payInto(player, player.stack);
      } else if (next.currentBet === 0) {
        applyBet(next, player, to, true);
      } else {
        applyRaise(next, player, to, true);
      }
      break;
    }
    default: {
      throw new EngineError('UNKNOWN_ACTION', `未知动作 ${String(action.type)}`);
    }
  }

  player.hasActed = true;
  player.lastAction = action.type;
  player.raiseCountAtAction = next.raiseCount;
  next.log.push({
    street: next.street,
    seat: player.seat,
    type: action.type,
    amount: player.streetCommitted - paidBefore,
    total: player.streetCommitted,
    to: next.currentBet,
  });

  return proceed(next, (actorIndex + 1) % next.players.length);
}

/** 给界面用的合法动作提示；服务端仍要用 act() 做最终校验。 */
export function legalActions(state: HandState, seat: number): LegalActions {
  const player = state.players.find((entry) => entry.seat === seat);
  const empty: LegalActions = {
    canFold: false,
    canCheck: false,
    canCall: false,
    callAmount: 0,
    canBet: false,
    canRaise: false,
    canAllIn: false,
    minRaiseTo: 0,
    maxRaiseTo: 0,
  };
  if (player === undefined || state.actingSeat !== seat || state.street === 'complete') {
    return empty;
  }

  const maxRaiseTo = player.streetCommitted + player.stack;
  const callAmount = Math.min(state.currentBet - player.streetCommitted, player.stack);
  const canCheck = player.streetCommitted === state.currentBet;
  // 已经过牌的人面对任何下注都可以加注；否则只有在"上一次动作之后
  // 又发生过一次完整加注"时才有加注权。短全下无论一次还是累计都不重开。
  const hasRaiseRight =
    !player.hasActed ||
    player.lastAction === 'check' ||
    player.raiseCountAtAction < state.raiseCount;

  return {
    canFold: true,
    canCheck,
    canCall: !canCheck && callAmount > 0,
    callAmount: Math.max(callAmount, 0),
    canBet: state.currentBet === 0 && maxRaiseTo > 0,
    canRaise: state.currentBet > 0 && maxRaiseTo > state.currentBet && hasRaiseRight,
    canAllIn: player.stack > 0,
    minRaiseTo: Math.max(state.minRaiseTo, state.currentBet + 1),
    maxRaiseTo,
  };
}

/** 当前底池总额（= 所有玩家本手投入之和）。 */
export function potTotal(state: HandState): number {
  return state.players.reduce((sum, player) => sum + player.committed, 0);
}

function requireTo(action: Action): number {
  if (action.to === undefined) throw new EngineError('MISSING_AMOUNT', '缺少金额');
  return action.to;
}

function payInto(player: HandPlayer, amount: number): number {
  const paid = Math.min(amount, player.stack);
  player.stack -= paid;
  player.committed += paid;
  player.streetCommitted += paid;
  if (player.stack === 0) player.allIn = true;
  return paid;
}

function applyBet(state: HandState, player: HandPlayer, to: number, allowShort = false): void {
  const maxTo = player.streetCommitted + player.stack;
  if (!Number.isInteger(to) || to <= 0) {
    throw new EngineError('INVALID_AMOUNT', '下注金额必须是正整数');
  }
  if (to > maxTo) {
    throw new EngineError('INSUFFICIENT_CHIPS', `你最多只能下注到 ${maxTo}`);
  }
  const isAllIn = to === maxTo;
  if (!allowShort && !isAllIn && to < state.minRaiseTo) {
    throw new EngineError('MIN_BET', `最少要下注到 ${state.minRaiseTo}`);
  }

  payInto(player, to - player.streetCommitted);
  state.currentBet = to;
  if (to >= state.lastRaiseSize) {
    state.lastRaiseSize = to;
    state.raiseCount += 1;
    state.minRaiseTo = to + state.lastRaiseSize;
  } else {
    // 翻牌后不足 BB 的全下下注：后续最小加注先补齐到 BB。
    state.minRaiseTo = state.bigBlind;
  }
  state.lastAggressorSeat = player.seat;
}

function applyRaise(state: HandState, player: HandPlayer, to: number, allowShort = false): void {
  const maxTo = player.streetCommitted + player.stack;
  if (!Number.isInteger(to) || to <= state.currentBet) {
    throw new EngineError('RAISE_TOO_SMALL', `加注必须高于当前注额 ${state.currentBet}`);
  }
  if (to > maxTo) {
    throw new EngineError('INSUFFICIENT_CHIPS', `你最多只能加注到 ${maxTo}`);
  }
  const isAllIn = to === maxTo;
  if (!allowShort) {
    const hasRaiseRight =
      !player.hasActed ||
      player.lastAction === 'check' ||
      player.raiseCountAtAction < state.raiseCount;
    if (!hasRaiseRight) {
      throw new EngineError('RAISE_NOT_ALLOWED', '面对不足最小加注的全下，你只能跟注或弃牌');
    }
    if (!isAllIn && to < state.minRaiseTo) {
      throw new EngineError('MIN_RAISE', `最少要加注到 ${state.minRaiseTo}`);
    }
  }

  const raiseSize = to - state.currentBet;
  payInto(player, to - player.streetCommitted);
  state.currentBet = to;
  if (raiseSize >= state.lastRaiseSize) {
    state.lastRaiseSize = raiseSize;
    state.raiseCount += 1;
  }
  state.minRaiseTo = to + state.lastRaiseSize;
  state.lastAggressorSeat = player.seat;
}

function needsToAct(state: HandState, player: HandPlayer): boolean {
  return !player.folded && !player.allIn && (!player.hasActed || player.streetCommitted < state.currentBet);
}

function findNeedingAction(state: HandState, startIndex: number): number | null {
  const count = state.players.length;
  for (let offset = 0; offset < count; offset += 1) {
    const index = (startIndex + offset) % count;
    if (needsToAct(state, state.players[index]!)) return index;
  }
  return null;
}

function proceed(state: HandState, fromIndex: number): HandState {
  const alive = state.players.filter((player) => !player.folded);
  if (alive.length === 1) return finishFold(state, alive[0]!);

  const nextIndex = findNeedingAction(state, fromIndex);
  if (nextIndex === null) return endStreet(state);

  state.actingSeat = state.players[nextIndex]!.seat;
  return state;
}

function endStreet(state: HandState): HandState {
  for (const player of state.players) {
    player.streetCommitted = 0;
    player.hasActed = false;
    player.lastAction = null;
    player.raiseCountAtAction = 0;
  }
  state.currentBet = 0;
  state.raiseCount = 0;
  state.lastRaiseSize = state.bigBlind;
  state.minRaiseTo = state.bigBlind;
  state.lastAggressorSeat = null;
  state.actingSeat = null;

  if (state.street === 'river') return showdown(state);

  const nextStreet = NEXT_STREET[state.street];
  if (nextStreet === undefined) {
    throw new EngineError('BAD_STREET', `无法从 ${state.street} 进入下一条街`);
  }
  state.street = nextStreet;
  state.log.push({ street: nextStreet, seat: null, type: 'deal' });
  // 线下流程：发每条街的公共牌前先烧一张。
  burnCard(state);
  dealBoard(state, nextStreet);

  const ableToAct = state.players.filter((player) => !player.folded && !player.allIn).length;
  if (ableToAct <= 1) {
    // 只剩一个（或零个）玩家还有筹码，直接发完剩余公共牌摊牌。
    if (nextStreet === 'river') return showdown(state);
    return endStreet(state);
  }

  const buttonIndex = state.players.findIndex((player) => player.seat === state.buttonSeat);
  const firstIndex = findNeedingAction(state, (buttonIndex + 1) % state.players.length);
  if (firstIndex === null) return showdown(state);
  state.actingSeat = state.players[firstIndex]!.seat;
  return state;
}

function burnCard(state: HandState): void {
  if (state.deck.length === 0) {
    throw new EngineError('DECK_EXHAUSTED', '牌堆不够烧牌');
  }
  state.burned.push(state.deck.shift()!);
}

function dealBoard(state: HandState, street: Street): void {
  const count = BOARD_SIZE[street] ?? 0;
  if (state.deck.length < count) {
    throw new EngineError('DECK_EXHAUSTED', '牌堆不够发公共牌');
  }
  for (let index = 0; index < count; index += 1) {
    state.board.push(state.deck.shift()!);
  }
}

function finishFold(state: HandState, winner: HandPlayer): HandState {
  const total = potTotal(state);
  winner.stack += total;
  state.result = {
    type: 'fold',
    pots: [{ amount: total, winners: [{ playerId: winner.id, amount: total }] }],
    payouts: { [winner.id]: total },
    winners: [winner.id],
    hands: null,
    handCards: null,
  };
  state.street = 'complete';
  state.actingSeat = null;
  return state;
}

function showdown(state: HandState): HandState {
  const contenders = state.players.filter((player) => !player.folded);
  if (contenders.length === 0) {
    throw new EngineError('NO_CONTENDERS', '摊牌时没有玩家');
  }
  if (state.board.length !== 5) {
    throw new EngineError('BOARD_INCOMPLETE', '摊牌时公共牌不足 5 张');
  }

  const values = new Map<string, HandValue>();
  const hands: Record<string, string> = {};
  const handCards: Record<string, Card[]> = {};
  for (const player of contenders) {
    const best = bestFive([...player.cards, ...state.board]);
    values.set(player.id, best.value);
    hands[player.id] = describeHand(best.value);
    handCards[player.id] = best.cards;
  }

  const payouts: Record<string, number> = {};
  const potResults: PotResult[] = [];

  for (const pot of buildPots(state.players)) {
    const eligible = contenders.filter((player) => pot.eligible.includes(player.id));
    if (eligible.length === 0) {
      throw new EngineError('POT_WITHOUT_ELIGIBLE', '边池没有可分配的玩家');
    }

    let best = eligible[0]!;
    for (const player of eligible.slice(1)) {
      if (compareHands(values.get(player.id)!, values.get(best.id)!) > 0) best = player;
    }
    const bestValue = values.get(best.id)!;
    const winners = eligible.filter((player) => compareHands(values.get(player.id)!, bestValue) === 0);

    const share = Math.floor(pot.amount / winners.length);
    let remainder = pot.amount - share * winners.length;
    const awards: PotAward[] = [];
    for (const winner of orderFromButton(state, winners)) {
      let amount = share;
      if (remainder > 0) {
        amount += 1;
        remainder -= 1;
      }
      awards.push({ playerId: winner.id, amount });
      payouts[winner.id] = (payouts[winner.id] ?? 0) + amount;
    }
    potResults.push({ amount: pot.amount, winners: awards });
  }

  for (const player of state.players) {
    const payout = payouts[player.id];
    if (payout !== undefined) player.stack += payout;
  }

  state.result = {
    type: 'showdown',
    pots: potResults,
    payouts,
    winners: [...new Set(Object.keys(payouts))],
    hands,
    handCards,
  };
  state.street = 'complete';
  state.actingSeat = null;
  return state;
}

/** 奇数筹码按"按钮左侧第一位"优先分配。 */
function orderFromButton(state: HandState, players: readonly HandPlayer[]): HandPlayer[] {
  return [...players].sort(
    (a, b) => distanceFromButton(state.buttonSeat, a.seat) - distanceFromButton(state.buttonSeat, b.seat),
  );
}

function distanceFromButton(buttonSeat: number, seat: number): number {
  return ((seat - buttonSeat + 8) % 9) + 1;
}
