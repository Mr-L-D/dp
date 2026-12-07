/**
 * 运行配置。
 *
 * mode:
 *   - 'http'  本地或自建服务器，直接用 wx.request
 *   - 'cloud' 微信云托管，用 wx.cloud.callContainer（免域名、免备案）
 *
 * 用 cloud 模式时把 env 换成你自己的云托管环境 ID，
 * service 换成云托管里创建的服务名。
 */
module.exports = {
  mode: 'cloud',
  baseUrl: 'http://127.0.0.1:8787',
  env: 'prod-d8gwihew4d82b9193',
  service: 'dp-server',
  // 仅 http 模式使用；cloud 模式的超时由 callContainer 的 15 秒上限决定。
  pollTimeoutMs: 15000,
};
