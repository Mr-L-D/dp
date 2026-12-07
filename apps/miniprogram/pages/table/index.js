const api = require('../../utils/api.js');
const presentModule = require('../../utils/present.js');
const statsStore = require('../../utils/stats.js');
const toast = require('../../utils/toast.js');

const present = presentModule.present;
const chips = presentModule.chips;

function nextActionId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

Page({
  data: {
    code: '',
    view: null,
    others: [],
    mine: null,
    board: [],
    emptySlots: [0, 1, 2, 3, 4],
    potText: '0',
    streetText: '等待开局',
    blindText: '',
    handNo: 0,
    myTurn: false,
    legal: {},
    canRaise: false,
    canStart: false,
    isHost: false,
    callText: '0',
    hint: '',
    resultText: '',
    countdown: 0,
    raiseOpen: false,
    raiseMin: 0,
    raiseMax: 0,
    raiseValue: 0,
    raiseStep: 1,
    halfPotTo: 0,
    potTo: 0,
    potGain: '',
    nextHandIn: 0,
    logOpen: true,
    lastActionText: '',
    moreOpen: false,
    rulesOpen: false,
    actionLog: [],
    logScrollInto: '',
    toastMessage: '',
    toastType: 'error',
    fabLeft: 0,
    fabTop: 0,
  },

  showToast(message, type) {
    toast.show(this, message, type);
  },

  initFab() {
    const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
    this._winInfo = info;
    const rpx = info.windowWidth / 750;
    const size = 100 * rpx;
    const saved = wx.getStorageSync('dp.fabPos');

    let left;
    let top;
    if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
      left = Math.min(Math.max(saved.left, 0), info.windowWidth - size);
      top = Math.min(Math.max(saved.top, 0), info.windowHeight - size);
    } else {
      left = info.windowWidth - size - 24 * rpx;
      top = info.windowHeight - size - 190 * rpx;
    }
    this.setData({ fabLeft: left, fabTop: top });
  },

  onFabStart(event) {
    const touch = event.touches[0];
    this._fabStart = {
      x: touch.clientX,
      y: touch.clientY,
      left: this.data.fabLeft,
      top: this.data.fabTop,
      moved: false,
    };
  },

  onFabMove(event) {
    if (!this._fabStart) return;
    const touch = event.touches[0];
    const dx = touch.clientX - this._fabStart.x;
    const dy = touch.clientY - this._fabStart.y;
    if (Math.abs(dx) + Math.abs(dy) > 6) this._fabStart.moved = true;

    const info =
      this._winInfo || (wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync());
    const size = (100 * info.windowWidth) / 750;
    const left = Math.min(Math.max(this._fabStart.left + dx, 0), info.windowWidth - size);
    const top = Math.min(Math.max(this._fabStart.top + dy, 0), info.windowHeight - size);
    this.setData({ fabLeft: left, fabTop: top });
  },

  onFabEnd() {
    if (!this._fabStart) return;
    const moved = this._fabStart.moved;
    this._fabStart = null;

    if (moved) {
      wx.setStorageSync('dp.fabPos', { left: this.data.fabLeft, top: this.data.fabTop });
    } else {
      this.openMore();
    }
  },

  onLoad(query) {
    this._closed = false;
    this._visible = false;
    this._inflight = false;
    this._busy = false;
    this._logEntries = [];
    this._statSig = '';

    const code = query && query.code ? String(query.code).toUpperCase() : '';
    if (!code) {
      wx.reLaunch({ url: '/pages/home/index' });
      return;
    }
    // 记住当前牌桌，掉线重开小程序后可以在首页一键回来。
    wx.setStorageSync('dp.lastCode', code);
    wx.setNavigationBarTitle({ title: code + ' 牌桌' });
    this.setData({ code: code });
    this.initFab();
  },

  onShow() {
    this._visible = true;
    this.poll();
    this.startTick();
  },

  onHide() {
    this._visible = false;
  },

  onUnload() {
    this._closed = true;
    if (this._pollTimer) clearTimeout(this._pollTimer);
    if (this._tickTimer) clearInterval(this._tickTimer);
    if (this._gainTimer) clearTimeout(this._gainTimer);
    if (this._lossTimer) clearTimeout(this._lossTimer);
    if (this._potGainTimer) clearTimeout(this._potGainTimer);
  },

  /** 长轮询：一次只挂一个请求，回来立刻再挂下一个。 */
  poll() {
    if (this._closed || !this._visible || this._inflight) return;
    this._inflight = true;

    const code = this.data.code;
    const since = this.data.view ? this.data.view.version : 0;

    api
      .state({ code: code, since: since })
      .then((res) => {
        this._inflight = false;
        if (this._closed) return;
        this._pollError = '';
        this.apply(res.view);
        this.poll();
      })
      .catch((error) => {
        this._inflight = false;
        if (this._closed) return;
        if (error.code === 'TIMEOUT') {
          // 长轮询到点没消息：正常，立刻续下一轮，不算错误。
          this.poll();
          return;
        }
        if (error.code === 'INVALID_TOKEN' || error.status === 401) {
          api.clearIdentity();
          wx.reLaunch({ url: '/pages/home/index' });
          return;
        }
        const message = error.message || '连接中断，正在重试';
        if (this._pollError !== message) {
          this._pollError = message;
          this.showToast(message);
        }
        this._pollTimer = setTimeout(() => this.poll(), 1500);
      });
  },

  apply(view) {
    const previous = this.data.view;
    // 动作响应和长轮询可能带回同一个版本，重复渲染会把刚出现的动效立刻覆盖掉。
    if (previous && previous.version === view.version) return;

    const display = present(view);
    const wasMyTurn = this.data.myTurn;

    // 暂停时停掉倒计时；继续或刚结束一手时重新开始 5 秒。
    if (view.pausedBy) {
      this._nextHandAt = 0;
    } else if (
      view.street === 'complete' &&
      (!previous || previous.street !== 'complete' || previous.pausedBy)
    ) {
      const delay = (view.config.autoStartSeconds || 10) * 1000;
      this._nextHandAt = Date.now() + delay;
    } else if (view.street !== 'complete') {
      this._nextHandAt = 0;
    }

    // 只在两手之间比较筹码：补码/回座时冒 "+N"，赢池的那一下不算，
    // 否则会把"底池金额"当成净收益，反而误导。
    const betweenHands = previous !== null && previous.status === 'waiting' && view.status === 'waiting';
    if (previous && betweenHands) {
      const before = {};
      (previous.seats || []).forEach((seat) => {
        before[seat.seat] = seat.stack;
      });
      let gained = false;
      display.players.forEach((player) => {
        const old = before[player.seat];
        if (typeof old === 'number' && player.stack > old) {
          player.gain = chips(player.stack - old);
          gained = true;
        }
      });
      if (gained) this.scheduleGainClear();
    }

    // 牌局进行中：筹码减少 → 座位冒 "-N"；底池增加 → 底池冒 "+N"。
    if (previous && previous.status === 'playing' && view.status === 'playing') {
      const before = {};
      (previous.seats || []).forEach((seat) => {
        before[seat.seat] = seat.stack;
      });

      let lost = false;
      display.players.forEach((player) => {
        const old = before[player.seat];
        if (typeof old === 'number' && player.stack < old) {
          player.loss = chips(old - player.stack);
          lost = true;
        }
      });
      if (lost) this.scheduleLossClear();

      const potBefore = previous.pot || 0;
      const potNow = view.pot || 0;
      if (potNow > potBefore) {
        this.setData({ potGain: chips(potNow - potBefore) });
        this.schedulePotGainClear();
      }
    }

    display.view = view;
    display.raiseStep = Math.max(1, view.config.smallBlind);
    this.buildLog(previous, view);
    display.actionLog = this._logEntries;
    display.logScrollInto = this._logEntries.length
      ? 'log-' + this._logEntries[this._logEntries.length - 1].id
      : '';

    let lastActionText = '';
    for (let index = this._logEntries.length - 1; index >= 0; index -= 1) {
      const entry = this._logEntries[index];
      if (entry.kind === 'street') continue;
      const name = entry.name && entry.name.length > 3 ? entry.name.slice(0, 3) : entry.name;
      lastActionText =
        (name ? name + ' ' : '') + entry.action + (entry.amount ? ' ' + entry.amount : '');
      break;
    }
    display.lastActionText = lastActionText;

    if (view.you.seat !== null) {
      const selfSeat = (view.seats || []).find((seat) => seat.playerId === view.you.playerId);
      if (selfSeat) {
        const signature =
          view.code + '|' + selfSeat.stack + '|' + (selfSeat.buyInTotal || 0) + '|' + (view.handNo || 0);
        if (this._statSig !== signature) {
          this._statSig = signature;
          statsStore.update({
            code: view.code,
            stack: selfSeat.stack,
            buyInTotal: selfSeat.buyInTotal || 0,
            hands: view.handNo || 0,
          });
        }
      }
    }

    this.setData(display);
    if (!wasMyTurn && display.myTurn) {
      try {
        wx.vibrateShort({ type: 'light' });
      } catch (error) {
        // 部分环境不支持震动，忽略即可
      }
    }
    this.startTick();
  },

  scheduleGainClear() {
    if (this._gainTimer) clearTimeout(this._gainTimer);
    this._gainTimer = setTimeout(() => {
      this._gainTimer = null;
      const players = (this.data.players || []).map((player) =>
        player.gain ? Object.assign({}, player, { gain: '' }) : player,
      );
      this.setData({ players: players });
    }, 1700);
  },

  scheduleLossClear() {
    if (this._lossTimer) clearTimeout(this._lossTimer);
    this._lossTimer = setTimeout(() => {
      this._lossTimer = null;
      const players = (this.data.players || []).map((player) =>
        player.loss ? Object.assign({}, player, { loss: '' }) : player,
      );
      this.setData({ players: players });
    }, 1400);
  },

  schedulePotGainClear() {
    if (this._potGainTimer) clearTimeout(this._potGainTimer);
    this._potGainTimer = setTimeout(() => {
      this._potGainTimer = null;
      this.setData({ potGain: '' });
    }, 1400);
  },

  startTick() {
    if (this._tickTimer) return;
    this._tickTimer = setInterval(() => this.tick(), 1000);
    this.tick();
  },

  tick() {
    const view = this.data.view;
    if (!view || !view.deadline) {
      if (this.data.countdown !== 0) this.setData({ countdown: 0 });
    } else {
      const left = Math.max(0, Math.ceil((view.deadline - Date.now()) / 1000));
      if (left !== this.data.countdown) this.setData({ countdown: left });
    }

    if (
      this._nextHandAt &&
      view &&
      view.street === 'complete' &&
      !view.needPlayers &&
      !view.pausedBy
    ) {
      const left = Math.max(0, Math.ceil((this._nextHandAt - Date.now()) / 1000));
      if (left !== this.data.nextHandIn) this.setData({ nextHandIn: left });
    } else if (this.data.nextHandIn !== 0) {
      this.setData({ nextHandIn: 0 });
    }
  },

  sendAction(action) {
    if (this._busy) return;
    this._busy = true;
    api
      .action({ code: this.data.code, actionId: nextActionId(), action: action })
      .then((res) => {
        this.apply(res.view);
      })
      .catch((error) => {
        this.showToast(error.message || '操作失败');
      })
      .then(() => {
        this._busy = false;
      });
  },

  onFold() {
    this.sendAction({ type: 'fold' });
  },

  onCheck() {
    this.sendAction({ type: 'check' });
  },

  onCall() {
    this.sendAction({ type: 'call' });
  },

  onAllIn() {
    wx.showModal({
      title: '确认全下',
      content: '把剩下的筹码全部推进底池？',
      confirmText: '全下',
      success: (res) => {
        if (res.confirm) this.sendAction({ type: 'allin' });
      },
    });
  },

  openRaise() {
    const legal = this.data.legal || {};
    if (!legal.canRaise && !legal.canBet) return;
    const view = this.data.view || {};
    const min = Math.max(1, Math.min(legal.minRaiseTo, legal.maxRaiseTo));
    const max = Math.max(min, legal.maxRaiseTo);
    const callAmount = legal.callAmount || 0;
    const potAfterCall = (view.pot || 0) + callAmount;
    const currentBet = view.currentBet || 0;

    this.setData({
      raiseOpen: true,
      raiseMin: min,
      raiseMax: max,
      raiseValue: min,
      halfPotTo: this.clampRaise(currentBet + Math.floor(potAfterCall / 2), min, max),
      potTo: this.clampRaise(currentBet + potAfterCall, min, max),
    });
  },

  clampRaise(value, min, max) {
    return Math.max(min, Math.min(max, Math.round(value)));
  },

  closeRaise() {
    this.setData({ raiseOpen: false });
  },

  noop() {},

  toggleBanner() {
    this.setData({ logOpen: !this.data.logOpen });
  },

  buildLog(previous, view) {
    if (!view.log || !view.log.length) {
      this._logEntries = [];
      return;
    }

    const streetNames = { flop: '翻牌', turn: '转牌', river: '河牌' };
    const labels = {
      fold: '弃牌',
      check: '过牌',
      call: '跟注',
      bet: '下注',
      raise: '加注',
      allin: '全下',
    };

    this._logEntries = view.log.map((entry, index) => {
      let action = '';
      let amount = '';
      let kind = '';

      if (entry.type === 'deal') {
        action = '—— ' + (streetNames[entry.street] || entry.street) + ' ——';
        kind = 'street';
      } else if (entry.type === 'blinds') {
        action = '盲注';
        amount = chips(entry.amount);
        kind = 'blind';
      } else {
        action = labels[entry.type] || entry.type;
        kind =
          entry.type === 'fold'
            ? 'fold'
            : entry.type === 'check'
              ? 'check'
              : entry.type === 'allin'
                ? 'allin'
                : entry.type === 'call'
                  ? 'call'
                  : 'raise';
        if (entry.type !== 'fold' && entry.type !== 'check') {
          amount = chips(entry.total || entry.amount || 0);
        }
      }

      return {
        id: index + 1,
        name: entry.nickname || '',
        action: action,
        amount: amount,
        kind: kind,
      };
    });
  },

  onRaiseStep(event) {
    const delta = Number(event.currentTarget.dataset.delta) || 0;
    const step = this.data.raiseStep || 1;
    const min = this.data.raiseMin || 1;
    const max = this.data.raiseMax || min;
    let value = Number(this.data.raiseValue);
    if (!Number.isFinite(value)) value = min;
    value = this.clampRaise(value + delta * step, min, max);
    this.setData({ raiseValue: value });
  },

  onRaiseInput(event) {
    const parsed = Number(event.detail.value);
    this.setData({ raiseValue: Number.isFinite(parsed) ? parsed : '' });
  },

  setRaise(event) {
    const to = Number(event.currentTarget.dataset.to) || this.data.raiseMin;
    this.setData({ raiseValue: to });
  },

  confirmRaise() {
    const legal = this.data.legal || {};
    const min = this.data.raiseMin;
    const max = this.data.raiseMax;
    let to = Number(this.data.raiseValue);
    if (!Number.isFinite(to)) to = min;
    to = this.clampRaise(to, min, max);

    const action = { type: legal.canBet ? 'bet' : 'raise', to: to };
    this.setData({ raiseOpen: false });
    this.sendAction(action);
  },

  onTakeSeat() {
    if (this._seating) return;
    if (!this.data.view) return;
    this._seating = true;
    api
      .seat({
        code: this.data.code,
        seat: this.data.freeSeat,
        buyIn: this.data.view.config.minBuyIn,
      })
      .then((res) => {
        this.apply(res.view);
        this.showToast('已入座', 'success');
      })
      .catch((error) => {
        this.showToast(error.message || '入座失败');
      })
      .then(() => {
        this._seating = false;
      });
  },

  onStart() {
    if (this._starting) return;
    this._starting = true;
    api
      .start({ code: this.data.code })
      .then((res) => {
        this.apply(res.view);
      })
      .catch((error) => {
        this.showToast(error.message || '开局失败');
      })
      .then(() => {
        this._starting = false;
      });
  },

  openMore() {
    this.setData({ moreOpen: true });
  },

  closeMore() {
    this.setData({ moreOpen: false });
  },

  openRules() {
    this.setData({ moreOpen: false, rulesOpen: true });
  },

  closeRules() {
    this.setData({ rulesOpen: false });
  },

  onToggleSitOut() {
    const mine = this.data.mine;
    if (!mine) return;
    this.setData({ moreOpen: false });
    api
      .sitOut({ code: this.data.code, sittingOut: !mine.sittingOut })
      .then((res) => {
        this.apply(res.view);
      })
      .catch((error) => {
        this.showToast(error.message || '操作失败');
      });
  },

  onRebuy() {
    if (!this.data.mine) return;
    this.setData({ moreOpen: false });
    wx.showModal({
      title: '补充筹码',
      editable: true,
      placeholderText: '输入补码数量',
      success: (res) => {
        if (!res.confirm) return;
        const amount = Number.parseInt(res.content, 10);
        if (!amount || amount <= 0) {
          this.showToast('请输入正整数');
          return;
        }
        api
          .rebuy({ code: this.data.code, amount: amount })
          .then((result) => {
            this.apply(result.view);
          })
          .catch((error) => {
            this.showToast(error.message || '补码失败');
          });
      },
    });
  },

  onPause() {
    this.setPause(true);
  },

  onResume() {
    this.setPause(false);
  },

  setPause(paused) {
    if (this._pausing) return;
    this._pausing = true;
    api
      .pause({ code: this.data.code, paused: paused })
      .then((res) => {
        this.apply(res.view);
      })
      .catch((error) => {
        this.showToast(error.message || '操作失败');
      })
      .then(() => {
        this._pausing = false;
      });
  },

  onResit() {
    this.setData({ moreOpen: false });
    api
      .join({ code: this.data.code, nickname: api.getNickname() || '玩家' })
      .then((res) => {
        this.apply(res.view);
        this.showToast('已回到座位', 'success');
      })
      .catch((error) => {
        this.showToast(error.message || '回到座位失败');
      });
  },

  onStand() {
    this.setData({ moreOpen: false });
    wx.showModal({
      title: '离座',
      content: '确定离开这张牌桌？手牌进行中会在本手结束后离座。',
      success: (res) => {
        if (!res.confirm) return;
        api
          .stand({ code: this.data.code })
          .then(() => {
            wx.removeStorageSync('dp.lastCode');
            statsStore.finish(this.data.code);
            this.showToast('已离座', 'success');
            setTimeout(() => wx.navigateBack({ delta: 1 }), 600);
          })
          .catch((error) => {
            this.showToast(error.message || '离座失败');
          });
      },
    });
  },

  onShareAppMessage() {
    return {
      title: '来打德州 · 房间 ' + this.data.code,
      path: '/pages/home/index?code=' + this.data.code,
    };
  },
});
