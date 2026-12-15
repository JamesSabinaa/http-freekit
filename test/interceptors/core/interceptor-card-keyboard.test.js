import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'app.js'), 'utf8');
const renderStart = source.indexOf('function filterInterceptors(');
const renderEnd = source.indexOf('async function handleExpandableCardClick(', renderStart);
assert.ok(renderStart >= 0 && renderEnd > renderStart, 'interceptor renderer must exist');

class FakeCard {
  constructor() {
    this.attributes = new Map();
    this.className = '';
    this.dataset = {};
    this.style = {};
    this.classList = { remove: name => {
      this.className = this.className.split(/\s+/).filter(value => value !== name).join(' ');
    } };
    this.innerHTML = '';
    this.primaryAction = null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  querySelector(selector) {
    if (selector !== 'button.intercept-card-primary' && selector !== '.intercept-card-primary') return null;
    if (!/<button\b[^>]*class="intercept-card-primary"/.test(this.innerHTML)) return null;
    this.primaryAction ||= { onclick: null };
    return this.primaryAction;
  }
}

function renderCards({ expanded = false, proxyAddress, toast = () => {}, interceptorOverrides = {}, toggleInterceptor = () => {} } = {}) {
  const cards = [];
  const grid = {
    querySelectorAll: () => [],
    appendChild: card => cards.push(card)
  };
  const interceptor = {
    id: 'terminal',
    name: 'Existing Terminal',
    active: true,
    activable: true,
    focusable: false,
    supported: true,
    ...interceptorOverrides
  };
  const context = {
    allInterceptors: [interceptor],
    BROWSER_DOWNLOAD_URLS: { firefox: 'https://www.mozilla.org/firefox/' },
    EXPANDABLE_INTERCEPTORS: new Set(['terminal']),
    INTERCEPTOR_DESCRIPTIONS: { terminal: ['Configure a terminal session.'] },
    INTERCEPTOR_ICONS: { terminal: '<svg></svg>' },
    INTERCEPTOR_TAGS: { terminal: [] },
    MANUAL_SETUP_ICON: '<svg></svg>',
    config: { proxyPort: 8310, proxyAddress },
    expandedInterceptorId: expanded ? 'terminal' : null,
    expandedInterceptorMetadata: null,
    interceptorsInProgress: new Set(),
    interceptorSelectionGeneration: 0,
    document: {
      createElement: () => new FakeCard(),
      getElementById: id => id === 'interceptPageGrid' ? grid : {}
    },
    esc: String,
    escapeHtmlAttribute: String,
    handleExpandableCardClick: () => {},
    toggleInterceptor,
    focusInterceptor: () => {},
    downloadBrowser: () => {},
    renderAndroidInterceptorStatusPills: () => '',
    renderInterceptorConfig: () => {},
    toast
  };
  vm.createContext(context);
  vm.runInContext(`${source.slice(renderStart, renderEnd)}; globalThis.render = filterInterceptors;`, context);
  context.render();
  return cards;
}

function primaryButtonHtml(card) {
  return card.innerHTML.match(/<button\b[^>]*class="intercept-card-primary"[\s\S]*?<\/button>/)?.[0] || '';
}

test('System Proxy cleanup ownership exposes Stop even when activation is unavailable', () => {
  for (const activable of [true, false]) {
    const calls = [];
    const [card] = renderCards({
      interceptorOverrides: { id: 'system-proxy', name: 'System Proxy', active: false, cleanupPending: true, activable },
      toggleInterceptor: (...args) => calls.push(args)
    });
    assert.match(card.innerHTML, /Cleanup pending/);
    assert.match(card.innerHTML, /class="intercept-card-stop"/);
    assert.match(primaryButtonHtml(card), /aria-description="Stop intercepting System Proxy"/);
    assert.doesNotMatch(card.className, /disabled/);
    card.primaryAction.onclick();
    assert.deepEqual(calls, [['system-proxy', true]]);
  }
  const [clean] = renderCards({ interceptorOverrides: { id: 'system-proxy', active: false, cleanupPending: false } });
  assert.doesNotMatch(clean.innerHTML, /Cleanup pending|intercept-card-stop/);
  assert.match(primaryButtonHtml(clean), /Start intercepting/);
});

test('inactive browsers with pending cleanup offer Stop even when a download is available', () => {
  for (const id of ['chrome', 'existing-chrome', 'firefox']) {
    const calls = [];
    const [card] = renderCards({
      interceptorOverrides: { id, active: false, cleanupPending: true, activable: false },
      toggleInterceptor: (...args) => calls.push(args)
    });
    assert.match(card.innerHTML, /Cleanup pending/);
    assert.match(card.innerHTML, /class="intercept-card-stop"/);
    assert.match(primaryButtonHtml(card), /Stop intercepting/);
    card.primaryAction.onclick();
    assert.deepEqual(calls, [[id, true]]);
  }
});

test('installed Firefox with missing certificate prerequisites offers guidance instead of download', () => {
  const [blocked] = renderCards({ interceptorOverrides: {
    id: 'firefox', name: 'Firefox', active: false, activable: false,
    unavailableReason: 'firefox-certificate-setup-required'
  } });
  assert.match(blocked.innerHTML, /Certificate setup required/);
  assert.match(blocked.innerHTML, /Install Mozilla NSS certutil or trust the FreeKit CA/);
  assert.doesNotMatch(blocked.innerHTML, /Click to install|Download Firefox/);
  assert.equal(blocked.primaryAction, null);
  const [missing] = renderCards({ interceptorOverrides: {
    id: 'firefox', name: 'Firefox', active: false, activable: false,
    unavailableReason: 'browser-not-installed'
  } });
  assert.match(primaryButtonHtml(missing), /Download Firefox/);
  const [ready] = renderCards({ interceptorOverrides: {
    id: 'firefox', name: 'Firefox', active: false, activable: true, unavailableReason: null
  } });
  assert.match(primaryButtonHtml(ready), /Start intercepting Firefox/);
  assert.doesNotMatch(ready.innerHTML, /Certificate setup required/);
});

test('manual setup uses the server-advertised proxy authority', () => {
  for (const authority of ['[::1]:8310', '192.0.2.10:8310', '127.0.0.1:8310']) {
    const messages = [];
    const cards = renderCards({ proxyAddress: authority, toast: message => messages.push(message) });
    cards.at(-1).primaryAction.onclick();
    assert.equal(messages[0], `Proxy: ${authority} - Configure any HTTP client to use this proxy`);
  }
});

test('interceptor cards expose dedicated native primary buttons without nested controls', () => {
  for (const card of renderCards()) {
    assert.equal(card.attributes.has('role'), false);
    assert.equal(card.attributes.has('tabindex'), false);
    const primary = primaryButtonHtml(card);
    assert.ok(primary, 'each activatable card needs a native primary button');
    assert.match(primary, /\baria-description="[^"]+"/);
    assert.doesNotMatch(primary, /\baria-label(?:ledby)?=/);
    assert.match(primary, /class="intercept-card-title">[^<]+</);
    assert.doesNotMatch(primary.replace(/^<button\b[^>]*>|<\/button>$/g, ''), /<(?:button|input|select|textarea|a)\b/);
  }
  assert.doesNotMatch(source, /activateInterceptorCardOnKeyboard|\.onkeydown = activateInterceptorCardOnKeyboard/);
});

test('expanded interceptor configuration and close action are siblings of its disclosure', () => {
  const [card] = renderCards({ expanded: true });
  const primary = primaryButtonHtml(card);
  assert.match(primary, /aria-expanded="true"/);
  assert.match(primary, /aria-controls="interceptConfig-terminal"/);
  assert.doesNotMatch(primary, /intercept-card-close|intercept-card-config/);
  assert.match(card.innerHTML, /<button[^>]*class="intercept-card-close"[^>]*aria-label="Close Existing Terminal configuration"/);
  assert.match(card.innerHTML, /<div class="intercept-card-config" id="interceptConfig-terminal"><\/div>/);
});
