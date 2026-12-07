import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp, type ServerOptions } from '../src/server.ts';

interface TestApp {
  base: string;
  close: () => Promise<void>;
}

interface Player {
  id: string;
  token: string;
}

interface SeatView {
  seat: number;
  playerId: string;
  stack: number;
  inHand: boolean;
}

interface HandView {
  street: string;
  actingSeat: number | null;
  buttonSeat: number;
  handNo: number;
  version: number;
  pot: number;
  seats: SeatView[];
}

async function bootstrap(overrides: ServerOptions = {}): Promise<TestApp> {
  const { server, manager } = createApp({ autoStartDelayMs: 0, longPollMs: 1000, ...overrides });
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
  return { status: response.status, data: (await response.json()) as Record<string, unknown> };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function handOf(data: Record<string, unknown>): HandView {
  return data.view as unknown as HandView;
}

function chipsOf(view: HandView): number {
  return view.seats.reduce((sum, seat) => sum + seat.stack, 0);
}

/** 当前行动者一直全下，直到本手结束。 */
async function playAllIn(
  app: TestApp,
  code: string,
  players: readonly Player[],
  start: HandView,
): Promise<HandView> {
  let view = start;
  let guard = 0;
  while (view.street !== 'complete') {
    guard += 1;
    assert.ok(guard < 20, '本手没有在合理步数内结束');
    const seat = view.seats.find((entry) => entry.seat === view.actingSeat);
    assert.ok(seat, '有牌局进行中但没有行动者');
    const player = players.find((entry) => entry.id === seat.playerId);
    assert.ok(player, `座位上找不到玩家 ${seat.playerId}`);

    const result = await post(app, '/api/action', {
      code,
      playerId: player.id,
      token: player.token,
      actionId: `allin-${guard}-${seat.seat}`,
      action: { type: 'allin' },
    });
    assert.equal(result.status, 200, `全下失败：${JSON.stringify(result.data)}`);
    view = handOf(result.data);
  }
  return view;
}

test('三人数手：全下、破产、补码、按钮轮转', async () => {
  const app = await bootstrap();
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const players: Player[] = [
      { id: created.data.playerId as string, token: created.data.token as string },
    ];

    for (const nickname of ['乙', '丙']) {
      const joined = await post(app, '/api/join', { code, nickname });
      assert.equal(joined.status, 200);
      players.push({
        id: joined.data.playerId as string,
        token: joined.data.token as string,
      });
    }

    const started = await post(app, '/api/start', {
      code,
      playerId: players[0]!.id,
      token: players[0]!.token,
    });
    const firstHand = handOf(started.data);
    assert.equal(firstHand.seats.length, 3);
    assert.equal(chipsOf(firstHand) + firstHand.pot, 12000, '三人各 4000，盲注已进池');

    const finished = await playAllIn(app, code, players, firstHand);
    assert.equal(finished.street, 'complete');
    assert.equal(chipsOf(finished), 12000, '结算后筹码守恒');

    // 三人全下后可能有人平分底池，所以只要求至少一人出局。
    const winners = finished.seats.filter((seat) => seat.stack > 0);
    const busted = finished.seats.filter((seat) => seat.stack === 0);
    assert.ok(winners.length >= 1, '至少应该有一人赢');
    assert.ok(busted.length >= 1, '三人全下后至少一人出局');

    // 只剩一人有筹码时不能开局。
    if (winners.length === 1) {
      const blocked = await post(app, '/api/start', {
        code,
        playerId: players[0]!.id,
        token: players[0]!.token,
      });
      assert.equal(blocked.status, 400);
      assert.equal((blocked.data.error as { code: string }).code, 'NOT_ENOUGH_PLAYERS');
    }

    // 两个破产玩家各自补码回到 2000。
    for (const seat of busted) {
      const player = players.find((entry) => entry.id === seat.playerId);
      assert.ok(player);
      const rebought = await post(app, '/api/rebuy', {
        code,
        playerId: player.id,
        token: player.token,
        amount: 2000,
      });
      assert.equal(rebought.status, 200, `补码失败：${JSON.stringify(rebought.data)}`);
    }

    const second = await post(app, '/api/start', {
      code,
      playerId: players[0]!.id,
      token: players[0]!.token,
    });
    assert.equal(second.status, 200, `补码后应能开局：${JSON.stringify(second.data)}`);
    const secondHand = handOf(second.data);
    assert.equal(secondHand.seats.filter((seat) => seat.inHand).length, 3);
    assert.equal(secondHand.handNo, 2);
    assert.equal(
      secondHand.buttonSeat,
      (firstHand.buttonSeat + 1) % 3,
      '按钮应该移到下一个座位',
    );
  } finally {
    await app.close();
  }
});

test('一手结束后自动开下一手', async () => {
  const app = await bootstrap({ autoStartDelayMs: 60 });
  try {
    const created = await post(app, '/api/create', { nickname: '甲' });
    const code = created.data.code as string;
    const host: Player = {
      id: created.data.playerId as string,
      token: created.data.token as string,
    };
    const joined = await post(app, '/api/join', { code, nickname: '乙' });

    const started = await post(app, '/api/start', {
      code,
      playerId: host.id,
      token: host.token,
    });
    const hand = handOf(started.data);
    assert.equal(hand.street, 'preflop');

    // 单挑时按钮先行动，弃牌直接结束本手。
    const actor = hand.seats.find((seat) => seat.seat === hand.actingSeat);
    assert.ok(actor);
    const folded = await post(app, '/api/action', {
      code,
      playerId: actor.playerId,
      token: actor.playerId === host.id ? host.token : (joined.data.token as string),
      actionId: 'fold-1',
      action: { type: 'fold' },
    });
    assert.equal(handOf(folded.data).street, 'complete');

    await sleep(250);
    const latest = await post(app, '/api/state', {
      code,
      playerId: host.id,
      token: host.token,
      since: 0,
    });
    const view = handOf(latest.data);
    assert.equal(view.handNo, 2, '应该已经自动开始第二手');
    assert.equal(view.street, 'preflop');
  } finally {
    await app.close();
  }
});
