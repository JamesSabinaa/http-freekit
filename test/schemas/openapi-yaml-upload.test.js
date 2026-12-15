import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as jsyaml from 'js-yaml';
import { ProxyServer } from '../../src/proxy/proxy-server.js';

const repoRoot = process.cwd();
const source = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'app.js'), 'utf8');
const uploadStart = source.indexOf('async function readApiSpecUploadResponse');
const uploadEnd = source.indexOf('async function removeApiSpec', uploadStart);
assert.ok(uploadStart >= 0 && uploadEnd > uploadStart, 'OpenAPI upload functions must be present');
const uploadSource = source.slice(uploadStart, uploadEnd);

function createHarness({ parser = jsyaml } = {}) {
  const fetches = [];
  const prompts = [];
  const toasts = [];
  const renders = [];
  let reloads = 0;
  let reads = 0;
  const input = { click() {}, onchange: null };
  const context = {
    API_BASE: '',
    jsyaml: parser,
    document: { createElement: () => input },
    prompt(message, defaultValue) {
      prompts.push({ message, defaultValue });
      return defaultValue;
    },
    fetch: async (url, options) => {
      fetches.push({ url, options });
      const submitted = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          spec: { id: 'spec-default', title: submitted.title, baseUrl: submitted.baseUrl }
        })
      };
    },
    renderedApiSpecs: [],
    beginSettingsMutation: key => ({ key }),
    isCurrentSettingsOperation: () => true,
    finishSettingsMutation() {},
    renderApiSpecs: specs => {
      context.renderedApiSpecs = specs.map(spec => ({ ...spec }));
      renders.push(context.renderedApiSpecs);
    },
    toast: (message, type) => toasts.push({ message, type }),
    loadApiSpecs: () => { reloads++; }
  };
  vm.createContext(context);
  vm.runInContext(`${uploadSource}\nglobalThis.beginUpload = uploadApiSpec;`, context);
  context.beginUpload();

  async function select(name, text, size = Buffer.byteLength(text)) {
    await input.onchange({
      target: {
        files: [{
          name,
          size,
          text: async () => {
            reads++;
            return text;
          }
        }]
      }
    });
  }

  return {
    fetches,
    input,
    prompts,
    renders,
    get reads() { return reads; },
    select,
    toasts,
    get reloads() { return reloads; }
  };
}

test('valid YAML OpenAPI documents are parsed and uploaded as structured JSON', async () => {
  const harness = createHarness();
  await harness.select('pet-api.yaml', `
openapi: 3.1.0
info:
  title: Pet YAML API
servers:
  - url: https://pets.example.test
paths:
  /pets/{id}:
    get:
      operationId: getPet
`);

  assert.equal(harness.fetches.length, 1);
  const payload = JSON.parse(harness.fetches[0].options.body);
  assert.equal(payload.title, 'Pet YAML API');
  assert.equal(payload.baseUrl, 'https://pets.example.test');
  assert.equal(payload.spec.paths['/pets/{id}'].get.operationId, 'getPet');
  assert.equal(harness.prompts[0].defaultValue, 'https://pets.example.test');
  assert.deepEqual(harness.toasts, [
    { message: 'API spec loaded: Pet YAML API', type: 'success' }
  ]);
  assert.equal(harness.reloads, 0);
  assert.deepEqual(harness.renders, [[{
    id: 'spec-default',
    title: 'Pet YAML API',
    baseUrl: 'https://pets.example.test'
  }]]);
});

test('imported base URLs preserve Swagger paths and expand OpenAPI server defaults for matching', async () => {
  const swagger = { swagger: '2.0', host: 'api.example.test', basePath: '/v1' };
  const server = {
    url: 'https://{environment}.example.test/{version}',
    variables: { environment: { default: 'api' }, version: { default: 'v1' } }
  };
  for (const [definition, expected] of [
    [swagger, 'api.example.test/v1'],
    [{ ...swagger, schemes: ['http', 'https'] }, 'http://api.example.test/v1'],
    [{ openapi: '3.0.3', servers: [server] }, 'https://api.example.test/v1']
  ]) {
    const harness = createHarness();
    const spec = { ...definition, paths: { '/items': { get: { operationId: 'getItems' } } } };
    await harness.select('items.json', JSON.stringify(spec));
    assert.equal(harness.prompts[0].defaultValue, expected);
    const payload = JSON.parse(harness.fetches[0].options.body);
    assert.equal(payload.baseUrl, expected);
    assert.deepEqual(payload.spec, spec);
    const proxy = new ProxyServer(null);
    proxy.apiSpecs = [payload];
    assert.equal(proxy.matchApiSpec('GET', '/v1/items', 'api.example.test')?.operationId, 'getItems');
    assert.equal(proxy.matchApiSpec('GET', '/items', 'api.example.test'), null);
  }
});

test('the short .yml extension is parsed as YAML', async () => {
  const harness = createHarness();
  await harness.select('swagger.YML', 'swagger: "2.0"\ninfo:\n  title: Legacy API\npaths: {}\n');

  assert.equal(harness.fetches.length, 1);
  assert.equal(JSON.parse(harness.fetches[0].options.body).spec.swagger, '2.0');
});

test('invalid YAML and scalar documents fail before prompting or uploading', async t => {
  for (const [name, text] of [
    ['invalid.yaml', 'openapi: [unterminated'],
    ['scalar.yml', 'just a string']
  ]) {
    await t.test(name, async () => {
      const harness = createHarness();
      await harness.select(name, text);

      assert.equal(harness.fetches.length, 0);
      assert.equal(harness.prompts.length, 0);
      assert.equal(harness.reloads, 0);
      assert.equal(harness.toasts.length, 1);
      assert.equal(harness.toasts[0].type, 'error');
      assert.match(harness.toasts[0].message, /^Failed to load spec: /);
    });
  }
});

test('alias-heavy YAML is rejected before prompting or serializing an upload', async () => {
  const harness = createHarness();
  const aliases = Array.from({ length: 21 }, () => '*shared').join(', ');
  await harness.select('alias-heavy.yaml', `
openapi: 3.1.0
paths: {}
shared: &shared
  type: string
expanded: [${aliases}]
`);

  assert.equal(harness.fetches.length, 0);
  assert.equal(harness.prompts.length, 0);
  assert.equal(harness.reloads, 0);
  assert.equal(harness.toasts.length, 1);
  assert.match(harness.toasts[0].message, /aliases exceeded maxAliases \(0\)/);
});

test('even a single YAML alias is rejected before it can expand', async () => {
  const harness = createHarness();
  await harness.select('aliased.yaml', `
openapi: 3.1.0
paths: {}
shared: &shared
  type: string
expanded: *shared
`);

  assert.equal(harness.fetches.length, 0);
  assert.equal(harness.prompts.length, 0);
  assert.equal(harness.reloads, 0);
  assert.equal(harness.toasts.length, 1);
  assert.match(harness.toasts[0].message, /aliases exceeded maxAliases \(0\)/);
});

test('cyclic YAML aliases are rejected before the base URL prompt', async () => {
  const harness = createHarness();
  await harness.select('cyclic.yaml', `
openapi: 3.1.0
paths: {}
cycle: &cycle
  - *cycle
`);

  assert.equal(harness.fetches.length, 0);
  assert.equal(harness.prompts.length, 0);
  assert.equal(harness.toasts.length, 1);
  assert.match(harness.toasts[0].message, /aliases exceeded maxAliases \(0\)/);
});

test('wide JSON arrays upload without a secondary graph traversal', async () => {
  const harness = createHarness();
  const zeros = Array.from({ length: 250000 }, () => 0);
  await harness.select('wide.json', JSON.stringify({
    openapi: '3.1.0',
    paths: {},
    values: zeros
  }));

  assert.equal(harness.fetches.length, 1);
  assert.equal(harness.prompts.length, 1);
  assert.equal(harness.toasts[0].type, 'success');
});

test('oversized API spec files are rejected before their contents are read', async () => {
  const harness = createHarness();
  await harness.select('large.yaml', 'openapi: 3.1.0\npaths: {}\n', 10 * 1024 * 1024 + 1);

  assert.equal(harness.reads, 0);
  assert.equal(harness.fetches.length, 0);
  assert.equal(harness.prompts.length, 0);
  assert.deepEqual(harness.toasts, [
    { message: 'Failed to load spec: API specification files must not exceed 10 MiB', type: 'error' }
  ]);
});

test('a missing YAML browser parser reports a load error without an upload', async () => {
  const harness = createHarness({ parser: null });
  await harness.select('pet-api.yaml', 'openapi: 3.1.0\npaths: {}\n');

  assert.equal(harness.fetches.length, 0);
  assert.deepEqual(harness.toasts, [
    { message: 'Failed to load spec: YAML parser is unavailable', type: 'error' }
  ]);
});

test('the server exposes the packaged YAML bundle before the application script', () => {
  const indexSource = fs.readFileSync(path.join(repoRoot, 'src', 'index.js'), 'utf8');
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'index.html'), 'utf8');

  assert.match(indexSource, /node_modules', 'js-yaml', 'dist', 'browser'/);
  assert.match(indexSource, /api\.app\.use\('\/vendor\/js-yaml', express\.static\(JS_YAML_DIR\)\)/);
  const yamlScript = html.indexOf('/vendor/js-yaml/js-yaml.umd.min.js');
  const monacoLoader = html.indexOf('/vendor/monaco/vs/loader.js');
  const bootstrapScript = html.indexOf('/bootstrap.js');
  assert.ok(yamlScript >= 0 && yamlScript < monacoLoader && monacoLoader < bootstrapScript);
});
