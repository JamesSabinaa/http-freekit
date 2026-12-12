import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http2 from 'node:http2';
import tls from 'node:tls';
import test from 'node:test';

import { ProxyServer } from '../../../src/proxy/proxy-server.js';

function fakeSession() {
  const session = new EventEmitter();
  session.destroyed = false;
  session.closed = false;
  session.closeCalls = 0;
  session.close = () => {
    session.closeCalls++;
    session.closed = true;
  };
  session.destroy = () => { session.destroyed = true; };
  return session;
}

test('passthrough H2 sessions use and cache by captured ClientHello parameters', async t => {
  const proxy = new ProxyServer(null);
  let tlsOptions;
  t.mock.method(proxy, '_connectTcp', async () => ({ destroy() {} }));
  t.mock.method(tls, 'connect', options => {
    tlsOptions = options;
    return { destroy() {} };
  });
  proxy.setTlsFingerprint('passthrough');
  const originalConnect = http2.connect;
  const connections = [];
  http2.connect = (url, options) => {
    const session = fakeSession();
    connections.push({ url, options: tlsOptions, session });
    queueMicrotask(() => session.emit('connect'));
    return session;
  };
  t.after(() => {
    proxy._closeAllH2Sessions();
    http2.connect = originalConnect;
  });

  const chromeLike = {
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3',
    ciphers: 'TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256',
    sigalgs: 'ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256',
    ecdhCurve: 'X25519:P-256'
  };
  const firefoxLike = {
    ...chromeLike,
    ciphers: 'TLS_CHACHA20_POLY1305_SHA256:ECDHE-RSA-CHACHA20-POLY1305'
  };

  const first = await proxy._getH2Session('fingerprint.example.test', 443, chromeLike);
  const reused = await proxy._getH2Session('fingerprint.example.test', 443, { ...chromeLike });
  const second = await proxy._getH2Session('fingerprint.example.test', 443, firefoxLike);

  assert.equal(first, reused);
  assert.notEqual(first, second);
  assert.equal(connections.length, 2);
  assert.equal(proxy._h2Sessions.size, 2);
  assert.equal(connections[0].url, 'https://fingerprint.example.test:443');
  assert.equal(connections[0].options.minVersion, chromeLike.minVersion);
  assert.equal(connections[0].options.maxVersion, chromeLike.maxVersion);
  assert.equal(connections[0].options.ciphers, chromeLike.ciphers);
  assert.equal(connections[0].options.sigalgs, chromeLike.sigalgs);
  assert.equal(connections[0].options.ecdhCurve, chromeLike.ecdhCurve);
  assert.deepEqual(connections[0].options.ALPNProtocols, ['h2']);
  assert.equal(connections[1].options.ciphers, firefoxLike.ciphers);
});

test('connection pools separate distinct TLS preferences but reuse equivalent key shares', t => {
  const proxy = new ProxyServer(null);
  t.after(() => proxy._destroyUpstreamAgent());
  const hello = {
    version: 771,
    cipherSuites: [0x1301, 0xc02f],
    extensions: [
      { id: 43, data: { versions: [772, 771] } },
      { id: 51, data: { entries: [{ group: 29, keyExchangeLength: 32 }] } },
      { id: 27, data: { algorithms: [2] } },
      { id: 28, data: { recordSizeLimit: 16385 } }
    ]
  };
  const agent = proxy._getFingerprintAgent('direct', hello);
  for (const [index, data] of [
    { versions: [771] }, { entries: [{ group: 23 }] }, { algorithms: [1] }, { recordSizeLimit: 4096 }
  ].entries()) {
    const other = structuredClone(hello);
    other.extensions[index].data = data;
    assert.notEqual(proxy._getFingerprintAgent('direct', other), agent);
  }
  const equivalent = structuredClone(hello);
  equivalent.extensions[1].data.entries[0].keyExchangeLength = 33;
  assert.equal(proxy._getFingerprintAgent('direct', equivalent), agent);
});

test('passthrough H2 TLS options retain the captured ordered ALPN fallback', () => {
  const proxy = new ProxyServer(null);
  proxy.setTlsFingerprint('passthrough');
  const clientHello = {
    tlsVersion: 0x0303,
    cipherSuites: [0x1301, 0xc02f],
    extensions: [
      { id: 0x000a, data: { groups: [0x001d, 0x0017] } },
      { id: 0x000d, data: { algorithms: [0x0403, 0x0804] } },
      { id: 0x0010, data: { protocols: ['h2', 'http/1.1'] } }
    ]
  };

  const options = proxy._getUpstreamTlsOptions(
    'fingerprint.example.test', clientHello, ['h2'], true
  );

  assert.deepEqual(options.ALPNProtocols, ['h2', 'http/1.1']);
});

test('default and static TLS fingerprints offer the requested H2 ALPN', t => {
  const cachedCurveSupport = new Map(ProxyServer._ecdhCurveSupport);
  for (const curve of ['X25519', 'P-256', 'P-384', 'P-521']) {
    ProxyServer._ecdhCurveSupport.set(curve, true);
  }
  t.after(() => {
    ProxyServer._ecdhCurveSupport.clear();
    for (const [curve, supported] of cachedCurveSupport) {
      ProxyServer._ecdhCurveSupport.set(curve, supported);
    }
  });

  for (const fingerprint of ['default', 'safari-18']) {
    const proxy = new ProxyServer(null);
    proxy.setTlsFingerprint(fingerprint);

    const options = proxy._getUpstreamTlsOptions(
      'fingerprint.example.test', null, ['h2'], true
    );

    assert.deepEqual(options.ALPNProtocols, ['h2']);
  }
});

test('changing the TLS fingerprint evicts sessions and the fingerprinted proxy agent', t => {
  const proxy = new ProxyServer(null);
  const firstSession = fakeSession();
  const firstTimer = setTimeout(() => {}, 60000);
  let agentDestroyed = false;
  proxy._h2Sessions.set('cached.example.test:443', {
    session: firstSession,
    timer: firstTimer,
    pending: null,
    attempt: Symbol('first')
  });
  proxy._h2Blacklist.add('blacklisted.example.test:443');
  proxy._upstreamAgent = { destroy: () => { agentDestroyed = true; } };
  proxy._upstreamAgentKey = 'old-fingerprint';
  t.after(() => proxy._closeAllH2Sessions());

  proxy.setTlsFingerprint('safari-18');

  assert.equal(firstSession.closeCalls, 1);
  assert.equal(agentDestroyed, true);
  assert.equal(proxy._h2Sessions.size, 0);
  assert.equal(proxy._h2Blacklist.size, 0);

  const retainedSession = fakeSession();
  proxy._h2Sessions.set('retained.example.test:443', {
    session: retainedSession,
    timer: setTimeout(() => {}, 60000),
    pending: null,
    attempt: Symbol('retained')
  });
  proxy.setTlsFingerprint('safari-18');

  assert.equal(retainedSession.closeCalls, 0);
  assert.equal(proxy._h2Sessions.size, 1);
});

test('legacy passthrough restores the previous public OpenSSL option mapping', () => {
  const proxy = new ProxyServer(null);
  proxy.setTlsFingerprint('legacy-passthrough');
  const options = proxy._getUpstreamTlsOptions('legacy.example.test', {
    tlsVersion: 0x0303,
    cipherSuites: [0x0a0a, 0x1301, 0xc02f],
    groups: [0x1a1a, 0x001d, 0x0017],
    sigalgs: [0x0403, 0x0804],
    extensions: []
  });

  assert.equal(options.secureContext, undefined);
  assert.equal(options.ciphers, 'TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256');
  assert.equal(options.ecdhCurve, 'X25519:prime256v1');
  assert.equal(options.sigalgs, 'ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256');
  assert.equal(options.minVersion, 'TLSv1.2');
  assert.equal(options.maxVersion, 'TLSv1.3');
  assert.deepEqual(options.ALPNProtocols, ['http/1.1']);
});
