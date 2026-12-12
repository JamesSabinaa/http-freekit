import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { constants } from 'tls-impersonate/dist/native.js';

test('mirrored GREASE extensions allow server-initiated TLS 1.3 messages', async t => {
  // The native add callback only emits ClientHello extensions, even on a
  // test server. Observe the actual OpenSSL registrations on the client.
  const entry = import.meta.resolve('tls-impersonate');
  const native = new URL('./native.js', entry).href;
  const observer = 'data:text/javascript,' + encodeURIComponent(`
    export * from '${native}';
    import { addCustomExtension as register } from '${native}';
    export const registrations = [];
    export function addCustomExtension(ctx, options) {
      register(ctx, options);
      registrations.push(options);
    }
  `);
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (context.parentURL === entry && id === './native.js') {
        return { url: observer, shortCircuit: true };
      }
      return next(id, context);
    }
  });
  t.after(() => hooks.deregister());
  const { ProxyServer } = await import('../../../src/proxy/proxy-server.js');
  const { registrations } = await import(observer);
  const proxy = new ProxyServer(null);
  if (!proxy.getTlsFingerprintFidelity().clientHelloMirroringSupported) {
    return t.skip('native TLS mirroring requires a supported runtime');
  }
  t.after(() => proxy._destroyUpstreamAgent());
  const greaseIds = [0x1a1a, 0xcaca];
  const options = proxy._getUpstreamTlsOptions('localhost', {
    version: 0x0303,
    cipherSuites: [0x1301, 0xc02f],
    extensions: [
      { id: greaseIds[0] },
      { id: 10, data: { groups: [29, 23] } },
      { id: 13, data: { algorithms: [0x0403, 0x0804] } },
      { id: 43, data: { versions: [0x0304, 0x0303] } },
      { id: greaseIds[1] }
    ]
  });
  assert.ok(options.secureContext);
  for (const id of greaseIds) {
    const registration = registrations.find(item => item.extensionType === id);
    assert.ok(registration);
    for (const flag of ['SSL_EXT_CLIENT_HELLO', 'SSL_EXT_TLS1_3_NEW_SESSION_TICKET',
      'SSL_EXT_TLS1_3_CERTIFICATE_REQUEST']) {
      assert.ok(registration.context & constants[flag], `Missing ${flag} for GREASE ${id}`);
    }
  }
});
