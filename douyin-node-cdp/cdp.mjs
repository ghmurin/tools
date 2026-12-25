/**
 * Minimal Chrome DevTools Protocol (CDP) client using Node.js built-in fetch, net, child_process & WebSocket.
 * Supports:
 *   1. Existing browser via CDP (/json/version or Chrome 144+ DevToolsActivePort on macOS/Windows/Linux, or ws:// URL)
 *   2. Managed standalone Chrome window fallback (persistent .chrome-profile/, zero re-login after first sign-in)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CDP_URL = process.env.CDP_URL || `http://127.0.0.1:${process.env.CDP_PORT || '9222'}`;
export const MANAGED_PROFILE_DIR = path.join(__dirname, '.chrome-profile');

export function getActivePortCandidates(platform = process.platform, env = process.env, homedir = os.homedir()) {
  if (platform === 'darwin') {
    const appSupport = path.join(homedir, 'Library', 'Application Support');
    return [
      path.join(appSupport, 'Google', 'Chrome', 'DevToolsActivePort'),
      path.join(appSupport, 'Google', 'Chrome Canary', 'DevToolsActivePort'),
      path.join(appSupport, 'Google', 'Chrome Beta', 'DevToolsActivePort'),
      path.join(appSupport, 'Microsoft Edge', 'DevToolsActivePort'),
      path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort'),
      path.join(appSupport, 'Arc', 'User Data', 'DevToolsActivePort'),
      path.join(appSupport, 'Chromium', 'DevToolsActivePort'),
    ];
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    return [
      path.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
      path.join(localAppData, 'Google', 'Chrome Beta', 'User Data', 'DevToolsActivePort'),
      path.join(localAppData, 'Google', 'Chrome SxS', 'User Data', 'DevToolsActivePort'),
      path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'),
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'DevToolsActivePort'),
      path.join(localAppData, 'Chromium', 'User Data', 'DevToolsActivePort'),
    ];
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(homedir, '.config');
  return [
    path.join(configHome, 'google-chrome', 'DevToolsActivePort'),
    path.join(configHome, 'google-chrome-beta', 'DevToolsActivePort'),
    path.join(configHome, 'chromium', 'DevToolsActivePort'),
    path.join(configHome, 'microsoft-edge', 'DevToolsActivePort'),
    path.join(configHome, 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort'),
  ];
}

export function findChromeExecutable(platform = process.platform, env = process.env) {
  const candidates = [];
  if (env.CHROME_PATH) candidates.push(env.CHROME_PATH);
  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const r of roots) {
      candidates.push(
        path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
      );
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/brave-browser'
    );
  }
  for (const exe of candidates) {
    try {
      if (exe && fs.existsSync(exe)) return exe;
    } catch {
      continue;
    }
  }
  return null;
}

function checkTcpOpen(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export function parseDevToolsActivePortContent(content) {
  const lines = String(content || '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const port = Number(lines[0]);
  const wsPath = lines[1];
  if (!Number.isInteger(port) || port <= 0 || !wsPath.startsWith('/')) return null;
  return { port, wsPath, wsUrl: `ws://127.0.0.1:${port}${wsPath}` };
}

export function readDevToolsActivePort(expectedPort = null) {
  let permissionDeniedFile = null;
  for (const file of getActivePortCandidates()) {
    try {
      const parsed = parseDevToolsActivePortContent(fs.readFileSync(file, 'utf8'));
      if (!parsed) continue;
      if (expectedPort && parsed.port !== expectedPort) continue;
      return { ...parsed, file };
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        permissionDeniedFile = file;
      }
      continue;
    }
  }
  if (permissionDeniedFile) {
    const err = new Error(
      `终端没有权限读取 Chrome 调试文件（${permissionDeniedFile}）。可在 macOS「系统设置 → 隐私与安全性」允许终端访问其他 App 数据、直接粘贴 ws:// 地址，或点「启动独立窗口模式」。`
    );
    err.code = 'EPERM';
    throw err;
  }
  return null;
}

let sharedConn = null;
let sharedWsUrl = null;
let managedProc = null;
let managedCdpUrl = null;

export function getManagedState() {
  return {
    running: Boolean(managedProc && managedProc.exitCode === null && managedCdpUrl),
    cdpUrl: managedCdpUrl || '',
  };
}

export async function launchManagedChrome({ openUrl = 'https://www.douyin.com/' } = {}) {
  if (managedProc && managedProc.exitCode === null && managedCdpUrl) {
    return { cdpUrl: managedCdpUrl, alreadyRunning: true };
  }
  const exe = findChromeExecutable();
  if (!exe) {
    throw new Error('未在本机找到 Chrome / Edge / Chromium 可执行文件，可通过环境变量 CHROME_PATH 指定路径。');
  }
  fs.mkdirSync(MANAGED_PROFILE_DIR, { recursive: true, mode: 0o700 });
  const port = await findFreePort();
  const proc = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${MANAGED_PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      openUrl,
    ],
    { stdio: 'ignore' }
  );
  managedProc = proc;
  managedCdpUrl = `http://127.0.0.1:${port}`;
  proc.once('exit', () => {
    if (managedProc === proc) {
      managedProc = null;
      managedCdpUrl = null;
      if (sharedConn) {
        sharedConn.close();
        sharedConn = null;
        sharedWsUrl = null;
      }
    }
  });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error('独立 Chrome 窗口启动失败或已提前退出。');
    }
    try {
      const res = await fetch(`${managedCdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const info = await res.json();
        if (info.webSocketDebuggerUrl) {
          return { cdpUrl: managedCdpUrl, alreadyRunning: false, browser: info.Browser || 'Chrome' };
        }
      }
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('等待独立 Chrome 窗口就绪超时。');
}

export function stopManagedChrome() {
  if (sharedConn && managedCdpUrl && sharedWsUrl?.includes(new URL(managedCdpUrl).port)) {
    sharedConn.close();
    sharedConn = null;
    sharedWsUrl = null;
  }
  if (managedProc && managedProc.exitCode === null) {
    managedProc.kill();
  }
  managedProc = null;
  managedCdpUrl = null;
}

export async function resolveCdpEndpoint(cdpUrl = DEFAULT_CDP_URL) {
  const effectiveUrl = cdpUrl || (getManagedState().running ? managedCdpUrl : DEFAULT_CDP_URL);
  const trimmed = String(effectiveUrl).trim();
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    return { wsUrl: trimmed, mode: 'ws', browser: 'Chrome (WebSocket)' };
  }

  const base = trimmed.replace(/\/+$/, '');
  const parsed = new URL(base);
  const expectedPort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);

  try {
    const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const info = await res.json();
      if (info.webSocketDebuggerUrl) {
        const isManaged = Boolean(managedCdpUrl && base === managedCdpUrl);
        return {
          wsUrl: info.webSocketDebuggerUrl,
          mode: isManaged ? 'managed' : 'json-version',
          browser: isManaged ? `独立窗口模式（${info.Browser || 'Chrome'}）` : (info.Browser || 'Chrome'),
        };
      }
    }
  } catch {
    // Fall through to DevToolsActivePort check
  }

  const active = readDevToolsActivePort(expectedPort) || readDevToolsActivePort(null);
  if (active) {
    const listening = await checkTcpOpen('127.0.0.1', active.port);
    if (listening) {
      return {
        wsUrl: active.wsUrl,
        mode: 'active-port',
        browser: `Chrome (DevToolsActivePort :${active.port})`,
      };
    }
  }

  throw new Error(`未检测到正在监听的 Chrome 调试端口（${base}）`);
}

export async function checkChromeStatus(cdpUrl = DEFAULT_CDP_URL) {
  const managed = getManagedState();
  try {
    const endpoint = await resolveCdpEndpoint(cdpUrl);
    const active = Boolean(sharedConn && sharedConn.isOpen() && sharedWsUrl === endpoint.wsUrl);
    const hint = endpoint.mode === 'active-port' && !active
      ? '（首次解析时请在 Chrome 弹窗点「允许」）'
      : '';
    return {
      connected: true,
      authorized: active,
      mode: endpoint.mode,
      managed,
      cdpUrl,
      browser: endpoint.browser,
      message: active
        ? `已连接并授权本机浏览器（${endpoint.browser}）`
        : `已检测到本机浏览器（${endpoint.browser}）${hint}`,
    };
  } catch (err) {
    return {
      connected: false,
      authorized: false,
      mode: 'none',
      managed,
      cdpUrl,
      browser: '',
      message: err.message,
    };
  }
}

export class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  async connect(timeoutMs = 60000) {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('连接 Chrome WebSocket 超时（若 Chrome 弹出允许调试确认框，请点击「允许」）'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });

      ws.addEventListener('error', (event) => {
        clearTimeout(timer);
        reject(new Error(event?.message || '无法连接 Chrome WebSocket（可能被拒绝或调试已关闭）'));
      });

      ws.addEventListener('message', (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) {
            rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          } else {
            res(msg.result);
          }
          return;
        }
        if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const fn of handlers) {
              try {
                fn(msg.params, msg.sessionId);
              } catch {
                // Ignore listener errors
              }
            }
          }
        }
      });

      ws.addEventListener('close', () => {
        if (sharedConn === this) {
          sharedConn = null;
          sharedWsUrl = null;
        }
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error('Chrome 调试连接已断开'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30000) {
    if (!this.isOpen()) {
      return Promise.reject(new Error('CDP 未连接'));
    }
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 调用超时: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, new Set());
    }
    this.listeners.get(method).add(fn);
    return () => this.off(method, fn);
  }

  off(method, fn) {
    this.listeners.get(method)?.delete(fn);
  }

  close() {
    if (this.isOpen()) {
      this.ws.close();
    }
  }
}

export class CdpPage {
  constructor(conn, targetId, sessionId) {
    this.conn = conn;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.unsubs = [];
  }

  send(method, params = {}) {
    return this.conn.send(method, params, this.sessionId);
  }

  on(method, fn) {
    const wrapped = (params, sid) => {
      if (sid === this.sessionId) fn(params);
    };
    const unsub = this.conn.on(method, wrapped);
    this.unsubs.push(unsub);
    return () => {
      unsub();
      const idx = this.unsubs.indexOf(unsub);
      if (idx >= 0) this.unsubs.splice(idx, 1);
    };
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS 执行异常';
      throw new Error(text);
    }
    return res.result?.value;
  }

  async dispose() {
    for (const unsub of this.unsubs.splice(0)) {
      unsub();
    }
    try {
      await this.conn.send('Target.closeTarget', { targetId: this.targetId });
    } catch {
      // Tab may already be closed
    }
  }
}

async function getSharedConnection(cdpUrl, emit) {
  const endpoint = await resolveCdpEndpoint(cdpUrl);
  if (sharedConn && sharedConn.isOpen() && sharedWsUrl === endpoint.wsUrl) {
    return sharedConn;
  }
  if (sharedConn) {
    sharedConn.close();
    sharedConn = null;
    sharedWsUrl = null;
  }
  if (endpoint.mode === 'active-port') {
    emit('正在连接本机 Chrome（如果 Chrome 弹出「允许远程调试」提示，请点允许）…');
  }
  const conn = new CdpConnection(endpoint.wsUrl);
  await conn.connect(60000);
  sharedConn = conn;
  sharedWsUrl = endpoint.wsUrl;
  return conn;
}

export async function withChromeTab(fn, { cdpUrl = DEFAULT_CDP_URL, foreground = false, emit = () => {} } = {}) {
  const conn = await getSharedConnection(cdpUrl, emit);
  let page = null;
  try {
    const { targetId } = await conn.send(
      'Target.createTarget',
      { url: 'about:blank', background: !foreground },
      undefined,
      60000
    );
    const { sessionId } = await conn.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    page = new CdpPage(conn, targetId, sessionId);
    await page.send('Page.enable');
    await page.send('Network.enable');
    await page.send('Runtime.enable');
    return await fn(page);
  } finally {
    if (page) {
      await page.dispose();
    }
  }
}
