import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp, type ServerOptions } from '../src/server.ts';

interface TestApp {
  base: string;
  close: () => Promise<void>;
}

interface Identity {
  playerId: string;
  token: string;
}

async function bootstrap(overrides: ServerOptions = {}): Promise<TestApp> {
  const { server, manager } = createApp({
    autoStartDelayMs: 0,
    longPollMs: 1500,
    ...overrides,
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: async () => {
      manager.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function post(
  app: TestApp,
  path: string,
  body: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${app.base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json()) as Record<string, unknown>;
  return { status: response.status, data };
}

test('完整流程：建房、加入、开局、行动、长轮询', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    assert.equal(created.status, 200);
    assert.equal(created.data.ok, true);

    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };
    assert.equal(code.length, 6);
    const hostView = created.data.view as { seats: unknown[]; you: { actions: unknown } };
    assert.equal(hostView.seats.length, 1);
    assert.equal(hostView.you.actions, null);

    const joined = await post(app, '/api/join', { code, nickname: '乙' });
    assert.equal(joined.status, 200);
    const guest: Identity = {
      playerId: joined.data.playerId as string,
      token: joined.data.token as string,
    };
    const guestView = joined.data.view as { seats: unknown[]; you: { actions: unknown } };
    assert.equal(guestView.seats.length, 2);
    assert.equal(guestView.you.actions, null);

    const started = await post(app, '/api/start', { code, ...host });
    assert.equal(started.status, 200);
    const startView = started.data.view as {
      street: string;
      version: number;
      you: { actions: { canCall: boolean } | null };
    };
    assert.equal(startView.street, 'preflop');
    assert.equal(startView.you.actions?.canCall, true);

    const since = startView.version;
    const pending = post(app, '/api/state', { code, ...guest, since });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const acted = await post(app, '/api/action', {
      code,
      ...host,
      actionId: 'act-1',
      action: { type: 'call' },
    });
    assert.equal(acted.status, 200);

    const polled = await pending;
    assert.equal(polled.status, 200);
    const polledView = polled.data.view as { version: number };
    assert.ok(polledView.version > since, '长轮询应该在同桌状态变化后立即返回');
  } finally {
    await app.close();
  }
});

test('身份错误返回 401，房间不存在返回 404', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const playerId = created.data.playerId as string;

    const badToken = await post(app, '/api/state', {
      code,
      playerId,
      token: 'wrong',
      since: 0,
    });
    assert.equal(badToken.status, 401);
    assert.equal((badToken.data.error as { code: string }).code, 'INVALID_TOKEN');

    const missing = await post(app, '/api/join', { code: 'ZZZZZZ', nickname: '乙' });
    assert.equal(missing.status, 404);
  } finally {
    await app.close();
  }
});

test('同一个 actionId 重复提交是幂等的', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };
    await post(app, '/api/join', { code, nickname: '乙' });
    await post(app, '/api/start', { code, ...host });

    const first = await post(app, '/api/action', {
      code,
      ...host,
      actionId: 'same-id',
      action: { type: 'call' },
    });
    assert.equal(first.status, 200);
    const firstVersion = (first.data.view as { version: number }).version;

    const retry = await post(app, '/api/action', {
      code,
      ...host,
      actionId: 'same-id',
      action: { type: 'call' },
    });
    assert.equal(retry.status, 200, '重试不应报错');
    assert.equal((retry.data.view as { version: number }).version, firstVersion, '重试不应再次扣筹码');
  } finally {
    await app.close();
  }
});

test('补码接口：有筹码时拒绝补码', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };

    const denied = await post(app, '/api/rebuy', { code, ...host, amount: 500 });
    assert.equal(denied.status, 400);
    assert.equal(
      (denied.data.error as { code: string }).code,
      'CHIPS_REMAIN',
      '还有筹码时不应该允许补码',
    );
  } finally {
    await app.close();
  }
});

test('同名玩家自动加后缀，避免都叫「玩家」', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '玩家' });
    const code = created.data.code as string;
    await post(app, '/api/join', { code, nickname: '玩家' });

    const state = await post(app, '/api/state', {
      code,
      playerId: created.data.playerId,
      token: created.data.token,
      since: 0,
    });
    const seats = (state.data.view as { seats: Array<{ nickname: string }> }).seats;
    assert.deepEqual(
      seats.map((seat) => seat.nickname),
      ['玩家', '玩家#2'],
    );
  } finally {
    await app.close();
  }
});

test('离座后重新加入会回到原座位', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };
    await post(app, '/api/join', { code, nickname: '乙' });

    const stood = await post(app, '/api/stand', { code, ...host });
    assert.equal(stood.status, 200);
    const afterStand = stood.data.view as { seats: Array<{ left: boolean; stack: number }> };
    assert.equal(afterStand.seats[0]?.left, true, '离座后座位保留');
    assert.equal(afterStand.seats[0]?.stack, 0);

    const back = await post(app, '/api/join', { code, ...host, nickname: '甲' });
    assert.equal(back.status, 200);
    const view = back.data.view as { seats: Array<{ left: boolean; stack: number }> };
    assert.equal(view.seats[0]?.left, false, '重新加入应回到原座位');
    assert.equal(view.seats[0]?.stack, 4000);
  } finally {
    await app.close();
  }
});

test('可以在一手结束后暂停和继续', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };
    const joined = await post(app, '/api/join', { code, nickname: '乙' });
    const guest: Identity = {
      playerId: joined.data.playerId as string,
      token: joined.data.token as string,
    };

    await post(app, '/api/start', { code, ...host });
    // 单挑时按钮先行动，弃牌直接结束本手。
    await post(app, '/api/action', {
      code,
      ...host,
      actionId: 'fold-for-pause',
      action: { type: 'fold' },
    });

    const paused = await post(app, '/api/pause', { code, ...guest, paused: true });
    assert.equal(paused.status, 200);
    assert.equal((paused.data.view as { pausedBy: string | null }).pausedBy, guest.playerId);

    const resumed = await post(app, '/api/pause', { code, ...host, paused: false });
    assert.equal(resumed.status, 200);
    assert.equal((resumed.data.view as { pausedBy: string | null }).pausedBy, null);
  } finally {
    await app.close();
  }
});

test('牌局进行中不能入座，本手结束后可以', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };
    await post(app, '/api/join', { code, nickname: '乙' });
    await post(app, '/api/start', { code, ...host });

    // 第三人中途加入：只能旁观，不能占座。
    const late = await post(app, '/api/join', { code, nickname: '丙' });
    const lateId = late.data.playerId as string;
    const lateToken = late.data.token as string;
    assert.equal((late.data.view as { you: { seat: number | null } }).you.seat, null);

    const denied = await post(app, '/api/seat', {
      code,
      playerId: lateId,
      token: lateToken,
      seat: 2,
      buyIn: 4000,
    });
    assert.equal(denied.status, 400);
    assert.equal((denied.data.error as { code: string }).code, 'HAND_IN_PROGRESS');

    // 房主弃牌结束本手，再入座就成功了。
    await post(app, '/api/action', {
      code,
      ...host,
      actionId: 'fold-to-end',
      action: { type: 'fold' },
    });
    const seated = await post(app, '/api/seat', {
      code,
      playerId: lateId,
      token: lateToken,
      seat: 2,
      buyIn: 4000,
    });
    assert.equal(seated.status, 200);
    assert.equal((seated.data.view as { you: { seat: number | null } }).you.seat, 2);
  } finally {
    await app.close();
  }
});

test('离座座位会被下一个加入的玩家顶替', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };
    await post(app, '/api/join', { code, nickname: '乙' });
    await post(app, '/api/stand', { code, ...host });

    const third = await post(app, '/api/join', { code, nickname: '丙' });
    const thirdId = third.data.playerId as string;
    const view = third.data.view as {
      seats: Array<{ seat: number; playerId: string; left: boolean; nickname: string }>;
    };

    const seat0 = view.seats.find((seat) => seat.seat === 0);
    assert.ok(seat0, '0 号位应该还在');
    assert.equal(seat0.playerId, thirdId, '离座座位应该被新玩家顶替');
    assert.equal(seat0.left, false);
    assert.equal(seat0.nickname, '丙');
  } finally {
    await app.close();
  }
});

test('离线玩家会在下一手开始前自动坐出', async () => {
  const app = await bootstrap({ offlineMs: 40, offlineActionMs: 20 });
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };
    const joinedA = await post(app, '/api/join', { code, nickname: '乙' });
    const a: Identity = {
      playerId: joinedA.data.playerId as string,
      token: joinedA.data.token as string,
    };
    await post(app, '/api/join', { code, nickname: '丙' });

    // 丙不再发请求，甲和乙保持活跃。
    await new Promise((resolve) => setTimeout(resolve, 80));
    await post(app, '/api/state', { code, ...host, since: 0 });
    await post(app, '/api/state', { code, ...a, since: 0 });

    const started = await post(app, '/api/start', { code, ...host });
    assert.equal(started.status, 200);
    const seats = (started.data.view as {
      seats: Array<{ nickname: string; sittingOut: boolean; inHand: boolean }>;
    }).seats;

    const bing = seats.find((seat) => seat.nickname === '丙');
    assert.ok(bing);
    assert.equal(bing.sittingOut, true, '离线玩家应该被坐出');
    assert.equal(bing.inHand, false);

    const yi = seats.find((seat) => seat.nickname === '乙');
    assert.equal(yi?.inHand, true, '活跃玩家正常参与');
  } finally {
    await app.close();
  }
});

test('非房主不能开局', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const joined = await post(app, '/api/join', { code, nickname: '乙' });
    const guest: Identity = {
      playerId: joined.data.playerId as string,
      token: joined.data.token as string,
    };
    const result = await post(app, '/api/start', { code, ...guest });
    assert.equal(result.status, 400);
    assert.equal((result.data.error as { code: string }).code, 'NOT_HOST');
  } finally {
    await app.close();
  }
});

test('长轮询超时返回当前版本，不报错', async () => {
  const app = await bootstrap({ longPollMs: 200 });
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Identity = {
      playerId: created.data.playerId as string,
      token: created.data.token as string,
    };
    const version = (created.data.view as { version: number }).version;

    const started = Date.now();
    const result = await post(app, '/api/state', { code, ...host, since: version });
    const elapsed = Date.now() - started;

    assert.equal(result.status, 200);
    assert.equal((result.data.view as { version: number }).version, version);
    assert.ok(elapsed >= 150, `应挂起到超时，实际 ${elapsed}ms`);
    assert.ok(elapsed < 3000, `不应挂太久，实际 ${elapsed}ms`);
  } finally {
    await app.close();
  }
});
