const config = require('../config.js');

const IDENTITY_KEY = 'dp.identity';
const NICKNAME_KEY = 'dp.nickname';

let cloudReady = false;

function getIdentity() {
  try {
    return wx.getStorageSync(IDENTITY_KEY) || null;
  } catch (error) {
    return null;
  }
}

function setIdentity(identity) {
  wx.setStorageSync(IDENTITY_KEY, identity);
}

/** 服务重启会丢身份，拿到 INVALID_TOKEN 时清掉本地身份重新加入。 */
function clearIdentity() {
  try {
    wx.removeStorageSync(IDENTITY_KEY);
  } catch (error) {
    // 忽略
  }
}

function getNickname() {
  try {
    return wx.getStorageSync(NICKNAME_KEY) || '';
  } catch (error) {
    return '';
  }
}

function setNickname(nickname) {
  wx.setStorageSync(NICKNAME_KEY, nickname);
}

function ensureCloud() {
  if (cloudReady) return;
  if (!wx.cloud) throw new Error('当前微信版本不支持云托管');
  wx.cloud.init({ env: config.env, traceUser: true });
  cloudReady = true;
}

/**
 * 统一请求：自动带上本地身份，返回 ok=true 的数据，
 * 否则抛出一个带 code / status 的 Error。
 */
function send(path, data) {
  const identity = getIdentity();
  const payload = Object.assign({}, data);
  if (identity) {
    payload.playerId = identity.playerId;
    payload.token = identity.token;
  }

  return new Promise(function (resolve, reject) {
    function onSuccess(response) {
      let body = response.data;
      // 云托管有时把响应体当字符串返回，先尝试解析，避免一律显示"请求失败"。
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body);
        } catch (error) {
          body = null;
        }
      }

      if (body && body.ok) {
        resolve(body);
        return;
      }

      const detail = (body && body.error) || (body && body.code ? body : {});
      const status = response.statusCode || 0;
      const message = detail.message || ('请求失败（HTTP ' + status + '）');
      const failure = new Error(message);
      failure.code = detail.code || 'HTTP_' + status;
      failure.status = status;
      failure.raw = body;
      console.error('[dp] 请求失败', path, status, body);
      reject(failure);
    }

    function onFail(failure) {
      const detail = failure || {};
      const message = String(detail.errMsg || detail.errCode || '网络异常');
      const isTimeout =
        detail.errCode === 102002 ||
        detail.errCode === '-1' && /timeout|超时/i.test(message) ||
        /timeout|超时|102002/i.test(message);

      const error = new Error(message);
      // 长轮询到点没消息是正常现象，上层据此直接续下一轮，不当作故障。
      error.code = isTimeout ? 'TIMEOUT' : 'NETWORK';
      error.raw = detail;
      if (!isTimeout) console.error('[dp] 网络失败', path, detail);
      reject(error);
    }

    if (config.mode === 'cloud') {
      try {
        ensureCloud();
      } catch (error) {
        reject(error);
        return;
      }
      wx.cloud.callContainer({
        config: { env: config.env },
        path: path,
        method: 'POST',
        // callContainer 的超时上限是 15 秒，这里比服务端挂起时间（10 秒）略长。
        timeout: 13000,
        header: {
          'X-WX-SERVICE': config.service,
          'content-type': 'application/json',
        },
        data: payload,
        success: onSuccess,
        fail: onFail,
      });
      return;
    }

    wx.request({
      url: config.baseUrl + path,
      method: 'POST',
      header: { 'content-type': 'application/json' },
      data: payload,
      timeout: config.pollTimeoutMs,
      success: onSuccess,
      fail: onFail,
    });
  });
}

module.exports = {
  getIdentity: getIdentity,
  setIdentity: setIdentity,
  clearIdentity: clearIdentity,
  getNickname: getNickname,
  setNickname: setNickname,
  create: function (payload) {
    return send('/api/create', payload);
  },
  join: function (payload) {
    return send('/api/join', payload);
  },
  state: function (payload) {
    return send('/api/state', payload);
  },
  seat: function (payload) {
    return send('/api/seat', payload);
  },
  stand: function (payload) {
    return send('/api/stand', payload);
  },
  sitOut: function (payload) {
    return send('/api/sitout', payload);
  },
  rebuy: function (payload) {
    return send('/api/rebuy', payload);
  },
  pause: function (payload) {
    return send('/api/pause', payload);
  },
  start: function (payload) {
    return send('/api/start', payload);
  },
  action: function (payload) {
    return send('/api/action', payload);
  },
};
