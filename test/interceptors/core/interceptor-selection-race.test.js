import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'app.js'), 'utf8');
const stateStart = source.indexOf('let allInterceptors = [];');
const stateEnd = source.indexOf('// Interceptors that have expandable config components', stateStart);
const selectionStart = source.indexOf('async function handleExpandableCardClick(');
const selectionEnd = source.indexOf('function renderInterceptorConfig(', selectionStart);
const refreshStart = source.indexOf('async function refreshJvmProcesses(');
const refreshEnd = source.indexOf('async function focusInterceptor(', refreshStart);
for (const offset of [stateStart, stateEnd, selectionStart, selectionEnd, refreshStart, refreshEnd]) {
  assert.notEqual(offset, -1);
}

function deferred() {
  let resolve;
  const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

function response(data) {
  return { ok: true, status: 200, json: async () => data };
}

function createHarness(fetch) {
  const toasts = [];
  let filterCalls = 0;
  const context = {
    API_BASE: '',
    console,
    fetch,
    document: { getElementById: () => null },
    filterInterceptors: () => { filterCalls++; },
    renderConnectedSources: () => {},
    renderJvmConfig: () => {},
    toast: (message, type) => toasts.push({ message, type })
  };
  vm.createContext(context);
  vm.runInContext(`
    let interceptorStateGeneration = 0;
    let interceptorLoadController = null;
    ${source.slice(stateStart, stateEnd)}
    ${source.slice(source.indexOf('function handleInterceptorStatusEvent('), source.indexOf('function filterInterceptors('))}
    ${source.slice(selectionStart, selectionEnd)}
    ${source.slice(refreshStart, refreshEnd)}
  `, context);
  return {
    context,
    toasts,
    get filterCalls() { return filterCalls; },
    state() {
      return JSON.parse(vm.runInContext(`JSON.stringify({
        expandedInterceptorId,
        expandedInterceptorMetadata,
        progress: [...interceptorsInProgress].sort()
      })`, context));
    }
  };
}

test('expanded card inventory cannot undo a newer live status for another interceptor', async () => {
  const inventory = deferred();
  const requested = deferred();
  const harness = createHarness(async url => {
    if (url.endsWith('/terminal/activate')) return response({ metadata: { ready: true } });
    if (url === '/api/interceptors') { requested.resolve(); return inventory.promise; }
    throw new Error(`Unexpected URL: ${url}`);
  });
  vm.runInContext("allInterceptors = [{ id: 'chrome', active: true }, { id: 'terminal', active: false }];", harness.context);
  const selection = harness.context.handleExpandableCardClick('terminal', false);
  await requested.promise;
  harness.context.handleInterceptorStatusEvent({ id: 'chrome', active: false });
  inventory.resolve(response({ interceptors: [{ id: 'chrome', active: true }, { id: 'terminal', active: true }] }));
  await selection;
  assert.equal(vm.runInContext("allInterceptors.find(i => i.id === 'chrome').active", harness.context), false);
  assert.equal(harness.state().expandedInterceptorId, 'terminal');
});

test('activation inventory refresh cannot overwrite newer external browser status', async () => {
  for (const id of ['jvm', 'android-adb']) {
    const inventory = deferred();
    const { context } = createHarness(() => inventory.promise);
    vm.runInContext(`
      expandedInterceptorId = '${id}';
      allInterceptors = [{ id: 'chrome', active: false, focusable: false }];
    `, context);
    const pending = context.refreshInterceptorInventory(context.beginInterceptorOperation(id));
    context.handleInterceptorStatusEvent({ id: 'chrome', active: true, focusable: true });
    inventory.resolve(response({ interceptors: [{ id: 'chrome', active: false, focusable: false }] }));
    await pending;
    assert.equal(vm.runInContext('allInterceptors[0].active && allInterceptors[0].focusable', context), true);
  }
});

test('browser status events set and clear cleanup state without a list reload', () => {
  const { context } = createHarness();
  vm.runInContext("allInterceptors = [{ id: 'chrome', active: true }]", context);
  for (const cleanupPending of [true, false]) {
    context.handleInterceptorStatusEvent({ id: 'chrome', active: false, cleanupPending });
    assert.equal(vm.runInContext('allInterceptors[0].cleanupPending', context), cleanupPending);
  }
});

test('exiting an expanded Electron source redraws connected sources before collapse', () => {
  const { context } = createHarness();
  vm.runInContext(`expandedInterceptorId = 'electron'; allInterceptors = [{ id: 'electron', active: true }]`, context);
  let connected;
  context.renderConnectedSources = list => { connected = list.filter(item => item.active); };
  context.handleInterceptorStatusEvent({ id: 'electron', active: false });
  assert.equal(connected.length, 0);
  assert.equal(vm.runInContext('expandedInterceptorId', context), null);
});

test('older card success and failure responses cannot replace a newer selection', async () => {
  for (const olderResult of ['success', 'failure']) {
    const android = deferred();
    const jvm = deferred();
    let listRequests = 0;
    const harness = createHarness(async url => {
      if (url === '/api/interceptors') {
        listRequests++;
        return response({ interceptors: [] });
      }
      if (url.endsWith('/android-adb/activate')) return android.promise;
      if (url.endsWith('/jvm/activate')) return jvm.promise;
      throw new Error(`Unexpected URL: ${url}`);
    });

    const olderSelection = harness.context.handleExpandableCardClick('android-adb', false);
    const newerSelection = harness.context.handleExpandableCardClick('jvm', false);
    assert.deepEqual(harness.state().progress, ['android-adb', 'jvm']);

    jvm.resolve(response({ metadata: { card: 'jvm', processes: ['current'] } }));
    await newerSelection;
    assert.deepEqual(harness.state(), {
      expandedInterceptorId: 'jvm',
      expandedInterceptorMetadata: { card: 'jvm', processes: ['current'] },
      progress: ['android-adb']
    });

    android.resolve(response(olderResult === 'success'
      ? { metadata: { card: 'android-adb', devices: ['stale'] } }
      : { error: 'stale Android failure' }));
    await olderSelection;

    assert.deepEqual(harness.state(), {
      expandedInterceptorId: 'jvm',
      expandedInterceptorMetadata: { card: 'jvm', processes: ['current'] },
      progress: []
    });
    assert.equal(listRequests, 1);
    assert.deepEqual(harness.toasts, []);
  }
});

test('metadata refresh completion cannot overwrite a newly selected card', async () => {
  const staleJvmRefresh = deferred();
  let jvmActivations = 0;
  const harness = createHarness(async url => {
    if (url === '/api/interceptors') return response({ interceptors: [] });
    if (url.endsWith('/jvm/activate')) {
      jvmActivations++;
      if (jvmActivations === 1) {
        return response({ metadata: { card: 'jvm', processes: ['initial'] } });
      }
      return staleJvmRefresh.promise;
    }
    if (url.endsWith('/android-adb/activate')) {
      return response({ metadata: { card: 'android-adb', devices: ['current'] } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  await harness.context.handleExpandableCardClick('jvm', false);
  const refresh = harness.context.refreshJvmProcesses();
  await harness.context.handleExpandableCardClick('android-adb', false);
  assert.equal(harness.state().expandedInterceptorId, 'android-adb');

  staleJvmRefresh.resolve(response({
    success: true,
    metadata: { card: 'jvm', processes: ['stale'], activatedProcesses: [] }
  }));
  await refresh;

  assert.deepEqual(harness.state(), {
    expandedInterceptorId: 'android-adb',
    expandedInterceptorMetadata: { card: 'android-adb', devices: ['current'] },
    progress: []
  });
  assert.deepEqual(harness.toasts, []);
});
