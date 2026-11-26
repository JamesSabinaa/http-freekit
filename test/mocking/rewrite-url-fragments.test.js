import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { ProxyServer } from '../../src/proxy/proxy-server.js';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('URL rewrites omit fragments on direct and upstream routes without changing encoded hashes', async t => {
  const received = [];
  const handler = (request, response) => {
    received.push(request.url);
    response.end('ok');
  };
  const origin = http.createServer(handler);
  const upstream = http.createServer(handler);
  const originPort = await listen(origin);
  const upstreamPort = await listen(upstream);
  const proxy = new ProxyServer(null, { port: 0 });
  await proxy.start();
  t.after(async () => {
    await proxy.stop();
    await new Promise(resolve => origin.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
  });
  const path = '/rewritten%23path?value=%23query';
  const rewritten = `http://127.0.0.1:${originPort}${path}`;

  for (const viaUpstream of [false, true]) {
    proxy.setUpstreamProxy(viaUpstream ? { host: '127.0.0.1', port: upstreamPort } : null);
    for (const preStep of [false, true]) {
      for (const buffered of [false, true]) {
        await t.test(`upstream=${viaUpstream}, preStep=${preStep}, buffered=${buffered}`, async () => {
          proxy.mockRules = [{
            enabled: true,
            matchers: [{ type: 'wildcard' }],
            ...(preStep ? { preSteps: [{ type: 'rewrite-url', value: `${rewritten}#client-only` }] } : {}),
            action: {
              type: 'transform-request',
              ...(!preStep ? { urlMode: 'modify', urlReplace: `${rewritten}#client-only` } : {}),
              ...(buffered ? { resBodyMode: 'replace-fixed', resBody: 'edited' } : {})
            }
          }];
          const response = await new Promise((resolve, reject) => {
            const request = http.get({
              host: '127.0.0.1', port: proxy.server.address().port,
              path: `http://127.0.0.1:${originPort}/original`
            }, result => {
              result.resume();
              result.once('end', () => resolve(result));
            });
            request.once('error', reject);
          });
          assert.equal(response.statusCode, 200);
          assert.equal(received.at(-1), viaUpstream ? rewritten : path);
        });
      }
    }
  }
});
