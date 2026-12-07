import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { EngineError, type TableConfig } from './engine.ts';

import { RoomManager, type RoomOptions } from './room.ts';

export interface ServerOptions {
  readonly now?: () => number;
  readonly autoStartDelayMs?: number;
  readonly longPollMs?: number;
  readonly offlineMs?: number;
  readonly offlineActionMs?: number;
}

const MAX_BODY_BYTES = 64 * 1024;
// 微信云托管的 callContainer 最长只能等 15 秒，服务端挂起必须留出余量。
const DEFAULT_LONG_POLL_MS = 10_000;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export function createApp(options: ServerOptions = {}): { server: Server; manager: RoomManager } {
  const manager = new RoomManager({
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.autoStartDelayMs === undefined ? {} : { autoStartDelayMs: options.autoStartDelayMs }),
    ...(options.offlineMs === undefined ? {} : { offlineMs: options.offlineMs }),
    ...(options.offlineActionMs === undefined ? {} : { offlineActionMs: options.offlineActionMs }),
  });
  const longPollMs = options.longPollMs ?? DEFAULT_LONG_POLL_MS;

  const server = createServer((request, response) => {
    void handle(request, response, manager, longPollMs);
  });

  return { server, manager };
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  manager: RoomManager,
  longPollMs: number,
): Promise<void> {
  response.setHeader('access-control-allow-origin', '*');
  response.setHeader('access-control-allow-headers', 'content-type');
  response.setHeader('access-control-allow-methods', 'POST, GET, OPTIONS');

  if (request.method === 'OPTIONS') {
    response.writeHead(204).end();
    return;
  }

  const url = new URL(request.url ?? '/', 'http://localhost');

  try {
    if (request.method === 'GET' && url.pathname === '/healthz') {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method !== 'POST') {
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
    }

    const body = await readJson(request);

    switch (url.pathname) {
      case '/api/create': {
        const nickname = requireString(body.nickname, 'nickname');
        const identity = manager.identify(body.playerId, body.token, nickname);
        const room = manager.createRoom(identity, readConfig(body.config));
        sendJson(response, 200, {
          ok: true,
          code: room.code,
          playerId: identity.playerId,
          token: identity.token,
          view: room.view(identity.playerId),
        });
        return;
      }
      case '/api/join': {
        const nickname = requireString(body.nickname, 'nickname');
        const code = requireString(body.code, 'code').toUpperCase();
        const identity = manager.identify(body.playerId, body.token, nickname);
        const room = manager.joinRoom(code, identity);
        sendJson(response, 200, {
          ok: true,
          playerId: identity.playerId,
          token: identity.token,
          view: room.view(identity.playerId),
        });
        return;
      }
      case '/api/state': {
        const { identity, room } = requireSession(manager, body);
        const since = typeof body.since === 'number' && Number.isFinite(body.since) ? body.since : 0;
        const view = await room.wait(identity.playerId, since, longPollMs);
        sendJson(response, 200, { ok: true, view });
        return;
      }
      case '/api/seat': {
        const { identity, room } = requireSession(manager, body);
        room.seat(identity.playerId, requireInt(body.seat, 'seat'), requireInt(body.buyIn, 'buyIn'), identity.nickname);
        sendJson(response, 200, { ok: true, view: room.view(identity.playerId) });
        return;
      }
      case '/api/stand': {
        const { identity, room } = requireSession(manager, body);
        room.stand(identity.playerId);
        sendJson(response, 200, { ok: true, view: room.view(identity.playerId) });
        return;
      }
      case '/api/sitout': {
        const { identity, room } = requireSession(manager, body);
        room.sitOut(identity.playerId, body.sittingOut === true);
        sendJson(response, 200, { ok: true, view: room.view(identity.playerId) });
        return;
      }
      case '/api/rebuy': {
        const { identity, room } = requireSession(manager, body);
        room.rebuy(identity.playerId, requireInt(body.amount, 'amount'));
        sendJson(response, 200, { ok: true, view: room.view(identity.playerId) });
        return;
      }
      case '/api/pause': {
        const { identity, room } = requireSession(manager, body);
        if (body.paused === true) room.pause(identity.playerId);
        else room.resume(identity.playerId);
        sendJson(response, 200, { ok: true, view: room.view(identity.playerId) });
        return;
      }
      case '/api/start': {
        const { identity, room } = requireSession(manager, body);
        room.start(identity.playerId);
        sendJson(response, 200, { ok: true, view: room.view(identity.playerId) });
        return;
      }
      case '/api/action': {
        const { identity, room } = requireSession(manager, body);
        const actionId = requireString(body.actionId, 'actionId');
        const action = readAction(body.action);
        room.act(identity.playerId, actionId, action);
        sendJson(response, 200, { ok: true, view: room.view(identity.playerId) });
        return;
      }
      default:
        throw new HttpError(404, 'NOT_FOUND', '接口不存在');
    }
  } catch (error) {
    respondError(response, error);
  }
}

function requireSession(
  manager: RoomManager,
  body: Record<string, unknown>,
): { identity: ReturnType<RoomManager['authenticate']>; room: ReturnType<RoomManager['requireRoom']> } {
  const identity = manager.authenticate(body.playerId, body.token);
  const code = requireString(body.code, 'code');
  return { identity, room: manager.requireRoom(code) };
}

function respondError(response: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) {
    sendJson(response, error.status, { ok: false, error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof EngineError) {
    const status =
      error.code === 'INVALID_TOKEN' ? 401 : error.code === 'ROOM_NOT_FOUND' ? 404 : 400;
    sendJson(response, status, { ok: false, error: { code: error.code, message: error.message } });
    return;
  }
  console.error('[dp] unhandled error', error);
  sendJson(response, 500, { ok: false, error: { code: 'INTERNAL', message: '服务端错误' } });
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(payload));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大');
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', '请求体不是合法 JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(400, 'BAD_REQUEST', `缺少参数 ${field}`);
  }
  return value.trim();
}

function requireInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new HttpError(400, 'BAD_REQUEST', `参数 ${field} 必须是整数`);
  }
  return value;
}

function readConfig(value: unknown): Partial<TableConfig> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'BAD_REQUEST', 'config 必须是对象');
  }
  return value as Partial<TableConfig>;
}

function readAction(value: unknown): { type: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin'; to?: number } {
  if (typeof value !== 'object' || value === null) {
    throw new HttpError(400, 'BAD_REQUEST', '缺少 action');
  }
  const record = value as Record<string, unknown>;
  const type = record.type;
  const allowed = ['fold', 'check', 'call', 'bet', 'raise', 'allin'];
  if (typeof type !== 'string' || !allowed.includes(type)) {
    throw new HttpError(400, 'BAD_REQUEST', '未知的动作类型');
  }
  if (record.to === undefined) {
    return { type: type as 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' };
  }
  if (typeof record.to !== 'number' || !Number.isInteger(record.to)) {
    throw new HttpError(400, 'BAD_REQUEST', 'action.to 必须是整数');
  }
  return { type: type as 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin', to: record.to };
}

export type { RoomOptions };
