import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'app.js'), 'utf8');
const corruptionStart = source.indexOf('const rendererStorageCorruptions = new Map();');
const corruptionEnd = source.indexOf('function capturedConnectionHeaderNames(', corruptionStart);
const helpersStart = source.indexOf('function cloneSendFormFields');
const helpersEnd = source.indexOf('function inferCurlSendBodyFormat', helpersStart);
const switchStart = source.indexOf('function switchSendTab(', helpersEnd);
const switchEnd = source.indexOf('function initializeSendTabs(', switchStart);
assert.ok(corruptionStart >= 0 && corruptionEnd > corruptionStart);
assert.ok(helpersStart >= 0 && helpersEnd > helpersStart);
assert.ok(switchStart >= 0 && switchEnd > switchStart);
const helpers = source.slice(helpersStart, helpersEnd);
const switchHelper = source.slice(switchStart, switchEnd);
const corruptionHelpers = source.slice(corruptionStart, corruptionEnd);

const WORKSPACE_KEY = 'http-freekit-send-workspace-v3';
const V2_WORKSPACE_KEY = 'http-freekit-send-workspace-v2';
const JOURNAL_PREFIX = 'http-freekit-send-journal-v2:';
const LEGACY_KEY = 'http-freekit-send-tabs';

function createLockManager() {
  let tail = Promise.resolve();
  let active = 0;
  let maxActive = 0;
  return {
    async request(_name, callback) {
      const run = tail.then(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        try { return callback(); } finally { active--; }
      });
      tail = run.catch(() => {});
      return run;
    },
    get maxActive() { return maxActive; }
  };
}

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    get length() { return values.size; },
    key(index) { return Array.from(values.keys())[index] ?? null; },
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    json(key) {
      const value = values.get(key);
      return value === undefined ? null : JSON.parse(value);
    },
    keys() { return Array.from(values.keys()); }
  };
}

function createRenderer(storage, locks, uuidPrefix) {
  let uuidCounter = 0;
  let body = '';
  let bodyType = 'raw';
  const toasts = [];
  const elements = {
    sendMethod: { value: 'GET', setCustomValidity() {}, setAttribute() {}, focus() {} },
    sendUrl: { value: '' },
    sendBodyFormat: { value: 'text' }
  };
  const context = {
    __tabs: [{ id: 'tab-1', method: 'GET', url: '', headers: [], body: '' }],
    __active: 'tab-1',
    __toasts: toasts,
    crypto: {
      randomUUID: () => `${uuidPrefix}-1111-4111-8111-${String(++uuidCounter).padStart(12, '0')}`
    },
    navigator: { locks },
    window: { localStorage: storage },
    document: { getElementById: id => elements[id] || null },
    safeLocalStorageGet: (key, fallback = null) => storage.getItem(key) ?? fallback,
    safeLocalStorageSet: (key, value) => {
      storage.setItem(key, value);
      return true;
    },
    safeLocalStorageRemove: key => {
      storage.removeItem(key);
      return true;
    },
    getSendBodyValue: () => body,
    getSendBodyType: () => bodyType,
    setSendBodyValue: value => { body = value; },
    renderSendHeaders() {},
    renderSendTabs() {},
    updateSendBodyLanguage() {},
    updateSendBodyType() {},
    updateSendMethodColor() {},
    disposeBodyEditor() {},
    setSendLoading() {},
    standaloneBodyViewers: {},
    sendAbortControllers: new Map(),
    toast(message, type) { toasts.push({ message, type }); }
  };
  vm.createContext(context);
  vm.runInContext(`
    let sendTabs = globalThis.__tabs;
    let activeSendTab = globalThis.__active;
    let sendTabCounter = 1;
    let sendHeadersList = [];
    let sendUrlEncodedFields = [];
    let sendMultipartFields = [];
    let sendMultipartBoundary = '';
    ${corruptionHelpers}
    ${helpers}
    ${switchHelper}
    globalThis.sendTabTestApi = {
      restore: restoreSendTabs,
      persist: persistSendTabs,
      settled: () => sendTabPersistenceQueue,
      create: createEmptySendTab,
      handleStorage: handleSendTabStorageEvent,
      save: saveSendTabState,
      corruptions: () => rendererStorageCorruptions.size,
      load(id = activeSendTab) {
        activeSendTab = id;
        return loadSendTabState(sendTabs.find(tab => tab.id === id));
      },
      setTabs(tabs, active) { sendTabs = tabs; activeSendTab = active; },
      switch: switchSendTab,
      add: addSendTab,
      close: closeSendTab,
      tabs: () => sendTabs,
      active: () => activeSendTab,
      pending: () => pendingSendTabJournals.size,
      setMultipartFields(fields) { sendMultipartFields = fields; },
      toasts: () => globalThis.__toasts
    };
  `, context);
  return {
    api: context.sendTabTestApi,
    elements,
    setEditor({ method, url, nextBody, nextBodyType } = {}) {
      if (method !== undefined) elements.sendMethod.value = method;
      if (url !== undefined) elements.sendUrl.value = url;
      if (nextBody !== undefined) body = nextBody;
      if (nextBodyType !== undefined) bodyType = nextBodyType;
    },
    editor() { return { method: elements.sendMethod.value, url: elements.sendUrl.value, body }; }
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function storedTabs(storage) {
  return storage.json(WORKSPACE_KEY).tabs.map(entry => entry.tab);
}

for (const method of ['', 'GET /unfinished', '<invalid>']) {
  test(`remote updates preserve unfinished method ${JSON.stringify(method)} in a local draft until corrected`, async () => {
    const storage = createStorage({
      [LEGACY_KEY]: JSON.stringify([{ id: 'tab-1', method: 'GET', url: 'https://old.test' }])
    });
    const locks = createLockManager();
    const local = createRenderer(storage, locks, '11111111');
    const remote = createRenderer(storage, locks, '22222222');
    await restore(local);
    await restore(remote);
    const file = { name: 'selected.bin', size: 3 };
    local.api.setMultipartFields([{ key: 'upload', type: 'file', file }]);
    local.setEditor({ method, url: 'https://local.test', nextBody: 'local draft' });
    await remote.api.persist([{ ...plain(remote.api.tabs()[0]), url: 'https://remote.test' }]);
    local.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
    await local.api.settled();
    const forkId = local.api.active();
    assert.notEqual(forkId, 'tab-1');
    assert.deepEqual(local.editor(), { method, url: 'https://local.test', body: 'local draft' });
    assert.equal(local.api.tabs().find(tab => tab.id === forkId).multipartFields[0].file, file);
    assert.equal(local.api.tabs().find(tab => tab.id === 'tab-1').url, 'https://remote.test');
    assert.equal(local.api.corruptions(), 0);
    assert.equal(storedTabs(storage).length, 1);
    assert.equal(local.api.save(), false);
    await remote.api.persist([{ ...plain(remote.api.tabs()[0]), url: 'https://remote-again.test' }]);
    local.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
    assert.equal(local.api.active(), forkId);
    assert.equal(local.editor().method, method);
    assert.equal(local.api.tabs().find(tab => tab.id === 'tab-1').url, 'https://remote-again.test');
    local.setEditor({ method: 'PROPFIND' });
    await local.api.save();
    await local.api.settled();
    assert.equal(storedTabs(storage).length, 2);
    assert.equal(storedTabs(storage).find(tab => tab.id === forkId).method, 'PROPFIND');
    assert.equal(storedTabs(storage).find(tab => tab.id === forkId).body, 'local draft');
    assert.equal(storage.getItem(WORKSPACE_KEY).includes('unfinishedMethod'), false);
    assert.equal(local.api.corruptions(), 0);
  });
}

for (const storageEvent of [false, true]) {
test(`queued conflict completion retains a newer invalid method with storage event ${storageEvent}`, async () => {
  const storage = createStorage({
    [LEGACY_KEY]: JSON.stringify([{ id: 'tab-1', method: 'GET', url: 'https://old.test' }])
  });
  const local = createRenderer(storage, createLockManager(), '11111111');
  await restore(local);
  const pending = local.api.persist([{ ...plain(local.api.tabs()[0]), url: 'https://queued.test' }]);
  local.setEditor({ method: '', url: 'https://newer.test', nextBody: 'newer body' });
  const workspace = storage.json(WORKSPACE_KEY);
  workspace.tabs[0].tab.url = 'https://remote.test';
  workspace.tabs[0].revision = 'remote-revision';
  storage.setItem(WORKSPACE_KEY, JSON.stringify(workspace));
  if (storageEvent) local.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await pending;
  await local.api.settled();
  assert.deepEqual(local.editor(), { method: '', url: 'https://newer.test', body: 'newer body' });
  assert.equal(local.api.corruptions(), 0);
  assert.equal(local.api.tabs().length, 2);
  assert.equal(storage.getItem(WORKSPACE_KEY).includes('unfinishedMethod'), false);
  local.setEditor({ method: 'PATCH' });
  await local.api.save();
  await local.api.settled();
  assert.equal(storedTabs(storage).find(tab => tab.id === local.api.active()).body, 'newer body');
});
}

async function restore(renderer) {
  renderer.api.restore();
  await renderer.api.settled();
  renderer.api.load();
}

for (const action of ['close', 'save']) {
  test(`first-run windows preserve a dirty request on remote ${action}`, async () => {
    const storage = createStorage();
    const locks = createLockManager();
    const local = createRenderer(storage, locks, '11111111');
    const remote = createRenderer(storage, locks, '22222222');
    await restore(local);
    await restore(remote);
    const original = remote.api.active();
    local.setEditor({ url: 'https://local.test', nextBody: 'local draft' });
    if (action === 'close') remote.api.close(original);
    else {
      remote.setEditor({ url: 'https://remote.test', nextBody: 'remote request' });
      remote.api.add();
    }
    await remote.api.settled();
    local.api.handleStorage({ key: WORKSPACE_KEY, storageArea: storage });
    await local.api.settled();
    assert.deepEqual(local.editor(), { method: 'GET', url: 'https://local.test', body: 'local draft' });
    assert.notEqual(local.api.active(), original);
    assert.ok(local.api.toasts().some(toast => toast.type === 'warning'));
    local.api.add();
    await local.api.settled();
    const tabs = storedTabs(storage);
    assert.equal(tabs.find(tab => tab.url === 'https://local.test')?.body, 'local draft');
    const saved = tabs.find(tab => tab.id === original);
    if (action === 'close') assert.equal(saved, undefined);
    else {
      assert.equal(saved.url, 'https://remote.test');
      assert.equal(saved.body, 'remote request');
    }
  });
}

test('legacy tabs migrate once to the isolated v3 workspace', async () => {
  const storage = createStorage({
    [LEGACY_KEY]: JSON.stringify([{ id: 'tab-7', method: 'POST', url: 'https://legacy.test' }])
  });
  const renderer = createRenderer(storage, createLockManager(), '11111111');
  await restore(renderer);

  const workspace = storage.json(WORKSPACE_KEY);
  assert.equal(workspace.version, 3);
  assert.equal(workspace.tabs[0].tab.id, 'tab-7');
  assert.equal(workspace.tabs[0].tab.url, 'https://legacy.test');
  assert.equal(storage.getItem(LEGACY_KEY), null);
  assert.equal(workspace.retiredJournalTokens, undefined);

  storage.setItem(LEGACY_KEY, JSON.stringify([
    { id: 'tab-7', method: 'GET', url: 'https://stale-old-window.test' }
  ]));
  renderer.api.restore();
  await renderer.api.settled();
  assert.equal(storedTabs(storage)[0].url, 'https://legacy.test');
});

test('separate stale windows merge collision-proof tab creates under one lock', async () => {
  const storage = createStorage({
    [V2_WORKSPACE_KEY]: JSON.stringify({
      version: 2,
      tabs: [{ id: 'tab-1', method: 'GET', url: 'https://initial.test' }],
      deletedTabIds: []
    })
  });
  const locks = createLockManager();
  const first = createRenderer(storage, locks, '11111111');
  const second = createRenderer(storage, locks, '22222222');
  await Promise.all([restore(first), restore(second)]);

  const firstTab = first.api.create();
  firstTab.url = 'https://first.test';
  first.api.setTabs([...plain(first.api.tabs()), firstTab], firstTab.id);
  const secondTab = second.api.create();
  secondTab.url = 'https://second.test';
  second.api.setTabs([...plain(second.api.tabs()), secondTab], secondTab.id);
  await Promise.all([first.api.persist([firstTab]), second.api.persist([secondTab])]);

  assert.deepEqual(storedTabs(storage).map(tab => tab.url).sort(), [
    'https://first.test', 'https://initial.test', 'https://second.test'
  ]);
  assert.equal(new Set(storedTabs(storage).map(tab => tab.id)).size, 3);
  assert.equal(locks.maxActive, 1);
});

test('a clean active editor reloads a same-tab remote revision and cannot revert it', async () => {
  const storage = createStorage({
    [LEGACY_KEY]: JSON.stringify([{ id: 'tab-1', method: 'GET', url: 'https://old.test' }])
  });
  const locks = createLockManager();
  const first = createRenderer(storage, locks, '11111111');
  const second = createRenderer(storage, locks, '22222222');
  await restore(first);
  await restore(second);

  await second.api.persist([{ ...plain(second.api.tabs()[0]), url: 'https://remote.test' }]);
  first.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });

  assert.equal(first.editor().url, 'https://remote.test');
  await first.api.persist(first.api.tabs());
  assert.equal(storedTabs(storage)[0].url, 'https://remote.test');
});

test('a delayed B save event retains the newer saved A editor and current combined workspace', async () => {
  const storage = createStorage({ [LEGACY_KEY]: JSON.stringify([
    { id: 'tab-1', method: 'POST', url: 'https://original-a.test', body: '' },
    { id: 'tab-2', method: 'POST', url: 'https://original-b.test', body: '' }
  ]) });
  const locks = createLockManager();
  const first = createRenderer(storage, locks, '11111111');
  const second = createRenderer(storage, locks, '22222222');
  await restore(first);
  await restore(second);
  second.api.load('tab-2');
  second.setEditor({ url: 'https://saved-b.test', nextBody: 'saved B body' });
  second.api.switch('tab-1');
  await second.api.settled();
  const delayedEvent = storage.getItem(WORKSPACE_KEY);

  first.setEditor({ url: 'https://saved-a.test', nextBody: 'new saved body' });
  first.api.switch('tab-1');
  await first.api.settled();
  const current = storage.getItem(WORKSPACE_KEY);
  assert.notEqual(current, delayedEvent);
  assert.deepEqual(storedTabs(storage).map(tab => [tab.url, tab.body]), [
    ['https://saved-a.test', 'new saved body'], ['https://saved-b.test', 'saved B body']
  ]);
  first.api.handleStorage({ key: WORKSPACE_KEY, newValue: delayedEvent });
  await first.api.settled();
  assert.deepEqual(first.editor(), { method: 'POST', url: 'https://saved-a.test', body: 'new saved body' });
  assert.deepEqual(plain(first.api.tabs()).map(tab => [tab.url, tab.body]), [
    ['https://saved-a.test', 'new saved body'], ['https://saved-b.test', 'saved B body']
  ]);
  assert.equal(storage.getItem(WORKSPACE_KEY), current);
  assert.equal(first.api.active(), 'tab-1');
  assert.deepEqual(first.api.toasts(), []);
});

test('delayed update events honor a newer deletion and preserve only genuine local drafts', async () => {
  for (const dirty of [false, true]) {
    const storage = createStorage({ [LEGACY_KEY]: JSON.stringify([
      { id: 'tab-1', method: 'GET', url: 'https://keep.test' },
      { id: 'tab-2', method: 'POST', url: 'https://delete.test' }
    ]) });
    const locks = createLockManager();
    const local = createRenderer(storage, locks, '11111111');
    const remote = createRenderer(storage, locks, '22222222');
    await restore(local);
    await restore(remote);
    local.api.load('tab-2');
    await remote.api.persist([{ ...plain(remote.api.tabs()[1]), url: 'https://intermediate.test' }]);
    const staleUpdate = storage.getItem(WORKSPACE_KEY);
    await remote.api.persist([], ['tab-2']);
    if (dirty) local.setEditor({ url: 'https://local-draft.test', nextBody: 'unsent draft' });
    local.api.handleStorage({ key: WORKSPACE_KEY, newValue: staleUpdate });
    await local.api.settled();
    assert.equal(local.api.tabs().some(tab => tab.id === 'tab-2'), false);
    assert.equal(storedTabs(storage).some(tab => tab.id === 'tab-2'), false);
    if (dirty) {
      assert.deepEqual(local.editor(), { method: 'POST', url: 'https://local-draft.test', body: 'unsent draft' });
      assert.notEqual(local.api.active(), 'tab-2');
      assert.equal(storedTabs(storage).length, 2);
    } else {
      assert.equal(local.api.active(), 'tab-1');
      assert.equal(local.editor().url, 'https://keep.test');
      assert.equal(storedTabs(storage).length, 1);
    }
  }
});

test('obsolete delete or malformed event payloads read the current valid workspace', async () => {
  for (const newValue of [null, '{stale invalid JSON', JSON.stringify({ version: 3, tabs: 'invalid' })]) {
    const storage = createStorage({ [LEGACY_KEY]: JSON.stringify([
      { id: 'tab-1', method: 'GET', url: 'https://before.test' }
    ]) });
    const locks = createLockManager();
    const local = createRenderer(storage, locks, '11111111');
    const remote = createRenderer(storage, locks, '22222222');
    await restore(local);
    await restore(remote);
    await remote.api.persist([{ ...plain(remote.api.tabs()[0]), url: 'https://current.test' }]);
    local.api.handleStorage({ key: WORKSPACE_KEY, newValue });
    assert.equal(local.editor().url, 'https://current.test');
    assert.equal(local.api.corruptions(), 0);
  }
});

test('a removed workspace retains the live session instead of applying an obsolete snapshot', async () => {
  const storage = createStorage({ [LEGACY_KEY]: JSON.stringify([
    { id: 'tab-1', method: 'GET', url: 'https://original.test' }
  ]) });
  const renderer = createRenderer(storage, createLockManager(), '11111111');
  await restore(renderer);
  const obsolete = storage.getItem(WORKSPACE_KEY);
  renderer.setEditor({ url: 'https://session.test', nextBody: 'session body' });
  await renderer.api.save();
  await renderer.api.settled();
  storage.removeItem(WORKSPACE_KEY);
  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: obsolete });
  assert.deepEqual(renderer.editor(), { method: 'GET', url: 'https://session.test', body: 'session body' });
  assert.equal(storage.getItem(WORKSPACE_KEY), null);
  assert.equal(renderer.api.corruptions(), 0);
});

test('unreadable or currently corrupt storage never falls back to a valid stale event snapshot', async () => {
  for (const failure of ['read', 'json', 'structure']) {
    const storage = createStorage({ [LEGACY_KEY]: JSON.stringify([
      { id: 'tab-1', method: 'GET', url: 'https://original.test' }
    ]) });
    const renderer = createRenderer(storage, createLockManager(), '11111111');
    await restore(renderer);
    const obsolete = storage.getItem(WORKSPACE_KEY);
    renderer.setEditor({ url: 'https://saved.test', nextBody: 'saved body' });
    await renderer.api.save();
    await renderer.api.settled();
    if (failure === 'read') storage.getItem = () => { throw new Error('storage is unavailable'); };
    else storage.setItem(WORKSPACE_KEY, failure === 'json' ? '{broken' : JSON.stringify({ version: 3, tabs: 'invalid' }));
    assert.doesNotThrow(() => renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: obsolete }));
    assert.deepEqual(renderer.editor(), { method: 'GET', url: 'https://saved.test', body: 'saved body' });
    assert.equal(renderer.api.corruptions(), failure === 'read' ? 0 : 1);
  }
});

test('session-storage events do not reconcile local-storage workspaces', async () => {
  const storage = createStorage({ [LEGACY_KEY]: JSON.stringify([
    { id: 'tab-1', method: 'GET', url: 'https://before.test' }
  ]) });
  const locks = createLockManager();
  const local = createRenderer(storage, locks, '11111111');
  const remote = createRenderer(storage, locks, '22222222');
  await restore(local);
  await restore(remote);
  await remote.api.persist([{ ...plain(remote.api.tabs()[0]), url: 'https://current.test' }]);
  const event = { key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY), storageArea: createStorage() };
  local.api.handleStorage(event);
  assert.equal(local.editor().url, 'https://before.test');
  local.api.handleStorage({ ...event, storageArea: storage });
  assert.equal(local.editor().url, 'https://current.test');
});

test('a storage read failure retains existing corruption records until a current valid read', async () => {
  const storage = createStorage({ [LEGACY_KEY]: JSON.stringify([
    { id: 'tab-1', method: 'GET', url: 'https://session.test' }
  ]) });
  const renderer = createRenderer(storage, createLockManager(), '11111111');
  await restore(renderer);
  const validWorkspace = storage.getItem(WORKSPACE_KEY);
  storage.setItem(WORKSPACE_KEY, '{invalid current workspace');
  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: validWorkspace });
  assert.equal(renderer.api.corruptions(), 1);
  const getItem = storage.getItem;
  storage.getItem = () => { throw new Error('storage read denied'); };
  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: null });
  assert.equal(renderer.api.corruptions(), 1);
  assert.equal(renderer.editor().url, 'https://session.test');
  storage.getItem = getItem;
  storage.setItem(WORKSPACE_KEY, validWorkspace);
  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: '{old corrupt snapshot' });
  assert.equal(renderer.api.corruptions(), 0);
  assert.equal(renderer.editor().url, 'https://session.test');
});

test('a dirty active editor forks on a same-tab remote update', async () => {
  const storage = createStorage({
    [LEGACY_KEY]: JSON.stringify([{ id: 'tab-1', method: 'GET', url: 'https://old.test' }])
  });
  const locks = createLockManager();
  const first = createRenderer(storage, locks, '11111111');
  const second = createRenderer(storage, locks, '22222222');
  await restore(first);
  await restore(second);

  first.setEditor({ url: 'https://local-draft.test' });
  await second.api.persist([{ ...plain(second.api.tabs()[0]), url: 'https://remote.test' }]);
  first.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await first.api.settled();

  assert.deepEqual(storedTabs(storage).map(tab => tab.url).sort(), [
    'https://local-draft.test', 'https://remote.test'
  ]);
  assert.notEqual(first.api.active(), 'tab-1');
  assert.match(first.api.toasts().at(-1).message, /draft was preserved/i);
});

test('a dirty active editor also forks when the remote tab was deleted', async () => {
  const storage = createStorage({
    [V2_WORKSPACE_KEY]: JSON.stringify({
      version: 2,
      tabs: [
        { id: 'tab-1', method: 'GET', url: 'https://keep.test' },
        { id: 'tab-2', method: 'POST', url: 'https://draft-base.test' }
      ],
      deletedTabIds: []
    })
  });
  const locks = createLockManager();
  const dirty = createRenderer(storage, locks, '11111111');
  const closer = createRenderer(storage, locks, '22222222');
  await restore(dirty);
  await restore(closer);
  dirty.api.load('tab-2');
  dirty.setEditor({ url: 'https://local-after-delete.test' });

  await closer.api.persist([], ['tab-2']);
  dirty.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await dirty.api.settled();

  const tabs = storedTabs(storage);
  assert.equal(tabs.some(tab => tab.id === 'tab-2'), false);
  assert.equal(tabs.some(tab => tab.url === 'https://local-after-delete.test'), true);
});

test('a same-metadata multipart file survives a remote tab deletion in a fork', async () => {
  const rememberedFile = {
    key: 'upload',
    value: '',
    enabled: true,
    type: 'file',
    fileName: 'same.bin',
    fileType: 'application/octet-stream'
  };
  const storage = createStorage({
    [V2_WORKSPACE_KEY]: JSON.stringify({
      version: 2,
      tabs: [
        { id: 'tab-1', method: 'GET', url: 'https://keep.test' },
        {
          id: 'tab-2',
          method: 'POST',
          url: 'https://upload.test',
          bodyType: 'multipart',
          multipartFields: [rememberedFile]
        }
      ],
      deletedTabIds: []
    })
  });
  const locks = createLockManager();
  const dirty = createRenderer(storage, locks, '11111111');
  const closer = createRenderer(storage, locks, '22222222');
  await restore(dirty);
  await restore(closer);
  dirty.api.load('tab-2');
  const selectedFile = {
    name: rememberedFile.fileName,
    type: rememberedFile.fileType,
    size: 42,
    lastModified: 1234
  };
  dirty.api.setMultipartFields([{ ...rememberedFile, file: selectedFile }]);

  await closer.api.persist([], ['tab-2']);
  dirty.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await dirty.api.settled();

  const fork = dirty.api.tabs().find(tab => tab.id === dirty.api.active());
  assert.notEqual(fork.id, 'tab-2');
  assert.equal(fork.multipartFields[0].file, selectedFile);
  assert.equal(storedTabs(storage).some(tab =>
    tab.id === fork.id && tab.multipartFields[0].fileName === 'same.bin'
  ), true);
});

test('a same-metadata multipart file survives a new-generation replacement in a fork', async () => {
  const rememberedFile = {
    key: 'upload',
    value: '',
    enabled: true,
    type: 'file',
    fileName: 'same.bin',
    fileType: 'application/octet-stream'
  };
  const storage = createStorage({
    [V2_WORKSPACE_KEY]: JSON.stringify({
      version: 2,
      tabs: [{
        id: 'tab-1',
        method: 'POST',
        url: 'https://upload.test',
        bodyType: 'multipart',
        multipartFields: [rememberedFile]
      }],
      deletedTabIds: []
    })
  });
  const renderer = createRenderer(storage, createLockManager(), '11111111');
  await restore(renderer);
  const selectedFile = {
    name: rememberedFile.fileName,
    type: rememberedFile.fileType,
    size: 42,
    lastModified: 1234
  };
  renderer.api.setMultipartFields([{ ...rememberedFile, file: selectedFile }]);

  const replacement = storage.json(WORKSPACE_KEY);
  replacement.tabs[0].generation = 'generation-remote-replacement';
  replacement.tabs[0].revision = 'revision-remote-replacement';
  storage.setItem(WORKSPACE_KEY, JSON.stringify(replacement));
  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await renderer.api.settled();

  const fork = renderer.api.tabs().find(tab => tab.id === renderer.api.active());
  assert.notEqual(fork.id, 'tab-1');
  assert.equal(fork.multipartFields[0].file, selectedFile);
  assert.equal(storedTabs(storage).some(tab => tab.id === 'tab-1'), true);
  assert.equal(storedTabs(storage).some(tab => tab.id === fork.id), true);
});

async function rendererWithInactiveSelectedFile(storage, locks, uuidPrefix) {
  const renderer = createRenderer(storage, locks, uuidPrefix);
  await restore(renderer);
  renderer.api.load('tab-2');
  const selectedFile = {
    name: 'same.bin',
    type: 'application/octet-stream',
    size: 42,
    lastModified: 1234
  };
  renderer.api.setMultipartFields([{
    key: 'upload', value: '', enabled: true, type: 'file',
    fileName: selectedFile.name, fileType: selectedFile.type, file: selectedFile
  }]);
  renderer.api.switch('tab-1');
  await renderer.api.settled();
  return { renderer, selectedFile };
}

function twoTabFileWorkspace() {
  return {
    version: 2,
    tabs: [
      { id: 'tab-1', method: 'GET', url: 'https://active.test' },
      {
        id: 'tab-2', method: 'POST', url: 'https://upload.test', bodyType: 'multipart',
        multipartFields: [{
          key: 'upload', value: '', enabled: true, type: 'file',
          fileName: 'same.bin', fileType: 'application/octet-stream'
        }]
      }
    ],
    deletedTabIds: []
  };
}

test('an inactive selected file survives a remote tab deletion in a fork', async () => {
  const storage = createStorage({
    [V2_WORKSPACE_KEY]: JSON.stringify(twoTabFileWorkspace())
  });
  const locks = createLockManager();
  const { renderer, selectedFile } = await rendererWithInactiveSelectedFile(
    storage, locks, '11111111'
  );
  const closer = createRenderer(storage, locks, '22222222');
  await restore(closer);

  await closer.api.persist([], ['tab-2']);
  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await renderer.api.settled();

  const preserved = renderer.api.tabs().find(tab => tab.multipartFields?.[0]?.file === selectedFile);
  assert.ok(preserved);
  assert.notEqual(preserved.id, 'tab-2');
  assert.equal(renderer.api.active(), 'tab-1');
  assert.equal(storedTabs(storage).some(tab => tab.id === preserved.id), true);
});

test('an inactive selected file survives a new-generation replacement in a fork', async () => {
  const storage = createStorage({
    [V2_WORKSPACE_KEY]: JSON.stringify(twoTabFileWorkspace())
  });
  const { renderer, selectedFile } = await rendererWithInactiveSelectedFile(
    storage, createLockManager(), '11111111'
  );
  const replacement = storage.json(WORKSPACE_KEY);
  const remoteTab = replacement.tabs.find(entry => entry.tab.id === 'tab-2');
  remoteTab.generation = 'generation-remote-replacement';
  remoteTab.revision = 'revision-remote-replacement';
  storage.setItem(WORKSPACE_KEY, JSON.stringify(replacement));

  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await renderer.api.settled();

  const preserved = renderer.api.tabs().find(tab => tab.multipartFields?.[0]?.file === selectedFile);
  assert.ok(preserved);
  assert.notEqual(preserved.id, 'tab-2');
  assert.equal(renderer.api.active(), 'tab-1');
  assert.equal(storedTabs(storage).some(tab => tab.id === 'tab-2'), true);
  assert.equal(storedTabs(storage).some(tab => tab.id === preserved.id), true);
});

test('an inactive selected file forks instead of merging into a changed remote revision', async () => {
  const storage = createStorage({
    [V2_WORKSPACE_KEY]: JSON.stringify(twoTabFileWorkspace())
  });
  const { renderer, selectedFile } = await rendererWithInactiveSelectedFile(
    storage, createLockManager(), '11111111'
  );
  const changed = storage.json(WORKSPACE_KEY);
  const remoteTab = changed.tabs.find(entry => entry.tab.id === 'tab-2');
  remoteTab.tab.url = 'https://remote-change.test';
  remoteTab.revision = 'revision-remote-change';
  storage.setItem(WORKSPACE_KEY, JSON.stringify(changed));

  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await renderer.api.settled();

  const original = renderer.api.tabs().find(tab => tab.id === 'tab-2');
  const preserved = renderer.api.tabs().find(tab => tab.multipartFields?.[0]?.file === selectedFile);
  assert.equal(original.url, 'https://remote-change.test');
  assert.equal(original.multipartFields[0].file, undefined);
  assert.ok(preserved);
  assert.notEqual(preserved.id, 'tab-2');
  assert.equal(preserved.url, 'https://upload.test');
  assert.equal(storedTabs(storage).some(tab =>
    tab.id === preserved.id && tab.url === 'https://upload.test'
  ), true);
});

test('a missed storage event is still protected by revision CAS', async () => {
  const storage = createStorage({
    [LEGACY_KEY]: JSON.stringify([{ id: 'tab-1', method: 'GET', url: 'https://old.test' }])
  });
  const locks = createLockManager();
  const first = createRenderer(storage, locks, '11111111');
  const stale = createRenderer(storage, locks, '22222222');
  await restore(first);
  await restore(stale);

  await first.api.persist([{ ...plain(first.api.tabs()[0]), url: 'https://winner.test' }]);
  await stale.api.persist([{ ...plain(stale.api.tabs()[0]), url: 'https://stale-draft.test' }]);

  assert.deepEqual(storedTabs(storage).map(tab => tab.url).sort(), [
    'https://stale-draft.test', 'https://winner.test'
  ]);
  assert.match(stale.api.toasts().at(-1).message, /draft was preserved/i);
});

test('a pending local journal survives an intervening storage event with one fork', async () => {
  const storage = createStorage({
    [LEGACY_KEY]: JSON.stringify([{ id: 'tab-1', method: 'GET', url: 'https://old.test' }])
  });
  const locks = createLockManager();
  const renderer = createRenderer(storage, locks, '11111111');
  await restore(renderer);
  renderer.setEditor({ url: 'https://pending-draft.test' });
  const pending = renderer.api.persist([
    { ...plain(renderer.api.tabs()[0]), url: 'https://pending-draft.test' }
  ]);
  const current = storage.json(WORKSPACE_KEY);
  current.tabs[0].tab.url = 'https://intervening-remote.test';
  current.tabs[0].revision = 'revision-intervening-remote';
  storage.setItem(WORKSPACE_KEY, JSON.stringify(current));
  renderer.api.handleStorage({ key: WORKSPACE_KEY, newValue: storage.getItem(WORKSPACE_KEY) });
  await pending;
  await renderer.api.settled();

  assert.deepEqual(storedTabs(storage).map(tab => tab.url).sort(), [
    'https://intervening-remote.test', 'https://pending-draft.test'
  ]);
  assert.equal(storedTabs(storage).length, 2);
});

test('identical concurrent updates acknowledge without creating a fork', async () => {
  const storage = createStorage({
    [LEGACY_KEY]: JSON.stringify([{ id: 'tab-1', method: 'GET', url: 'https://old.test' }])
  });
  const locks = createLockManager();
  const first = createRenderer(storage, locks, '11111111');
  const second = createRenderer(storage, locks, '22222222');
  await restore(first);
  await restore(second);
  const update = tab => ({ ...plain(tab), url: 'https://same.test' });

  await first.api.persist([update(first.api.tabs()[0])]);
  await second.api.persist([update(second.api.tabs()[0])]);

  assert.equal(storedTabs(storage).length, 1);
  assert.equal(storedTabs(storage)[0].url, 'https://same.test');
});

test('delete and stale-update races never resurrect or overwrite the original identity', async () => {
  const storage = createStorage({
    [V2_WORKSPACE_KEY]: JSON.stringify({
      version: 2,
      tabs: [
        { id: 'tab-1', method: 'GET', url: 'https://keep.test' },
        { id: 'tab-2', method: 'POST', url: 'https://delete.test' }
      ],
      deletedTabIds: []
    })
  });
  const locks = createLockManager();
  const closer = createRenderer(storage, locks, '11111111');
  const stale = createRenderer(storage, locks, '22222222');
  await restore(closer);
  await restore(stale);
  const staleTab = { ...plain(stale.api.tabs().find(tab => tab.id === 'tab-2')), body: 'draft' };

  await closer.api.persist([], ['tab-2']);
  await stale.api.persist([staleTab]);

  const tabs = storedTabs(storage);
  assert.equal(tabs.some(tab => tab.id === 'tab-2'), false);
  assert.equal(tabs.some(tab => tab.body === 'draft'), true);
  assert.equal(storage.json(WORKSPACE_KEY).retiredJournalTokens, undefined);
});

test('a stale delete cannot remove a newer revision', async () => {
  const storage = createStorage({
    [LEGACY_KEY]: JSON.stringify([{ id: 'tab-1', method: 'GET', url: 'https://old.test' }])
  });
  const locks = createLockManager();
  const updater = createRenderer(storage, locks, '11111111');
  const staleCloser = createRenderer(storage, locks, '22222222');
  await restore(updater);
  await restore(staleCloser);

  await updater.api.persist([{ ...plain(updater.api.tabs()[0]), url: 'https://new.test' }]);
  await staleCloser.api.persist([], ['tab-1']);

  assert.equal(storedTabs(storage)[0].id, 'tab-1');
  assert.equal(storedTabs(storage)[0].url, 'https://new.test');
});

test('healthy create/delete churn leaves no historical tombstones or journals', async () => {
  const storage = createStorage();
  const renderer = createRenderer(storage, createLockManager(), '11111111');
  await restore(renderer);
  for (let index = 0; index < 100; index++) {
    const tab = renderer.api.create();
    tab.url = `https://churn-${index}.test`;
    await renderer.api.persist([tab]);
    await renderer.api.persist([], [tab.id]);
  }

  const workspace = storage.json(WORKSPACE_KEY);
  assert.equal(workspace.retiredJournalTokens, undefined);
  assert.equal(storage.keys().some(key => key.startsWith(JOURNAL_PREFIX)), false);
});
