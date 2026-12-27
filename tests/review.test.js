'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function worker(storage) {
  const listeners = [];
  const chrome = {
    runtime: { onInstalled: { addListener() {} }, onMessage: { addListener(fn) { listeners.push(fn); } } },
    storage: { local: { get: async () => structuredClone(storage), set: async patch => Object.assign(storage, patch) } }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/background.js'), 'utf8'), { chrome, importScripts() {}, console });
  return (id, tab = 1) => new Promise(resolve => {
    for (const listen of listeners) {
      if (listen({ type: 'RN_RECORD_REVIEW', id }, { tab: { id: tab } }, resolve)) return;
    }
    resolve(null);
  });
}

test('多标签页同时浏览、重启、同后缀 ID 均能正确去重', async () => {
  const store = {};
  const read = worker(store);
  const a = 'a'.repeat(24), b = 'b'.repeat(22) + 'aa';
  const results = await Promise.all([read(a), read(a, 2), read(b)]);
  assert.deepEqual(results.map(r => r.fresh), [true, false, true]);
  assert.equal(store['rn:review_total'], 2);
  assert.equal((await worker(store)(a)).fresh, false);
  assert.equal(await read('invalid'), null);
  assert.equal(store['rn:review_total'], 2);
});
