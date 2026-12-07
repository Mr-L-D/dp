/**
 * 本机战绩：只保留最近 10 场（按房间算）。
 * 数据结构固定，后面迁到云数据库时可以原样上传。
 */
const KEY = 'dp.stats';
const LIMIT = 10;

function load() {
  const list = wx.getStorageSync(KEY);
  return Array.isArray(list) ? list : [];
}

function save(list) {
  wx.setStorageSync(KEY, list.slice(0, LIMIT));
}

/** 每次收到牌桌快照时更新当前这场。 */
function update(input) {
  if (!input || !input.code) return;
  const list = load();
  const now = Date.now();
  let record = list.find(function (item) {
    return item.code === input.code;
  });

  if (!record) {
    record = {
      code: input.code,
      startAt: now,
      initialStack: input.stack,
      initialBuyIn: input.buyInTotal,
    };
    list.unshift(record);
  }

  record.ts = now;
  record.buyInTotal = input.buyInTotal;
  record.finalStack = input.stack;
  record.hands = input.hands;
  record.status = 'playing';

  list.sort(function (a, b) {
    return (b.ts || 0) - (a.ts || 0);
  });
  save(list);
}

/** 主动离座时标记这场结束。 */
function finish(code) {
  if (!code) return;
  const list = load();
  const record = list.find(function (item) {
    return item.code === code;
  });
  if (!record) return;
  record.status = 'done';
  record.ts = Date.now();
  save(list);
}

module.exports = {
  load: load,
  update: update,
  finish: finish,
};
