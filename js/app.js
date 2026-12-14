'use strict';
import * as BoxTerm from './terminal.js';
import * as Icons from './icons.js';
import { t, applyStatic, initLang, setLang, langIndex, LANG_NAMES } from './i18n.js';
// 诊断数据出口：app.js 不直接 import tango（它是懒加载的），这里挂一个取数函数
let __diagGetter = null; window.__boxadbDiag = () => (__diagGetter ? __diagGetter() : Promise.resolve({}));

// 自托管形态（Docker / 飞牛）由服务端注入该 meta；此形态下桥在 NAS 上，USB 入口不渲染。
const SELF_HOSTED = !!document.querySelector('meta[name="boxadb-mode"][content="selfhosted"]');
// 诊断面板：只有 URL 带 ?diag=1 才出现，正常使用时界面里完全看不到
const DIAG = typeof location !== 'undefined' && location.search.includes('diag=1');

const state = {
  connected: false,
  connecting: false,
  demo: false,
  device: null,
  ip: '',
  connectedIp: '',   // 当前连的是哪台（设备列表要标「已连接」，断开要清）
  prefs: {},
  appsScope: 'third', // 应用管理分组：third 第三方 / system 系统
};

// ── 小工具（function 声明，避免顶层调用时的 TDZ）────────
function $(sel, root = document) { return root.querySelector(sel); }
function $$(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function loadPrefs() { try { return JSON.parse(localStorage.getItem('boxadb') || '{}'); } catch { return {}; } }
function savePrefs() { try { localStorage.setItem('boxadb', JSON.stringify(state.prefs)); } catch {} }
function escapeHtml(s){ return String(s).replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m])); }
function formatBytes(n){ const u=['B','KB','MB','GB']; let i=0; while(n>=1024&&i<3){n/=1024;i++;} return n.toFixed(n<10&&i?1:0)+' '+u[i]; }
function hue(str){ let h=0; for(let i=0;i<(str||'').length;i++) h=(h*31+str.charCodeAt(i))>>>0; return `hsl(${h%360} 50% 34%)`; }
function toast(msg, kind='info', ms=2800){ const el=document.createElement('div'); el.className='toast'+(kind!=='info'?' '+kind:''); el.textContent=msg; $('#toasts').appendChild(el); setTimeout(()=>{el.style.opacity='0';el.style.transition='opacity .2s';},ms-200); setTimeout(()=>el.remove(),ms); }

// 全屏等待倒计时：大圆环 + 秒数 + 文案；连上、取消或超时即收
const CD_LEN = 339.29;                       // 2πr，r=54
function showCountdown(totalSec, lines, onCancel) {
  const mask = $('#pair-countdown'); if (!mask) return { close: () => {}, left: () => 0 };
  const ta = $('#cd-text-a'), tb = $('#cd-text-b'), num = $('#cd-num'), bar = $('#cd-bar'), btn = $('#cd-cancel');
  if (ta) ta.textContent = (lines && lines[0]) || '请在电视上打开';
  if (tb) tb.textContent = (lines && lines[1]) || '「无线调试」开关';
  let left = totalSec;
  const paint = (s) => { num.textContent = String(s); bar.style.strokeDashoffset = String(CD_LEN * (1 - s / totalSec)); };
  paint(left);
  mask.hidden = false;
  // 秒数由遮罩自己的心跳驱动：探测/握手再慢也不该让它定格
  const timer = setInterval(() => { if (left > 1) { left--; paint(left); } else close(); }, 1000);
  function close() { clearInterval(timer); mask.hidden = true; if (btn) btn.onclick = null; }
  if (btn) btn.onclick = () => onCancel && onCancel();
  return { close, left: () => left };
}

// ── 惰性加载传输层 ─────────────────────────────────────
let _t = null;
async function tango() { if (!_t) { _t = await import('./tango.js'); if (_t.getDiag) __diagGetter = () => _t.getDiag(); } return _t; }

// ── 假设备（仅 ?demo=1 预览用）─────────────────────────
function demoDevice(ip='192.168.66.172'){ return { brand:'ONN', model:'ONN Google TV (Android 14)', android:'Android 14（SDK 34）', cpu:'Amlogic S905X4', gpu:'Mali-G31', arch:'64 位', mem:'可用 1.2 GB / 共 2.9 GB', resolution:'3840 × 2160', appCount:'18 个', uptime:'2 天 6 小时', date:new Date().toISOString().slice(0,10), storageText:'已用 4.1 GB / 共 11 GB（剩 6.9 GB）', storagePct:37, addr:`${ip}:5555` }; }
const DEMO_APPS = [
  { pkg:'com.netflix.ninja', name:'Netflix' }, { pkg:'com.google.android.youtube.tv', name:'YouTube' },
  { pkg:'tv.pluto.android', name:'Pluto TV' }, { pkg:'org.xbmc.kodi', name:'Kodi' },
  { pkg:'com.spotify.tv.android', name:'Spotify' }, { pkg:'com.plexapp.android', name:'Plex' },
];
const DEMO_SYSTEM_APPS = [
  { pkg:'com.android.settings', name:'设置' }, { pkg:'com.android.systemui', name:'系统界面' },
  { pkg:'com.google.android.tv', name:'电视服务' }, { pkg:'com.android.bluetooth', name:'蓝牙' },
  { pkg:'com.google.android.gms', name:'Google 服务', disabled:true }, { pkg:'com.android.providers.media', name:'媒体存储' },
];

// ── 顶栏 & 连接 ────────────────────────────────────────
function renderStatus() {
  const pill=$('#status-pill'), btn=$('#connect-btn');
  if (state.connecting)     { pill.className='pill busy'; pill.textContent=state.demo?t('pill.demo'):t('pill.busy'); btn.textContent=t('hdr.disconnect'); btn.disabled=true; }
  else if (state.connected) { pill.className='pill on';   pill.textContent=state.demo?t('pill.demo'):t('pill.on');   btn.textContent=t('hdr.disconnect'); btn.disabled=state.demo; }
  else                      { pill.className='pill off';  pill.textContent=t('pill.off'); btn.textContent=t('hdr.connect'); btn.disabled=false; }
  renderDeviceInfo();
  syncGuideTab();
  renderDeviceList();   // 列表要实时反映当前连的那台（已连接 / 断开）
  if (typeof updateSummary==='function') updateSummary();
}
function renderDeviceInfo(){
  const d=state.device;
  const set=(id,v)=>{const e=$(id); if(e) e.textContent=v;};
  $$('[data-i18n]').forEach((el) => { if (el.closest('#view-device')) el.innerHTML = t(el.dataset.i18n); });
  set('#i-model',d?.model??'—'); set('#i-brand',d?.brand??'—'); set('#i-android',d?.android??'—');
  set('#i-cpu',d?.cpu??'—'); set('#i-gpu',d?.gpu??'—'); set('#i-arch',d?.arch??'—');
  set('#i-mem',d?.mem??'—'); set('#i-res',d?.resolution??'—');
  set('#i-appcount',d?.appCount??'—'); set('#i-uptime',d?.uptime??'—'); set('#i-date',d?.date??'—');
  set('#i-storage',d?.storageText??'—');
  const pct=(d&&d.storagePct)||0;
  const pctEl=$('#i-storage-pct'); if(pctEl) pctEl.textContent=d?t('di.used')+pct+'%':'';
  const bar=$('#i-storage-bar'); if(bar){ bar.style.width=Math.min(100,pct)+'%'; bar.style.background=pct>90?'var(--danger)':(pct>70?'var(--warn)':'var(--accent)'); }
}
async function doConnect() {
  if (state.demo) return;
  // crypto.subtle 只在安全上下文（https 或 localhost）可用——没有它无法生成 ADB 密钥
  if (!(window.isSecureContext && window.crypto && window.crypto.subtle)) {
    showInsecureDialog(); return;
  }
  // 外网来源必须先解锁：隧道、配对都要口令，这里提前拦住比连到一半失败好
  if (!_gate.asked) await gateCheck();
  if (_gate.required && !_gate.unlocked) { gateNeed(); return; }
  const ip=$('#device-ip').value.trim();
  if (state.connected) {
    const T=await tango();
    if (!ip || ip === state.connectedIp) {                  // 空 IP 或就是当前这台 → 断开（保留一键断开的手感）
      await T.disconnect(); BoxTerm.closeSession(); Icons.reset();
      state.connected=false; state.device=null; state.connectedIp=''; renderStatus(); toast(t('err.disconnected'),'warn'); return;
    }
    try { await T.disconnect(); } catch {}                  // 换成另一台 → 先静默断开，再往下连新的
    BoxTerm.closeSession(); Icons.reset();
    state.connected=false; state.device=null; state.connectedIp=''; renderStatus();
  }
  state.ip=ip; state.prefs.ip=ip; savePrefs();
  state.connecting=true; renderStatus();
  try {
    const T=await tango();
    await T.connect({ ip });
    state.device=await T.fetchDevice(ip);
    state.connected=true; state.connectedIp=ip;
    toast(t('err.connectedTo') + state.device.brand + ' ' + state.device.model);
    renderDiag();
    saveConnectedDevice(ip);
  } catch (err) {
    renderDiag();
    // WS 建隧道失败有两种真相，必须分清：桥根本没开（提示去开桥），
    // 或桥在、只是设备那头连不上（该走端口/配对引导）。用 /health 探一下再决定。
    if (err && (err.code === 'BRIDGE_UNREACHABLE' || err.code === 'BRIDGE_TIMEOUT')) {
      if (await (await tango()).bridgeAlive()) {
        if (await autoRecover(ip)) return;
        // 桥活着但隧道没建起来＝设备那头 5555 无应答，走"端口没反应"这一支（不是"需要配对"）
        showPortDialog(ip, 'NO_RESPONSE'); return;
      }
      showBridgeDialog(); return;
    }
    // 端口不对的几种表现都给一次机会：A=5555 没人监听，C=有应答但不是明文 ADB，T=明文撞进加密端口
    if (err && (err.code === 'NEED_PORT' || err.code === 'NEED_PAIRING')) {
      if (await autoRecover(ip)) return;          // 以前配过对：静默把端口钉回来，不打扰用户
      showPortDialog(ip, err.code === 'NEED_PAIRING' ? 'NEED_PORT' : err.code); return;
    }
    toast(t('err.connectFail') + err.message,'err',4200);
  } finally { state.connecting=false; renderStatus(); if (state.connected) refreshApps(); }
}

// ── 新手引导 ─────────────────────────────────────────────
// 三种形态要说的话完全不同，所以文案集中在一个模型里：引导页和「桥连不上」弹框共用，
// 避免同一件事写两份、将来改一处漏一处。
const RELEASES_URL = 'https://github.com/wukongdaily/boxadb/releases';
const TUTORIAL_WEB  = 'https://www.bilibili.com/video/BV1RwsG6dEd9';
const TUTORIAL_DOCKER = 'https://www.bilibili.com/video/BV1Bg1Ez7EUC/';
const FNOS_REPO = 'https://github.com/wukongdaily/boxadb-fnos';

// 能力边界只按「构建期就确定的形态」分两种，不再猜设备：
//   Pages 形态 —— 靠电脑上的桥接程序，手机/平板用不了
//   自托管形态 —— 常驻 NAS，手机打开就能用
// 之前按 UA 分三种文案，而 iPadOS 默认发 Macintosh UA、安卓「请求桌面站点」发 Windows UA，
// 两种都会误判成桌面并让人去下载跑不起来的桥接程序。统一成一份之后，这个漏洞不存在。
function guideModel(){
  if (SELF_HOSTED) {
    return {
      mode: 'selfhost',
      page: {
        title: t('g2.title'),
        lead: t('g2.lead'),
        steps: [
          t('g2.s1'),
          t('g2.s2'),
          t('g2.s3'),
        ],
        tip: t('g2.tip'),
        actions: [
          { href: TUTORIAL_DOCKER, label: t('g2.a1'), kind: 'ghost' },
          { href: FNOS_REPO, label: t('g2.a2'), kind: 'ghost' },
          { open: 'devices', label: t('g2.a3'), kind: 'primary' },
        ],
      },
      bridge: {
        title: t('b2.title'),
        desc: t('b2.desc'),
        steps: [
          t('b2.s1'),
          t('b2.s2'),
          t('b2.s3'),
        ],
        tip: t('b2.tip'),
      },
    };
  }
  return {
    mode: 'pages',
    page: {
      title: t('g1.title'),
      lead: t('g1.lead'),
      steps: [
        t('g1.s1'),
        t('g1.s2'),
        t('g1.s3'),
        t('g1.s4'),
      ],
      tip: t('g1.tip'),
      exception: t('g1.exc'),
      actions: [
        { href: RELEASES_URL, label: t('g1.a1'), kind: 'primary' },
        { href: TUTORIAL_WEB, label: t('g1.a2'), kind: 'ghost' },
        { href: TUTORIAL_DOCKER, label: t('g1.a3'), kind: 'ghost' },
        { goto: 'install', label: t('g1.a4'), kind: 'subtle' },
      ],
    },
    bridge: {
      title: t('b1.title'),
      desc: t('b1.desc'),
      steps: [
        t('b1.s1'),
        t('b1.s2'),
        t('b1.s3'),
      ],
      tip: t('b1.tip'),
    },
  };
}

function actionsHtml(actions){
  const btn = (a) => a.href
    ? `<a class="btn ${a.kind}" href="${a.href}" target="_blank" rel="noopener">${a.label}</a>`
    : `<button class="btn ${a.kind}" type="button" data-goto="${a.goto || ''}" data-open="${a.open || ''}">${a.label}</button>`;
  return actions.map(btn).join('');
}

// 引导页按钮的两种落点：切 tab，或直接开「我的设备」弹层。
// 「去连我的盒子」走后者更合理：弹层里同时有已存列表（点一下就切）、
// 内联填 IP 的新设备表单，以及扫描入口——不用再让人先去找顶部输入框。
function bindGoto(root){
  root.querySelectorAll('[data-goto],[data-open]').forEach(b => b.onclick = () => {
    if (b.dataset.open === 'devices') { openDevSheet(); return; }
    if (b.dataset.goto) switchTab(b.dataset.goto);
  });
}

function renderGuide(){
  const host = $('#guide-body'); if(!host) return;
  const p = guideModel().page;
  host.innerHTML = `
    <div class="guide-card">
      <p class="guide-state">${t('h.guideState')}</p>
      <h2>${p.title}</h2>
      <p class="lead">${p.lead}</p>
      <ol class="modal-steps">${p.steps.map(s => `<li>${s}</li>`).join('')}</ol>
      <div class="guide-actions">${actionsHtml(p.actions)}</div>
      <p class="guide-tip">${p.tip}</p>
      ${p.exception ? `<p class="guide-exception">${p.exception}</p>` : ''}
    </div>`;
  bindGoto(host);
}

// 切 tab 的唯一入口：引导页里的按钮、外部跳转都走这里，避免各处手写 class 切换
function switchTab(view){
  const t = document.querySelector(`.tab[data-view="${view}"]`);
  if (t) t.click();
}

// 引导页只在"未连接"时存在，所以顶部那颗状态药丸是静态写在 index.html 里的，
// 不需要 JS 去更新——连上之后整个 tab 都消失了，不存在"已连接还看着它"的时刻。
let wasConnected = false;      // 只用来识别"已连接 → 断开"这一次跌落

// 未连接 → 引导 tab 出现；连接成功 → 整个 tab 与页面一起消失（不留半截控件）
function syncGuideTab(){
  const tab = $('#tab-guide'), panel = $('#view-guide');
  if (!tab || !panel) return;
  if (state.connected) {
    const onGuide = !panel.classList.contains('hidden');
    tab.hidden = true;
    if (onGuide) panel.classList.add('hidden');
    if (!wasConnected) {                                // 只在"刚连上"这一刻切到设备信息：
      wasConnected = true;                              // 连上第一眼就有数据，比空拖拽框更能证明连上了。
      switchTab('device');                              // 不能每次刷状态都切，否则会把人从其他 tab 拽走
    }
    return;
  }
  tab.hidden = false;
  if (wasConnected) {                                   // 只要发生"已连接 → 断开"，必然落到新手引导
    wasConnected = false;
    switchTab('guide');
  }
}

// 桥接服务连不上时的引导：文案与新手引导页同源，只讲当前形态下能做的事
async function showBridgeDialog(){
  const m = $('#bridge-modal'); if(!m) return;
  const T = await tango();
  const g = guideModel().bridge;
  $('#bridge-title').textContent = g.title;
  $('#bridge-desc').innerHTML = g.desc;
  $('#bridge-addr').textContent = t('b.addr') + (T.BRIDGE_BASE || 'bridge');
  $('#bridge-steps').innerHTML = g.steps.map(s => `<li>${s}</li>`).join('');
  $('#bridge-tip').innerHTML = g.tip;
  m.hidden = false;
}

function bindBridgeModal(){
  const m = $('#bridge-modal'); if(!m) return;
  $('#bridge-close').onclick = () => { m.hidden = true; };
  $('#bridge-retry').onclick = () => { m.hidden = true; doConnect(); };
}

// ── 更新日志入口（小铃铛）───────────────────────────────
// 数据来自同域 json（由 scripts/make-changelog.mjs 从 CHANGELOG 生成）：
// 网页版读 changelog.json，装在 NAS 上的读 changelog-docker.json —— 两套形态的变更并不同步，各看各的。
// 读不到、或内容为空，就整个入口不出现——不给用户留一个点了没反应的铃铛。
let changelog = null;

async function loadChangelog(){
  const btn = $('#news-btn'); if(!btn) return;
  const file = SELF_HOSTED ? 'changelog-docker.json' : 'changelog.json';
  let d = null;
  try {
    const r = await fetch(file, { cache: 'no-store' });
    if (r.ok) d = await r.json();
  } catch { /* 拿不到就保持隐藏 */ }
  if (!d || !Array.isArray(d.entries) || !d.entries.length) return;
  changelog = d;
  btn.hidden = false;
  const dot = $('#news-dot');
  if (dot && state.prefs.newsSeen !== d.entries[0].date) dot.hidden = false;
}

function showNewsDialog(){
  if (!changelog) return;
  const lg = ['zh', 'en', 'tw'][langIndex()] || 'zh';
  $('#news-body').innerHTML = changelog.entries.slice(0, 2).map(e => {
    // 老 json 的 items 是纯数组，新的是 {zh,en,tw}：两种都吃，免得镜像与前端版本错开就白屏
    const its = Array.isArray(e.items) ? e.items
      : ((e.items[lg] && e.items[lg].length ? e.items[lg] : e.items.zh) || []);
    return `<div class="news-day"><h4>${e.date}</h4><ul>${its.map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul></div>`;
  }).join('');
  const all = $('#news-all'); if (all && changelog.url) all.href = changelog.url;
  $('#news-modal').hidden = false;
  state.prefs.newsSeen = changelog.entries[0].date; savePrefs();
  const dot = $('#news-dot'); if (dot) dot.hidden = true;
}

function bindNews(){
  const btn = $('#news-btn'); if(!btn) return;
  btn.onclick = showNewsDialog;
  $('#news-close').onclick = () => { $('#news-modal').hidden = true; };
  loadChangelog();
}

// ── 把调试端口固定回 5555：先试已存凭据自愈，不行再让用户填电视上的两屏 ──
async function finishConnect(T, ip, msg) {
  await T.connect({ ip, authTimeoutMs: 90000, onStall: (why) => handleStall(why, {}) });
  state.device = await T.fetchDevice(ip); state.connected = true; state.connectedIp = ip;
  renderDiag();
  saveConnectedDevice(ip);
  toast(msg || t('pd.connected'));
  return true;
}

async function autoRecover(ip) {
  if (!(await pairAvailable())) return false;
  let r;
  try { r = await (await tango()).recoverWireless(ip); } catch { return false; }
  if (r && r.ok) {
    try { return await finishConnect(await tango(), ip, t('pd.autoRecovered')); }
    catch { return false; }
  }
  if (r && r.need === 'enable-wireless') return waitWirelessOn(ip, r.hint);
  lastRecover = r && r.need === 'manual-port' ? r : null;
  return false;
}

const WAIT_SEC = 90;
let waitGen = 0;
async function waitWirelessOn(ip, hint) {
  const my = ++waitGen;
  let cancelled = false;
  const ctl = showCountdown(WAIT_SEC, null, () => { cancelled = true; waitGen++; ctl.close(); });
  const T = await tango();
  const stopAt = Date.now() + WAIT_SEC * 1000;
  let busy = false;
  while (!cancelled && waitGen === my && Date.now() < stopAt) {
    if (!busy) {
      busy = true;
      let r2 = null;
      try { r2 = await T.recoverWireless(ip, true); } catch {}
      busy = false;
      if (cancelled || waitGen !== my) break;
      if (r2 && r2.ok) {
        ctl.close();
        toast(t('pd.wirelessOn'), 'info', 2600);
        try { return await finishConnect(T, ip, t('pd.autoPinned')); } catch { return false; }
      }
      if (r2 && r2.need === 'pair') { ctl.close(); return false; }   // 确实没配过对 / 凭据失效 → 才弹表单
    }
    await new Promise(r => setTimeout(r, 2000));   // 探测节奏 2 秒；秒数由遮罩自己的心跳走
  }
  ctl.close();
  if (cancelled || waitGen !== my) return true;                    // 用户取消 / 已交给新一轮，不再多嘴
  toast(t('pd.noWireless'), 'warn', 9000);
  return true;
}

// 桥说「没发现无线调试服务」＝十有八九是盒子刚重启，开关自己关了；这种别让用户去输配对码
function needsWirelessOn(hint) {
  if (!hint) return;
  toast(hint, 'warn', 12000);
}

// stall 分两类：有来文＝在等你点「允许」（显示状态块，别报失败）；完全没来文＝疑似 TLS 配对端口
function handleStall(why, ctx = {}) {
  const stall = ctx.stall, m = ctx.m;
  if (why === 'await-allow') {
    const allow = $('#pair-allow');
    if (m && !m.hidden && allow) { allow.hidden = false; allow.scrollIntoView({ block: 'nearest' }); }
    toast(t('pd.waitingAllow'), 'warn', 9000);
    return;
  }
  if (stall && m && !m.hidden) stall.hidden = false;
  toast(t('pd.tlsPort'), 'warn', 6000);
}

let pairCap = null;
let lastRecover = null;   // 容器等查不到广播的环境：把「请填连接端口」带到弹窗上
// 配对能力以桥的实际应答为准（/discover 404＝这个桥没有配对组件，入口自动隐藏）。
// 不再按形态写死：桌面 Pages + 随包 Node 的桥同样能配对。
async function pairAvailable() {
  if (pairCap === null) { try { pairCap = await (await tango()).wirelessAvailable(); } catch { pairCap = false; } }
  return pairCap;
}

async function showPortDialog(ip, reason){
  const m=$('#port-modal'); if(!m) return;
  const title=$('#port-title'), desc=$('#port-desc');
  const inp=$('#port-input'), hint=$('#port-modal-ip'), ok=$('#port-ok'), cancel=$('#port-cancel');
  const pinp=$('#pair-port-input'), cinp=$('#pair-code-input');
  const pg=$('#pair-group'), det=$('#port-detect'), note=$('#pair-note');
  const canPair = await pairAvailable();
  if (pg) pg.hidden = !canPair;
  if (note) note.hidden = !canPair;
  let disc = null;
  if (canPair) { try { disc = await (await tango()).discoverWireless(ip); } catch { disc = null; } }
  // NAT 容器里查不到广播：这个按钮只会让人白点，直接不显示
  if (det) det.hidden = !canPair;
  if(title) title.textContent = reason !== 'NEED_PORT' ? t('pd.noResponse')
    : (canPair ? t('pd.needPair') : t('pd.tlsOnly'));
  if (desc && lastRecover && lastRecover.hint) desc.innerHTML = lastRecover.hint;
  else if(desc) desc.innerHTML = reason !== 'NEED_PORT'
    ? t('pd.descNoPair')
    : (canPair ? t('pd.descPair') : t('pd.descNoBridge'));
  if(hint) hint.textContent = ip;
  if(inp) inp.value = '';
  if(pinp) pinp.value = '';
  if(cinp) cinp.value = '';
  if(ok) ok.textContent = t('pd.ok');
  const stall=$('#port-stall'); if(stall) stall.hidden = true;
  m.hidden=false;
  const first = canPair && !(inp && inp.value) ? inp
    : (canPair && cinp && !cinp.value ? cinp : inp);
  if (first) setTimeout(()=>first.focus(), 60);
  if(cancel) cancel.onclick=()=>{ m.hidden=true; };
  if(det) det.onclick=async ()=>{
    det.disabled=true; const t0=det.textContent; det.textContent=t('pd.detecting');
    try{
      const T=await tango(); const d=await T.discoverWireless((state.ip || $('#device-ip').value || '').trim());
      const c=(d.connect||[])[0], pp=(d.pairing||[])[0];
      if(c&&inp&&!inp.value) inp.value=c.port;
      if(pp&&pinp) pinp.value=pp.port;
      toast(c ? t('pd.filled') + c.port + (pp ? t('pd.filled2') + pp.port : '') + (c.paired ? t('pd.filled3') : '') : t('pd.noBroadcast'));
      if (disc && disc.discoverable === false) toast(t('pd.noLan'), 'warn', 6000);
    }catch(e){ toast(t('pd.detectFail')+(e&&e.message||e),'err',6000); }
    finally{ det.disabled=false; det.textContent=t0; }
  };
  if(!ok) return;
  ok.onclick=async ()=>{
    const port=Number((inp && inp.value || '').trim());
    const pairPort=Number((pinp && pinp.value || '').trim());
    const code=(cinp && cinp.value || '').trim();
    const wantPair = canPair && (pairPort>0 || code.length>0);
    if (wantPair){
      if(!(Number.isInteger(pairPort)&&pairPort>0&&pairPort<=65535)){ toast(t('pd.badPairPort'),'warn'); return; }
      if(!/^\d{6}$/.test(code)){ toast(t('pd.badCode'),'warn'); return; }
    } else if(!Number.isInteger(port) || port<1 || port>65535){ toast(t('pd.badPort'),'warn'); return; }
    ok.disabled=true; ok.textContent=t('pd.working');
    const stall=$('#port-stall');
    try{
      const T=await tango();
      if (wantPair){
        const r=await T.pairWireless({ host:ip, pairPort, code, connPort:(Number.isInteger(port)&&port>0)?port:undefined });
        if (r.need==='conn-port') { toast(t('pd.noConnPort'),'warn',8000); if(stall) stall.hidden=true; return; }
        if (!r.pinned) toast(r.hint || t('pd.notPinned'),'warn',7000);
      } else {
        await T.connect({ ip, port, onStall: (why) => handleStall(why, { stall, m }) });
        await T.enableTcpip(5555);
        await T.disconnect();
      }
      // 首次用本页面的钥匙连 5555，设备会弹「允许 USB 调试」：这不是失败，等用户点即可（给足 90 秒）
      await T.connect({ ip, authTimeoutMs: 90000, onStall: (why) => handleStall(why, { stall, m }) });
      state.device=await T.fetchDevice(ip); state.connected=true; state.connectedIp=ip;
      savePrefs();
      m.hidden=true;
      toast(t('pd.pinned'), '', 9000);
      renderDiag();
      saveConnectedDevice(ip, true);
      const allow=$('#pair-allow'); if (allow) allow.hidden = true;
    }catch(err){
      renderDiag();
      const msg = err && err.message ? err.message : String(err);
      if (err && err.code === 'NEED_PAIRING') {
        // 填的是加密端口但没填 ②：先试已存凭据静默恢复；不行就回到同一个弹窗、聚焦 ②
        if (await autoRecover(ip)) { m.hidden = true; ok.textContent = t('pd.ok'); return true; }
        showPortDialog(ip, 'NEED_PORT');
        const c2 = $('#pair-code-input'); if (c2) setTimeout(() => c2.focus(), 80);
        return;
      }
      if (/还在等电视|允许 USB 调试/.test(msg)) { toast(msg, 'warn', 12000); ok.textContent=t('pd.retryAllow'); ok.disabled=false; return; }
      if (err && (err.code==='code'||err.step==='code')) toast(t('pd.badCodeErr'),'err',8000);
      else if (err && (err.code==='tls'||err.code==='cnxn')) toast(t('pd.pairExpired'),'err',8000);
      else if (err && err.code==='plaintext') toast(t('pd.noPairNeeded'),'warn',7000);
      else if (err && err.code==='pair-tls') toast(t('pd.pairPortFail'),'err',8000);
      else if (err && err.code==='NEED_PORT') toast(t('pd.portFail'),'err',7000);
      else toast(t('pd.stillFail')+msg,'err',6500);
      ok.textContent=t('pd.tryAgain');
    }finally{
      ok.disabled=false;
      state.connecting=false; renderStatus(); if(state.connected) refreshApps();
    }
  };
}
async function doConnectUsb() {
  if (state.demo) return;
  if (!(window.isSecureContext && window.crypto && window.crypto.subtle)) {
    showInsecureDialog(); return;
  }
  if (state.connected) { toast(t('pd.usbBusy'), 'warn'); return; }
  state.connecting=true; renderStatus();
  try {
    const T=await tango();
    await T.connectUsb();
    state.device=await T.fetchDevice('USB');
    state.connected=true; state.connectedIp='';
    toast(t('pd.usbOk') + state.device.brand + ' ' + state.device.model);
  } catch (err) {
    toast(t('pd.usbFail')+err.message,'err',4800);
  } finally { state.connecting=false; renderStatus(); if (state.connected) refreshApps(); }
}
function bindHeader(){
  $('#connect-btn').addEventListener('click', doConnect);
  $('#device-ip').addEventListener('keydown', e=>{ if(e.key==='Enter') doConnect(); });
  const ut=$('#usb-toggle'); if (ut) ut.addEventListener('click', ()=>{ const p=$('#usb-panel'); if (p) p.hidden=!p.hidden; });
  const ub=$('#connect-usb-btn'); if (ub) ub.addEventListener('click', doConnectUsb);
  const uc=$('#usb-close'); if (uc) uc.addEventListener('click', ()=>{ const p=$('#usb-panel'); if (p) p.hidden=true; });
  // HTML 默认 hidden：Pages / 桌面版且浏览器支持 WebUSB 时才显示
  if (!SELF_HOSTED && navigator.usb) { const t=$('#usb-toggle'); if (t) t.hidden=false; }
  else { const p=$('#usb-panel'); if (p) p.hidden=true; }
  state.prefs=loadPrefs();
  if (state.prefs.ip) $('#device-ip').value=state.prefs.ip;
}

// ── 诊断面板（?diag=1）：把连不上的原因分成 A/B/C/D/E 五类显示出来 ──
function renderDiag(){
  if (!DIAG) return;
  const box = $('#diag'); if (!box) return;
  box.hidden = false;
  const T = window.__boxadbDiag;
  Promise.resolve(T && T()).then(d => {
    const lines = [
      '桥地址：' + (d.bridge || '—'),
      '目标：' + (d.target || '未发起'),
      '分类：' + (d.kind || '—'),
      '原文：' + (d.detail || '—'),
      '固定端口(tcpip)：' + (d.tcpip || '未执行'),
    ];
    box.textContent = lines.join('\n');
  }).catch(() => { box.textContent = '诊断数据读取失败'; });
}

// ── 标签页 ─────────────────────────────────────────────
function bindTabs(){
  $$('.tab').forEach(t=>t.addEventListener('click',()=>{
    $$('.tab').forEach(x=>x.classList.remove('active')); t.classList.add('active');
    $$('.panel').forEach(p=>p.classList.add('hidden'));
    const view=$('#view-'+t.dataset.view); view.classList.remove('hidden');
    try { t.scrollIntoView({inline:'center',block:'nearest',behavior:'smooth'}); } catch {}
    if(t.dataset.view==='terminal'){ BoxTerm.open($('#term')); }
    if(t.dataset.view==='text'){ tiRefresh(); }
  }));
}
// 标签条溢出时，用左右箭头引导“还能滑”；能排下时自动隐藏
function bindTabsNav(){
  const tabs=$('#tabs'); if(!tabs) return;
  const L=$('#tabs-left'), R=$('#tabs-right');
  function refresh(){
    const overflow=tabs.scrollWidth-tabs.clientWidth>2;
    const atL=tabs.scrollLeft<=2;
    const atR=tabs.scrollLeft+tabs.clientWidth>=tabs.scrollWidth-2;
    if(L) L.classList.toggle('show', overflow && !atL);
    if(R) R.classList.toggle('show', overflow && !atR);
  }
  const step=()=>Math.max(140, tabs.clientWidth*0.8);
  tabs.addEventListener('scroll',refresh,{passive:true});
  window.addEventListener('resize',refresh);
  if(L) L.addEventListener('click',()=>tabs.scrollBy({left:-step(),behavior:'smooth'}));
  if(R) R.addEventListener('click',()=>tabs.scrollBy({left:step(),behavior:'smooth'}));
  requestAnimationFrame(refresh);
  window.addEventListener('load',refresh);
}

// ── 安装队列 ───────────────────────────────────────────
function detectKind(n){ n=n.toLowerCase();
  if(n.endsWith('.apk'))return{k:'APK',i:'📱'}; if(n.endsWith('.xapk'))return{k:'XAPK',i:'📦'};
  if(n.endsWith('.apkm'))return{k:'APKM',i:'🧱'}; return{k:'未知',i:'❓'};}
function addFiles(files){ const ul=$('#install-queue');
  // 本机文件按钮的范围兜底：iOS 放开 accept、安卓 SAF 不按 accept 过滤，都在这一层挡下非安装包
  const arr=[...files], ok=arr.filter(f=>/\.(apk|xapk|apkm|apks)$/i.test(f.name)), skipped=arr.length-ok.length;
  if(skipped) toast(`已忽略 ${skipped} 个非安装包文件（只支持 .apk/.xapk/.apkm/.apks）`,'warn',5000);
  if(!ok.length) return;
  for(const f of ok){ const {k,i}=detectKind(f.name); const li=document.createElement('li'); li.className='q-item'; li._file=f;
    li.innerHTML=`<div class="q-ic">${i}</div><div class="q-main"><div class="q-name">${escapeHtml(f.name)}</div>
      <div class="q-meta">${formatBytes(f.size)} · ${k} · <span class="status">待安装</span></div><div class="q-bar"><i></i></div></div>
      <span class="badge detect">待安装</span><button class="btn primary q-install">安装</button><button class="q-x" title="移除">×</button>`;
    ul.appendChild(li);
    li.querySelector('.q-x').onclick=()=>{ li.remove(); updateSummary(); };
    li.querySelector('.q-install').onclick=()=>installOne(li);
  }
  updateSummary();
}
function updateSummary(){ const items=$$('#install-queue .q-item'); const n=items.length; const bytes=items.reduce((s,li)=>s+((li._file&&li._file.size)||0),0);
  const sum=$('#queue-summary'); if(sum) sum.textContent = n? t('in.queueCount')+n+t('in.queueCount2')+formatBytes(bytes) : t('in.queueEmpty');
  const all=$('#install-all'); if(all) all.disabled = n===0 || state.demo || !state.connected;
  const clr=$('#clear-queue'); if(clr) clr.disabled = n===0;
}
async function installOne(li){
  const file=li._file; const badge=li.querySelector('.badge'), status=li.querySelector('.status'), btn=li.querySelector('.q-install'), bar=li.querySelector('.q-bar>i');
  if(!state.connected){ toast(t('in.needDevice'),'warn'); return; }
  if(state.demo){ toast(t('in.demoNoDevice'),'warn'); return; }
  if(li._installing) return;
  li._installing=true; btn.disabled=true; badge.className='badge detect'; badge.textContent=t('in.installing'); status.textContent=t('in.preparing'); bar.style.width='0';
  try{
    const T=await tango();
    await T.installFile(file,(done,total,stage)=>{ if(stage==='install'){ bar.classList.add('busy'); bar.style.width='96%'; status.textContent=t('in.installing'); return; } const p=Math.min(90,Math.round(done/((total||file.size)||1)*100)); bar.style.width=p+'%'; status.textContent=p+'%'; });
    bar.classList.remove('busy');
    badge.className='badge ok'; badge.textContent=t('in.done'); bar.style.width='100%'; status.textContent=t('in.installed'); toast(t('in.installed')+'：'+file.name);
  }catch(err){ bar.classList.remove('busy'); badge.className='badge err'; badge.textContent=t('in.failed'); status.textContent=err.message; toast(t('in.failTo')+err.message,'err',4200); }
  finally{ li._installing=false; btn.disabled=false; updateSummary(); }
}
async function installAll(){ const items=$$('#install-queue .q-item');
  for(const li of items){ const st=li.querySelector('.badge')?.textContent; if(st===t('in.done')||st===t('in.installing')) continue; await installOne(li); } }
function clearQueue(){ $('#install-queue').innerHTML=''; updateSummary(); }
function bindInstall(){ const dz=$('#dropzone'), input=$('#file-input');
    // 仅 iOS：WebKit 选择器不认 .apk 的 UTI，严格 accept 会整片置灰；用 octet-stream 放开，
    // 且比 */* 少给「照片图库/拍照」两项（那俩对 apk 没用），只留「浏览文件」。
    if (/iP(hone|ad|od)/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
      input.accept = 'application/octet-stream';
    }
  // 拖拽区整体可点=打开文件选择器，但区内的按钮/链接要各自生效，不能顺带弹选择器
  dz.addEventListener('click',e=>{ if(!e.target.closest('button,a')) input.click(); });
  $('#pick-files').addEventListener('click',()=>input.click());
  input.addEventListener('change',()=>{ addFiles(input.files); input.value=''; });
  ['dragenter','dragover'].forEach(ev=>dz.addEventListener(ev,e=>{e.preventDefault();dz.classList.add('drag');}));
  ['dragleave','drop'].forEach(ev=>dz.addEventListener(ev,e=>{e.preventDefault();dz.classList.remove('drag');}));
  dz.addEventListener('drop',e=>addFiles(e.dataTransfer.files));
  $('#install-all').addEventListener('click',installAll);
  $('#clear-queue').addEventListener('click',clearQueue);
  updateSummary();
}

// ── 应用管理 ───────────────────────────────────────────
async function refreshApps(){ const body=$('#apps-body');
  if(!state.connected){ body.innerHTML='<div class="empty">'+t('ap.empty')+'</div>'; return; }
  const demoList = state.appsScope==='system' ? DEMO_SYSTEM_APPS : DEMO_APPS;
  if(state.demo){ renderAppGrid(demoList); return; }
  body.innerHTML='<div class="empty">'+t('ap.loading')+'</div>';
  try { const T=await tango(); const apps=await T.listApps({scope:state.appsScope}); renderAppGrid(apps); }
  catch(err){ body.innerHTML=`<div class="empty">${t('ap.failTo')}${escapeHtml(err.message)}</div>`; }
}
function renderAppGrid(apps){ Icons.reset(); const q=($('#app-search').value||'').toLowerCase();
  const list=apps.filter(a=>!q||a.name.toLowerCase().includes(q)||a.pkg.toLowerCase().includes(q));
  const body=$('#apps-body'); if(!list.length){ body.innerHTML='<div class="empty">没有匹配的应用</div>'; return; }
  body.innerHTML='<div class="app-grid"></div>'; const g=body.firstElementChild;
  const sys = state.appsScope==='system';
  for(const a of list){ const card=document.createElement('div'); card.className='app-card'+(a.disabled?' off':'');
    const letter=((a.name||a.pkg||'?').trim().charAt(0)||'?').toUpperCase();
    // 第三方：可卸载；系统：不可卸载，只能禁用/启用，其余三个按钮一致
    const dangerBtn = sys
      ? (a.disabled ? `<button class="mini ok" data-act="enable">${t('ap.enable')}</button>`
                    : `<button class="mini warn" data-act="disable">${t('ap.disable')}</button>`)
      : `<button class="mini danger" data-act="uninstall">${t('ap.uninstall')}</button>`;
    const offTag = a.disabled ? `<span class="tag-off">${t('ap.disabledTag')}</span>` : '';
    card.innerHTML=`<div class="app-ic" data-pkg="${escapeHtml(a.pkg)}" style="background:${hue(a.pkg)};color:#fff;font-weight:700">${escapeHtml(letter)}</div><div class="app-info"><div class="app-name"><span class="app-name-t">${escapeHtml(a.name)}</span>${offTag}</div>
      <div class="app-pkg">${escapeHtml(a.pkg)}</div><div class="app-acts">
      <button class="mini" data-act="launch">启动</button><button class="mini" data-act="stop">强制停止</button>
      ${dangerBtn}<button class="mini" data-act="clear">清除数据</button></div></div>`;
    card.querySelectorAll('.mini').forEach(b=>b.onclick=()=>appAction(b,a)); g.appendChild(card);
  }
  // 首屏已是字母头像；仅连上真机时后台懒加载补真图标（切走/断开会 Icons.reset 取消）
  if(state.connected && !state.demo){ requestAnimationFrame(()=>Icons.attach(g, tango)); }
}
async function appAction(btn,a){ const act=btn.dataset.act;
  if(!state.connected){ toast(t('rm.notConn'),'warn'); return; }
  if(act==='uninstall' && !confirm(`确认卸载 ${a.name}？`)) return;
  if(act==='clear' && !confirm(`确认清除 ${a.name} 的数据？`)) return;
  if(act==='disable' && !confirm(`确认禁用系统应用「${a.name}」？\n\n禁用后它将停止运行并从桌面消失，可能影响相关系统功能。\n之后可在本列表点「启用」恢复。`)) return;
  if(state.demo){ toast(`（演示）${act}: ${a.pkg}`,'warn'); return; }
  btn.disabled=true;
  try { const T=await tango();
    if(act==='launch') await T.launch(a.pkg);
    else if(act==='stop') await T.forceStop(a.pkg);
    else if(act==='clear') await T.clearData(a.pkg);
    else if(act==='uninstall'){ await T.uninstall(a.pkg); toast(t('ap.uninstalled')+a.name); await refreshApps(); }
    else if(act==='disable'){ await T.disableApp(a.pkg); toast(t('ap.disabled')+a.name,'warn'); await refreshApps(); }
    else if(act==='enable'){ await T.enableApp(a.pkg); toast(t('ap.enabled')+a.name); await refreshApps(); }
  } catch(err){ toast(act+' 失败：'+err.message,'err'); } finally { btn.disabled=false; }
}
function bindApps(){ $('#refresh-apps').addEventListener('click',refreshApps);
  $('#app-search').addEventListener('input',()=>state.connected&&refreshApps());
  $$('#apps-scope .seg-btn').forEach(b=>b.addEventListener('click',()=>{
    if(state.appsScope===b.dataset.scope) return;
    state.appsScope=b.dataset.scope;
    $$('#apps-scope .seg-btn').forEach(x=>{ const on=x===b; x.classList.toggle('active',on); x.setAttribute('aria-selected',on); });
    $('#app-search').value='';
    refreshApps();
  }));
}

// ── 遥控器 ─────────────────────────────────────────────
function bindRemote(){
  $$('#view-remote .rkey, #view-remote .dp').forEach(btn=>btn.addEventListener('click',async()=>{
    if(!state.connected){ toast(t('rm.notConn'),'warn'); return; }
    btn.classList.add('flash'); setTimeout(()=>btn.classList.remove('flash'),120);
    const code=btn.dataset.key, label=btn.title||btn.textContent.trim();
    if(state.demo){ toast(t('rm.demoKey')+label+' → keyevent '+code,'info',1200); return; }
    try { const T=await tango(); await T.keyevent(code); } catch(err){ toast(t('rm.keyFail')+err.message,'err'); }
  }));
  $$('#view-remote .action').forEach(btn=>btn.addEventListener('click',()=>runDeviceAction(btn.dataset.act,btn)));
}
async function runDeviceAction(act,btn){
  if(!state.connected){ toast(t('rm.notConn'),'warn'); return; }
  const names={screenshot:t('rm.shotLabel'),reboot:t('rm.rebootLabel'),ntpfix:t('rm.ntpLabel')};
  const label=names[act]||act;
  if(state.demo && act!=='ntpfix'){ toast(t('rm.demoAct')+label,'warn'); return; }
  if(act==='ntpfix') return ntpFix(btn);
  if(act==='reboot' && !confirm(t('rm.rebootAsk'))) return;
  btn.disabled=true;
  try { const T=await tango();
    if(act==='screenshot'){ const blob=await T.screenshot(); downloadBlob(blob, `boxadb-${Date.now()}.png`); toast(t('rm.shotDone')); }
    else if(act==='reboot'){ await T.reboot(''); toast(t('rm.rebootSent')); }
  } catch(err){ toast(label+' '+t('rm.failTo')+err.message,'err',4200); } finally { btn.disabled=false; }
}
function downloadBlob(blob,name){ const url=URL.createObjectURL(blob); const a=document.createElement('a'); a.href=url; a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000); }

// ── 一键修改 NTP 与网络探测 ──────────────────────────────
// 原生 TV 出厂指向 pool.ntp.org 与 Google 的连通性探测地址，国内取不到 →
// 时间校验失败 + 系统误判无网。这里把 5 项改成国内可用地址，写完必须重启才生效，
// 所以重启交给自定义弹框确认（风格对齐配对弹框），不用浏览器原生 confirm。
const NTP_ITEMS = [
  { key:'ntp_server',                       val:'ntp3.aliyun.com',                          label:'时间服务器 → 阿里 NTP' },
  { key:'captive_portal_mode',              val:'1',                                        label:'连通性探测 → 只探测 URL' },
  { key:'captive_portal_detection_enabled', val:'1',                                        label:'开启连通性探测' },
  { key:'captive_portal_use_https',         val:'0',                                        label:'探测走 HTTP' },
  { key:'captive_portal_http_url',          val:'http://connect.rom.miui.com/generate_204',  label:'探测地址 → 小米 204 接口' },
];
function ntpCmd(it){ return `settings put global ${it.key} ${it.val}`; }

function renderNtpList(results){
  $('#ntp-list').innerHTML = NTP_ITEMS.map(it => {
    const st = results.get(it.key) || 'todo';
    const icon = st === 'ok' ? '✓' : st === 'err' ? '!' : '·';
    return `<li class="ntp-item ${st}"><span class="ntp-dot">${icon}</span><span>${it.label}</span><code>${it.key}</code></li>`;
  }).join('');
}

async function ntpFix(btn){
  const m = $('#ntp-modal'); if(!m) return;
  const title = $('#ntp-title'), okBtn = $('#ntp-reboot'), verify = $('#ntp-verify'), warnEl = $('#ntp-warn');
  const results = new Map();
  renderNtpList(results);
  title.textContent = t('ntp.title');
  okBtn.disabled = true; okBtn.textContent = t('ntp.rebootBtn');
  verify.hidden = true; warnEl.hidden = true;
  m.hidden = false;
  btn.disabled = true;
  let failed = 0;
  try {
    if (state.demo) {                       // 演示模式：只走界面，不碰设备
      for (const it of NTP_ITEMS){ await sleep(200); results.set(it.key, 'ok'); renderNtpList(results); }
      verify.hidden = false; verify.textContent = t('ntp.demo');
    } else {
      const T = await tango();
      for (const it of NTP_ITEMS){
        try { await T.shell(ntpCmd(it)); results.set(it.key, 'ok'); }
        catch { results.set(it.key, 'err'); failed++; }
        renderNtpList(results);
      }
      // 回读校验：命令没报错不等于系统真存下了，逐项读回来给用户看
      try {
        const out = await T.shell(NTP_ITEMS.map(it => `settings get global ${it.key}`).join(';'));
        const lines = out.split(/\r?\n/).map(s => s.trim());
        const got = NTP_ITEMS.map((it, i) => ({ it, v: lines[i] || '' }));
        const wrong = got.filter(g => g.v !== g.it.val);
        verify.hidden = false;
        verify.innerHTML = t('ntp.verify') + got.map(g =>
          `<code>${g.it.key}</code>=<b>${escapeHtml(g.v || t('ntp.empty'))}</b>`).join('　');
        if (wrong.length){ failed += wrong.length; }
      } catch (err){ verify.hidden = false; verify.textContent = t('ntp.verifyFail') + err.message; }
      if (failed) warnEl.hidden = false;
    }
    title.textContent = failed ? t('ntp.failed') + failed + t('ntp.failed2') : t('ntp.written');
    okBtn.disabled = false;
  } finally { btn.disabled = false; }
}

function bindNtpModal(){
  const m = $('#ntp-modal'); if(!m) return;
  $('#ntp-close').onclick = () => { m.hidden = true; };
  $('#ntp-reboot').onclick = async () => {
    const b = $('#ntp-reboot'); b.disabled = true; b.textContent = t('ntp.rebooting');
    try {
      if (!state.demo){ const T = await tango(); await T.reboot(''); }
      m.hidden = true; b.textContent = t('ntp.rebootBtn');
      toast(t('ntp.rebooted'), 'ok', 4200);
    } catch (err){ toast(t('ntp.rebootFail') + err.message, 'err', 4200); }
    finally { b.disabled = false; }
  };
}

// ── 我的设备（存本机 localStorage）───────────────────────
// 存储层刻意做成与服务端版同一形状：devApi(body) → { device?, devices }，
// action 只有 add/rename/pin/delete。将来把数据搬到桥上时只替换 devApi 一个函数，
// 卡片渲染、点卡片连接、置顶/改名/删除那些调用点一行都不用改。
let _devices = [];
const DEV_MAX = 50;              // 本机列表封顶，避免 localStorage 无限膨胀
const isIPv4 = (s) => { const p = String(s || '').split('.'); return p.length === 4 && p.every(x => /^\d{1,3}$/.test(x) && +x <= 255); };
const devKey = (ip, port) => `${ip}:${port || 5555}`;
const devAutoName = (d) => ((d.brand || '') + ' ' + (d.model || '')).trim() || d.ip;
// 排序：置顶优先，其次最近使用（lastSeen 新→旧）
const devSort = (a) => a.slice().sort((x, y) =>
  (!!y.pinned - !!x.pinned) || String(y.lastSeen || '').localeCompare(String(x.lastSeen || '')));
function devRead() {
  const raw = Array.isArray(state.prefs.devices) ? state.prefs.devices : [];
  return devSort(raw.filter(d => d && isIPv4(d.ip)).map(d => Object.assign(
    { name: '', brand: '', model: '', android: '', pinned: false, wireless: false }, d, { port: d.port || 5555 })));
}
function devWrite() { state.prefs.devices = _devices; savePrefs(); }

let _devServer = null;   // null=还没探过，true=桥上有 /devices，false=退回本机 localStorage
async function devApi(body) {
  if (_devServer !== true) {
    const T0 = await tango();
    _devServer = await T0.devicesSupported();
  }
  if (_devServer) { const T = await tango(); return body ? await T.bridgeDevices(body) : await T.bridgeDevices(); }
  if (!body) return { devices: _devices };
  const act = String(body.action || '').toLowerCase();
  const now = new Date().toISOString();
  if (act === 'add') {
    const ip = String(body.ip || '').trim();
    if (!isIPv4(ip)) throw new Error('IP 不是合法的 IPv4');
    let d = _devices.find(x => devKey(x.ip, x.port) === devKey(ip, body.port));
    if (!d) {
      d = { id: now.replace(/\D/g, '') + Math.random().toString(36).slice(2, 6),
            ip, port: body.port || 5555, brand: body.brand || '', model: body.model || '',
            android: body.android || '', pinned: false, wireless: body.wireless === true,
            addedAt: now, lastSeen: now };
      d.name = body.name || devAutoName(d);
      _devices.push(d);
      if (_devices.length > DEV_MAX) _devices = _devices.slice(-DEV_MAX);   // 封顶时丢最久没用过的
    } else {
      if (body.brand) d.brand = body.brand;
      if (body.model) d.model = body.model;
      if (body.android) d.android = body.android;
      if (body.name) d.name = body.name;
      else if (body.brand || body.model) d.name = devAutoName(d);
      if (typeof body.wireless === 'boolean') d.wireless = body.wireless;   // 明确传入才覆盖（可纠正旧标记）
      d.lastSeen = now;
    }
    _devices = devSort(_devices); devWrite();
    return { device: d, devices: _devices };
  }
  if (act === 'rename' || act === 'pin') {
    const d = _devices.find(x => x.id === body.id);
    if (!d) throw new Error('找不到这台设备');
    if (act === 'rename') { if (typeof body.name === 'string' && body.name.trim()) d.name = body.name.trim().slice(0, 40); }
    else d.pinned = !!body.pinned;
    _devices = devSort(_devices); devWrite();
    return { device: d, devices: _devices };
  }
  if (act === 'delete') {
    const i = _devices.findIndex(x => x.id === body.id);
    if (i < 0) throw new Error('找不到这台设备');
    _devices.splice(i, 1); devWrite();
    return { devices: _devices };
  }
  throw new Error('未知操作：' + act);
}

function devName(d){ return d.name || devAutoName(d); }
function devLetter(d){ const n = devName(d); return n ? n.trim().charAt(0).toUpperCase() : '盒'; }
function devAndroid(d){
  const a = (d.android || '').trim(); if (!a) return '';
  if (!/^[\d.]+$/.test(a)) return a;                       // 非纯数字（如 Tizen）原样显示
  const p = a.split('.').slice(0, 2).join('.');            // 7.1.2 → 7.1
  return p ? `Android ${p}` : '';
}
// 品牌 → 图标（assets/brands/）。键是归一化后的品牌名/别名，值才是文件名，
// 这样 redmi / 小米 / 红米都落到同一张 xiaomi 图上；认不出来才退回字母头像。
const BRAND_LOGOS = {
  xiaomi:'xiaomi.svg', mi:'xiaomi.svg', redmi:'xiaomi.svg', 小米:'xiaomi.svg', 红米:'xiaomi.svg',
  sony:'sony.svg', google:'google.svg', chromecast:'google.svg', samsung:'samsung.svg', lg:'lg.svg',
  huawei:'huawei.svg', honor:'honor.svg', lenovo:'lenovo.svg', amazon:'amazon.svg', meizu:'meizu.svg',
  vivo:'vivo.svg', oppo:'oppo.svg', oneplus:'oneplus.svg', asus:'asus.svg',
  hisense:'hisense.svg', tcl:'tcl.svg', skyworth:'skyworth.svg', coocaa:'coocaa.svg',
  changhong:'changhong.svg', haier:'haier.svg', letv:'letv.svg', leeco:'letv.svg', 乐视:'letv.svg',
  philips:'philips.svg', xgimi:'xgimi.svg',
  sharp:'sharp.png', pptv:'pptv.png', konka:'konka.png', 康佳:'konka.png', dangbei:'dangbei.png', 当贝:'dangbei.png',
  tmall:'tmall.png', 天猫:'tmall.png', himedia:'himedia.png', onn:'onn.png', toshiba:'toshiba.png', 东芝:'toshiba.png',
  tencent:'jiguang.png', jiguang:'jiguang.png', 极光:'jiguang.png', 腾讯:'jiguang.png',
  phicomm:'phicomm.png', 斐讯:'phicomm.png', zidoo:'zidoo.png', 芝杜:'zidoo.png',
  panasonic:'panasonic.svg', 松下:'panasonic.svg', nvidia:'nvidia.png',
};
const brandKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9一-龥]/g, '');
function brandLogoFile(d){
  const raw = brandKey((d.brand || '') + ' ' + (d.name || ''));
  if (!raw) return null;
  if (BRAND_LOGOS[brandKey(d.brand)]) return BRAND_LOGOS[brandKey(d.brand)];
  for (const k in BRAND_LOGOS) {
    const kk = brandKey(k);
    // 短键（mi、lg）只做全等，否则 mi 会命中 himedia 之类；≥3 字符才允许包含匹配
    if (kk.length >= 3 && (raw === kk || raw.startsWith(kk) || raw.includes(kk))) return BRAND_LOGOS[k];
  }
  return null;
}
function devAvatarHtml(d){
  const logo = brandLogoFile(d);
  // 图标同样按页面地址取，理由与内置 APK 一致：Pages 形态下桥不发静态文件
  if (logo) return `<div class="dev-av logo"><img src="${escapeHtml(new URL('assets/brands/' + logo, document.baseURI).href)}" alt="" loading="lazy"></div>`;
  return `<div class="dev-av" style="background:${hue(d.ip)}">${escapeHtml(devLetter(d))}</div>`;
}
function renderDeviceList(){
  const box = $('#dev-list'); if (!box) return;
  if (!_devices.length){ box.innerHTML = '<div class="dev-empty">' + t(_devServer === true ? 'dev.emptyServer' : 'dev.empty') + '</div>'; return; }
  const curIp = (state.connected && state.connectedIp) ? state.connectedIp : '';
  box.innerHTML = _devices.map(d => {
    const cur = curIp && d.ip === curIp;
    const and = devAndroid(d);
    return `
    <div class="dev-item${d.pinned ? ' pinned' : ''}${cur ? ' cur' : ''}" data-id="${escapeHtml(d.id)}">
      <div class="dev-row">
        ${devAvatarHtml(d)}
        <div class="dev-info">
          <div class="dev-name" title="${escapeHtml(devName(d))}">${d.pinned ? '📌 ' : ''}${escapeHtml(devName(d))}${cur ? '<span class="dev-cur">' + t('dev.connected') + '</span>' : ''}</div>
          <div class="dev-sub"><span class="dev-ip">${escapeHtml(d.ip)}</span><span class="dev-ok">${t('dev.approved')}</span>${d.wireless ? '<span class="dev-wtag">' + t('dev.wtag') + '</span>' : ''}</div>
          ${and ? `<div class="dev-and">${escapeHtml(and)}</div>` : ''}
        </div>
        <span class="dev-conn${cur ? ' off' : ''}">${cur ? t('dev.disconnect') : t('dev.connect')}</span>
        <span class="dev-more" data-menu="1" title="置顶 / 重命名 / 删除">⋮</span>
      </div>
    </div>`;
  }).join('');
}
function updateDevBadge(){ const c = $('#dev-count'); if (!c) return; if (_devices.length){ c.textContent = _devices.length; c.hidden = false; } else c.hidden = true; }
async function loadDevices(){
  _devices = devRead();                            // 先渲染本机的，避免弹层空白
  renderDeviceList(); updateDevBadge();
  try {
    const j = await devApi();                       // 服务端可用时以它为准
    if (Array.isArray(j.devices)) { _devices = j.devices; renderDeviceList(); updateDevBadge(); }
  } catch (e) {}
  renderDevScope();
}
// 存储位置要写在脸上：跨端和不跨端是两回事，不能让用户自己猜
function renderDevScope(){
  const el = $('#dev-scope'); if (!el) return;
  if (_devServer === true) { el.textContent = t('dev.scopeServer'); el.className = 'dev-sub-muted on'; }
  else if (_devServer === false) { el.textContent = t('dev.scopeLocal'); el.className = 'dev-sub-muted'; }
}
async function devAction(action, payload){
  try { const j = await devApi(Object.assign({ action }, payload)); if (j.devices) _devices = j.devices; renderDeviceList(); updateDevBadge(); }
  catch (e) { toast(t('dev.actFail') + e.message, 'err', 3600); }
}
function openDevSheet(){
  const m = $('#dev-modal'); if (!m) return;
  tango().then((T) => T.adbKeyState()).then((st) => {
    const k = $('#dev-keyhint'); if (!k) return;
    if (st.enabled) { k.hidden = false; k.textContent = t('dev.keyOn'); }
    else if (st.locked) { k.hidden = false; k.textContent = t('dev.keyLocked'); }
    else k.hidden = true;
  }).catch(() => {});
  devAddReset(); loadDevices();
  const f = $('#dev-found'); if (f) { f.hidden = true; f.innerHTML = ''; }
  m.hidden = false;
  // 扫描按钮只在桥真的支持时出现（探测 /scan?probe=1，404 就永远不显示）
  const btn = $('#dev-scan');
  if (btn) {
    if (!_scanning) { btn.classList.remove('busy'); btn.innerHTML = t('dev.scan'); }
    tango().then((T) => T.scanAvailable()).then((can) => { btn.hidden = !can; }).catch(() => { btn.hidden = true; });
  }
}
function closeDevSheet(){ const m = $('#dev-modal'); if (m) m.hidden = true; }
function devAddReset(){ const add = $('#dev-add'), form = $('#dev-addform'), ni = $('#dev-new-ip'); if (form) form.hidden = true; if (add) add.style.display = ''; if (ni) ni.value = ''; }
async function devAddConnect(){
  const ni = $('#dev-new-ip'); const ip = ((ni && ni.value) || '').trim();
  if (!isIPv4(ip)) { toast(t('dev.badIp'), 'warn'); if (ni) ni.focus(); return; }
  $('#device-ip').value = ip; state.ip = ip;
  await doConnect();
  if (state.connected) { devAddReset(); closeDevSheet(); loadDevices(); }   // 连上→关弹层+刷新；需配对时 doConnect 已自动弹配对框
}
// 连上后按 ip 收录品牌+型号；仅网络连接有 ip，演示/USB 跳过。失败不影响连接
async function saveConnectedDevice(ipArg, wirelessHint){
  if (state.demo || !state.connected) return;
  const ip = ipArg || state.ip || ($('#device-ip') ? $('#device-ip').value.trim() : '');
  const dev = state.device || {};
  if (!ip) return;
  state.ip = ip;
  // 无线调试判定：不靠"走的哪条连接路径"，直接问设备——Android 11+ 的「无线调试」开关=全局 adb_wifi_enabled=1。
  // 只有 SDK≥30 才算：Fire TV 等旧系统的 adb_wifi_enabled=1 是持久 tcpip，重启不用重开。
  let wireless = wirelessHint === true, rel = '';
  try {
    const T = await tango();
    if (!wireless) {
      const sdk = parseInt((await T.shell('getprop ro.build.version.sdk')).trim(), 10) || 0;
      const aw = (await T.shell('settings get global adb_wifi_enabled')).trim();
      wireless = sdk >= 30 && aw === '1';
    }
    rel = (await T.shell('getprop ro.build.version.release')).trim();
  } catch (e) {}
  try { const j = await devApi({ action: 'add', ip, brand: dev.brand, model: dev.model, wireless, android: rel }); if (j.devices) _devices = j.devices; renderDeviceList(); updateDevBadge(); } catch (e) {}
}
async function connectToDevice(d){ $('#device-ip').value = d.ip; state.ip = d.ip; closeDevSheet(); await doConnect(); }
// ── 扫描局域网 ────────────────────────────────────────────
// 结果来自两处，合并后按 IP 去重：
//   ① 桥的 /scan：对本机私网 /24 探一次 5555（需要 BRIDGE_SCAN=1，否则这个接口 404，按钮不出现）
//   ② 已有的 /discover：mDNS 的 _adb-tls-connect，带 instance 与「这台配过对」的信息
// /discover 拿不到（桥没带配对组件）时只出 ① 的结果，不报错。
let _scanning = false;
function mergeScan(tcp, disc){
  const byIp = new Map();
  for (const c of ((disc && disc.connect) || [])) {
    if (!c.ip) continue;                                  // mdns 解析不到 IP 的条目没法直接连
    byIp.set(c.ip, { ip: c.ip, port: c.port || 5555, name: c.instance || '', kind: 'mdns', paired: !!c.paired });
  }
  for (const d of (tcp.devices || [])) {
    if (byIp.has(d.ip)) { const e = byIp.get(d.ip); e.tcp5555 = true; }
    else byIp.set(d.ip, { ip: d.ip, port: d.port || 5555, name: '', kind: 'tcp', paired: false });
  }
  return [...byIp.values()];
}
async function devScan(){
  if (_scanning) return;
  const btn = $('#dev-scan'), hint = $('#dev-scanhint'), found = $('#dev-found');
  const T = await tango();
  _scanning = true; if (btn) { btn.classList.add('busy'); btn.innerHTML = '<span class="dev-spin"></span> ' + t('dev.scanning'); }
  if (hint) hint.hidden = false; if (found) found.hidden = true;
  try {
    // 先只等 /scan：被口令挡住时要立刻弹框，不该陪着 mDNS 广播查询再空等两三秒
    const discP = T.discoverWireless().catch(() => null);
    const tcp = await T.scanLAN(false);
    if (tcp.locked || tcp.status === 401) { discP.catch(() => {}); await gateCheck(); gateNeed(t('gt.needScan')); return; }
    const disc = await discP;
    if (!tcp.supported) {
      found.hidden = false;
      found.innerHTML = '<div class="dev-scanempty">' + t('dev.scanNoSubnet') + '<code>BRIDGE_SCAN=1</code>' + t('dev.scanNoSubnet2') + '</div>';
      return;
    }
    if (tcp.reason) {
      found.hidden = false;
      found.innerHTML = '<div class="dev-scanempty">' + escapeHtml(tcp.hint || tcp.reason) + '</div>';
      return;
    }
    if (tcp.warn && found) {
      found.hidden = false;
      found.innerHTML = '<div class="dev-scanwarn">' + escapeHtml(tcp.warn) + '</div>';
    }
    renderScanFound(mergeScan(tcp, disc), tcp.discoverable !== false, tcp.warn);
  } catch (e) {
    if (found) { found.hidden = false; found.innerHTML = '<div class="dev-scanempty">' + t('dev.scanFail') + escapeHtml(e.message) + '</div>'; }
  } finally {
    _scanning = false; if (btn) { btn.classList.remove('busy'); btn.innerHTML = t('dev.rescan'); } if (hint) hint.hidden = true;
  }
}
function renderScanFound(list, discoverable, warn){
  const found = $('#dev-found'); if (!found) return;
  const head = warn ? '<div class="dev-scanwarn">' + escapeHtml(warn) + '</div>' : '';
  const saved = new Set(_devices.map(d => d.ip));
  const rows = (list || []).filter(d => d.ip && !saved.has(d.ip));
  if (!rows.length){
    found.hidden = false;
    found.innerHTML = head + '<div class="dev-scanempty">' + t(discoverable === false ? 'dev.scanNoMdns' : 'dev.scanNone') + '</div>';
    return;
  }
  found.hidden = false;
  found.innerHTML = head + '<div class="dev-sect">' + t('dev.found') + rows.length + '</div>' + rows.map(d => {
    const direct = d.paired || d.kind === 'tcp';
    const badge = d.paired ? '<span class="dev-ok">' + t('dev.pairedTag') + '</span>'
      : (d.kind === 'tcp' ? '<span class="dev-ok">' + t('dev.tcp') + '</span>' : '<span class="dev-wtag">' + t('dev.needPair') + '</span>');
    return `
    <div class="dev-item" data-sip="${escapeHtml(d.ip)}" data-kind="${escapeHtml(d.kind || '')}" data-paired="${d.paired ? 1 : 0}">
      <div class="dev-row">
        <div class="dev-av" style="background:${hue(d.ip)}">${escapeHtml((d.name || d.ip).trim().charAt(0).toUpperCase())}</div>
        <div class="dev-info"><div class="dev-name">${escapeHtml(d.name || d.ip)}</div>
          <div class="dev-sub"><span class="dev-ip">${escapeHtml(d.ip)}</span>${badge}</div></div>
        <span class="dev-conn${direct ? '' : ' pair'}">${direct ? t('dev.connect') : t('dev.pair')}</span>
      </div>
    </div>`;
  }).join('');
}
function editDeviceName(item, d){
  const nameEl = item.querySelector('.dev-name'); if (!nameEl) return;
  item.classList.add('editing');
  const wrap = document.createElement('div'); wrap.className = 'dev-edit';
  const inp = document.createElement('input'); inp.className = 'dev-name-edit'; inp.value = devName(d); inp.maxLength = 40; inp.placeholder = t('dev.namePh');
  const okBtn = document.createElement('button'); okBtn.type = 'button'; okBtn.className = 'dev-edit-ok'; okBtn.textContent = t('dev.ok');
  const cancelBtn = document.createElement('button'); cancelBtn.type = 'button'; cancelBtn.className = 'dev-edit-cancel'; cancelBtn.textContent = t('dev.cancel');
  wrap.appendChild(inp); wrap.appendChild(okBtn); wrap.appendChild(cancelBtn);
  nameEl.replaceWith(wrap);
  inp.focus(); inp.select();
  let done = false;
  const finish = () => { if (done) return; done = true; renderDeviceList(); };
  const commit = () => { if (done) return; done = true; const v = inp.value.trim(); if (v) devAction('rename', { id: d.id, name: v }); else renderDeviceList(); };
  okBtn.addEventListener('click', commit);
  cancelBtn.addEventListener('click', finish);
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); commit(); } else if (e.key === 'Escape') { e.preventDefault(); finish(); } });
}
function bindDevices(){
  const btn = $('#dev-btn'); if (btn) btn.addEventListener('click', openDevSheet);
  const x = $('#dev-close'); if (x) x.addEventListener('click', closeDevSheet);
  const m = $('#dev-modal'); if (m) m.addEventListener('click', e => { if (e.target === m) closeDevSheet(); });
  const add = $('#dev-add'), form = $('#dev-addform'), cancel = $('#dev-add-cancel'), nc = $('#dev-new-connect'), ni = $('#dev-new-ip');
  if (add) add.addEventListener('click', () => { add.style.display = 'none'; if (form) form.hidden = false; if (ni) { ni.value = ''; ni.focus(); } });
  if (cancel) cancel.addEventListener('click', devAddReset);
  if (nc) nc.addEventListener('click', devAddConnect);
  if (ni) ni.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); devAddConnect(); } });
  const box = $('#dev-list');
  if (box) box.addEventListener('click', e => {
    const item = e.target.closest('.dev-item'); if (!item) return;
    const d = _devices.find(x => x.id === item.dataset.id); if (!d) return;
    if (item.classList.contains('editing')) return;   // 编辑态：只认框内操作，绝不触发连接
    if (e.target.closest('.dev-more')) {
      const prev = item.querySelector('.dev-acts'); if (prev) { prev.remove(); return; }
      const acts = document.createElement('div'); acts.className = 'dev-acts';
      acts.innerHTML = `<button data-a="pin">${d.pinned ? t('dev.unpin') : t('dev.pin')}</button><button data-a="rename">${t('dev.rename')}</button><button class="danger" data-a="delete">${t('dev.del')}</button>`;
      item.appendChild(acts);
      acts.addEventListener('click', ev => {
        const a = ev.target.dataset.a; if (!a) return;
        if (a === 'pin') devAction('pin', { id: d.id, pinned: !d.pinned });
        else if (a === 'rename') editDeviceName(item, d);
        else if (a === 'delete') { if (confirm(t('dev.delAsk') + devName(d) + t('dev.delAsk2'))) devAction('delete', { id: d.id }); }
      });
      return;
    }
    if (e.target.closest('input,button,a')) return;   // 输入框/按钮不连带连接
    if (e.target.closest('.dev-row')) connectToDevice(d);
  });
  const scan = $('#dev-scan'); if (scan) scan.addEventListener('click', devScan);
  const fnd = $('#dev-found');
  if (fnd) fnd.addEventListener('click', e => {
    const it = e.target.closest('.dev-item'); if (!it) return;
    const ip = it.dataset.sip; if (!ip) return;
    // 已配对或 5555 有应答 → 直接连；只有 mDNS 广播的 → 走配对口
    if (it.dataset.paired === '1' || it.dataset.kind === 'tcp') connectToDevice({ ip });
    else { closeDevSheet(); showPortDialog(ip, 'NEED_PAIRING'); }
  });
}

// ── 界面语言 ──
// 切语言后必须把「已经渲染出来的动态部分」也重画一遍，否则只有静态 HTML 变了、
// 引导卡和弹层里还是旧语言。
function applyLang(){
  applyStatic();
  renderGuide();
  renderStatus();
  renderDevScope();
  renderGateChip();
  const cur = $('#lang-cur'); if (cur) cur.textContent = ['简', 'EN', '繁'][langIndex()];
  document.querySelectorAll('#lang-menu [data-lang]').forEach((el) => {
    el.querySelector('.lang-ck').textContent = Number(el.dataset.lang) === langIndex() ? '✓' : '';
  });
}
function setLangTo(i){
  setLang(i);
  state.prefs.lang = i; savePrefs();
  applyLang();
}
// ── 界面主题（🌐 菜单里的「主题」一节）──
// 'default' 不落 data-theme（走 :root 的深色现状）；'system' 跟随 prefers-color-scheme。
function themeId(){ return state.prefs.theme || 'default'; }
function applyTheme(id){
  const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  let real = id;
  if (real === 'system') real = (mq && mq.matches) ? 'light' : 'default';
  if (real === 'default') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = real;
}
function setThemeTo(id){
  state.prefs.theme = id; savePrefs();
  applyTheme(id); renderThemeMenu();
}
function renderThemeMenu(){
  document.querySelectorAll('#lang-menu [data-theme]').forEach((el) => {
    const ck = el.querySelector('.lang-ck'); if (!ck) return;
    ck.textContent = el.dataset.theme === themeId() ? '✓' : '';
  });
}
function bindLang(){
  const btn = $('#lang-btn'), menu = $('#lang-menu');
  if (!btn || !menu) return;
  btn.addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; });
  menu.addEventListener('click', (e) => {
    // 必须认类名而不是 [data-theme]：主题激活后 <html> 自己就带 data-theme，
    // closest 会一路向上命中它，把点语言项误判成点主题项（切语言失效的真因）
    const th = e.target.closest('.theme-mi');
    if (th) { setThemeTo(th.dataset.theme); menu.hidden = true; return; }
    const it = e.target.closest('[data-lang]'); if (!it) return;
    setLangTo(Number(it.dataset.lang));
    menu.hidden = true;
  });
  document.addEventListener('click', () => { menu.hidden = true; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') menu.hidden = true; });
  // 选了「跟随系统」时，系统切换深浅要立刻跟着换
  const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  if (mq && mq.addEventListener) mq.addEventListener('change', () => { if (themeId() === 'system') applyTheme('system'); });
}

// ── 外网访问口令 ──────────────────────────────────────────
// 判定全在桥那边（看 TCP 来源）。这里只负责三件事：开局问一次状态、
// 该拦的时候弹框、以及顶栏那颗可以主动锁回去的胶囊。
let _gate = { required: false, unlocked: true, lockLeft: 0, asked: false };
let _shownOnce = false;   // 首屏只自动弹一次，关掉后靠顶栏那颗胶囊再开
async function gateCheck(){
  try {
    const T = await tango();
    const s = await T.gateStatus();
    _gate = { required: !!s.required, unlocked: s.unlocked !== false, lockLeft: s.lockLeft || 0, asked: true };
  } catch { _gate = { required: false, unlocked: true, lockLeft: 0, asked: true }; }
  renderGateChip();
  // 首屏提示一次：让用户知道现在处于「能看不能连」的状态，而不是点了才发现
  if (_gate.required && !_gate.unlocked && !_shownOnce) { _shownOnce = true; openGate(); }
  return _gate;
}
function renderGateChip(){
  const c = $('#gate-chip'); if (!c) return;
  if (!_gate.required) { c.hidden = true; return; }
  c.hidden = false;
  if (_gate.unlocked) { c.classList.remove('locked'); c.textContent = t('gt.chipOn'); c.title = t('gt.chipTitleOn'); }
  else { c.classList.add('locked'); c.textContent = t('gt.chipOff'); c.title = t('gt.chipTitleOff'); }
}
function gateNeed(errMsg){
  openGate(errMsg);
  return true;
}
function openGate(errMsg){
  const m = $('#gate-modal'); if (!m) return;
  m.hidden = false;
  const err = $('#gate-err');
  if (err) { err.hidden = !errMsg; if (errMsg) err.textContent = errMsg; }
  $('#gate-pin')?.classList.remove('bad');
  const first = document.querySelector('#gate-pin input');
  if (first) setTimeout(() => first.focus(), 60);
}
function gateValue(){
  return Array.from(document.querySelectorAll('#gate-pin input')).map(i => i.value).join('');
}
function gateClear(){ document.querySelectorAll('#gate-pin input').forEach(i => { i.value = ''; }); }
async function gateSubmit(){
  const pass = gateValue();
  const btn = $('#gate-ok');
  if (!/^\d{6}$/.test(pass)) { showGateErr(t('gt.short')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('gt.checking'); }
  try {
    const T = await tango();
    const r = await T.gateUnlock(pass);
    if (r.status === 200) {
      gateClear();
      T.resetSharedProbes && T.resetSharedProbes();   // 重新探 /adbkey 与 /devices
      loadDevices();
      const m = $('#gate-modal'); if (m) m.hidden = true;
      _gate.unlocked = true; renderGateChip();
      toast(t('gt.unlocked'), 'ok');
      return;
    }
    _gate.unlocked = false; renderGateChip();
    const msg = r.status === 429
      ? (r.hint || t('gt.badPass'))
      : (r.hint || t('gt.badPass')) + (r.left ? t('gt.left') + r.left + t('gt.left2') : '');
    showGateErr(msg);
    $('#gate-pin')?.classList.add('bad');
    gateClear();
    document.querySelector('#gate-pin input')?.focus();
  } catch (e) {
    showGateErr(t('gt.netFail') + (e.message || e));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('gt.unlock'); }
  }
}
function showGateErr(msg){ const e = $('#gate-err'); if (e) { e.hidden = false; e.textContent = msg; } }
function bindGate(){
  const pins = Array.from(document.querySelectorAll('#gate-pin input'));
  pins.forEach((inp, i) => {
    inp.addEventListener('input', () => {
      inp.value = inp.value.replace(/\D/g, '').slice(0, 1);
      $('#gate-pin')?.classList.remove('bad');
      if (inp.value && pins[i + 1]) pins[i + 1].focus();
      if (gateValue().length === 6) gateSubmit();       // 输满 6 位直接提交，手机上少点一下
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !inp.value && pins[i - 1]) { pins[i - 1].focus(); pins[i - 1].value = ''; e.preventDefault(); }
      if (e.key === 'Enter') { e.preventDefault(); gateSubmit(); }
    });
    // 整串粘贴（比如从密码管理器里复制）
    inp.addEventListener('paste', (e) => {
      const t = (e.clipboardData || window.clipboardData)?.getData('text') || '';
      const digits = t.replace(/\D/g, '').slice(0, 6);
      if (digits.length >= 4) {
        e.preventDefault(); gateClear();
        pins.forEach((p2, j) => { p2.value = digits[j] || ''; });
        (pins[Math.min(digits.length, 5)] || inp).focus();
        if (digits.length === 6) gateSubmit();
      }
    });
  });
  $('#gate-ok')?.addEventListener('click', gateSubmit);
  const gm = $('#gate-modal');
  if (gm) {
    gm.addEventListener('click', (e) => { if (e.target === gm) gm.hidden = true; });   // 点遮罩：先看看页面
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !gm.hidden) gm.hidden = true; });
  }
  const lan = $('#gate-lan');
  if (lan) lan.addEventListener('click', () => { const t = $('#gate-tip'); if (t) t.hidden = !t.hidden; });
  const c = $('#gate-chip');
  if (c) c.addEventListener('click', async () => {
    if (_gate.required && _gate.unlocked) {
      const T = await tango();
      await T.gateLock();
      _gate.unlocked = false; renderGateChip();
      toast(t('gt.relocked'), 'warn');
    } else {
      gateCheck().then((g) => { if (g.required && !g.unlocked) openGate(); });
    }
  });
}

// ── 文字输入（内置 ADBKeyBoard，GPL-2.0）─────────────────
const ADBK_PKG = 'com.android.adbkeyboard';
const ADBK_IME = 'com.android.adbkeyboard/.AdbIME';
let _tiOrigIme = '';   // 启用前记录的原始输入法，用于恢复
const b64utf8 = (s) => { const b = new TextEncoder().encode(s); let bin = ''; for (const x of b) bin += String.fromCharCode(x); return btoa(bin); };
// 内置 APK 从「当前页面」取，不是从桥取：Pages 形态下桥（127.0.0.1:8765）根本不发静态文件
// （webapp_off.go 的 staticHandler 返回 nil），按 BRIDGE_BASE 拼会 404、按钮点了没反应。
const adbKeyApkUrl = () => new URL('assets/ADBKeyboard.apk', document.baseURI).href;
async function tiBroadcast(action, extra) { const T = await tango(); return T.shell(`am broadcast -a ${action}${extra ? ' ' + extra : ''}`); }
async function tiRefresh(){
  const box = $('#ti-setup'); if (!box) return;
  const sh = $('#ti-sh'), sp = $('#ti-sp'), en = $('#ti-enable'), inp = $('#ti-input'),
        send = $('#ti-send'), paste = $('#ti-paste'), restore = $('#ti-restore'), lbl = $('#ti-imelabel');
  const lock = () => { inp.disabled = send.disabled = paste.disabled = true; restore.hidden = true; };
  if (!state.connected){ box.className = 'ti-box ti-setup'; sh.textContent = t('ti.notConn');
    sp.textContent = t('ti.needConn'); en.style.display = 'none'; lock(); lbl.innerHTML = t('ti.curIme') + '<code>—</code>'; return; }
  const T = await tango();
  let installed = false, cur = '';
  try { installed = (await T.shell('pm list packages ' + ADBK_PKG)).includes(ADBK_PKG);
        cur = (await T.shell('settings get secure default_input_method')).trim(); } catch (e) {}
  const isAdbk = cur.includes('adbkeyboard');
  const curLabel = (cur && cur !== 'null') ? cur.split('/').pop() : t('ti.sysDefault');
  lbl.innerHTML = t('ti.curIme') + '<code>' + escapeHtml(isAdbk ? 'ADBKeyBoard' : curLabel) + '</code>';
  if (installed && isAdbk){
    box.className = 'ti-box ti-setup ready'; sh.textContent = t('ti.ready');
    sp.innerHTML = t('ti.readySub');
    en.style.display = 'none'; inp.disabled = send.disabled = paste.disabled = false; restore.hidden = false;
  } else if (installed){
    box.className = 'ti-box ti-setup'; sh.textContent = t('ti.installed');
    sp.innerHTML = t('ti.installedSub');
    en.style.display = ''; en.textContent = t('ti.setNow'); lock();
  } else {
    box.className = 'ti-box ti-setup'; sh.textContent = t('ti.off');
    sp.innerHTML = t('ti.offSub');
    en.style.display = ''; en.textContent = t('ti.enable'); lock();
  }
}
async function tiEnable(btn){
  if (!state.connected){ toast(t('ti.notConn'), 'warn'); return; }
  const T = await tango(); btn.disabled = true; const old = btn.textContent;
  try {
    const cur = (await T.shell('settings get secure default_input_method')).trim();
    if (cur && cur !== 'null' && !cur.includes('adbkeyboard')) _tiOrigIme = cur;
    if (!(await T.shell('pm list packages ' + ADBK_PKG)).includes(ADBK_PKG)){
      btn.textContent = t('ti.installing');
      const r = await fetch(adbKeyApkUrl()); if (!r.ok) throw new Error('内置 APK 读取失败 ' + r.status);
      const file = new File([await r.blob()], 'ADBKeyBoard.apk', { type: 'application/vnd.android.package-archive' });
      await T.installFile(file);
    }
    btn.textContent = t('ti.switching');
    await T.shell('ime enable ' + ADBK_IME);
    await T.shell('ime set ' + ADBK_IME);
    toast(t('ti.enabled'), 'ok');
    await sleep(600);        // 等 default_input_method 在设备侧落定，否则立刻查会误判「未就绪」
  } catch (err){ toast(t('ti.enableFail') + err.message, 'err', 4200); }
  finally { btn.disabled = false; btn.textContent = old; tiRefresh(); }
}
async function tiSend(){
  const v = $('#ti-input').value; if (!v){ toast(t('ti.needText'), 'warn'); return; }
  try { await tiBroadcast('ADB_INPUT_B64', "--es msg '" + b64utf8(v) + "'"); $('#ti-input').value = ''; toast(t('ti.sent'), 'ok', 1600); }
  catch (e){ toast(t('ti.sendFail') + e.message, 'err'); }
}
// 动作按钮：框里有文字就「先发文字→再触发→清空」一气呵成；空则只触发该动作
async function tiAction(action, extra){
  const ta = $('#ti-input'); const v = ta.value;
  try {
    if (v) { await tiBroadcast('ADB_INPUT_B64', "--es msg '" + b64utf8(v) + "'"); ta.value = ''; }
    await tiBroadcast(action, extra);
    toast(t('ti.sentAct'), 'ok', 1400);
  } catch (e){ toast(t('ti.sendFail') + e.message, 'err'); }
}
async function tiRestore(btn){
  const T = await tango(); btn.disabled = true;
  try { await T.shell(_tiOrigIme ? ('ime set ' + _tiOrigIme) : 'ime reset'); toast(t('ti.restored'), 'ok'); }
  catch (e){ toast(t('ti.restoreFail') + e.message, 'err', 4200); }
  finally { btn.disabled = false; tiRefresh(); }
}
function bindTextTab(){
  $('#ti-enable').addEventListener('click', (e) => tiEnable(e.currentTarget));
  $('#ti-send').addEventListener('click', tiSend);
  $('#ti-restore').addEventListener('click', (e) => tiRestore(e.currentTarget));
  $('#ti-clear').addEventListener('click', async () => { $('#ti-input').value = ''; try { await tiBroadcast('ADB_CLEAR_TEXT'); toast(t('ti.cleared'), 'ok', 1400); } catch (e) {} });
  $('#ti-back').addEventListener('click', async () => { try { await tiBroadcast('ADB_INPUT_CODE', '--ei code 67'); } catch (e) { toast('失败：' + e.message, 'err'); } });
  $('#ti-selectall').addEventListener('click', async () => { try { await tiBroadcast('ADB_INPUT_TEXT', "--es mcode '4096,29'"); toast(t('ti.all'), 'ok', 1200); } catch (e) { toast(t('ti.sendFail') + e.message, 'err'); } });
  $('#ti-search').addEventListener('click', () => tiAction('ADB_ACTION_SEARCH'));
  $('#ti-done').addEventListener('click', () => tiAction('ADB_ACTION_DONE'));
  $('#ti-enter').addEventListener('click', () => tiAction('ADB_INPUT_CODE', '--ei code 66'));
  $('#ti-paste').addEventListener('click', async () => {
    try { const txt = await navigator.clipboard.readText(); if (!txt){ toast(t('ti.clipEmpty'), 'warn'); return; } $('#ti-input').value = txt; await tiSend(); }
    catch (e){ toast(t('ti.clipFail') + (e.message || ''), 'err', 3600); }
  });
}

// ── 日志（一次 logcat -d 抓取；连续流下一步接入）────────
function bindLog(){
  $('#log-start').onclick=async()=>{ if(!state.connected){toast(t('rm.notConn'),'warn');return;} if(state.demo){toast(t('lg.demo'),'warn');return;}
    $('#log-out').textContent=t('lg.pull'); try{ const T=await tango(); $('#log-out').textContent=await T.shell('logcat -d -v brief -t 400'); }catch(err){ $('#log-out').textContent='! '+err.message; } };
  $('#log-clear').onclick=()=>$('#log-out').textContent='';
  $('#log-download').onclick=()=>{ const txt=$('#log-out').textContent; if(!txt){toast(t('lg.none'),'warn');return;} downloadBlob(new Blob([txt],{type:'text/plain'}),`logcat-${Date.now()}.txt`); };
  $('#log-filter').addEventListener('input',e=>{ /* 过滤展示下一步增强 */ });
}

function bindProto(){ const b=$('#prototype-banner'); if(b) $('#proto-close')?.addEventListener('click',()=>b.remove()); }

// ── 演示预览 ───────────────────────────────────────────
function seedDemo(){ state.demo=true; state.connected=true; state.device=demoDevice(); renderStatus(); renderAppGrid(DEMO_APPS); }

// ── 非加密访问引导（浏览器禁止 http 页面生成 ADB 密钥）────────
// 计算最可能的 https 地址：飞牛默认 5666(http)→5667(https)；http 默认端口→https 默认端口；其余端口原样保留
// 飞牛网关路径（/app/xxx）统一跳桌面主页：飞牛没有可直达应用窗口的深链，
// 窗口开关由桌面自己负责，跳主页最一致
function insecureFixUrl(){
  try{
    const u=new URL(location.href);
    let p=u.port;
    if(p==='5666') p='5667';
    else if(p==='80') p='';
    const host=p?`${u.hostname}:${p}`:u.hostname;
    if(/^\/app\//i.test(u.pathname)) return `https://${host}/`;
    return `https://${host}${u.pathname}${u.search}${u.hash}`;
  }catch(err){ return ''; }
}
function showInsecureDialog(){
  const m=$('#insecure-modal'); if(!m) return;
  // 两套引导按「服务是否自带 https 端口」分流（不能复用 SELF_HOSTED）：
  //   有 boxadb-tls-port（Docker/NAS 容器）→ 一键切自己的 https；
  //   没有（飞牛网关，加密入口是 5667）→ 走「打开飞牛加密主页」
  const tlsPort=(document.querySelector('meta[name="boxadb-tls-port"]')?.content||'').trim();
  const ownTls=/^\d{2,5}$/.test(tlsPort);
  const fnosBox=$('#insecure-fnos'), selfBox=$('#insecure-selfhost');
  if(fnosBox) fnosBox.hidden = ownTls || !SELF_HOSTED;
  if(selfBox) selfBox.hidden = !ownTls;

  const httpsUrl=ownTls
    ? `https://${location.hostname}:${tlsPort}${location.pathname}${location.search}` : '';
  const tbtn=$('#insecure-tls'), turl=$('#insecure-tls-url');
  if(tbtn) tbtn.hidden=!httpsUrl;
  if(turl) turl.textContent=httpsUrl?`将打开：${httpsUrl}`:'';
  if(tbtn) tbtn.onclick=()=>{
    if(window.self===window.top){ location.replace(httpsUrl); return; }
    const w=window.open(httpsUrl,'_blank','noopener');
    if(!w){ toast('浏览器拦住了新标签，请手动把地址里的 http:// 改成 https://','err',8000); return; }
    toast('证书提示页点「高级 → 继续访问」，只需一次即可长期使用','info',7000);
  };
  const url=ownTls?'':insecureFixUrl();
  const s=$('#insecure-url'); if(s) s.textContent=url?`将打开：${url}`:'';
  const b=$('#insecure-fix');
  if(b) b.onclick=()=>{
    if(!url){ toast('无法自动计算地址，请手动修改','warn'); return; }
    if (window.self === window.top) { location.replace(url); return; }
    // iframe 内（飞牛桌面）必须开新标签：自签证书警告只在整页可点「继续访问」
    const w=window.open(url, '_blank', 'noopener');
    if(!w){ toast('浏览器拦住了新标签：请手动把地址里的 http:// 改成 https://、端口 5666 改成 5667','err',8000); return; }
    toast('已打开飞牛加密主页：证书提示页点「高级 → 继续访问」，然后在桌面重新点开「盒子助手」','info',8000);
  };
  const l=$('#insecure-later'); if(l) l.onclick=()=>{ m.hidden=true; };
  m.hidden=false;
}

// ── 启动 ───────────────────────────────────────────────
function boot(){
  bindProto(); bindHeader();          // 语言存在 state.prefs 里，而 prefs 是 bindHeader 读的，必须在它之后
  initLang(state.prefs.lang); bindLang();
  applyTheme(state.prefs.theme || 'default'); renderThemeMenu();
  bindTabs(); bindTabsNav(); bindInstall(); bindApps(); bindRemote(); bindLog(); bindNtpModal(); bindBridgeModal(); bindNews(); bindDevices(); bindTextTab(); bindGate();
  applyLang();            // 静态文案先按当前语言刷一遍，再渲染动态部分
  loadDevices();          // 同样要在 bindHeader 之后：设备列表读的是 state.prefs.devices
  gateCheck();            // 问一次「这台是不是要口令」，局域网来源不会看到任何变化
  renderGuide();
  renderStatus();
  if (location.search.includes('demo=1')) seedDemo();
  // 非加密页面整个 ADB 流程都不可用 → 打开页面就主动引导（演示模式除外）
  if (!(window.isSecureContext && window.crypto && window.crypto.subtle) && !state.demo) showInsecureDialog();
}
document.addEventListener('DOMContentLoaded', boot);
