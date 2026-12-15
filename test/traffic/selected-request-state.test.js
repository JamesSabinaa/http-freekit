import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const app = fs.readFileSync(path.join(repoRoot, 'src/ui/app.js'), 'utf8');

test('a live rewrite updates the selected request, title and cards together', () => {
  const pending = { id: 'one', method: 'GET', host: 'before.test', path: '/old' };
  const elements = { detailPanel: {}, detailTitle: {} };
  const rendered = [];
  const context = vm.createContext({
    requests: [pending],
    selectedRequestId: pending.id,
    selectedRequestLifecycleId: null,
    document: { getElementById: id => elements[id] },
    applyFilter() {},
    updatePinIcon() {},
    renderDetailCards(request) { rendered.push(request); }
  });
  vm.runInContext(
    app.slice(app.indexOf('function trimTrafficRows('), app.indexOf('// ============ TRAFFIC ============')) +
    app.slice(app.indexOf('function showDetail('), app.indexOf('function closeDetail(')),
    context
  );
  context.showDetail(pending);
  assert.equal(elements.detailTitle.textContent, 'GET before.test/old');
  context.handleWsMessage({
    type: 'request-update',
    data: { id: pending.id, method: 'POST', host: 'after.test', path: '/new' }
  });
  assert.equal(elements.detailTitle.textContent, 'POST after.test/new');
  assert.equal(elements.detailPanel._request, context.requests[0]);
  assert.equal(rendered.at(-1), context.requests[0]);
});
