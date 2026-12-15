import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import express from 'express';
import { fileURLToPath } from 'url';
import { CertificateAuthority } from './proxy/certificate-authority.js';
import { installWindowsCaTrust } from './proxy/windows-ca-trust.js';
import { ProxyServer } from './proxy/proxy-server.js';
import { ApiServer } from './api/api-server.js';
import { InterceptorManager } from './interceptors/interceptor-manager.js';
import { McpServerBridge } from './mcp/mcp-server.js';
import { resolveMcpEnabled } from './mcp/enabled-state.js';
import {
  createMcpLaunchConfig,
  removeMcpRuntimeDescriptor,
  writeMcpRuntimeDescriptor
} from './mcp/launch-config.js';
import { Settings } from './settings.js';
import { resolveProxyPortRange } from './proxy/port-range.js';
import { restoreSavedHttp2Setting } from './proxy/http2-config.js';
import { restoreUpstreamProxySetting } from './proxy/upstream-proxy-config.js';
import { restoreHttpsWhitelistSetting } from './proxy/https-whitelist.js';
import { restoreSavedTlsMaterialSettings } from './proxy/tls-material-config.js';
import { restoreSavedTlsFingerprintSetting } from './proxy/tls-fingerprint-config.js';
import { startWithValidatedApiPort } from './startup-config.js';
import { restoreSavedRuleSettings } from './startup-rule-restoration.js';
import { restoreSavedApiSpecs } from './startup-api-spec-restoration.js';
import { formatProxyAuthority, getLocalProxyHost, resolveProxyBindAddress } from './interceptors/proxy-bind-reachability.js';
import { reportDesktopApiPortInUse } from './desktop-startup-ipc.js';
import { applyManualSystemCaTrustAcknowledgement } from './proxy/manual-system-ca-trust.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Configuration
// When running inside Electron, use a writable user data path for CA certs
const DATA_DIR = process.env.ELECTRON
  ? path.join(process.env.APPDATA || process.env.HOME || __dirname, 'http-freekit', 'data')
  : path.join(__dirname, '..', 'data');
const UI_DIR = path.join(__dirname, 'ui');
const SHARED_TRAFFIC_DIR = path.join(__dirname, 'traffic');
const MCP_STDIO_ENABLED = process.argv.includes('--mcp-stdio');
const MCP_RUNTIME_DESCRIPTOR_PATH = process.env.HTTP_FREEKIT_MCP_DESCRIPTOR_PATH
  || path.join(DATA_DIR, 'mcp-runtime.json');

// Stdio MCP reserves stdout for JSON-RPC framing. Redirect before any startup logs.
if (MCP_STDIO_ENABLED) {
  console.log = (...args) => console.error(...args);
}

async function main() {
  return startWithValidatedApiPort(process.env.API_PORT, initializeApplication);
}

async function initializeApplication(apiPort) {
  console.log('');
  console.log('  ╔══════════════════════════════════════╗');
  console.log('  ║          HTTP FreeKit v1.0.0          ║');
  console.log('  ║   HTTP(S) Debugging & Testing Tool    ║');
  console.log('  ╚══════════════════════════════════════╝');
  console.log('');

  // Ensure data directory exists
  fs.mkdirSync(DATA_DIR, { recursive: true });

  // 1. Initialize Certificate Authority
  console.log('[Boot] Initializing Certificate Authority...');
  const ca = new CertificateAuthority(DATA_DIR);
  const certInfo = await ca.initialize({ autoRenewExpiring: false });
  console.log(`[Boot] CA certificate: ${certInfo.certPath}`);
  console.log(`[Boot] CA fingerprint: ${certInfo.fingerprint.substring(0, 16)}...`);

  // Install CA cert into OS trust store (Windows) so browsers trust our MITM certs.
  // Installs a regenerated CA before deleting only the prior exact thumbprint,
  // so migration cannot leave the application without a trusted current CA.
  // The cert stays in the store across restarts — we never remove it on shutdown.
  if (certInfo.automaticRenewalDeferred) {
    console.warn(
      '[Boot] Automatic CA renewal was deferred to preserve existing client trust; ' +
      'schedule renewal from Settings > TLS when clients are ready to install the replacement'
    );
  }
  if (process.platform === 'win32') {
    try {
      const trustResult = installWindowsCaTrust(certInfo);
      ca.systemTrustInstalled = true;
      console.log('[Boot] CA certificate present in Windows user trust store');
      try {
        ca.setPendingReplacementFingerprints(trustResult.remainingReplacementFingerprints);
      } catch (error) {
        // Leaving the previous journal intact is safe: exact-thumbprint cleanup
        // will be retried after the next successful installation.
        console.log('[Boot] Could not update CA replacement state (non-critical):', error.message);
      }
      if (trustResult.replacementRemovalErrors.length > 0) {
        console.log(
          '[Boot] Could not remove replaced CA trust entries (non-critical):',
          trustResult.replacementRemovalErrors.map(item => item.error.message).join('; ')
        );
      }
    } catch (err) {
      ca.systemTrustInstalled = false;
      console.log('[Boot] Could not install CA cert in trust store (non-critical):', err.message);
    }
  } else {
    const manualTrust = applyManualSystemCaTrustAcknowledgement({
      ca,
      initialization: certInfo,
      platform: process.platform,
      environment: process.env
    });
    if (manualTrust.trusted) {
      console.warn(
        '[Boot] Treating the current FreeKit CA as system-trusted because ' +
        'HTTP_FREEKIT_SYSTEM_CA_TRUSTED=1 was explicitly set'
      );
    }
    if (ca.getCertInfo().certificateReplacementPending) {
      console.warn(
        `[Boot] The CA was regenerated; manually reinstall ${certInfo.certPath} in external trust stores`
      );
    }
  }

  // 2. Load persistent settings
  const settings = new Settings(DATA_DIR);
  console.log(`[Boot] Settings loaded from ${DATA_DIR}/settings.json`);

  const proxyPortRange = resolveProxyPortRange(settings, process.env.PROXY_PORT);
  const configuredProxyBindHost = process.env.PROXY_BIND_HOST ||
    settings.get('proxyBindHost', '127.0.0.1');
  // Resolve hostnames once so the proxy and remote interceptors use the exact
  // same interface address, even when a hostname has multiple DNS results.
  const proxyBindHost = await resolveProxyBindAddress(configuredProxyBindHost);

  // 3. Initialize Interceptor Manager (pass CA and proxy reachability settings)
  const interceptors = new InterceptorManager(ca, {
    dataDir: DATA_DIR,
    proxyBindHost
  });
  await interceptors.initialize();

  // 4. Initialize Proxy Server
  const rangeLabel = proxyPortRange.minPort === proxyPortRange.maxPort
    ? String(proxyPortRange.minPort)
    : `${proxyPortRange.minPort}-${proxyPortRange.maxPort}`;
  console.log(`[Boot] Starting proxy in port range ${rangeLabel}...`);
  const proxy = new ProxyServer(ca, {
    port: proxyPortRange.minPort,
    bindHost: proxyBindHost,
    ...proxyPortRange,
    onRequest: (data) => {
      return api.onTrafficEvent(data);
    },
    onSuppressedRequestCompletion: (data) => {
      return api.onSuppressedTrafficCompletion(data);
    }
  });

  // Restore saved proxy settings
  restoreUpstreamProxySetting(proxy, settings);
  const savedTlsPassthrough = settings.get('tlsPassthrough');
  if (savedTlsPassthrough) {
    try {
      proxy.setTlsPassthrough(savedTlsPassthrough);
    } catch (error) {
      console.error(`[Boot] Ignoring invalid saved TLS passthrough hosts: ${error.message}`);
    }
  }
  restoreSavedHttp2Setting(proxy, settings);
  restoreSavedTlsMaterialSettings(proxy, settings);
  restoreHttpsWhitelistSetting(proxy, settings);
  restoreSavedTlsFingerprintSetting(proxy, settings);
  restoreSavedRuleSettings(proxy, settings);
  restoreSavedApiSpecs(proxy, settings);

  // 5. Initialize API Server (with UI serving)
  const api = new ApiServer(proxy, ca, interceptors, {
    port: apiPort,
    authToken: process.env.AUTH_TOKEN || null,
    bottingToolsWorkDir: path.join(DATA_DIR, 'bottingtools-proxy-queues')
  });
  api.settings = settings; // Give API server access to persist settings
  proxy.filterSafeFonts = settings.get('filterSafeFonts', false) === true;

  // Serve the browser entry point and the shared pure traffic-domain modules.
  api.app.use('/shared/traffic', express.static(SHARED_TRAFFIC_DIR));
  api.app.use(express.static(UI_DIR));

  // Serve Phosphor Icons assets from node_modules
  const PHOSPHOR_DIR = path.join(__dirname, '..', 'node_modules', '@phosphor-icons', 'web', 'src');
  api.app.use('/vendor/phosphor', express.static(PHOSPHOR_DIR));

  // Serve Monaco Editor assets from node_modules
  const MONACO_DIR = path.join(__dirname, '..', 'node_modules', 'monaco-editor', 'min');
  api.app.use('/vendor/monaco', express.static(MONACO_DIR));

  // Serve protobufjs browser bundle for schema-aware protobuf/gRPC body decoding
  const PROTOBUFJS_DIR = path.join(__dirname, '..', 'node_modules', 'protobufjs', 'dist');
  api.app.use('/vendor/protobufjs', express.static(PROTOBUFJS_DIR));

  // Serve pako browser bundle for gzip/deflate gRPC message decompression
  const PAKO_DIR = path.join(__dirname, '..', 'node_modules', 'pako', 'dist', 'browser');
  api.app.use('/vendor/pako', express.static(PAKO_DIR));

  // Serve js-yaml's browser bundle for OpenAPI/Swagger YAML imports
  const JS_YAML_DIR = path.join(__dirname, '..', 'node_modules', 'js-yaml', 'dist', 'browser');
  api.app.use('/vendor/js-yaml', express.static(JS_YAML_DIR));

  // Formatting stays local in both browser and packaged desktop installations.
  api.app.use('/vendor/beautifier', express.static(path.join(__dirname, '..', 'node_modules', 'js-beautify', 'js', 'lib')));
  api.app.use('/vendor/acorn', express.static(path.join(__dirname, '..', 'node_modules', 'acorn', 'dist')));
  api.app.use('/vendor/css-tree', express.static(path.join(__dirname, '..', 'node_modules', 'css-tree', 'dist')));

  // 5. Start servers
  await proxy.start();
  try {
    await api.start();
  } catch (error) {
    if (process.env.ELECTRON === '1' && error?.code === 'EADDRINUSE') {
      await reportDesktopApiPortInUse(apiPort);
    }
    throw error;
  }
  if (process.env.ELECTRON === '1' && typeof process.send === 'function' && process.connected) {
    process.send({ type: 'http-freekit:server-ready', port: apiPort });
  }

  // 6. Initialize MCP Server (Model Context Protocol)
  const mcpEnabled = resolveMcpEnabled(settings);
  const mcpBridge = new McpServerBridge({
    apiServer: api,
    proxyServer: proxy,
    interceptorManager: interceptors,
    options: {
      enabled: mcpEnabled,
      launchConfig: createMcpLaunchConfig({
        executablePath: process.env.HTTP_FREEKIT_MCP_EXECUTABLE || process.execPath,
        bridgeScript: path.join(__dirname, 'mcp', 'stdio-bridge.js'),
        descriptorPath: MCP_RUNTIME_DESCRIPTOR_PATH,
        electronRuntime: process.env.ELECTRON === '1',
        packagedAppRuntime: process.env.HTTP_FREEKIT_MCP_PACKAGED_APP === '1',
        remountingPackagedApp: process.env.HTTP_FREEKIT_MCP_REMOUNTING_APP === '1'
      })
    }
  });
  api.setMcpBridge(mcpBridge);
  mcpBridge.startSse(api.app);
  const mcpRuntimeInstanceId = crypto.randomUUID();
  writeMcpRuntimeDescriptor({
    descriptorPath: MCP_RUNTIME_DESCRIPTOR_PATH,
    sseUrl: `http://127.0.0.1:${apiPort}/mcp/sse`,
    authToken: process.env.AUTH_TOKEN || null,
    instanceId: mcpRuntimeInstanceId
  });
  const removeOwnMcpRuntimeDescriptor = () => {
    removeMcpRuntimeDescriptor(MCP_RUNTIME_DESCRIPTOR_PATH, mcpRuntimeInstanceId);
  };
  process.once('exit', removeOwnMcpRuntimeDescriptor);

  console.log('');
  console.log('  ┌─────────────────────────────────────┐');
  const proxyAddress = formatProxyAuthority(getLocalProxyHost(proxy.bindHost), proxy.port);
  const proxyStr = `http://${proxyAddress}`;
  const uiStr = `http://127.0.0.1:${apiPort}`;
  const apiStr = `http://127.0.0.1:${apiPort}/api`;
  const mcpStr = mcpEnabled ? `http://127.0.0.1:${apiPort}/mcp/sse` : 'Disabled';
  console.log(`  │  Proxy:  ${proxyStr.padEnd(26)}│`);
  console.log(`  │  UI:     ${uiStr.padEnd(26)}│`);
  console.log(`  │  API:    ${apiStr.padEnd(26)}│`);
  console.log(`  │  MCP:    ${mcpStr.padEnd(26)}│`);
  console.log('  └─────────────────────────────────────┘');
  console.log('');
  console.log('  Configure your browser/app to use proxy: ' + proxyAddress);
  console.log('  Or use the Intercept tab in the UI to launch a pre-configured browser.');
  console.log('');
  console.log('  Press Ctrl+C to stop.');
  console.log('');

  // Graceful shutdown
  let shutdownPromise = null;
  const notifyDesktopShutdown = (message) => {
    if (typeof process.send !== 'function' || !process.connected) return Promise.resolve();

    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve();
      };
      const timeout = setTimeout(finish, 250);
      try {
        process.send(message, finish);
      } catch {
        finish();
      }
    });
  };
  const notifyDesktopShutdownComplete = () => notifyDesktopShutdown({
    type: 'http-freekit:shutdown-complete'
  });
  const notifyDesktopShutdownFailed = error => notifyDesktopShutdown({
    type: 'http-freekit:shutdown-failed',
    error: error?.message || String(error)
  });
  const notifyDesktopShutdownProgress = progress => {
    if (typeof process.send !== 'function' || !process.connected) return;
    try {
      process.send({ type: 'http-freekit:shutdown-progress', ...progress }, () => {});
    } catch {}
  };
  const shutdown = (exitCode = 0) => {
    const finalExitCode = Number.isInteger(exitCode) ? exitCode : 0;
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        interceptors.beginShutdown();
        console.log('\n[Shutdown] Stopping servers...');
        removeOwnMcpRuntimeDescriptor();
        await mcpBridge.stop({ bestEffort: true });
        await interceptors.deactivateAll({ onProgress: notifyDesktopShutdownProgress });
        await proxy.stop();
        await api.stop();
        console.log('[Shutdown] Goodbye!');
        await notifyDesktopShutdownComplete();
        process.exit(finalExitCode);
      })().catch(async error => {
        await notifyDesktopShutdownFailed(error);
        shutdownPromise = null;
        throw error;
      });
    }
    return shutdownPromise;
  };

  api.setShutdownHandler(shutdown);

  // If launched with --mcp-stdio, enable stdio transport for Claude Desktop.
  // A terminal framing failure must also stop the servers that keep this process alive.
  if (MCP_STDIO_ENABLED) {
    await mcpBridge.startStdio({ onFatalError: () => shutdown(1) });
  }

  const shutdownFromSignal = () => {
    shutdown().catch(error => {
      console.error('[Shutdown] Cleanup failed; send SIGINT or SIGTERM again to retry:', error);
    });
  };
  process.on('SIGINT', shutdownFromSignal);
  process.on('SIGTERM', shutdownFromSignal);
}

main().catch((err) => {
  console.error('[Fatal]', err);
  process.exit(1);
});
