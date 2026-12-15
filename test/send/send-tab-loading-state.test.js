import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'app.js'), 'utf8');

function section(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} must be present`);
  return source.slice(start, end);
}

const loadSource = section('function loadSendTabState(', 'function inferCurlSendBodyFormat(');
const loadingSource = section('function setSendLoading(', 'function findHeaderKey(');

function createHarness() {
  const elements = {
    sendMethod: { value: '' },
    sendUrl: { value: '' },
    sendBodyFormat: { value: '' },
    sendBodyType: { value: '' },
    sendResponse: { style: {} },
    sendEmptyResponse: { style: {} },
    sendResBodyMode: { style: {} },
    sendResDuration: {},
    sendResHeaders: {},
    sendViewInTraffic: { style: {} },
    sendBtn: { disabled: false, style: {} },
    sendBtnArrow: { style: {} },
    sendBtnSpinner: { style: {} },
    sendAbortBtn: { style: {} }
  };
  const context = {
    document: { getElementById: id => elements[id] || null },
    normalizeSendTab: tab => tab,
    sendTabs: [],
    saveSendTabState() {},
    safeLocalStorageSet() {},
    renderSendTabs() {},
    renderSendResponseStatus() {},
    getBodyViewModes: () => [{ value: 'json', label: 'JSON' }, { value: 'text', label: 'Text' }],
    renderBodyViewer() {},
    esc: value => value,
    escapeHtmlAttribute: value => value,
    renderSendHeaders() {},
    cloneSendFormFields: fields => [...fields],
    setSendBodyValue() {},
    updateSendBodyLanguage() {},
    updateSendBodyType() {},
    updateSendMethodColor() {},
    disposeBodyEditor() {}
  };
  vm.createContext(context);
  vm.runInContext(`
    let activeSendTab = 'tab-1';
    let sendHeadersList = [];
    let sendUrlEncodedFields = [];
    let sendMultipartFields = [];
    let sendMultipartBoundary = '';
    const standaloneBodyViewers = Object.create(null);
    const sendAbortControllers = new Map([['tab-1', { signal: { aborted: false } }]]);
    ${loadingSource}
    ${loadSource}
    ${section('function switchBodyView(', 'function syntaxHighlightJson(')}
    ${section('function switchSendTab(', 'function addSendTab(')}
    globalThis.loadingApi = {
      load: loadSendTabState,
      setActive(id) { activeSendTab = id; },
      markLoading(id) { sendAbortControllers.set(id, { signal: { aborted: false } }); }
    };
  `, context);

  const tab = id => ({
    id,
    method: 'GET',
    url: '',
    headers: [],
    body: '',
    bodyType: 'raw',
    bodyFormat: 'text',
    urlEncodedFields: [],
    multipartFields: [],
    multipartBoundary: '',
    response: null
  });

  return { context, elements, tab };
}

test('switching Send tabs preserves each response view independently', () => {
  const { context, elements, tab } = createHarness();
  for (const id of ['tab-1', 'tab-2']) {
    context.sendTabs.push({
      ...tab(id),
      response: { contentType: 'application/json', body: '{}', mode: 'json' }
    });
  }
  context.switchSendTab('tab-1');
  context.switchBodyView('sendResBody', 'text', 'response');
  context.switchSendTab('tab-2');
  assert.equal(elements.sendResBodyMode.value, 'json');
  context.switchSendTab('tab-1');
  assert.equal(elements.sendResBodyMode.value, 'text');
});

test('View in traffic keeps an already selected request open after restoring a Send tab', () => {
  const { context, elements, tab } = createHarness();
  context.document.querySelector = () => null;
  const selections = [];
  context.selectRequest = (id, toggle) => selections.push([id, toggle]);
  context.loadingApi.load({ ...tab('tab-1'), response: { trafficId: 'traffic-a', body: 'ok' } });
  elements.sendViewInTraffic.onclick();
  elements.sendViewInTraffic.onclick();
  assert.deepEqual(selections, [['traffic-a', false], ['traffic-a', false]]);
});

test('switching Send tabs restores that tab own loading and Abort state', () => {
  const { context, elements, tab } = createHarness();
  context.loadingApi.load(tab('tab-1'));
  assert.equal(elements.sendBtn.disabled, true);
  assert.equal(elements.sendAbortBtn.style.display, 'inline-flex');

  context.loadingApi.setActive('tab-2');
  context.loadingApi.load(tab('tab-2'));
  assert.equal(elements.sendBtn.disabled, false);
  assert.equal(elements.sendAbortBtn.style.display, 'none');

  context.loadingApi.markLoading('tab-2');
  context.loadingApi.load(tab('tab-2'));
  assert.equal(elements.sendBtn.disabled, true);
  assert.equal(elements.sendAbortBtn.style.display, 'inline-flex');
});
