import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { ProxyServer } from '../../src/proxy/proxy-server.js';

const source = fs.readFileSync(new URL('../../src/ui/app.js', import.meta.url), 'utf8');
function section(first, last) {
  const start = source.indexOf('function ' + first + '(');
  const end = source.indexOf('function ' + last + '(', start);
  assert.ok(start >= 0 && end > start, first);
  return source.slice(start, end);
}

function harness(options = {}) {
  const context = vm.createContext({
    atob, btoa, TextEncoder, throwIfSendAborted() {}, toast() {},
    breakpointEditDrafts: new Map(), renderDetailCards() {},
    document: { getElementById: () => null }, ...options
  });
  vm.runInContext([
    section('bytesToBase64', 'quoteMultipartDispositionValue'),
    section('isCanonicalSendBase64', 'getActiveSendBodyEncoding'),
    section('formatBody', 'isGrpcContentType'),
    section('isBodyPlaceholder', 'getBodyViewModes'),
    section('escapeHtmlAttribute', 'getMonacoBodyValue'),
    section('renderMockBodyEditor', 'preserveOpenMockEdit'),
    section('breakpointDraftKey', 'resumeBreakpointRequest').trimEnd().replace(/async$/, '')
  ].join('\n'), context);
  return context;
}

for (const phase of ['request', 'response']) {
  test(phase + ' breakpoint preserves unchanged bytes and sends binary edits as Base64', () => {
    const request = {
      id: 'test', breakpointPhase: phase,
      [phase + 'Body']: 'data:application/octet-stream;base64,AP+AAQ==',
      [phase + 'BodyEncoding']: 'base64'
    };
    const context = harness({ requests: [request] });
    const edit = value => {
      context.prompt = (label, initial) => {
        assert.match(label, /Base64/);
        return value ?? initial;
      };
      context.editBreakpointField('test', '', 'body');
      return { ...context.getBreakpointResumeModifications('test') };
    };
    assert.deepEqual(edit(), {});
    assert.deepEqual(edit('invalid!'), {});
    assert.deepEqual(edit('/wA='), { body: '/wA=', bodyEncoding: 'base64' });
    assert.deepEqual(edit(''), { body: '', bodyEncoding: 'base64' });
    assert.deepEqual(edit('AP+AAQ=='), {});
  });
}

test('resuming a binary response validates edits and returns the decoded bytes', async () => {
  const proxy = new ProxyServer(null);
  const pending = proxy._pauseResponseBreakpoint({
    requestId: 'test', method: 'GET', url: 'https://example.test/', host: 'example.test', path: '/',
    requestHeaders: {}, requestBody: Buffer.alloc(0), statusCode: 200, startTime: Date.now(),
    responseHeaders: { 'content-type': 'application/octet-stream' }, responseBody: Buffer.from([255])
  });
  assert.equal(proxy.resumeBreakpoint('test', { body: 'invalid!', bodyEncoding: 'base64' }), false);
  assert.equal(proxy.resumeBreakpoint('test', { body: 'AP+AAQ==', bodyEncoding: 'base64' }), true);
  const response = await pending;
  assert.deepEqual(response.body, Buffer.from([0, 255, 128, 1]));
  assert.equal(Number(response.headers['content-length']), 4);
});

test('binary mock previews and editor fields preserve Buffer-shaped bodies', () => {
  const body = { type: 'Buffer', data: [0, 255, 128, 1] };
  const action = { type: 'transform-request', body, resBody: body };
  const context = harness({ mockEditDraft: { action } });
  assert.equal(context.formatBody(body), 'Base64: AP+AAQ==');
  for (const field of ['body', 'resBody']) {
    assert.match(context.renderMockBodyEditor(action, field), />AP\+AAQ==<\/textarea>/);
    const input = { value: 'bad!' };
    context.updateMockBinaryBody(field, input);
    assert.equal(input.value, 'AP+AAQ==');
    assert.equal(action[field], body);
    context.updateMockBinaryBody(field, { value: '/wA=' });
    assert.deepEqual(structuredClone(action[field]), { type: 'Buffer', data: [255, 0] });
  }
});

test('SVG text previews stay inside an encoded image source', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>世界</text></svg>';
  const html = harness().formatBodyAs(svg, 'image/svg+xml; charset=utf-8', 'image');
  assert.ok(html.includes('src="data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') + '"'));
  assert.doesNotMatch(html, /<svg/);
});
