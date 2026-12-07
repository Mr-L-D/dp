/**
 * 小程序 ⇄ 云托管服务的 HTTP 协议。
 *
 * 只走 POST + JSON：微信云托管的 callContainer 默认就是 POST，
 * 也省去小程序后台配置 request 合法域名的麻烦。
 *
 * 同步模型是"版本号 + 长轮询"：
 *   - 每次牌桌状态变化，服务端把 version 加一；
 *   - 客户端带着自己看到的 since 调 /api/state，服务端一直挂到
 *     version > since 或超时才返回。
 * 客户端不需要处理乱序、丢包或增量合并，整份视图直接覆盖。
 */

import type { Action, TableConfig, TableView } from '../../engine/src/index.ts';

export type { Action, TableConfig, TableView };

/** 服务端统一错误码。 */
export const ERROR_CODES = {
  INVALID_TOKEN: 'INVALID_TOKEN',
  ROOM_NOT_FOUND: 'ROOM_NOT_FOUND',
  NOT_HOST: 'NOT_HOST',
  NOT_SEATED: 'NOT_SEATED',
  NOT_IN_HAND: 'NOT_IN_HAND',
  NOT_YOUR_TURN: 'NOT_YOUR_TURN',
  INVALID_ACTION: 'INVALID_ACTION',
  BAD_REQUEST: 'BAD_REQUEST',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ApiError {
  readonly code: string;
  readonly message: string;
}

/** 创建房间：房主会被自动安排到 0 号座位，买入取最小买入。 */
export interface CreateRequest {
  readonly nickname: string;
  readonly config?: Partial<TableConfig>;
  readonly playerId?: string;
  readonly token?: string;
}

export interface CreateResponse {
  readonly ok: true;
  readonly code: string;
  readonly playerId: string;
  readonly token: string;
  readonly view: TableView;
}

/** 加入房间：有空位就自动坐下，否则以旁观身份进入。 */
export interface JoinRequest {
  readonly code: string;
  readonly nickname: string;
  readonly playerId?: string;
  readonly token?: string;
}

export interface JoinResponse {
  readonly ok: true;
  readonly playerId: string;
  readonly token: string;
  readonly view: TableView;
}

/** 之后所有请求都需要带上身份。 */
export interface AuthFields {
  readonly code: string;
  readonly playerId: string;
  readonly token: string;
}

export interface StateRequest extends AuthFields {
  /** 客户端已收到的版本号；服务端返回 version 更大的快照。 */
  readonly since: number;
}

export interface StateResponse {
  readonly ok: true;
  readonly view: TableView;
}

export interface SeatRequest extends AuthFields {
  readonly seat: number;
  readonly buyIn: number;
}

export interface ActionRequest extends AuthFields {
  /** 客户端生成，用于幂等重试。 */
  readonly actionId: string;
  readonly action: Action;
}

export interface StandRequest extends AuthFields {}

export interface SitOutRequest extends AuthFields {
  readonly sittingOut: boolean;
}

/** 两手之间补充筹码，补完总筹码不能超过单次买入上限。 */
export interface RebuyRequest extends AuthFields {
  readonly amount: number;
}

/** 一手结束后的等待期：暂停 / 继续。 */
export interface PauseRequest extends AuthFields {
  readonly paused: boolean;
}

export interface StartRequest extends AuthFields {}

export interface ViewResponse {
  readonly ok: true;
  readonly view: TableView;
}

export interface ErrorResponse {
  readonly ok: false;
  readonly error: ApiError;
}

export type ApiResponse = CreateResponse | JoinResponse | StateResponse | ViewResponse | ErrorResponse;

/** 牌桌编号字符集：去掉容易看混的 0/O、1/I。 */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;
