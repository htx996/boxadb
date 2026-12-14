import * as adb from './vendor/adb.js';
import * as stream from './vendor/stream-extra.js';
import CredentialStore from './vendor/adb-credential-web.js';
import { t } from './i18n.js';
import { unzipSync } from './vendor/fflate.js';

// 桥地址：Pages 场景固定连本机 127.0.0.1:8765。
// 自托管形态（NAS/Docker）改为同源 + 前缀，前缀由服务端运行时注入，前端无构建期改写：
//   <meta name="boxadb-mode" content="selfhosted"> + <meta name="boxadb-prefix" ...>（容器为空）
export const selfHosted = typeof document !== 'undefined'
  && document.querySelector('meta[name="boxadb-mode"]')?.content === 'selfhosted';
const bridgePrefix = typeof document !== 'undefined'
  ? (document.querySelector('meta[name="boxadb-prefix"]')?.content || '') : '';
export const BRIDGE_BASE = selfHosted
  ? `${location.protocol}//${location.host}${bridgePrefix}`
  : 'http://127.0.0.1:8765';
const DEFAULT_PORT = 5555;                            // 固定端口，不进输入框
// 连不上时的提示按形态给：NAS/Docker 版根本没有「电脑上的桥接程序」这回事
const bridgeHint = selfHosted
  ? '请确认盒子已开机、与 NAS 在同一网络，并已开启网络调试'
  : '请确认电脑上的桥接程序正在运行（窗口别关），且盒子与本机在同一网络';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let handle = null; // { adb, closeSocket }

// ── 桥的统一 adbkey（跨端免重复授权）──
// 桥已经有一把 RSA 私钥（/data/adb-peer.json 里的 adbkeyPem）。拿得到就用它签 AUTH，
// 于是同一台 NAS 后面的所有浏览器共用一把钥匙，盒子只需授权一次；
// 拿不到（老桥 404 / 没带 Node / 卷不可写 / 未解锁）就退回原来的「每浏览器各一把」，
// 最差也只是回到今天的行为，不会把连接搞挂。判定一律以桥的应答为准，不按形态写死。
let _keyProbe = null;
async function sharedAdbKey() {
  if (_keyProbe) return _keyProbe;
  _keyProbe = (async () => {
    try {
      const r = await fetch(BRIDGE_BASE + '/adbkey', { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) return { key: null, locked: r.status === 401, reason: r.status };
      const j = await r.json().catch(() => ({}));
      if (!j || typeof j.key !== 'string') return { key: null, locked: false, reason: 'bad-shape' };
      const bin = atob(j.key);
      const buffer = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buffer[i] = bin.charCodeAt(i);
      return { key: { buffer, name: j.name || 'boxadb@bridge' }, locked: false, reason: '' };
    } catch { return { key: null, locked: false, reason: 'unreachable' }; }
  })();
  return _keyProbe;
}
// 给界面用：这一台是不是已经启用了「一把钥匙通吃」
// 解锁成功后要重新探一次，否则「被口令挡住」这个结果会被永久缓存
export function resetSharedProbes() { _keyProbe = null; _devProbe = null; scanProbe = null; }
export async function adbKeyShared() { const p = await sharedAdbKey(); return !!p.key; }
export async function adbKeyState() { const p = await sharedAdbKey(); return { enabled: !!p.key, locked: !!p.locked, reason: p.reason }; }
async function resolveCredentialStore() {
  const p = await sharedAdbKey();
  if (!p.key) return new CredentialStore('boxadb');
  const k = p.key;
  return { async* iterateKeys() { yield { buffer: k.buffer, name: k.name }; }, async generateKey() { return { buffer: k.buffer, name: k.name }; } };
}

// ── 服务端设备列表（存 /data/devices.json）──
// 探测也按应答形状：必须看到 devices 数组才算支持；被口令挡住时不写死缓存，解锁后还能重新探。
let _devProbe = null;
export async function devicesSupported() {
  if (_devProbe === true) return true;
  try {
    const r = await fetch(BRIDGE_BASE + '/devices', { credentials: 'same-origin', cache: 'no-store' });
    if (!r.ok) return r.status !== 401 && (_devProbe = false);
    const d = await r.json().catch(() => ({}));
    const ok = !!d && Array.isArray(d.devices);
    if (ok) _devProbe = true;
    return ok;
  } catch { return false; }
}
export const bridgeDevices = (body) => api('/devices', body);

// 连接诊断：把「连不上」拆成浏览器侧能确定的四种情况，供 ?diag=1 面板显示。
// 依据是 WS 隧道有没有建立：没建立=端口没人监听/桥不可达；建立了但 adbd 立刻断开=
// 那个端口跑的是 TLS（无线调试）或不是 adbd。
const diag = { bridge: BRIDGE_BASE, target: '', kind: '', detail: '', tcpip: '' };
export function getDiag() { return Object.assign({}, diag); }

// ── 把 WebSocket 字节流包成 ADB 的包流 ───────────────
async function bridgeStream(host, port) {
  const wsUrl = BRIDGE_BASE.replace(/^http/, 'ws') +
    `/adb?host=${encodeURIComponent(host)}&port=${port}`;
  const socket = new WebSocket(wsUrl);
  socket.binaryType = 'arraybuffer';
  let inbound = 0;                       // 入向字节：有来文＝adbd 在说话（多半是 AUTH，等用户点允许）
  let firstByte = -1;                    // 首字节判型：'C'/'A'＝明文 ADB 报文；0x14-0x17＝TLS 记录（加密端口）

  await new Promise((resolve, reject) => {
      const t = setTimeout(() => { try { socket.close(); } catch {} const e = new Error('连接超时：' + bridgeHint); e.code = 'BRIDGE_TIMEOUT'; reject(e); }, 8000);
      socket.onopen = () => { clearTimeout(t); resolve(); };
      socket.onerror = () => { clearTimeout(t); const e = new Error('无法连接：' + bridgeHint); e.code = 'BRIDGE_UNREACHABLE'; reject(e); };
  });

  const readable = new ReadableStream({
    start(c) {
      socket.onmessage = e => {
        if (e.data instanceof ArrayBuffer) {
          if (firstByte < 0 && e.data.byteLength > 0) firstByte = new Uint8Array(e.data)[0];
          inbound += e.data.byteLength; c.enqueue(new Uint8Array(e.data));
        }
        else c.error(new Error('桥接返回了非二进制数据'));
      };
      socket.onerror = () => c.error(new Error('桥接连接错误'));
      socket.onclose = () => c.close();
    },
    cancel() { try { socket.close(); } catch {} },
  });
  const writable = new stream.MaybeConsumable.WritableStream({
    write(chunk) { if (socket.readyState !== WebSocket.OPEN) throw new Error('桥接已关闭'); socket.send(chunk); },
    close() { try { socket.close(); } catch {} },
    abort() { try { socket.close(); } catch {} },
  });

  return {
    connection: {
      readable: readable.pipeThrough(new stream.StructDeserializeStream(adb.AdbPacket)),
      writable: stream.pipeFrom(writable, new adb.AdbPacketSerializeStream()),
    },
    inbound: () => inbound,
    firstByte: () => firstByte,
    closeSocket: () => { try { socket.close(); } catch {} },
  };
}

// ── 连接（含 RSA 认证；首次要在盒子上允许调试）────────
export async function connect({ ip, port = DEFAULT_PORT, onStall, authTimeoutMs = 30000, stallMs = 8000 } = {}) {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip || '')) throw new Error('请输入合法 IPv4，如 192.168.66.157');
  diag.target = ip + ':' + port; diag.kind = ''; diag.detail = ''; diag.tcpip = '';
  let stream;
  try {
    stream = await bridgeStream(ip, port);
  } catch (e) {
    diag.kind = e && e.code === 'BRIDGE_TIMEOUT' ? 'A-桥/端口无响应' : 'A-端口没人监听';
    diag.detail = String(e && e.message || e);
    throw e;
  }
  const { connection, closeSocket } = stream;
  // 对端首字节是 TLS 记录头（0x14-0x17）＝无线调试的加密端口，明文进不去
  const isTlsPeer = () => { const b = stream.firstByte ? stream.firstByte() : -1; return b >= 0x14 && b <= 0x17; };
  const tlsErr = () => { const err = new Error('这个端口只接受加密连接（无线调试），需要配对'); err.code = 'NEED_PAIRING'; return err; };
  let transport;
  try {
    // 认证本身最长等 30 秒（盒子弹窗要点允许）；但 8 秒内一个 ADB 报文都没有，
    // 几乎可以断定对端在等 TLS ClientHello —— 先给用户一句人话，别让他干等。
    const auth = adb.AdbDaemonTransport.authenticate({ serial: `${ip}:${port}`, connection, credentialStore: await resolveCredentialStore() });
    const first = await Promise.race([
      auth.then(() => 'ok', () => 'err'),
      new Promise(r => setTimeout(() => r('stall'), stallMs)),
    ]);
    // 关键区分：8 秒没结果，但期间**有报文往来** = adbd 已发了 AUTH、正等用户在盒子上点「允许」，
    // 这不是 TLS 端口、更不是失败；只有完全没来文才像 TLS 配对端口。
    if (first === 'stall') {
      // 加密端口最常见：要么回了 TLS 记录（首字节 0x14-0x17），要么干脆沉默。
      // 两种都立刻判「需要配对」，别让用户干等满 authTimeoutMs。
      if (isTlsPeer()) throw tlsErr();
      if (stream.inbound && stream.inbound() > 0) {
        diag.kind = 'D-明文可达，等盒子授权';
        diag.detail = `已收到 ${stream.inbound()} 字节：设备在等用户点「允许 USB 调试」`;
        if (onStall) { try { onStall('await-allow'); } catch {} }
      } else {
        diag.kind = 'C-端口无响应（疑似 TLS 配对端口）';
        diag.detail = `${stallMs / 1000} 秒内没有任何 ADB 报文：对端在等 TLS 握手，明文进不去`;
        if (onStall) { try { onStall('tls'); } catch {} }
        throw tlsErr();
      }
    }
    transport = await withTimeout(auth, authTimeoutMs, '还在等电视上的「允许 USB 调试」：点完允许再按一次连接即可');
  } catch (e) {
    closeSocket();
    // 明文报文被 TLS 端口拒掉时，解析流会先炸——首字节说了算，优先判加密端口
    if (isTlsPeer()) { diag.kind = 'C-端口只接受 TLS（无线调试配对类）'; diag.detail = String(e && e.message || e); throw tlsErr(); }
    const m = String(e?.message || e);
    if (/auth/i.test(m)) { diag.kind = 'D-明文可达，等盒子授权'; diag.detail = m; throw new Error(t('err.unauthTv')); }
    // adbd 应答一下就断开：典型是端口上跑的是无线调试（TLS）而不是明文 ADB，或根本没开 5555
    if (/connection closed unexpectedly/i.test(m)) {
      diag.kind = 'C-端口只接受 TLS（无线调试配对类）'; diag.detail = m;
      const err = new Error('这台设备没在 5555 上监听'); err.code = 'NEED_PORT'; throw err;
    }
    // 其它断开类错误（配对端口常见）也按 TLS 处理，但原文照记，便于继续归类
    diag.kind = /closed|reset|EOF|unexpected/i.test(m) ? 'C-端口拒绝明文（配对端口常见）' : 'E-其它';
    diag.detail = m;
    throw e;
  }
  diag.kind = 'B-已连上（明文 ADB 可达）'; diag.detail = '';
  const a = new adb.Adb(transport);
  handle = { adb: a, closeSocket };
  _sdk = null;   // 换设备复位 SDK 缓存
  a.disconnected.then(() => { if (handle && handle.adb === a) handle = null; }, () => {});
  return { adb: a, closeSocket };
}

// ── USB 直连（WebUSB，仅 Chromium）─────────────────────
// 少数机型不便走 WiFi 桥时的兜底。关键前提：本机 adb server 会占着 USB 句柄，
// 浏览器要连之前必须先 `adb kill-server` 释放，否则 requestDevice 拿到也连不上。
export async function connectUsb() {
  if (!navigator.usb) throw new Error(t('err.noWebUsb'));
  const { AdbDaemonWebUsbDeviceManager } = await import('./vendor/adb-daemon-webusb.js');
  const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
  let device;
  try {
    device = await manager.requestDevice();
  } catch (e) {
    if (/busy|claim|open/i.test(String(e && e.message || e)))
      throw new Error(t('err.usbBusy2'));
    throw new Error(t('err.usbCancelled'));
  }
  if (!device) throw new Error(t('err.usbCancelled'));
  const connection = await device.connect();   // WebUSB 的 connection 已是 ADB 包流，直接喂 authenticate
  let transport;
  try {
    transport = await withTimeout(
      adb.AdbDaemonTransport.authenticate({ serial: device.serial || 'usb', connection, credentialStore: await resolveCredentialStore() }),
      30000, '连接超时：请在盒子上允许 USB 调试'
    );
  } catch (e) {
    try { device.close(); } catch {}
    throw /auth/i.test(String(e?.message || e)) ? new Error('设备未授权：请在盒子弹窗点「允许 USB 调试」') : e;
  }
  const a = new adb.Adb(transport);
  handle = { adb: a, closeSocket: () => { try { device.close(); } catch {} } };
  _sdk = null;
  a.disconnected.then(() => { if (handle && handle.adb === a) handle = null; }, () => {});
  return { adb: a };
}

export function connected() { return !!handle; }

export async function disconnect() {
  if (!handle) return;
  const h = handle; handle = null; _sdk = null;
  try { await h.adb.close(); } catch {}
  try { h.closeSocket(); } catch {}
}

function requireAdb() { if (!handle) throw new Error(t('tm.notConn2')); return handle.adb; }

// 设备 Android SDK 级别（连接后惰性取一次并缓存；断开/换设备复位）。取不到返回 0。
let _sdk = null;
export async function deviceSdk() {
  if (_sdk != null) return _sdk;
  try {
    const s = (await shell('getprop ro.build.version.sdk')).trim();
    _sdk = parseInt(s, 10) || 0;
  } catch { _sdk = 0; }
  return _sdk;
}

// 让 adbd 自己切到固定端口（等价于电脑上的 adb tcpip 5555）：
// 走已建立的 ADB 通道，不需要 adb 二进制、不需要 root、不需要电脑参与。
// ── 无线调试配对：浏览器拿不到 TLS 客户端证书与导出密钥，只有桥能做 ──
// 口令 token 只放 sessionStorage：关浏览器即失效，也不进 localStorage 长期留痕
export function gateToken() { try { return sessionStorage.getItem('boxadb.gate') || ''; } catch { return ''; } }
export function setGateToken(t) { try { t ? sessionStorage.setItem('boxadb.gate', t) : sessionStorage.removeItem('boxadb.gate'); } catch {} }
async function api(path, body) {
  const h = { 'Content-Type': 'application/json' };
  const tok = gateToken();
  if (tok) h['X-BoxADB-Pass-Token'] = tok;   // 反代把 Cookie 吃掉时的兜底通道
  const init = body
    ? { method: 'POST', headers: h, body: JSON.stringify(body), credentials: 'same-origin' }
    : { headers: h, credentials: 'same-origin' };
  const r = await fetch(BRIDGE_BASE + path, init);
  const d = await r.json().catch(() => ({}));
  if (d && d.error) {
    // 桥侧话术是中文，英文/繁体界面按 code 换成本地文案，认不出的 code 才回退原文
    const local = t('hint.' + d.error);
    const msg = (local && local !== 'hint.' + d.error) ? local : (d.hint || d.error);
    const e = new Error(msg); e.code = d.error; e.step = d.error; throw e;
  }
  if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
  return d;
}
export const discoverWireless = (host) => api('/discover' + (host ? '?host=' + encodeURIComponent(host) : ''));
let wirelessProbe = null;
export function wirelessAvailable() {              // 桥是否真的实现了配对接口（桥没带配对组件 → 404 → 界面不出配对口）
  // 所有形态一律以探测为准，绝不按形态写死：Pages+桌面随包 Node 的桥同样支持配对。
  // 必须看到「发现结果的样子」才算支持：只看「没报错」会被 SPA 兜底（200 + index.html）骗出死控件
  if (!wirelessProbe) wirelessProbe = discoverWireless().then((d) => !!(d && Array.isArray(d.connect))).catch(() => false);
  return wirelessProbe;
}
export const pairWireless = (o) => api('/pair', o);
export const recoverWireless = (host, quick) => api('/recover', quick ? { host, quick: true } : { host });

// ── 局域网扫描：桥没开 BRIDGE_SCAN 时 /scan 是 404，界面就不该出现这个按钮 ──
// 与配对三接口同一套判定（以应答形状为准，不按形态写死）。probe=1 只问能力、不真的扫。
export async function scanLAN(probe) {
  const r = await fetch(BRIDGE_BASE + '/scan' + (probe ? '?probe=1' : ''), { cache: 'no-store', credentials: 'same-origin' });
  const d = await r.json().catch(() => ({}));
  // 404/405 = 这个桥没有扫描能力；401 = 有能力但你还没解锁。两者绝不能混为一谈，
  // 否则「先被口令挡住」会被当成「不支持」永久缓存，解锁后按钮再也不出现。
  return Object.assign({ supported: r.status !== 404 && r.status !== 405, locked: r.status === 401, status: r.status }, d);
}
// ── 外网访问口令：状态查询 / 解锁 / 主动锁定 ──
export async function gateStatus() {
  const r = await fetch(BRIDGE_BASE + '/gate', { cache: 'no-store', credentials: 'same-origin' });
  if (!r.ok) return { required: false, unlocked: true, unsupported: true };  // 老桥没有这个接口 = 不拦
  const d = await r.json().catch(() => ({}));
  return { required: !!d.required, unlocked: d.unlocked !== false, lockLeft: Number(d.lockLeft) || 0 };
}
export async function gateUnlock(pass) {
  const r = await fetch(BRIDGE_BASE + '/gate/unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pass }), credentials: 'same-origin', cache: 'no-store',
  });
  const d = await r.json().catch(() => ({}));
  if (r.ok && d.token) setGateToken(d.token);
  return { status: r.status, ...d };
}
export async function gateLock() {
  try { await fetch(BRIDGE_BASE + '/gate/lock', { method: 'POST', credentials: 'same-origin' }); } catch {}
  setGateToken('');
}

let scanProbe = null;
export function scanAvailable() {
  if (scanProbe) return scanProbe;
  scanProbe = scanLAN(true).then((d) => {
    if (d.locked) { scanProbe = null; return true; }   // 被口令挡住 ≠ 不支持，别缓存这个结论
    return !!d.supported;
  }).catch(() => false);
  return scanProbe;
}

export async function enableTcpip(port = DEFAULT_PORT) {
  const a = requireAdb();
  try {
    const r = await (a.tcpip && a.tcpip.enable ? a.tcpip.enable(port) : rawTcpip(a, port));
    diag.tcpip = '✓ adbd 应答：' + String(r).trim();
    return r;
  } catch (e) { diag.tcpip = '✗ 失败：' + String(e && e.message || e); throw e; }
}
async function rawTcpip(a, port) {
  const out = await a.createSocketAndWait(`tcpip:${port}`);
  if (!/restarting in TCP mode/i.test(String(out))) throw new Error(String(out || t('err.tcpipFail')));
  return out;
}

// ── 底层：跑一条一次性 shell，返回文本输出 ──────────────
// 用 subprocess（shellProtocol 优先，其次 noneProtocol），命令结束流会关闭，
// 不会像 createSocket('shell:') 那样在某些 adbd 上不关流导致永久 await。
// 桥是否活着：WS 建隧道失败时，用它区分「桥根本没开」和「桥在、只是设备连不上」。
// 必须看到 /health 返回 2xx 才算活着：静态服务器对不存在的路径也会答 404，
// 只凭「有响应」判断会把 NAS 上应用已停止误判成桥正常（/health 自首个发布就在，不存在老桥没有的情况）。
export async function bridgeAlive() {
  try { return (await fetch(BRIDGE_BASE + '/health', { cache: 'no-store' })).ok; }
  catch { return false; }
}

export async function shell(cmd) {
  const a = requireAdb();
  const sp = a.subprocess?.shellProtocol;
  const np = a.subprocess?.noneProtocol;
  try {
    if (sp) {
      const proc = await sp.spawn(cmd);
      try {
        const [out, err] = await Promise.all([collect(proc.stdout), collect(proc.stderr)]);
        await Promise.race([proc.exited, sleep(3000)]);
        const dec = new TextDecoder();
        return dec.decode(out) + (err && err.length ? dec.decode(err) : '');
      } finally { try { await proc.stdin?.close(); } catch {} }
    }
    if (np) {
      const proc = await np.spawn(cmd);
      try {
        const out = await collect(proc.output);
        await Promise.race([proc.exited, sleep(3000)]);
        return new TextDecoder().decode(out);
      } finally { try { await proc.stdin?.close(); } catch {} }
    }
    const sock = await a.createSocket('shell:' + cmd);
    try { return new TextDecoder().decode(await collect(sock.readable)); }
    finally { try { await sock.close(); } catch {} }
  } catch (e) {
    if (e && /abort|timeout/i.test(String(e.name||''))) return '';
    throw e;
  }
}

// 容错版 collect：流被 error('Socket closed') 打断时，保留已读到的部分而不是抛错。
async function collectTolerant(readable) {
  const r = readable.getReader(); const parts = [];
  for (;;) {
    let step;
    try { step = await r.read(); } catch { break; }
    if (step.done) break;
    parts.push(step.value);
  }
  const size = parts.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(size); let p = 0; for (const c of parts) { out.set(c, p); p += c.length; }
  return out;
}

async function collect(readable) {
  const r = readable.getReader(); const parts = [];
  for (;;) { const { value, done } = await r.read(); if (done) break; parts.push(value); }
  const size = parts.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(size); let p = 0; for (const c of parts) { out.set(c, p); p += c.length; }
  return out;
}

// ── 列应用：scope='third' 第三方（-3）/ 'system' 系统（-s）；顺带标记已禁用的包 ──
export async function listApps({ scope = 'third' } = {}) {
  const raw = await shell(`pm list packages ${scope === 'system' ? '-s' : '-3'}`);
  const pkgs = raw.split('\n').map(l => (l.match(/^package:(.+)$/) || [])[1]).filter(Boolean);
  let disabled = new Set();
  try {
    const d = await shell('pm list packages -d');
    disabled = new Set(d.split('\n').map(l => (l.match(/^package:(.+)$/) || [])[1]).filter(Boolean));
  } catch {}
  // 尽力补一个人类可读名：从包名尾段（真实图标/label 走 PackageManager dump，后续增强）
  return pkgs.map(pkg => ({ pkg, name: pkg.split('.').filter(Boolean).slice(-1)[0] || pkg, disabled: disabled.has(pkg) }));
}

export async function keyevent(code) { return shell(`input keyevent ${code}`); }

export async function launch(pkg) {
  const a = requireAdb();
  const out = await shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  if (/no activities|no events|error|exception/i.test(out)) {
    // 回退：取 launcher activity 再 am start
    const act = (await shell(`cmd package resolve-activity --brief ${pkg}`)).split('\n').pop().trim();
    if (act && act.includes('/')) return shell(`am start -n ${act}`);
    throw new Error('无法启动该应用');
  }
  return out;
}
export async function forceStop(pkg) { return shell(`am force-stop ${pkg}`); }
export async function clearData(pkg)  { return shell(`pm clear ${pkg}`); }
export async function uninstall(pkg)  { return shell(`pm uninstall ${pkg}`); }

// 系统应用不能卸载，只能禁用（disable-user 对当前用户生效，无需 root，可随时 enable 恢复）
export async function disableApp(pkg) {
  const out = await shell(`pm disable-user --user 0 ${pkg}`);
  if (!/new state:\s*disabled/i.test(out)) throw new Error((out || '').trim() || '禁用失败：该应用可能受系统保护');
  return out;
}
export async function enableApp(pkg) {
  const out = await shell(`pm enable ${pkg}`);
  if (!/new state:\s*(enabled|default)/i.test(out)) throw new Error((out || '').trim() || '启用失败');
  return out;
}

// 用 exec: 服务跑一条命令并往其 stdin 写二进制（必须 exec:，shell: 会套 PTY 改坏字节）
async function shellWriteBytes(cmd, bytes) {
  const a = requireAdb();
  const sock = await a.createSocket('exec:' + cmd);
  let writeErr = null;
  try {
    const w = sock.writable.getWriter();
    await w.write(bytes);
    try { await w.close(); } catch {}
  } catch (e) {
    // 常见竞态：设备读满 `-S N` 声明的字节后立即回 Success 并关闭该流，
    // 最后一个 WRTE 的 OKAY 被 CLSE 抢先 → adb.js 抛 "Socket closed"。
    // 这并不代表写入失败，稍后用设备回传的 "Success" 判定。
    writeErr = e;
  }
  try {
    // 即便流被打断，也把设备已回传的 stdout 尽量读出来（Success / 具体错误）
    const text = new TextDecoder().decode(await collectTolerant(sock.readable));
    if (/Success/i.test(text)) return text;   // 设备确认收到全部字节 → 忽略尾部关闭竞态
    if (writeErr) throw writeErr;             // 没拿到成功确认且写入确实出错 → 真实失败（多为传输中断）
    return text;
  } finally { try { await sock.close(); } catch {} }
}

// 用 adb sync 把整段字节写到设备文件（obb 用；obb 必须落存储）
async function pushBytes(path, bytes, mtimeSec) {
  const a = requireAdb();
  const sync = await a.sync();
  try {
    const rs = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
    await sync.write({ filename: path, file: rs, permission: 0o644, mtime: mtimeSec || Math.floor(Date.now() / 1000) });
  } finally { try { await sync.dispose(); } catch {} }
}

// ── ABI 预检：在把 APK 传给盒子之前先判断架构兼容性（32 位系统装 64 位包等）──
const KNOWN_ABIS = ['arm64-v8a', 'armeabi-v7a', 'armeabi', 'x86', 'x86_64', 'riscv64'];
const ABI_LABEL = {
  'arm64-v8a': '64 位 ARM（arm64-v8a）',
  'armeabi-v7a': '32 位 ARM（armeabi-v7a）',
  armeabi: '32 位 ARM（armeabi）',
  x86_64: '64 位 x86',
  x86: '32 位 x86',
  riscv64: 'RISC-V 64',
};
const abiLabel = a => ABI_LABEL[a] || a;

// 扫描 apk 字节里的 zip 条目名（不解压内容），收集它需要的 native ABI。
// 信号来源：lib/<abi>/ 目录、config.<abi>.apk split 文件名。
// 返回 Set（可能为空=无 native 代码）；包结构读不出来时返回 null（不拦截，交给设备裁决）。
export function apkRequiredAbis(bytes) {
  const found = new Set();
  try {
    unzipSync(bytes, { filter: f => {
      const n = f.name || '';
      if (n.startsWith('lib/')) {
        const d = n.split('/')[1];
        if (d && KNOWN_ABIS.includes(d)) found.add(d);
      }
      const cm = n.match(/(?:^|\/)config\.([a-z0-9_]+)\.apk$/i);
      if (cm) {
        const a = cm[1].replace(/_/g, '-');
        if (KNOWN_ABIS.includes(a)) found.add(a);
      }
      return false; // 只读目录，不 inflate 任何文件
    } });
  } catch { return null; }
  return found;
}

// 纯判断：required=包需要的 ABI 集合，deviceAbis=设备 abilist。
// 只要有一个 ABI 能对上就放行（universal 包在 32 位机可装）；完全对不上才拦。
export function decideAbiCompat(required, deviceAbis) {
  if (!required || !required.size) return { ok: true };
  if (!deviceAbis || !deviceAbis.length) return { ok: true };
  if ([...required].some(a => deviceAbis.includes(a))) return { ok: true };
  const is32Only = !deviceAbis.includes('arm64-v8a') && deviceAbis.some(a => a === 'armeabi-v7a' || a === 'armeabi');
  if (required.size === 1 && required.has('arm64-v8a') && is32Only) {
    return { ok: false, msg: '这个安装包是 64 位（arm64）版本，你的盒子是 32 位系统，装不了。请下载页面里标着「armeabi-v7a / 32 位」的版本' };
  }
  return { ok: false, msg: `架构不匹配：安装包需要 ${[...required].map(abiLabel).join(' 或 ')}，而盒子只支持 ${deviceAbis.map(abiLabel).join(' / ')}，无法安装` };
}

// 安装前统一预检（拿不到设备 abilist 时不拦截，避免误报）
async function checkAbiCompat(apks) {
  const required = new Set();
  for (const p of apks) {
    const a = apkRequiredAbis(p.bytes);
    if (!a) return; // 有包读不了结构：放行
    a.forEach(x => required.add(x));
  }
  if (!required.size) return;
  let deviceAbis = [];
  try {
    deviceAbis = (await shell('getprop ro.product.cpu.abilist')).trim().split(',').map(s => s.trim()).filter(Boolean);
  } catch { return; }
  const d = decideAbiCompat(required, deviceAbis);
  if (!d.ok) throw new Error(d.msg);
}

// 解析安装包 → { apks:[{name,bytes}], obbs:[{name,pkg,bytes}] }
async function parsePackage(file) {
  const lower = (file.name || '').toLowerCase();
  if (lower.endsWith('.apk')) {
    return { apks: [{ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }], obbs: [] };
  }
  if (lower.endsWith('.xapk') || lower.endsWith('.apkm')) {
    const zip = unzipSync(new Uint8Array(await file.arrayBuffer()));
    let manifestPkg = '';
    if (zip['manifest.json']) { try { manifestPkg = JSON.parse(new TextDecoder().decode(zip['manifest.json'])).pkg || ''; } catch {} }
    const apks = [], obbs = [];
    for (const [k, v] of Object.entries(zip)) {
      const lk = k.toLowerCase();
      if (lk.endsWith('.apk')) apks.push({ name: k.split('/').pop(), bytes: v });
      else if (lk.endsWith('.obb')) {
        const base = k.split('/').pop();
        const pkg = manifestPkg || (base.match(/\.(.+)\.obb$/) || [])[1] || '';
        obbs.push({ name: base, bytes: v, pkg });
      }
    }
    return { apks, obbs };
  }
  throw new Error('不支持的文件类型（仅支持 .apk / .xapk / .apkm）');
}

// ── 把 INSTALL_FAILED_* / 厂商限制翻成中文指引 ──
export function friendlyInstallError(raw) {
  const s = String(raw || '');
  if (/install_switch_flag|disabled .*from pm|by system default|not allowed to install|install .*disabled/i.test(s))
    return '这台电视（TCL / 雷鸟 / 海信等厂商机型）默认禁止安装第三方应用。请先到电视「设置 → 安全 / 未知来源 / 允许安装第三方应用」里打开再装；也可在下方「ADB 终端」执行 settings put global install_switch_flag 1 试试。';
  if (/INSTALL_FAILED_NO_MATCHING_ABIS|res=-113/i.test(s))
    return '这个应用的 CPU 架构和盒子不匹配（例如给 32 位盒子装了 64 位包），换对应版本再装。';
  if (/INSTALL_FAILED_INSUFFICIENT_STORAGE/i.test(s))
    return '盒子存储空间不足，先清理一些应用或文件再装。';
  if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(s))
    return '已装过同名应用但签名不一致，需要先在盒子上卸载旧版本再装。';
  if (/INSTALL_FAILED_OLDER_SDK|minSdkVersion/i.test(s))
    return '这个应用要求的安卓版本比盒子当前系统更高，装不了。';
  if (/INSTALL_FAILED_ABORTED|user rejected|aborted/i.test(s))
    return '安装被取消了（盒子上的确认弹窗被拒绝或超时）。';
  return s;
}

// ── 安装：APK/XAPK/APKM/APKS，split + obb，流式（APK 不落地，pm install-create/write/commit）──
export async function installFile(file, onProgress) {
  const { apks, obbs } = await parsePackage(file);
  if (!apks.length) throw new Error((file.name || '包') + ' 里没有可安装的 .apk');
  await checkAbiCompat(apks);   // 传输前预检：32 位盒子装 64 位包等，直接用人话拦截
  // base 优先（简单启发式；install-write 一个会话内可含多 split）
  apks.sort((x, y) => (/base/i.test(x.name) ? 0 : 1) - (/base/i.test(y.name) ? 0 : 1));

  const total = apks.reduce((s, p) => s + p.bytes.length, 0) + obbs.reduce((s, o) => s + o.bytes.length, 0);
  let done = 0;
  const tick = n => { done += n; onProgress && onProgress(done, total); };
  const fail = t => /fail|error|exception/i.test(t) && !/success/i.test(t);

  // 安卓 5.0 以下（SDK<21）：没有 pm install 会话 API。
  // 只支持单 APK 的传统安装（推文件 + pm install -r）；XAPK/APKS/APKM 这类分包直接明确提示不支持。
  const sdk = await deviceSdk();
  if (sdk && sdk < 21) {
    if (apks.length > 1 || obbs.length) {
      throw new Error('这台设备系统较旧（Android 5.0 以下），不支持 XAPK/APKS/APKM 分包安装，请下载普通 .apk 版本');
    }
    return await legacyInstall(apks[0], tick, total);
  }

  // 大单包（>8MB、无 obb）：改走 sync 推送 + pm install（绕开会卡住的 install-write 会话流），带停滞重试。
  if (apks.length === 1 && !obbs.length && apks[0].bytes.length > LARGE_APK_BYTES) {
    return await installViaPush(apks[0], onProgress, total);
  }

  const create = await shell('pm install-create -r');
  const m = create.match(/\[(\d+)\]/);
  if (!m) throw new Error(friendlyInstallError('创建安装会话失败：' + create.trim()));
  const sid = m[1];

  try {
    for (const p of apks) {
      const res = await shellWriteBytes(`pm install-write -S ${p.bytes.length} ${sid} ${p.name}`, p.bytes);
      tick(p.bytes.length);
      if (fail(res)) throw new Error(friendlyInstallError('写入 ' + p.name + ' 失败：' + res.trim()));
    }
    for (const o of obbs) {
      if (!o.pkg) continue;
      const dir = `/sdcard/Android/obb/${o.pkg}`;
      await shell(`mkdir -p ${dir}`);
      await pushBytes(`${dir}/${o.name}`, o.bytes);
      tick(o.bytes.length);
    }
    onProgress && onProgress(total, total, 'install');   // 写入完成 → 提交安装（可能偏慢）
    const commit = await shell(`pm install-commit ${sid}`);
    if (fail(commit)) throw new Error(friendlyInstallError('提交安装失败：' + commit.trim()));
    onProgress && onProgress(total, total);
    return (file.name || '包') + ' 安装完成';
  } catch (e) {
    shell(`pm install-abandon ${sid}`).catch(() => {});
    throw e;
  }
}

// 老设备（Android <5.0）传统安装：把 APK 推到 /data/local/tmp → pm install -r → 删除临时文件。
async function legacyInstall(apk, tick) {
  const tmp = `/data/local/tmp/boxadb-${Date.now()}.apk`;
  try {
    await pushBytes(tmp, apk.bytes);
    tick && tick(apk.bytes.length);
    const r = await shell(`pm install -r '${tmp}'`);
    if (!/Success/i.test(r)) throw new Error(friendlyInstallError('安装失败：' + (r || '').trim()));
    return (apk.name || '包') + ' 安装完成';
  } finally {
    try { await shell(`rm -f '${tmp}'`); } catch {}
  }
}

// ── 大 apk 稳妥安装：sync 分块推送到 /data/local/tmp + pm install -r，带「停滞看门狗 + 重试」──
// 为什么：pm install-write 会话流（exec: 一路 stdin 灌整包）在部分老 adbd / 高延迟链路上
// 会卡住（每包等 OKAY，一次不回就永久吊死 → Socket closed）。sync 是另一条通道、另一套确认，
// 且这里按块喂、块间检测有无进展，卡住就断开重推（最多 3 次）。小文件仍走原会话路径。
const PUSH_CHUNK = 1024 * 1024;   // 每次喂给 sync 1MB
const PUSH_STALL_MS = 20000;      // 20s 无进展判为卡死
const PUSH_RETRIES = 3;
const LARGE_APK_BYTES = 8 * 1024 * 1024;

// 分块喂 sync，并用看门狗监控「喂进去的字节数」是否还在涨；不涨就 dispose 打断，抛出 STALL。
async function pushBytesGuarded(path, bytes, onFed) {
  const a = requireAdb();
  const sync = await a.sync();
  let off = 0, lastOff = -1, lastMove = Date.now(), aborted = null;
  const timer = setInterval(() => {
    if (off !== lastOff) { lastOff = off; lastMove = Date.now(); }
    else if (Date.now() - lastMove > PUSH_STALL_MS) {
      aborted = new Error('STALL');
      try { sync.dispose(); } catch {}
    }
  }, 1000);
  try {
    const rs = new ReadableStream({
      pull(c) {
        if (aborted) { c.error(aborted); return; }
        if (off >= bytes.length) { c.close(); return; }
        const slice = bytes.subarray(off, Math.min(off + PUSH_CHUNK, bytes.length));
        off += slice.length;
        c.enqueue(slice);
        onFed && onFed(off);
      }
    });
    await sync.write({ filename: path, file: rs, permission: 0o644, mtime: Math.floor(Date.now() / 1000) });
    if (off < bytes.length) throw new Error('STALL');   // 没喂完就结束了 = 被卡断
  } finally {
    clearInterval(timer);
    try { await sync.dispose(); } catch {}
  }
}

async function installViaPush(apk, onProgress, total) {
  const tmp = `/data/local/tmp/boxadb-${Date.now()}.apk`;
  let lastErr;
  try {
    for (let i = 0; i < PUSH_RETRIES; i++) {
      try {
        await pushBytesGuarded(tmp, apk.bytes, (fed) => onProgress && onProgress(Math.min(fed, total), total, 'transfer'));
        onProgress && onProgress(total, total, 'install');   // 传输完成 → 进入安装（校验/优化，可能偏慢）
        const r = await shell(`pm install -r '${tmp}'`);
        if (!/Success/i.test(r)) throw new Error(friendlyInstallError('安装失败：' + (r || '').trim()));
        return (apk.name || '包') + ' 安装完成';
      } catch (e) {
        lastErr = e;
        try { await shell(`rm -f '${tmp}'`); } catch {}
        if (i < PUSH_RETRIES - 1) await new Promise(r => setTimeout(r, 600));
      }
    }
    throw lastErr;
  } finally {
    try { await shell(`rm -f '${tmp}'`); } catch {}
  }
}

// ── 截图：先写设备文件再 sync 读回，避免 shell PTY 把二进制 \r\n 改坏 ──
export async function screenshot() {
  const a = requireAdb();
  const tmp = '/data/local/tmp/boxadb-shot.png';
  await shell(`screencap -p ${tmp}`);
  try {
    const sync = await a.sync();
    try { const bytes = await collect(sync.read(tmp)); return new Blob([bytes], { type: 'image/png' }); }
    finally { try { await sync.dispose(); } catch {} }
  } finally {
    // 无论成功/失败都删除盒子上的临时截图，避免占用存储
    try { await shell(`rm -f ${tmp}`); } catch {}
  }
}

// 取某个包的 base.apk 绝对路径（抽 manifest/arsc/图标文件用）
export async function baseApkPath(pkg) {
  const out = await shell(`pm path ${pkg}`);
  return (out || '').split('\n').map((s) => s.trim().replace(/^package:/, '')).find((s) => /base\.apk$/.test(s)) || null;
}

// 读设备上某个绝对路径文件的原始字节（复用截图同款 sync.read 二进制通道），返回 Uint8Array
export async function readFileBytes(devPath) {
  const a = requireAdb();
  const sync = await a.sync();
  try { return await collect(sync.read(devPath)); }
  finally { try { await sync.dispose(); } catch {} }
}

// 在设备上解析 APK(zip) 成员路径，返回“候选图标列表”（按分数降序，最多 8 个），供调用方逐个试抽。
// 每个 apk 的候选各自打分打印「score⇥apk⇥name」，外层 sort -rn 全局排序（跨 base 与 split）。
// 打分：base 仅作平手微加(+2)；ic_launcher/app_icon 精确名(+10)；banner 是 TV 宽幅图，不当方形图标重罚(-12)；
// 前景/背景层罚(-15)；密度靠近 xhdpi/xxhdpi 加分。返回 [{apk,member}, ...]（无则空数组）。
export async function pickIconMembers(pkg) {
  const script =
    "for f in $(pm path " + pkg + " | tr -d '\\r' | sed 's/^package://'); do " +
    "unzip -l \"$f\" 2>/dev/null | grep -E 'res/(mipmap|drawable)[^ ]*/.*\\.(png|webp)$' | awk -v A=\"$f\" " +
    "'{n=$NF;split(n,pp,\"/\");b=pp[length(pp)];s=(A ~ /base\\.apk$/)?2:0;" +
    "if(n ~ /\\/mipmap/)s=s+3;" +
    "if(b ~ /^(ic_launcher|app_icon|ic_app|icon)\\.(png|webp)$/)s=s+12;else if(b ~ /launcher|app_icon/)s=s+8;" +
    "if(b ~ /banner/)s=s-12;if(b ~ /(foreground|background|_fg|_bg)/)s=s-15;" +
    "if(b ~ /facebook|notify|notification|abc_|ic_star|button|splash|panel|share|send|search|ic_menu|spinner|progress|checkbox|radiobutton|textfield|textfield/)s=s-25;" +
    "d=-1;if(n ~ /xxxhdpi/)d=5;else if(n ~ /xxhdpi/)d=4;else if(n ~ /xhdpi/)d=3;else if(n ~ /tvdpi/)d=3;else if(n ~ /hdpi/)d=2;else if(n ~ /mdpi/)d=1;" +
    "if(d==3||d==4)s=s+8;else if(d==5)s=s+3;else if(d==2)s=s+4;else if(d==1)s=s+1;s=s+$1/1000000;" +
    "print s\"\\t\"A\"\\t\"n}' ; done | sort -rn | head -8";
  const out = await shell(script);
  const list = [];
  for (const line of (out || '').split('\n')) {
    const parts = line.trim().split('\t');
    if (parts.length >= 3 && parts[2]) list.push({ apk: parts[1], member: parts[2] });
  }
  return list;
}

// 从 APK 里抽取指定成员字节：设备上 unzip -p 落到唯一临时文件 → sync.read 回传 → rm。
// 走“设备落地文件 + sync 二进制读”，二进制不经过 shell stdout，规避 PTY/换行破坏。
// tmp 必须每次唯一：懒加载并发=2，共用固定名会交叉读写导致“串图标”。
let _icSeq = 0;
export async function extractZipMember(apkPath, memberPath) {
  const tmp = '/data/local/tmp/boxadb-ic-' + Date.now().toString(36) + '-' + (_icSeq++).toString(36) + '.tmp';
  try {
    await shell(`unzip -p '${apkPath}' '${memberPath}' > '${tmp}' 2>/dev/null; :`);
    const bytes = await readFileBytes(tmp);
    return (bytes && bytes.length) ? bytes : null;
  } finally {
    try { await shell(`rm -f '${tmp}'`); } catch {}
  }
}

export async function reboot(mode = '') {
  const a = requireAdb();
  if (!mode) { await shell('reboot'); return; }
  if (!/^[a-z]+$/.test(mode)) throw new Error('非法的重启模式');
  const sock = await a.createSocket('reboot:' + mode);
  try { await sock.close(); } catch {}
}

// ── 设备信息（含 CPU / 架构 / 分辨率的取数逻辑）──────
// 各家 ROM 的 date 输出格式不统一，这里归一成 YYYY-MM-DD；认不出来返回空串（宁可显示 —，不猜）
const MONTH_EN = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
export function normalizeDeviceDate(raw){
  const s = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!s || /not found|illegal|usage|bad option/i.test(s)) return '';
  let m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);                       // 2026-12-8 / 2026-12-08
  if (m) return `${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`;
  m = s.match(/(\d{4})[/.](\d{1,2})[/.](\d{1,2})/);                      // 2026/12/8
  if (m) return `${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`;
  m = s.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s/);             // Sun Dec  8 15:30:12 CST 2026
  if (m && MONTH_EN[m[1].toLowerCase()] !== undefined) {
    const y = (s.match(/(\d{4})\s*$/) || [])[1];
    if (y) return `${y}-${String(MONTH_EN[m[1].toLowerCase()] + 1).padStart(2,'0')}-${String(m[2]).padStart(2,'0')}`;
  }
  m = s.match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})/);                   // Dec 8 2026
  if (m && MONTH_EN[m[1].toLowerCase()] !== undefined)
    return `${m[3]}-${String(MONTH_EN[m[1].toLowerCase()] + 1).padStart(2,'0')}-${String(m[2]).padStart(2,'0')}`;
  return '';
}

export async function fetchDevice(ip) {
  const gp = async k => (await shell('getprop ' + k)).trim();
  const safe = async (fn, dflt) => { try { return await fn(); } catch { return dflt; } };

  const brand = (await safe(async () => gp('ro.product.brand'), '')) || (await safe(async () => gp('ro.product.manufacturer'), '')) || '未知';
  const model = (await safe(async () => gp('ro.product.model'), '')) || t('info.unknown');
  const release = await safe(async () => gp('ro.build.version.release'), '');
  const sdk = await safe(async () => gp('ro.build.version.sdk'), '');
  const abilist64 = await safe(async () => gp('ro.product.cpu.abilist64'), '');
  const arch = abilist64 ? t('info.64') : t('info.32');
  let cpu = await safe(() => detectCpu(), t('info.unknown'));
  let resolution = t('info.unknown');
  const resM = (await safe(async () => shell('wm size'), '')).match(/(\d+)x(\d+)/); if (resM) resolution = `${resM[1]} × ${resM[2]}`;
  const osName = release ? 'Android ' + release + (sdk ? t('info.sdk') + sdk + t('info.sdk2') : '') : t('info.unknown');

  // 存储
  let storageText = '—', storagePct = 0;
  await safe(async () => {
    // 优先 dumpsys diskstats（A11+ 非 root 也能读），失败再回退 df
    let p = parseDiskstats(await shell('dumpsys diskstats 2>/dev/null'));
    if (!p) p = parseDf(await shell('df /data 2>/dev/null || df /data/media 2>/dev/null || df'));
    if (p) { storageText = t('di.used2') + fmtKB(p.used) + t('di.totalOf') + fmtKB(p.total) + t('di.left') + fmtKB(p.avail) + t('di.left2'); storagePct = p.pct; }
  }, null);

  // 内存
  let mem = '—';
  await safe(async () => {
    const m = parseMeminfo(await shell('cat /proc/meminfo'));
    if (m) mem = t('info.avail') + fmtKB(m.avail) + t('di.totalOf') + fmtKB(m.total);
  }, null);

  // 已装第三方应用数
  let appCount = '—';
  await safe(async () => {
    const n = (await shell('pm list packages -3')).split('\n').filter(l => l.startsWith('package:')).length;
    appCount = n + t('info.count');
  }, null);

  // 运行时长
  let uptime = '—';
  await safe(async () => {
    const s = parseFloat((await shell('cat /proc/uptime')).trim().split(/\s+/)[0]);
    if (Number.isFinite(s)) uptime = fmtUptime(s);
  }, null);

  // GPU（多来源兜底：GLES/Vulkan 行 → ro.hardware.vulkan/egl 家族）
  let gpu = t('info.unknown');
  await safe(async () => {
    let name = parseGpu(await shell('dumpsys SurfaceFlinger 2>/dev/null | grep -iE "GLES:|Vulkan:" | head -1'));
    if (!name) {
      const fam = (await gp('ro.hardware.vulkan')) || (await gp('ro.hardware.egl')) || '';
      const f = fam.toLowerCase();
      if (/mali|bifrost|valhall|panfrost/.test(f)) name = 'Mali' + (f !== 'mali' ? ` (${fam})` : '');
      else if (/adreno/.test(f)) name = 'Adreno' + (f !== 'adreno' ? ` (${fam})` : '');
      else if (/powervr|pvrusd|rogue/.test(f)) name = 'PowerVR';
      else if (fam) name = fam;
    }
    if (name) gpu = name;
  }, null);

  // 设备自己的日期（读盒子/电视的系统时钟，不是电脑时间）。
  // 各家 ROM 的 date 脾气不同，所以按三种输出依次试，认不出来才显示 —。
  let date = '—';
  await safe(async () => {
    let v = normalizeDeviceDate(await shell('date +%Y-%m-%d'));
    if (!v) v = normalizeDeviceDate(await shell('date'));
    if (!v) {                                  // 有些 date 不认 strftime：用 epoch + 设备时区自己算
      const sec = (await shell('date +%s')).trim();
      if (/^\d{10}$/.test(sec)) {
        const off = ((await shell('date +%z')).trim().match(/^([+-])(\d{2})(\d{2})$/) || []);
        const delta = off.length ? (parseInt(off[2],10)*3600 + parseInt(off[3],10)*60) * (off[1]==='-'?-1:1) : 0;
        v = normalizeDeviceDate(new Date((Number(sec)+delta)*1000).toISOString().slice(0,10));
      }
    }
    if (v) date = v;
  }, null);

  return { brand, model, android: osName, cpu, arch, resolution,
           gpu, mem, appCount, uptime, date, storageText, storagePct,
           addr: `${ip}:${DEFAULT_PORT}` };
}

// —— 标准 Android 输出的解析/格式化（防御式）——
function tokKB(t){ const m=t.match(/^(\d+(?:\.\d+)?)([KMGT]?)B?$/i); if(!m) return null;
  const mult={ '':1,K:1,M:1024,G:1048576,T:1073741824 }[m[2].toUpperCase()]; return Math.round(parseFloat(m[1])*mult); }
function parseDf(out){
  for(const raw of (out||'').split('\n')){ const line=raw.trim(); if(!line||/Filesystem/i.test(line)) continue;
    const tk=line.split(/\s+/); const kb=tk.map(tokKB).filter(x=>x!=null&&x>0); const pm=tk.find(t=>/^\d+%$/.test(t));
    if(kb.length>=3){ const [total,used,avail]=kb; const pct=pm?parseInt(pm):Math.round(used/total*100); return {total,used,avail,pct}; } }
  return null; }
function parseDiskstats(out){ const f=(out||'').match(/Data-Free:\s*(\d+)/); const t=(out||'').match(/Data-Total:\s*(\d+)/);
  if(!f||!t) return null; const totalB=+t[1], freeB=+f[1], usedB=Math.max(0,totalB-freeB);
  return { total:Math.round(totalB/1024), used:Math.round(usedB/1024), avail:Math.round(freeB/1024), pct: totalB?Math.round(usedB/totalB*100):0 }; }
function parseMeminfo(out){
  const v={}; for(const line of (out||'').split('\n')){ const m=line.match(/^(\w+):\s+(\d+) kB/); if(m) v[m[1]]=+m[2]; }
  if(!v.MemTotal) return null;
  const avail = v.MemAvailable != null ? v.MemAvailable : (v.MemFree||0)+(v.Buffers||0)+(v.Cached||0);
  return { total:v.MemTotal, avail }; }
function fmtKB(kib){ if(!Number.isFinite(kib)||kib<=0) return '—';
  if(kib>=1048576) return (kib/1048576).toFixed(kib>=10485760?0:1)+' GB';
  if(kib>=1024) return Math.round(kib/1024)+' MB'; return kib+' KB'; }
function fmtUptime(sec){ const d=Math.floor(sec/86400),h=Math.floor(sec%86400/3600),m=Math.floor(sec%3600/60);
  if(d>0) return d + t('info.day') + h + t('info.hour'); if(h>0) return h + t('info.hour') + m + t('info.min'); return m + t('info.min2'); }
function parseGpu(out){ const m=(out||'').match(/(?:GLES|Vulkan):\s*(.+)/i); if(!m) return '';
  const parts=m[1].split(',').map(s=>s.trim()).filter(Boolean); return parts[1]||parts[0]||''; }

// CPU 探测链（4 步，老设备也能出家族级结果）：
//  1) ro.soc.model（Android 12+ 精确型号）
//  2) /proc/device-tree/compatible（较新盒子常有 amlogic,s905x5m 之类）
//  3) ro.hardware / ro.boot.hardware（老设备定厂商家族，如 mstar/amlogic/mt58xx…）
//  4) ro.board.platform + /proc/cpuinfo 的 Hardware: 行（抠具体料号，如 MSD6A838）
async function detectCpu() {
  const gp = async (k) => { try { return (await shell('getprop ' + k)).trim(); } catch { return ''; } };
  let c = prettyCpu(await gp('ro.soc.model'));
  if (c) return c;
  let dts = '';
  try { dts = (await shell(`cat /proc/device-tree/compatible 2>/dev/null | tr '\\0' ' '`)).trim(); } catch {}
  c = prettyCpu(dts); if (c) return c;
  const hw = (await gp('ro.hardware')) || (await gp('ro.boot.hardware'));
  const board = await gp('ro.board.platform');
  let cpuHw = '';
  try { const ci = await shell('cat /proc/cpuinfo'); const mm = ci.match(/Hardware\s*:\s*(.+)/i); if (mm) cpuHw = mm[1].trim(); } catch {}
  const fam = familyOf(hw) || familyOf(board) || familyOf(cpuHw);
  if (fam) {
    const part = partOf(hw, fam) || partOf(board, fam) || partOf(cpuHw, fam);
    return part ? fam + ' ' + part : fam;
  }
  return board || cpuHw || hw || '未知';
}
// 厂商家族识别（顺序敏感：MStar 的 msd/mstar 先于 MediaTek，避免 MT58xx 误判）
const CPU_FAMILY = [
  [/mstar|\bmsd\d|mi3\b/i, 'MStar'],
  [/amlogic|meson|aml|g12[ab]|gxbb|tx[35]|s9\d\d/i, 'Amlogic'],
  [/hisilicon|\bhi3[57]\d|bigfish|\bhi37\d|v[0-9]00\b/i, '海思'],
  [/mediatek|\bmtk\b|\bmt5[0-9]{3}/i, 'MediaTek'],
  [/rockchip|\brk3?\d/i, 'Rockchip'],
  [/allwinner|\bsun[5-9]i|\bsun8|\bsun50/i, 'Allwinner'],
  [/novatek|\bnt\d{3,4}/i, 'Novatek'],
  [/broadcom|\bbcm\d/i, 'Broadcom'],
  [/\bqcom|\bmsm\d|(?<![a-z])sm\d{3}|sdm\d/i, 'Qualcomm'],
];
function familyOf(s) { if (!s) return ''; for (const [re, name] of CPU_FAMILY) if (re.test(s)) return name; return ''; }
// 从字符串里抠具体料号（如 MSD6A838 / S905X5M / MT5872 / RK3288 / Hi3798M）
function partOf(s, fam) {
  if (!s) return '';
  let m;
  switch (fam) {
    case 'MStar':     m = s.match(/(msd|mt)\s?([0-9][a-z0-9]{2,})/i); return m ? (m[1].toUpperCase() + m[2].toUpperCase()) : '';
    case 'Amlogic':   m = s.match(/s9\d\d[a-z0-9]*/i); return m ? m[0].toUpperCase() : '';
    case 'MediaTek':  m = s.match(/mt\d{3,5}[a-z0-9]*/i); return m ? m[0].toUpperCase() : '';
    case '海思':      m = s.match(/hi3[57]\d[a-z0-9]*/i); return m ? m[0].toUpperCase() : '';
    case 'Rockchip':  m = s.match(/rk\d[a-z0-9]*/i); return m ? m[0].toUpperCase() : '';
    case 'Allwinner': m = s.match(/sun[5-9][a-z0-9]*/i); return m ? m[0].toLowerCase() : '';
    case 'Novatek':   m = s.match(/nt\d{3,4}[a-z0-9]*/i); return m ? m[0].toUpperCase() : '';
    case 'Broadcom':  m = s.match(/bcm\d{4}[a-z0-9]*/i); return m ? m[0].toUpperCase() : '';
    case 'Qualcomm':  m = s.match(/(msm\d[a-z0-9]*|sm\d{3}[a-z0-9]*|sdm\d{3}[a-z0-9]*)/i); return m ? m[1].toUpperCase() : '';
    default: return '';
  }
}
// 给定任意原始串，输出“厂商 [料号]”；认不出返回 ''（由上层决定回退）
function prettyCpu(s) {
  if (!s) return '';
  const fam = familyOf(s);
  if (!fam) return '';
  const part = partOf(s, fam);
  return part ? fam + ' ' + part : fam;
}

// ── 交互 PTY（供 xterm 终端）；返回 pty：有 .output/.input 流、resize(rows,cols)、exited、kill ──
export async function openPty() {
  const a = requireAdb();
  // 优先真 PTY（需 adbd 支持 shell,V2 —— Android 5.0+）。老设备（约 4.4 及更早）没有 shellProtocol，
  // 直接读 .pty 会抛 undefined 错，所以必须先判存在再用。
  const sp = a.subprocess?.shellProtocol;
  if (sp && typeof sp.pty === 'function') {
    try { return await sp.pty({ terminalType: 'xterm-256color' }); } catch { /* 落到经典通道 */ }
  }
  // 回退：经典 shell: 通道（所有 adb 版本都有，adbd 侧仍分配 tty，可交互，仅不支持窗口 resize）。
  const sock = await a.createSocket('shell:');
  return {
    classic: true,
    output: sock.readable,
    input: sock.writable,
    resize() {},                 // 经典通道无 PTY，resize 空实现即可
    async kill() { try { await sock.close(); } catch {} },
  };
}

function withTimeout(promise, ms, msg) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
}
