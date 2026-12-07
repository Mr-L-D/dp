const sections = require('../../utils/rules.js');

Component({
  properties: {
    show: {
      type: Boolean,
      value: false,
    },
  },

  data: {
    sections: sections,
  },

  methods: {
    close() {
      this.triggerEvent('close');
    },
    noop() {},
  },
});
