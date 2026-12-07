import assert from 'node:assert/strict';
import test from 'node:test';

import { legalActions } from '../src/hand.ts';
import {
  actAtTable,
  createTable,
  pauseTable,
  rebuy,
  releaseSeat,
  resit,
  resumeTable,
  seatPlayer,
  setSittingOut,
  standPlayer,
  startHand,
  tableView,
  timeoutAction,
  type TableState,
} from '../src/table.ts';

function table3(): TableState {
  let table = createTable({ id: 't1', code: 'ABC123', hostId: 'p0' });
  table = seatPlayer(table, 'p0', 0, 5000, '甲');
  table = seatPlayer(table, 'p1', 1, 5000, '乙');
  table = seatPlayer(table, 'p2', 2, 5000, '丙');
  return table;
}

test('入座后开局：按钮、盲注与行动顺序', () => {
  const table = startHand(table3(), 0);
  assert.equal(table.handNo, 1);
  assert.equal(table.status, 'playing');
  assert.equal(table.hand?.buttonSeat, 0);
  assert.equal(table.hand?.smallBlindSeat, 1);
  assert.equal(table.hand?.bigBlindSeat, 2);
  assert.equal(table.hand?.actingSeat, 0);
  assert.equal(table.deadline, 30_000);
});

test('不足两人不能开局', () => {
  let table = createTable({ id: 't2', code: 'X', hostId: 'p0' });
  table = seatPlayer(table, 'p0', 0, 5000);
  assert.throws(() => startHand(table, 0), /至少需要 2 名/);
});

test('买入超出范围会被拒绝', () => {
  const table = createTable({ id: 't3', code: 'X', hostId: 'p0' });
  assert.throws(() => seatPlayer(table, 'p0', 0, 100), /买入必须在/);
  assert.throws(() => seatPlayer(table, 'p0', 0, 999_999), /买入必须在/);
});

test('全员弃牌后结算，筹码写回座位', () => {
  let table = startHand(table3(), 0);
  table = actAtTable(table, 'p0', { type: 'fold' }, 1000);
  table = actAtTable(table, 'p1', { type: 'fold' }, 2000);

  assert.equal(table.hand?.street, 'complete');
  assert.equal(table.status, 'waiting');
  assert.equal(table.deadline, null);
  const p0 = table.seats[0]!;
  const p1 = table.seats[1]!;
  const p2 = table.seats[2]!;
  assert.equal(p0.stack, 5000);
  assert.equal(p1.stack, 4950);
  assert.equal(p2.stack, 5050);
});

test('下一手按钮顺时针移动', () => {
  let table = startHand(table3(), 0);
  table = actAtTable(table, 'p0', { type: 'fold' }, 1000);
  table = actAtTable(table, 'p1', { type: 'fold' }, 2000);
  table = startHand(table, 3000);

  assert.equal(table.handNo, 2);
  assert.equal(table.hand?.buttonSeat, 1);
  assert.equal(table.hand?.smallBlindSeat, 2);
  assert.equal(table.hand?.bigBlindSeat, 0);
});

test('底牌只对本人可见，其他人是 null', () => {
  const table = startHand(table3(), 0);
  const view = tableView(table, 'p1');
  const seat0 = view.seats.find((entry) => entry.seat === 0)!;
  const seat1 = view.seats.find((entry) => entry.seat === 1)!;

  assert.equal(seat0.cards, null);
  assert.equal(seat1.cards?.length, 2);
  assert.equal(view.you.seat, 1);
  assert.equal(view.you.cards.length, 2);
  assert.equal(view.you.actions, null, '还没轮到乙行动');

  const actorView = tableView(table, 'p0');
  assert.equal(actorView.you.actions?.canCall, true);
});

test('摊牌后公开未弃牌玩家的底牌', () => {
  let table = createTable({ id: 't4', code: 'X', hostId: 'p0' });
  table = seatPlayer(table, 'p0', 0, 5000);
  table = seatPlayer(table, 'p1', 1, 5000);
  table = startHand(table, 0);

  let guard = 0;
  while (table.hand !== null && table.hand.street !== 'complete') {
    guard += 1;
    assert.ok(guard < 50);
    const seat = table.hand.actingSeat!;
    const player = table.hand.players.find((entry) => entry.seat === seat)!;
    const legal = legalActions(table.hand, seat);
    table = actAtTable(table, player.id, legal.canCheck ? { type: 'check' } : { type: 'call' }, 0);
  }

  const view = tableView(table, 'p0');
  assert.equal(view.result?.type, 'showdown');
  for (const seat of view.seats) {
    assert.equal(seat.cards?.length, 2, `座位 ${seat.seat} 的底牌应该已公开`);
  }
});

test('牌局进行中可以入座，但不参与当前手', () => {
  let table = startHand(table3(), 0);
  table = seatPlayer(table, 'p3', 3, 5000, '丁');
  assert.equal(table.hand?.players.length, 3);
  assert.equal(table.seats[3]?.playerId, 'p3');
  assert.equal(tableView(table, 'p3').you.actions, null);
});

test('牌局中离座延迟到手牌结束，结束后保留离座座位', () => {
  let table = startHand(table3(), 0);
  table = actAtTable(table, 'p0', { type: 'fold' }, 0);
  table = standPlayer(table, 'p1');
  assert.notEqual(table.seats[1], null, '本手还没结束，座位应保留');
  assert.equal(table.seats[1]?.left, false);

  table = actAtTable(table, 'p1', { type: 'fold' }, 0);
  assert.equal(table.seats[1]?.left, true, '手牌结束后标记离座');
  assert.equal(table.seats[1]?.stack, 0);
});

test('离座后座位保留但不发牌，不足两人时暂停', () => {
  let table = standPlayer(table3(), 'p2');
  assert.equal(table.seats[2]?.left, true);
  assert.equal(tableView(table, 'p0').needPlayers, false);

  table = standPlayer(table, 'p1');
  assert.equal(tableView(table, 'p0').needPlayers, true, '只剩一人时暂停');
  assert.throws(() => startHand(table, 0), /至少需要 2 名/);
});

test('离座后可以回到原座位', () => {
  let table = standPlayer(table3(), 'p1');
  table = resit(table, 'p1', 4000);
  const seat = table.seats[1]!;
  assert.equal(seat.left, false);
  assert.equal(seat.sittingOut, false);
  assert.equal(seat.stack, 4000);
  assert.equal(seat.buyInTotal, 9000, '初始 5000 + 重新买入 4000');
});

test('有筹码时不能补码', () => {
  assert.throws(() => rebuy(table3(), 'p0', 1000), /还有筹码/);
});

test('牌局进行中不能补码', () => {
  const table = startHand(table3(), 0);
  assert.throws(() => rebuy(table, 'p0', 500), /等这一手结束/);
});

test('筹码归零后补码，累计买入，旧快照不覆盖补码', () => {
  let table = createTable({ id: 't-rebuy', code: 'RB', hostId: 'a' });
  table = seatPlayer(table, 'a', 0, 4000, 'A');
  table = seatPlayer(table, 'b', 1, 4000, 'B');

  // 直接构造归零状态，避免全下结果随机（可能平分底池）。
  const seatA = table.seats[0]!;
  seatA.stack = 0;

  table = rebuy(table, seatA.playerId, 4000);
  const after = table.seats.find((seat) => seat?.playerId === seatA.playerId)!;
  assert.equal(after.stack, 4000);
  assert.equal(after.buyInTotal, 8000);

  table = startHand(table, 0);
  const played = table.hand?.players.find((player) => player.id === seatA.playerId);
  assert.ok(played);
  assert.equal(
    played.stack + played.committed,
    4000,
    '开下一手时不能用旧快照覆盖补码（盲注会从 stack 移到 committed）',
  );
});

test('超时自动弃牌', () => {
  let table = startHand(table3(), 0);
  const before = table;
  table = timeoutAction(table, 1000);
  assert.deepEqual(table, before, '未到点不应动作');

  table = timeoutAction(table, 30_001);
  assert.equal(table.hand?.players.find((entry) => entry.id === 'p0')?.folded, true);
  assert.equal(table.hand?.actingSeat, 1);
});

test('坐出玩家不参与下一手', () => {
  let table = setSittingOut(table3(), 'p2', true);
  table = startHand(table, 0);
  assert.equal(table.hand?.players.length, 2);
  assert.equal(table.hand?.buttonSeat, 0);
});

test('下一手倒计时默认 10 秒，可按房间配置', () => {
  assert.equal(createTable({ id: 't-auto', code: 'AU', hostId: 'a' }).config.autoStartSeconds, 10);
  assert.equal(
    createTable({ id: 't-auto', code: 'AU', hostId: 'a', config: { autoStartSeconds: 7 } }).config
      .autoStartSeconds,
    7,
  );
  assert.throws(
    () => createTable({ id: 't-auto', code: 'AU', hostId: 'a', config: { autoStartSeconds: 2 } }),
    /至少 3 秒/,
  );
});

test('房主离座后自动转给下一个在座玩家', () => {
  const table = standPlayer(table3(), 'p0');
  assert.notEqual(table.hostId, 'p0');
  assert.equal(table.hostId, 'p1');
});

test('离座座位可以释放给新玩家', () => {
  let table = standPlayer(table3(), 'p1');
  table = releaseSeat(table, 'p1');
  assert.equal(table.seats[1], null);

  table = seatPlayer(table, 'p9', 1, 4000, '新玩家');
  assert.equal(table.seats[1]?.playerId, 'p9');
});

test('一手结束后可以暂停与继续，开局会清除暂停', () => {
  let table = table3();
  assert.throws(() => pauseTable(table, 'p0'), /只能在一手结束后/);

  table = startHand(table, 0);
  table = actAtTable(table, 'p0', { type: 'fold' }, 0);
  table = actAtTable(table, 'p1', { type: 'fold' }, 0);

  table = pauseTable(table, 'p1');
  assert.equal(table.pausedBy, 'p1');
  assert.equal(tableView(table, 'p0').pausedBy, 'p1');

  table = resumeTable(table, 'p0');
  assert.equal(table.pausedBy, null);

  table = pauseTable(table, 'p0');
  table = startHand(table, 0);
  assert.equal(table.pausedBy, null, '开局会清除暂停');
});
