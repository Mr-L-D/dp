const api = require('../../utils/api.js');
const statsStore = require('../../utils/stats.js');
const toast = require('../../utils/toast.js');
const chips = require('../../utils/present.js').chips;

function randomNickname() {
  return '玩家' + (1000 + Math.floor(Math.random() * 9000));
}

function two(value) {
  return value < 10 ? '0' + value : String(value);
}

function formatTime(ts) {
  if (!ts) return '';
  const date = new Date(ts);
  return two(date.getMonth() + 1) + '-' + two(date.getDate()) + ' ' + two(date.getHours()) + ':' + two(date.getMinutes());
}

Page({
  data: {
    nickname: '',
    nicknameInitial: '',
    code: '',
    busy: false,
    rulesOpen: false,
    lastCode: '',
    setupOpen: false,
    actionSeconds: 30,
    autoStartSeconds: 10,
    profileOpen: false,
    profileName: '',
    stats: [],
    toastMessage: '',
    toastType: 'error',
  },
  onShow() {
    const lastCode = wx.getStorageSync('dp.lastCode') || '';
    const patch = { lastCode: lastCode };
    if (!this.data.code && lastCode) patch.code = lastCode;
    this.setData(patch);
    this.loadStats();
  },

  loadStats() {
    const list = statsStore.load().map(function (record) {
      const net = (record.finalStack || 0) - (record.buyInTotal || 0);
      return {
        code: record.code,
        timeText: (record.status === 'playing' ? '进行中 · ' : '') + formatTime(record.ts),
        initialText: chips(record.initialStack || 0),
        buyInText: chips(record.buyInTotal || 0),
        rebuyText: chips(Math.max(0, (record.buyInTotal || 0) - (record.initialBuyIn || 0))),
        finalText: chips(record.finalStack || 0),
        handsText: (record.hands || 0) + ' 手',
        netText: (net >= 0 ? '+' : '-') + chips(Math.abs(net)),
        netUp: net >= 0,
      };
    });
    this.setData({ stats: list });
  },

  resumeTable() {
    if (!this.data.lastCode || this.data.busy) return;
    this.ensureNickname(() => {
      this.setData({ code: this.data.lastCode });
      this.doJoin();
    });
  },

  showToast(message, type) {
    toast.show(this, message, type);
  },

  onLoad(query) {
    const identity = api.getIdentity();
    const nickname = (identity && identity.nickname) || api.getNickname() || '';
    const code = query && query.code ? String(query.code).toUpperCase() : '';
    this.setData({
      nickname: nickname,
      nicknameInitial: nickname ? nickname.slice(0, 1) : '',
      code: code,
    });
  },

  resolveNickname() {
    return (this.data.nickname || '').trim() || randomNickname();
  },

  ensureNickname(callback) {
    const name = (this.data.nickname || '').trim();
    if (name) {
      callback();
      return;
    }
    this._afterProfile = callback;
    this.setData({ profileOpen: true, profileName: '' });
  },

  openProfile() {
    this.setData({ profileOpen: true, profileName: this.data.nickname || '' });
  },

  closeProfile() {
    this._afterProfile = null;
    this.setData({ profileOpen: false });
  },

  onProfileInput(event) {
    this.setData({ profileName: event.detail.value });
  },

  confirmProfile() {
    const name = (this.data.profileName || '').trim() || randomNickname();
    api.setNickname(name);
    this.setData({
      nickname: name,
      nicknameInitial: name.slice(0, 1),
      profileOpen: false,
    });

    const next = this._afterProfile;
    this._afterProfile = null;
    if (next) next();
  },

  openRules() {
    this.setData({ rulesOpen: true });
  },

  closeRules() {
    this.setData({ rulesOpen: false });
  },

  noop() {},

  onCodeInput(event) {
    this.setData({ code: event.detail.value.toUpperCase() });
  },

  createRoom() {
    if (this.data.busy) return;
    this.ensureNickname(() => {
      this.setData({ setupOpen: true });
    });
  },

  closeSetup() {
    this.setData({ setupOpen: false });
  },

  onActionSeconds(event) {
    this.setData({ actionSeconds: event.detail.value });
  },

  onAutoStartSeconds(event) {
    this.setData({ autoStartSeconds: event.detail.value });
  },

  confirmCreate() {
    if (this.data.busy) return;
    let actionSeconds = Number.parseInt(this.data.actionSeconds, 10);
    if (!Number.isFinite(actionSeconds) || actionSeconds <= 0) actionSeconds = 30;
    actionSeconds = Math.max(15, Math.min(60, actionSeconds));

    let autoStartSeconds = Number.parseInt(this.data.autoStartSeconds, 10);
    if (!Number.isFinite(autoStartSeconds) || autoStartSeconds <= 0) autoStartSeconds = 10;
    autoStartSeconds = Math.max(5, Math.min(60, autoStartSeconds));

    this.setData({
      setupOpen: false,
      actionSeconds: actionSeconds,
      autoStartSeconds: autoStartSeconds,
    });
    this.doCreate(actionSeconds, autoStartSeconds);
  },

  doCreate(actionSeconds, autoStartSeconds) {
    if (this.data.busy) return;
    const nickname = this.resolveNickname();
    this.setData({ busy: true });
    api.setNickname(nickname);

    api
      .create({
        nickname: nickname,
        config: { actionSeconds: actionSeconds, autoStartSeconds: autoStartSeconds },
      })
      .then((res) => {
        api.setIdentity({ playerId: res.playerId, token: res.token, nickname: nickname });
        wx.navigateTo({ url: '/pages/table/index?code=' + res.code });
        this.setData({ busy: false });
      })
      .catch((error) => {
        if (error.code === 'INVALID_TOKEN') {
          api.clearIdentity();
          this.setData({ busy: false });
          this.doCreate(actionSeconds, autoStartSeconds);
          return;
        }
        this.setData({ busy: false });
        this.showToast(error.message || '创建失败');
      });
  },

  joinRoom() {
    if (this.data.busy) return;
    const code = (this.data.code || '').trim().toUpperCase();
    if (code.length !== 6) {
      this.showToast('请输入 6 位房间号');
      return;
    }
    this.ensureNickname(() => {
      this.doJoin();
    });
  },

  doJoin() {
    if (this.data.busy) return;
    const code = (this.data.code || '').trim().toUpperCase();
    if (code.length !== 6) {
      this.showToast('请输入 6 位房间号');
      return;
    }

    const nickname = this.resolveNickname();
    this.setData({ busy: true });
    api.setNickname(nickname);

    api
      .join({ code: code, nickname: nickname })
      .then((res) => {
        api.setIdentity({ playerId: res.playerId, token: res.token, nickname: nickname });
        wx.navigateTo({ url: '/pages/table/index?code=' + code });
        this.setData({ busy: false });
      })
      .catch((error) => {
        if (error.code === 'ROOM_NOT_FOUND') {
          wx.removeStorageSync('dp.lastCode');
          this.setData({ busy: false, lastCode: '' });
          this.showToast(error.message || '房间不存在或已关闭');
          return;
        }
        if (error.code === 'INVALID_TOKEN') {
          api.clearIdentity();
          this.setData({ busy: false });
          this.joinRoom();
          return;
        }
        this.setData({ busy: false });
        this.showToast(error.message || '加入失败');
      });
  },
});
