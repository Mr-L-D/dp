/**
 * 牌桌层：管理座位、买入、按钮轮转和跨手筹码，把一局局的 HandState 串起来。
 *
 * 和 hand.ts 一样是纯函数：每个操作返回新状态，服务端只负责存储、计时和广播。
 * 底牌隔离在这里完成——tableView() 只给查看者本人的底牌，摊牌后才公开。
 */

import type { Card } from './cards.ts';
import type { Rng } from './cards.ts';
import {
  act,
  createHand,
  legalActions,
  potTotal,
  EngineError,
  type Action,
  type ActionType,
  type HandResult,
  type HandState,
  type LegalActions,
  type Street,
} from './hand.ts';

export interface TableConfig {
  readonly smallBlind: number;
  readonly bigBlind: number;
  readonly maxSeats: number;
  readonly minBuyIn: number;
  readonly maxBuyIn: number;
  readonly actionSeconds: number;
  /** 一手结束后，自动开下一手前的倒计时（秒）。 */
  readonly autoStartSeconds: number;
}

export interface SeatState {
  seat: number;
  playerId: string;
  nickname: string;
  stack: number;
  /** 下一手起不参与发牌。 */
  sittingOut: boolean;
  /** 本手打完后自动离座。 */
  pendingLeave: boolean;
  /** 已离座：座位保留占位，不发牌，等人回来。 */
  left: boolean;
  /** 初始买入 + 累计补码，用于战绩口径。 */
  buyInTotal: number;
}

export interface TableState {
  id: string;
  code: string;
  config: TableConfig;
  seats: Array<SeatState | null>;
  /** 上一手按钮座位；-1 表示还没开过牌局。 */
  buttonSeat: number;
  hand: HandState | null;
  handNo: number;
  version: number;
  hostId: string;
  status: 'waiting' | 'playing';
  /** 当前行动者的截止时间（毫秒时间戳），没有行动者时为 null。 */
  deadline: number | null;
  /** 两手之间被谁暂停；null 表示未暂停。 */
  pausedBy: string | null;
}

export interface SeatView {
  readonly seat: number;
  readonly playerId: string;
  readonly nickname: string;
  readonly stack: number;
  readonly sittingOut: boolean;
  readonly left: boolean;
  /** 初始买入 + 累计补码。 */
  readonly buyInTotal: number;
  readonly inHand: boolean;
  readonly folded: boolean;
  readonly allIn: boolean;
  readonly committed: number;
  /** 本轮（street）已投入，用于操作记录和跟注额展示。 */
  readonly streetCommitted: number;
  /** 本手最近一次动作，用于前端展示「跟 / 加 / 全下」。 */
  readonly lastAction: ActionType | null;
  /** null 表示对当前查看者不可见。 */
  readonly cards: readonly Card[] | null;
  readonly cardsCount: number;
  /** 摊牌时组成最终牌型的 5 张牌；非摊牌为 null。 */
  readonly bestCards: readonly Card[] | null;
}

export interface TableView {
  readonly id: string;
  readonly code: string;
  readonly version: number;
  readonly status: TableState['status'];
  readonly config: TableConfig;
  readonly handNo: number;
  readonly buttonSeat: number;
  readonly hostId: string;
  /** 当前手的小盲座位；没有进行中的牌局时为 null。 */
  readonly smallBlindSeat: number | null;
  /** 当前手的大盲座位；没有进行中的牌局时为 null。 */
  readonly bigBlindSeat: number | null;
  readonly seats: readonly SeatView[];
  readonly board: readonly Card[];
  /** 已烧掉的牌数（背面展示）。 */
  readonly burnedCount: number;
  readonly street: Street | null;
  readonly pot: number;
  readonly currentBet: number;
  readonly actingSeat: number | null;
  readonly deadline: number | null;
  /** 有效玩家不足 2 人：牌局暂停，等待有人回来或加入。 */
  readonly needPlayers: boolean;
  /** 两手之间被哪位玩家暂停；null 表示未暂停。 */
  readonly pausedBy: string | null;
  readonly result: HandResult | null;
  /** 本手操作记录（含盲注和换街），按时间顺序。 */
  readonly log: ReadonlyArray<{
    readonly street: Street;
    readonly seat: number | null;
    readonly nickname: string;
    readonly type: string;
    readonly amount: number;
    readonly total: number;
  }>;
  readonly you: {
    readonly playerId: string;
    readonly seat: number | null;
    readonly cards: readonly Card[];
    readonly actions: LegalActions | null;
  };
}

export const DEFAULT_TABLE_CONFIG: TableConfig = {
  smallBlind: 50,
  bigBlind: 100,
  maxSeats: 6,
  // 40-100 个大盲（规则文档 8.1）
  minBuyIn: 4000,
  maxBuyIn: 10000,
  actionSeconds: 30,
  autoStartSeconds: 10,
};

export interface CreateTableOptions {
  readonly id: string;
  readonly code: string;
  readonly hostId: string;
  readonly config?: Partial<TableConfig>;
}

export function createTable(options: CreateTableOptions): TableState {
  const config = { ...DEFAULT_TABLE_CONFIG, ...options.config };
  validateConfig(config);
  return {
    id: options.id,
    code: options.code,
    config,
    seats: Array.from({ length: config.maxSeats }, () => null),
    buttonSeat: -1,
    hand: null,
    handNo: 0,
    version: 1,
    hostId: options.hostId,
    status: 'waiting',
    deadline: null,
    pausedBy: null,
  };
}

export function seatPlayer(
  state: TableState,
  playerId: string,
  seat: number,
  buyIn: number,
  nickname?: string,
): TableState {
  if (!Number.isInteger(seat) || seat < 0 || seat >= state.config.maxSeats) {
    throw new EngineError('INVALID_SEAT', `座位号必须在 0..${state.config.maxSeats - 1} 之间`);
  }
  if (state.seats.some((entry) => entry?.playerId === playerId)) {
    throw new EngineError('ALREADY_SEATED', '你已经在桌上了');
  }
  if (state.seats[seat] !== null) {
    throw new EngineError('SEAT_TAKEN', '这个座位已经有人了');
  }
  if (!Number.isInteger(buyIn) || buyIn < state.config.minBuyIn || buyIn > state.config.maxBuyIn) {
    throw new EngineError(
      'INVALID_BUY_IN',
      `买入必须在 ${state.config.minBuyIn}..${state.config.maxBuyIn} 之间`,
    );
  }

  const next = structuredClone(state);
  next.seats[seat] = {
    seat,
    playerId,
    nickname: nickname ?? playerId,
    stack: buyIn,
    sittingOut: false,
    pendingLeave: false,
    left: false,
    buyInTotal: buyIn,
  };
  next.version += 1;
  return next;
}

export function standPlayer(state: TableState, playerId: string): TableState {
  const next = structuredClone(state);
  const index = next.seats.findIndex((entry) => entry?.playerId === playerId);
  if (index < 0) throw new EngineError('NOT_SEATED', '你不在桌上');

  const seat = next.seats[index]!;
  if (isInLiveHand(next, playerId)) {
    seat.pendingLeave = true;
    seat.sittingOut = true;
  } else {
    // 保留座位占位，显示"离座"，而不是直接删掉。
    seat.left = true;
    seat.sittingOut = true;
    seat.stack = 0;
    transferHostIfNeeded(next, playerId);
  }
  next.version += 1;
  return next;
}

export function setSittingOut(state: TableState, playerId: string, sittingOut: boolean): TableState {
  const next = structuredClone(state);
  const seat = next.seats.find((entry) => entry?.playerId === playerId);
  if (seat === undefined || seat === null) throw new EngineError('NOT_SEATED', '你不在桌上');
  seat.sittingOut = sittingOut;
  next.version += 1;
  return next;
}

/** 一手结束后的 5 秒等待期，任何在座玩家都可以暂停。 */
export function pauseTable(state: TableState, playerId: string): TableState {
  if (state.hand === null || state.hand.street !== 'complete') {
    throw new EngineError('NOT_BETWEEN_HANDS', '只能在一手结束后暂停');
  }
  if (state.pausedBy !== null) throw new EngineError('ALREADY_PAUSED', '牌局已经暂停');
  if (!isSeated(state, playerId)) throw new EngineError('NOT_SEATED', '你不在桌上');

  const next = structuredClone(state);
  next.pausedBy = playerId;
  next.version += 1;
  return next;
}

/** 继续牌局：重新开始 5 秒倒计时。 */
export function resumeTable(state: TableState, playerId: string): TableState {
  if (state.pausedBy === null) throw new EngineError('NOT_PAUSED', '牌局没有被暂停');
  if (!isSeated(state, playerId)) throw new EngineError('NOT_SEATED', '你不在桌上');

  const next = structuredClone(state);
  next.pausedBy = null;
  next.version += 1;
  return next;
}

function isSeated(state: TableState, playerId: string): boolean {
  return state.seats.some((seat) => seat?.playerId === playerId && !seat.left);
}

/**
 * 补码：只允许在筹码为 0 且不在手牌中时进行。
 * 每次补码都会累加到 buyInTotal，方便以后算净输赢。
 */
export function rebuy(state: TableState, playerId: string, amount: number): TableState {
  const next = structuredClone(state);
  const seat = next.seats.find((entry) => entry?.playerId === playerId);
  if (seat === undefined || seat === null) throw new EngineError('NOT_SEATED', '你不在桌上');
  if (seat.left) throw new EngineError('NOT_SEATED', '你已经离座，请先回到座位');
  if (isInLiveHand(next, playerId)) {
    throw new EngineError('HAND_IN_PROGRESS', '请等这一手结束再补码');
  }
  if (seat.stack !== 0) {
    throw new EngineError('CHIPS_REMAIN', '还有筹码，不需要补码');
  }
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new EngineError('INVALID_AMOUNT', '补码数量必须是正整数');
  }
  if (amount > next.config.maxBuyIn) {
    throw new EngineError('BUY_IN_LIMIT', `单次补码不能超过 ${next.config.maxBuyIn}`);
  }
  seat.stack += amount;
  seat.buyInTotal += amount;
  next.version += 1;
  return next;
}

/** 离座的人重新回到自己的座位。 */
export function resit(state: TableState, playerId: string, buyIn: number): TableState {
  const next = structuredClone(state);
  const seat = next.seats.find((entry) => entry?.playerId === playerId);
  if (seat === undefined || seat === null) throw new EngineError('NOT_SEATED', '你不在桌上');
  if (!seat.left) throw new EngineError('ALREADY_SEATED', '你已经在座');

  const { minBuyIn, maxBuyIn } = next.config;
  if (!Number.isInteger(buyIn) || buyIn < minBuyIn || buyIn > maxBuyIn) {
    throw new EngineError('INVALID_BUY_IN', `买入必须在 ${minBuyIn}..${maxBuyIn} 之间`);
  }
  seat.left = false;
  seat.sittingOut = false;
  seat.stack = buyIn;
  seat.buyInTotal += buyIn;
  next.version += 1;
  return next;
}

export function startHand(state: TableState, now: number, rng?: Rng): TableState {
  if (state.hand !== null && state.hand.street !== 'complete') {
    throw new EngineError('HAND_IN_PROGRESS', '上一手还没打完');
  }

  const next = structuredClone(state);
  if (next.hand !== null) settleHand(next);
  next.pausedBy = null;

  const eligible = next.seats.filter(
    (entry): entry is SeatState =>
      entry !== null && !entry.left && !entry.sittingOut && entry.stack > 0,
  );
  if (eligible.length < 2) {
    throw new EngineError('NOT_ENOUGH_PLAYERS', '至少需要 2 名有筹码且未坐出的玩家');
  }

  const buttonSeat = pickButtonSeat(next, eligible);
  const hand = createHand({
    handId: `${next.id}-${next.handNo + 1}`,
    buttonSeat,
    smallBlind: next.config.smallBlind,
    bigBlind: next.config.bigBlind,
    seats: eligible.map((entry) => ({ id: entry.playerId, seat: entry.seat, stack: entry.stack })),
    ...(rng === undefined ? {} : { rng }),
  });

  next.hand = hand;
  next.handNo += 1;
  next.buttonSeat = buttonSeat;
  next.version += 1;
  next.deadline = now + next.config.actionSeconds * 1000;

  if (hand.street === 'complete') {
    syncStacks(next);
    pruneLeavers(next);
    next.status = 'waiting';
    next.deadline = null;
  } else {
    next.status = 'playing';
  }
  return next;
}

export function actAtTable(state: TableState, playerId: string, action: Action, now: number): TableState {
  if (state.hand === null || state.hand.street === 'complete') {
    throw new EngineError('NO_HAND', '当前没有进行中的牌局');
  }
  const player = state.hand.players.find((entry) => entry.id === playerId);
  if (player === undefined) throw new EngineError('NOT_IN_HAND', '你不在这一手里');

  const next = structuredClone(state);
  next.hand = act(next.hand!, player.seat, action);
  next.version += 1;

  if (next.hand.street === 'complete') {
    syncStacks(next);
    pruneLeavers(next);
    next.status = 'waiting';
    next.deadline = null;
  } else {
    next.deadline = now + next.config.actionSeconds * 1000;
  }
  return next;
}

/** 到点自动过牌（能过则过，否则弃牌）；未到点则原样返回。 */
export function timeoutAction(state: TableState, now: number): TableState {
  if (state.hand === null || state.hand.street === 'complete') return state;
  if (state.deadline === null || now < state.deadline) return state;
  const actingSeat = state.hand.actingSeat;
  if (actingSeat === null) return state;
  const player = state.hand.players.find((entry) => entry.seat === actingSeat);
  if (player === undefined) return state;

  const legal = legalActions(state.hand, actingSeat);
  return actAtTable(state, player.id, legal.canCheck ? { type: 'check' } : { type: 'fold' }, now);
}

export function tableView(state: TableState, viewerId: string): TableView {
  const hand = state.hand;
  const live = hand !== null && hand.street !== 'complete';
  const reveal = hand !== null && hand.street === 'complete' && hand.result?.type === 'showdown';
  const viewerSeat = state.seats.find((entry) => entry?.playerId === viewerId);

  const seats: SeatView[] = [];
  for (const seat of state.seats) {
    if (seat === null) continue;
    const handPlayer = hand?.players.find((entry) => entry.id === seat.playerId);
    const isSelf = seat.playerId === viewerId;
    const visible = handPlayer !== undefined && (isSelf || (reveal && !handPlayer.folded));
    seats.push({
      seat: seat.seat,
      playerId: seat.playerId,
      nickname: seat.nickname,
      // 牌局结束后以座位上的筹码为准：期间可能已经补码或换人。
      stack: live && handPlayer !== undefined ? handPlayer.stack : seat.stack,
      sittingOut: seat.sittingOut,
      left: seat.left,
      buyInTotal: seat.buyInTotal,
      inHand: live && handPlayer !== undefined,
      folded: handPlayer?.folded ?? false,
      allIn: handPlayer?.allIn ?? false,
      committed: handPlayer?.committed ?? 0,
      streetCommitted: handPlayer?.streetCommitted ?? 0,
      lastAction: handPlayer?.lastAction ?? null,
      cards: visible ? handPlayer.cards : null,
      cardsCount: handPlayer === undefined ? 0 : handPlayer.cards.length,
      bestCards:
        reveal && hand?.result?.handCards
          ? (hand.result.handCards[seat.playerId] ?? null)
          : null,
    });
  }

  const selfPlayer = hand?.players.find((entry) => entry.id === viewerId);
  const seating = viewerSeat ?? null;
  const acted = hand !== null && hand.actingSeat === seating?.seat && hand.street !== 'complete';

  return {
    id: state.id,
    code: state.code,
    version: state.version,
    status: state.status,
    config: state.config,
    handNo: state.handNo,
    buttonSeat: state.buttonSeat,
    hostId: state.hostId,
    smallBlindSeat: live && hand !== null ? hand.smallBlindSeat : null,
    bigBlindSeat: live && hand !== null ? hand.bigBlindSeat : null,
    seats,
    board: hand?.board ?? [],
    burnedCount: hand?.burned.length ?? 0,
    street: hand?.street ?? null,
    pot: hand === null || hand.street === 'complete' ? 0 : potTotal(hand),
    currentBet: hand?.currentBet ?? 0,
    actingSeat: hand?.street === 'complete' ? null : (hand?.actingSeat ?? null),
    deadline: state.deadline,
    needPlayers: seats.filter((seat) => !seat.left && !seat.sittingOut && seat.stack > 0).length < 2,
    pausedBy: state.pausedBy,
    result: hand?.result ?? null,
    log: (hand?.log ?? []).map((entry) => ({
      street: entry.street,
      seat: entry.seat,
      nickname:
        entry.seat === null ? '' : (state.seats[entry.seat]?.nickname ?? ''),
      type: entry.type,
      amount: entry.amount ?? 0,
      total: entry.total ?? entry.amount ?? 0,
    })),
    you: {
      playerId: viewerId,
      seat: seating?.seat ?? null,
      cards: selfPlayer?.cards ?? [],
      actions: acted && hand !== null ? legalActions(hand, seating!.seat) : null,
    },
  };
}

function validateConfig(config: TableConfig): void {
  if (!Number.isInteger(config.smallBlind) || config.smallBlind <= 0) {
    throw new EngineError('INVALID_CONFIG', '小盲必须是正整数');
  }
  if (!Number.isInteger(config.bigBlind) || config.bigBlind < config.smallBlind) {
    throw new EngineError('INVALID_CONFIG', '大盲必须不小于小盲');
  }
  if (!Number.isInteger(config.maxSeats) || config.maxSeats < 2 || config.maxSeats > 9) {
    throw new EngineError('INVALID_CONFIG', '座位数必须在 2..9 之间');
  }
  if (!Number.isInteger(config.minBuyIn) || config.minBuyIn < config.bigBlind) {
    throw new EngineError('INVALID_CONFIG', '最小买入不能低于大盲');
  }
  if (!Number.isInteger(config.maxBuyIn) || config.maxBuyIn < config.minBuyIn) {
    throw new EngineError('INVALID_CONFIG', '最大买入不能小于最小买入');
  }
  if (!Number.isInteger(config.actionSeconds) || config.actionSeconds < 5) {
    throw new EngineError('INVALID_CONFIG', '行动时间至少 5 秒');
  }
  if (!Number.isInteger(config.autoStartSeconds) || config.autoStartSeconds < 3) {
    throw new EngineError('INVALID_CONFIG', '下一手倒计时至少 3 秒');
  }
}

function isInLiveHand(state: TableState, playerId: string): boolean {
  return (
    state.hand !== null &&
    state.hand.street !== 'complete' &&
    state.hand.players.some((entry) => entry.id === playerId)
  );
}

function pickButtonSeat(state: TableState, eligible: readonly SeatState[]): number {
  const seats = eligible.map((entry) => entry.seat).sort((a, b) => a - b);
  if (state.buttonSeat < 0) return seats[0]!;
  return seats.find((seat) => seat > state.buttonSeat) ?? seats[0]!;
}

/** 把本手筹码写回座位，并清空牌局，进入等待下一手。 */
function settleHand(state: TableState): void {
  // 注意：这里不要再 syncStacks。手牌结束的瞬间已经同步过一次，
  // 之后座位上的筹码可能因为补码/买入而变化，旧的手牌快照不能覆盖它。
  pruneLeavers(state);
  state.hand = null;
  state.status = 'waiting';
  state.deadline = null;
}

function syncStacks(state: TableState): void {
  if (state.hand === null) return;
  for (const handPlayer of state.hand.players) {
    const seat = state.seats.find((entry) => entry?.playerId === handPlayer.id);
    if (seat !== undefined && seat !== null) seat.stack = handPlayer.stack;
  }
}

function pruneLeavers(state: TableState): void {
  for (const seat of state.seats) {
    if (seat !== null && seat.pendingLeave) {
      seat.pendingLeave = false;
      seat.left = true;
      seat.sittingOut = true;
      seat.stack = 0;
      transferHostIfNeeded(state, seat.playerId);
    }
  }
}

/** 房主离开后，把房主转给下一个在座玩家。 */
function transferHostIfNeeded(state: TableState, leavingId: string): void {
  if (state.hostId !== leavingId) return;
  const successor = state.seats.find(
    (seat) => seat !== null && !seat.left && seat.playerId !== leavingId,
  );
  if (successor !== undefined && successor !== null) state.hostId = successor.playerId;
}

/** 释放一个已离座的座位，让新玩家可以坐进来。 */
export function releaseSeat(state: TableState, playerId: string): TableState {
  const next = structuredClone(state);
  const index = next.seats.findIndex((entry) => entry?.playerId === playerId);
  if (index < 0) throw new EngineError('NOT_SEATED', '该玩家不在桌上');

  const seat = next.seats[index]!;
  if (!seat.left) throw new EngineError('SEAT_IN_USE', '玩家还没有离座');
  next.seats[index] = null;
  next.version += 1;
  return next;
}
