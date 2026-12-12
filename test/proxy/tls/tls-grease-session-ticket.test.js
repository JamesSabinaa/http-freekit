import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { trackClientHellos } from 'read-tls-client-hello';
import { isSupported } from 'tls-impersonate';
import { addCustomExtension, constants } from 'tls-impersonate/dist/native.js';
import { CertificateAuthority } from '../../../src/proxy/certificate-authority.js';
import { ProxyServer } from '../../../src/proxy/proxy-server.js';

test('mirrored GREASE extensions tolerate matching TLS 1.3 session ticket extensions', {
  timeout: 15000
}, async t => {
  if (!isSupported()) return t.skip('native TLS mirroring requires a supported runtime');

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'freekit-grease-ticket-'));
  const ca = new CertificateAuthority(dataDir);
  await ca.initialize();
  const certificate = await ca.generateCertForHost('localhost');
  const greaseIds = [0x1a1a, 0xcaca];
  const receivedHellos = [];
  const serverTls = {
    key: certificate.key,
    cert: certificate.cert,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3'
  };
  const serverContext = tls.createSecureContext(serverTls);
  // Force the random collision observed in Google's NewSessionTicket messages.
  // These are server-initiated advertisements, not negotiated capabilities.
  for (const id of greaseIds) {
    addCustomExtension(serverContext, {
      extensionType: id,
      context: constants.SSL_EXT_CLIENT_HELLO | constants.SSL_EXT_TLS1_3_NEW_SESSION_TICKET,
      data: Buffer.alloc(0)
    });
  }
  const server = https.createServer({
    ...serverTls,
    SNICallback: (_servername, callback) => callback(null, serverContext)
  }, (request, response) => {
    receivedHellos.push(request.socket.tlsClientHello);
    response.end('grease-ticket-ok');
  });
  trackClientHellos(server);
  const proxy = new ProxyServer(null);
  proxy.setTrustedCAs([ca.caCertPath]);
  t.after(async () => {
    proxy._destroyUpstreamAgent();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');

  const hello = {
    tlsVersion: 0x0303,
    cipherSuites: [0x1301, 0xc02f],
    extensions: [
      { id: greaseIds[0], data: null },
      { id: 0, data: { serverName: 'localhost' } },
      { id: 10, data: { groups: [29, 23] } },
      { id: 11, data: { formats: [0] } },
      { id: 13, data: { algorithms: [0x0403, 0x0804] } },
      { id: 16, data: { protocols: ['http/1.1'] } },
      { id: 35, data: { ticketLength: 0 } },
      { id: 43, data: { versions: [0x0304, 0x0303] } },
      { id: 45, data: { modes: [1] } },
      { id: 51, data: { entries: [{ group: 29, keyExchangeLength: 32 }] } },
      { id: greaseIds[1], data: null }
    ]
  };
  const options = proxy._getUpstreamTlsOptions(
    'localhost', hello, ['http/1.1']
  );
  assert.ok(options.secureContext, 'exercise native mirroring rather than its fallback');
  // Reuse the mirrored context as real intercepted requests do.
  for (let attempt = 0; attempt < 2; attempt++) {
    const body = await new Promise((resolve, reject) => {
      const request = https.get({
        ...options,
        hostname: 'localhost',
        port: server.address().port,
        headers: { connection: 'close' }
      }, response => {
        assert.equal(response.statusCode, 200);
        assert.equal(response.socket.getProtocol(), 'TLSv1.3');
        let body = '';
        response.on('data', chunk => { body += chunk; });
        response.once('error', reject);
        response.once('end', () => resolve(body));
      });
      request.once('error', reject);
    });
    assert.equal(body, 'grease-ticket-ok');
  }
  assert.equal(receivedHellos.length, 2);
  for (const receivedHello of receivedHellos) {
    for (const id of greaseIds) {
      assert.ok(receivedHello.extensions.some(extension => extension.id === id),
        `GREASE extension 0x${id.toString(16)} must remain in the upstream ClientHello`);
    }
  }
});
