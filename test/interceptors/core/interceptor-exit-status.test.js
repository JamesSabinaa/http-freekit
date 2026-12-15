import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { ElectronInterceptor } from '../../../src/interceptors/electron-interceptor.js';
import { BrowserInterceptor } from '../../../src/interceptors/browser-interceptor.js';
import { ExistingBrowserInterceptor } from '../../../src/interceptors/existing-browser-interceptor.js';
import { InterceptorManager } from '../../../src/interceptors/interceptor-manager.js';
import { FreshTerminalInterceptor } from '../../../src/interceptors/terminal-interceptors.js';

test('recovered Electron and Global Chrome publish exit without an inventory reload', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const events = [];
  const manager = Object.assign(Object.create(InterceptorManager.prototype), {
    interceptors: new Map(), onStatusChange: event => events.push(event)
  });
  const electron = new ElectronInterceptor();
  const chrome = new ExistingBrowserInterceptor('existing-chrome', 'Global Chrome', 'chrome');
  let state = 'unknown';
  electron._observeProcessIdentity = chrome._observeOwnedProcess = async () => ({ state });
  for (const interceptor of [electron, chrome]) {
    interceptor.active = true;
    interceptor.ownership = { pid: 123 };
    manager._register(interceptor);
  }
  t.mock.timers.tick(1500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 0);
  state = 'absent';
  t.mock.timers.tick(1500);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.map(event => event.id).sort(), ['electron', 'existing-chrome']);
  assert.ok(events.every(event => event.reason === 'exited' && !event.active));
  assert.equal(manager.recoveryMonitors.size, 0);
});

test('isolated browser status includes the same focus capability as the inventory', () => {
  const browser = new BrowserInterceptor('chrome', 'Chrome', 'chrome');
  browser._platform = () => 'win32';
  const events = [];
  browser.onStatusChange = event => events.push(event);
  browser.active = true;
  browser._emitStatus('active');
  browser.active = false;
  browser._emitStatus('closed');
  assert.deepEqual(events.map(event => event.focusable), [true, false]);
});

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

test('Electron child exit publishes an inactive status event', async () => {
  const interceptor = new ElectronInterceptor();
  interceptor.ca = {
    getSpkiFingerprint: () => 'test-spki',
    getTerminalCaBundlePath: () => process.execPath
  };
  const child = fakeChild(5101);
  interceptor._spawn = () => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const events = [];
  interceptor.onStatusChange = event => events.push(event);

  await interceptor.activate(8080, { appPath: 'test-electron-app' });
  child.emit('exit', 0);

  assert.equal(events.at(-1).reason, 'exited');
  assert.equal(events.at(-1).active, false);
  assert.equal(events.at(-1).pid, 5101);
});

test('Fresh Terminal session exit publishes an inactive status event', async () => {
  const interceptor = new FreshTerminalInterceptor();
  interceptor.active = true;
  interceptor.sessions.set(6201, { pid: 6201, startTime: '300', executable: '/bin/sh' });
  interceptor._inspectSessionIdentity = async () => ({ state: 'absent' });
  const events = [];
  interceptor.onStatusChange = event => events.push(event);

  await interceptor._refreshActiveState();

  assert.equal(events.length, 1);
  assert.equal(events[0].reason, 'exited');
  assert.equal(events[0].active, false);
});
