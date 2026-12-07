const config = require('./config.js');

App({
  onLaunch() {
    console.log('[dp] config', config.mode, config.env, config.service);
  },
  globalData: {},
});
