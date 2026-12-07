import { randomInt, randomUUID } from 'node:crypto';

import {
  EngineError,
  actAtTable,
  createTable,
  pauseTable,
  rebuy as rebuyPlayer,
  releaseSeat,
  resit as resitPlayer,
  resumeTable,
  seatPlayer,
  setSittingOut,
  standPlayer,
  startHand,
  tableView,
  timeoutAction,
  type Action,
  type TableConfig,
  type TableState,
  type TableView,
} from './engine.ts';
import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from './protocol.ts';

export interface Identity {
  playerId: string;
  token: string;
  nickname: string;
}

export interface RoomOptions {
  readonly now: () => number;
  /** 一手结束后自动开下一手的延迟；null 表示使用房间配置，0 表示关闭。 */
  readonly autoStartDelayMs: number | null;
  /** 超过这个时间没有任何请求，视为离线。 */
  readonly offlineMs: number;
  /** 离线玩家轮到行动时，等待多久自动过牌/弃牌。 */
  readonly offlineActionMs: number;
}

/**
 * 一张牌桌的运行时：状态 + 长轮询监听者 + 计时器。
 *
 * 所有修改都走 apply()，统一负责通知轮询者和重排计时器，
 * 避免出现"状态变了但没人收到"或"计时器指向旧的行动者"。
 */
export class Room {
  state: TableState;

  private readonly listeners = new Set<() => void>();
  private readonly lastActionIds = new Map<string, string>();
  private readonly lastSeen = new Map<string, number>();
  private readonly options: RoomOptions;
  private actionTimer: ReturnType<typeof setTimeout> | null = null;
  private autoStartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(state: TableState, options: RoomOptions) {
    this.state = state;
    this.options = options;

    const now = this.options.now();
    for (const seat of state.seats) {
      if (seat === null) continue;
      this.lastSeen.set(seat.playerId, now);
    }
    this.arm();
  }

  get code(): string {
    return this.state.code;
  }

  view(playerId: string): TableView {
    return tableView(this.state, playerId);
  }

  /** 挂起直到版本号超过 since，或超时；返回最新视图。 */
  wait(playerId: string, since: number, timeoutMs: number): Promise<TableView> {
    this.touch(playerId);
    if (this.state.version > since) {
      return Promise.resolve(this.view(playerId));
    }
    return new Promise<TableView>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(this.view(playerId));
      };
      const listener = (): void => done();
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      this.listeners.add(listener);
    });
  }

  seat(playerId: string, seat: number, buyIn: number, nickname: string): void {
    this.touch(playerId);
    const hand = this.state.hand;
    if (hand !== null && hand.street !== 'complete') {
      throw new EngineError('HAND_IN_PROGRESS', '牌局进行中，请等本手结束再入座');
    }
    this.apply(seatPlayer(this.state, playerId, seat, buyIn, nickname));
  }

  stand(playerId: string): void {
    this.touch(playerId);
    this.apply(standPlayer(this.state, playerId));
  }

  sitOut(playerId: string, sittingOut: boolean): void {
    this.touch(playerId);
    this.apply(setSittingOut(this.state, playerId, sittingOut));
  }

  rebuy(playerId: string, amount: number): void {
    this.touch(playerId);
    this.apply(rebuyPlayer(this.state, playerId, amount));
  }

  resit(playerId: string, buyIn: number): void {
    this.touch(playerId);
    this.apply(resitPlayer(this.state, playerId, buyIn));
  }

  pause(playerId: string): void {
    this.touch(playerId);
    this.apply(pauseTable(this.state, playerId));
  }

  resume(playerId: string): void {
    this.touch(playerId);
    this.apply(resumeTable(this.state, playerId));

    // 「继续」= 直接开下一手，不再走倒计时；人不够就停在结果页。
    if (this.state.hand?.street === 'complete') {
      try {
        this.startInternal();
      } catch {
        // 人数不足等情况：保持继续后的等待状态。
      }
    }
  }

  start(playerId: string): void {
    this.touch(playerId);

    const seats = this.state.seats;
    const requester = seats.find((seat) => seat?.playerId === playerId && !seat.left);
    if (requester === undefined || requester === null) {
      throw new EngineError('NOT_SEATED', '你不在桌上');
    }

    const hostSeated = seats.find(
      (seat) => seat?.playerId === this.state.hostId && !seat.left,
    );
    const hostAvailable = hostSeated !== undefined && hostSeated !== null && !this.isOffline(this.state.hostId);
    if (this.state.hostId !== playerId && hostAvailable) {
      throw new EngineError('NOT_HOST', '只有房主可以开始牌局');
    }

    this.startInternal();
  }

  act(playerId: string, actionId: string, action: Action): void {
    this.touch(playerId);
    if (this.lastActionIds.get(playerId) === actionId) {
      // 同一个 actionId 重复提交（网络重试）：直接当作成功，不再重复扣筹码。
      return;
    }
    this.apply(actAtTable(this.state, playerId, action, this.options.now()));
    this.lastActionIds.set(playerId, actionId);
  }

  /** 记录一次来自该玩家的请求，用于判断是否离线。 */
  touch(playerId: string): void {
    this.lastSeen.set(playerId, this.options.now());
  }

  private isOffline(playerId: string): boolean {
    const seen = this.lastSeen.get(playerId);
    return seen === undefined || this.options.now() - seen > this.options.offlineMs;
  }

  /** 离座座位被新玩家顶替：先释放旧座位，再让新玩家坐进去。 */
  replaceSeat(oldPlayerId: string, newPlayerId: string, buyIn: number, nickname: string): void {
    const index = this.state.seats.findIndex(
      (seat) => seat?.playerId === oldPlayerId && seat.left,
    );
    if (index < 0) throw new EngineError('NOT_SEATED', '这个座位已经不可以顶替了');

    this.touch(newPlayerId);
    const released = releaseSeat(this.state, oldPlayerId);
    this.apply(seatPlayer(released, newPlayerId, index, buyIn, nickname));
  }

  /** 开一手：先把离线玩家坐出，再发牌。 */
  private startInternal(): void {
    let state = this.state;
    for (const seat of state.seats) {
      if (seat !== null && !seat.left && !seat.sittingOut && this.isOffline(seat.playerId)) {
        state = setSittingOut(state, seat.playerId, true);
      }
    }
    this.apply(startHand(state, this.options.now()));
  }

  dispose(): void {
    this.clearTimers();
    this.listeners.clear();
  }

  private apply(next: TableState): void {
    this.state = next;
    for (const listener of [...this.listeners]) listener();
    this.arm();
  }

  private arm(): void {
    this.clearTimers();
    const hand = this.state.hand;
    if (hand === null) return;

    if (hand.street !== 'complete' && this.state.deadline !== null) {
      const actor = hand.players.find((player) => player.seat === hand.actingSeat);
      const offline = actor !== undefined && this.isOffline(actor.id);
      const delay = offline
        ? this.options.offlineActionMs
        : Math.max(0, this.state.deadline - this.options.now());

      this.actionTimer = setTimeout(() => {
        this.actionTimer = null;
        try {
          this.apply(timeoutAction(this.state, this.options.now()));
        } catch {
          // 超时动作失败不该让进程崩掉，下一次操作会重新对齐。
        }
      }, delay);
      this.actionTimer.unref();
      return;
    }

    // 房间配置优先；测试/环境变量可强制覆盖（0 = 关闭自动开局）。
    const autoStartMs =
      this.options.autoStartDelayMs ?? this.state.config.autoStartSeconds * 1000;

    if (hand.street === 'complete' && autoStartMs > 0 && this.state.pausedBy === null) {
      this.autoStartTimer = setTimeout(() => {
        this.autoStartTimer = null;
        if (this.state.hand?.street !== 'complete') return;
        try {
          this.startInternal();
        } catch {
          // 人不够就停在结果页，等玩家手动开局。
        }
      }, autoStartMs);
      this.autoStartTimer.unref();
    }
  }

  private clearTimers(): void {
    if (this.actionTimer !== null) {
      clearTimeout(this.actionTimer);
      this.actionTimer = null;
    }
    if (this.autoStartTimer !== null) {
      clearTimeout(this.autoStartTimer);
      this.autoStartTimer = null;
    }
  }
}

/**
 * 进程内房间管理。云托管固定单实例，所以直接用 Map 就够了；
 * 重启会丢失房间，朋友局可以接受（文档里会写明）。
 */
export class RoomManager {
  private readonly rooms = new Map<string, Room>();
  private readonly identities = new Map<string, Identity>();
  private readonly options: RoomOptions;

  constructor(options: Partial<RoomOptions> = {}) {
    this.options = {
      now: options.now ?? (() => Date.now()),
      autoStartDelayMs: options.autoStartDelayMs ?? null,
      offlineMs: options.offlineMs ?? 60_000,
      offlineActionMs: options.offlineActionMs ?? 5_000,
    };
  }

  /** 已有身份必须带对 token；没有身份就新建。 */
  identify(playerId: unknown, token: unknown, nickname: string): Identity {
    if (playerId !== undefined || token !== undefined) {
      const existing = typeof playerId === 'string' ? this.identities.get(playerId) : undefined;
      if (existing === undefined || existing.token !== token) {
        throw new EngineError('INVALID_TOKEN', '身份已失效，请重新进入');
      }
      existing.nickname = nickname;
      return existing;
    }
    const identity: Identity = {
      playerId: randomUUID(),
      token: randomUUID(),
      nickname,
    };
    this.identities.set(identity.playerId, identity);
    return identity;
  }

  authenticate(playerId: unknown, token: unknown): Identity {
    const existing = typeof playerId === 'string' ? this.identities.get(playerId) : undefined;
    if (existing === undefined || existing.token !== token) {
      throw new EngineError('INVALID_TOKEN', '身份已失效，请重新进入');
    }
    return existing;
  }

  createRoom(identity: Identity, config?: Partial<TableConfig>): Room {
    const code = this.allocateCode();
    const table = createTable({
      id: code,
      code,
      hostId: identity.playerId,
      ...(config === undefined ? {} : { config }),
    });
    const seated = seatPlayer(
      table,
      identity.playerId,
      0,
      table.config.minBuyIn,
      identity.nickname,
    );
    const room = new Room(seated, this.options);
    this.rooms.set(code, room);
    return room;
  }

  joinRoom(code: string, identity: Identity): Room {
    const room = this.requireRoom(code);
    room.touch(identity.playerId);

    const existing = room.state.seats.find((entry) => entry?.playerId === identity.playerId);

    if (existing !== undefined && existing !== null) {
      // 离座的人回来：直接恢复原座位，不用重新找空位。
      if (existing.left) room.resit(identity.playerId, room.state.config.minBuyIn);
      return room;
    }

    // 牌局进行中不允许新玩家入座，先旁观，本手结束后再点入座。
    const hand = room.state.hand;
    if (hand !== null && hand.street !== 'complete') return room;

    // 有「离座」座位时优先让新玩家顶替，避免幽灵座位。
    const seats = room.state.seats;
    const leftSeat = seats.find((entry) => entry?.left === true);
    if (leftSeat !== undefined && leftSeat !== null) {
      room.replaceSeat(
        leftSeat.playerId,
        identity.playerId,
        room.state.config.minBuyIn,
        this.uniqueNickname(room, identity.nickname),
      );
      return room;
    }

    const emptySeat = seats.findIndex((entry) => entry === null);
    if (emptySeat >= 0) {
      room.seat(
        identity.playerId,
        emptySeat,
        room.state.config.minBuyIn,
        this.uniqueNickname(room, identity.nickname),
      );
    }
    return room;
  }

  requireRoom(code: string): Room {
    const room = this.rooms.get(code.toUpperCase());
    if (room === undefined) throw new EngineError('ROOM_NOT_FOUND', '房间不存在或已关闭');
    return room;
  }

  dispose(): void {
    for (const room of this.rooms.values()) room.dispose();
    this.rooms.clear();
    this.identities.clear();
  }

  private uniqueNickname(room: Room, nickname: string): string {
    const used = new Set<string>();
    for (const seat of room.state.seats) {
      if (seat !== null) used.add(seat.nickname);
    }
    if (!used.has(nickname)) return nickname;
    let suffix = 2;
    while (used.has(`${nickname}#${suffix}`)) suffix += 1;
    return `${nickname}#${suffix}`;
  }

  private allocateCode(): string {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      let code = '';
      for (let index = 0; index < ROOM_CODE_LENGTH; index += 1) {
        code += ROOM_CODE_ALPHABET.charAt(randomInt(ROOM_CODE_ALPHABET.length));
      }
      if (!this.rooms.has(code)) return code;
    }
    throw new EngineError('CODE_EXHAUSTED', '房间号分配失败，请稍后重试');
  }
}
