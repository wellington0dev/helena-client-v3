const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

test('preload exposes only the versioned bridge and narrow IPC methods', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');
  const listeners = new Map();
  const calls = [];
  let exposed;
  const ipcRenderer = {
    invoke: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
    on: (channel, listener) => listeners.set(channel, listener),
    removeListener: (channel, listener) => {
      if (listeners.get(channel) === listener) listeners.delete(channel);
    },
  };
  vm.runInNewContext(source, {
    require: (name) => {
      assert.equal(name, 'electron');
      return {
        contextBridge: {
          exposeInMainWorld: (key, api) => {
            assert.equal(key, 'helena');
            exposed = api;
          },
        },
        ipcRenderer,
      };
    },
  });

  assert.deepEqual(
    Object.keys(exposed).sort(),
    ['onEvent', 'onNavigate', 'openExternal', 'platform', 'request'],
  );
  assert.equal(exposed.platform.name, 'electron');
  assert.equal(exposed.platform.bridgeVersion, 1);
  assert.equal('send' in exposed, false);
  assert.equal('invoke' in exposed, false);

  await exposed.request('/v1/backend/health', { method: 'GET' });
  await exposed.openExternal('https://example.test/');
  assert.deepEqual(calls, [
    ['helena:request', '/v1/backend/health', { method: 'GET' }],
    ['helena:open-external', 'https://example.test/'],
  ]);

  const onEvent = () => {};
  const removeEvent = exposed.onEvent(onEvent);
  assert.equal(listeners.has('helena:event'), true);
  removeEvent();
  assert.equal(listeners.has('helena:event'), false);
});
