// 苹果手机群控网页控制台
// 员工登录后只能看到、只能操作 users.json 里分给自己的手机。
// 底层：每台手机跑 WebDriverAgent（WDA）做控制；画面优先用 QKCapture（USB 屏幕采集），没有就用 WDA 画面流。
// 功能：单控、群控同步、快捷按键、App 启动/关闭、剪贴板、截图、文字分发、自动滑屏、动作录制/回放、执行列表、管理员页。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT || 8800);
const DIR = __dirname;
const IOS = path.join(DIR, '..', 'go-ios', 'ios');
// 本机配置（不上传到仓库）：wdaBundle 等，格式见 ../config.example.json
const CONFIG = (() => { try { return JSON.parse(fs.readFileSync(path.join(DIR, '..', 'config.json'), 'utf8')); } catch (e) { return {}; } })();
// 第一次运行没有账号和手机配置时，从示例文件复制一份
for (const f of ['users.json', 'devices.json']) {
  const p = path.join(DIR, f), ex = path.join(DIR, f.replace('.json', '.example.json'));
  if (!fs.existsSync(p) && fs.existsSync(ex)) fs.copyFileSync(ex, p);
}

// ---------- 数据文件 ----------
const load = (f, dflt) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch (e) { if (dflt !== undefined) return dflt; throw e; } };
const save = (f, v) => { const p = path.join(DIR, f); fs.writeFileSync(p + '.tmp', JSON.stringify(v, null, 2)); fs.renameSync(p + '.tmp', p); };
const users = () => load('users.json');
const devices = () => load('devices.json');

const sessions = new Map(); // 登录 token -> 用户名
const wdaSessions = new Map(); // 设备 id -> WDA sessionId
const sizes = new Map(); // 设备 id -> {width,height}
const locks = new Map(); // 设备 id -> {user, at}
const status = new Map(); // 设备 id -> {wda, capture, at}
const appCache = new Map(); // 设备 id -> {at, list}
const tasks = new Map(); // 任务 id -> 任务
const streams = new Map(); // 登录 token -> [正在传的画面流 res]，每个登录最多 2 条，防止浏览器连接被占满

const isAdmin = (user) => { const u = users()[user]; return !!u && (u.role === 'admin' || (u.devices || []).includes('*')); };
function allowed(user, id) {
  const u = users()[user];
  if (!u) return false;
  return (u.devices || []).includes('*') || (u.devices || []).includes(id);
}
function myDevices(user) {
  const all = devices();
  return Object.keys(all).filter((id) => allowed(user, id)).map((id) => ({
    id, name: all[id].name || id, tags: all[id].tags || [],
    wda: !!(status.get(id) || {}).wda, capture: !!(status.get(id) || {}).capture,
    busy: [...tasks.values()].some((t) => t.state === 'running' && t.ids.includes(id)),
  }));
}

// ---------- HTTP 小工具 ----------
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
const currentUser = (req) => { const t = parseCookies(req).qk; return t ? sessions.get(t) : undefined; };
function readBody(req, limit = 2e5) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > limit) req.destroy(); });
    req.on('end', () => resolve(b));
  });
}
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

// ---------- WDA ----------
async function wda(id, method, p, body, timeoutMs = 15000) {
  const dev = devices()[id];
  let r;
  try {
    r = await fetch(dev.wda + p, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    wdaSessions.delete(id);
    throw new Error(e.name === 'TimeoutError' ? '手机没响应：检查 USB 线、手机是否锁屏、WDA 是否还在运行'
      : '连不上手机：USB 转发或 WDA 没在运行');
  }
  const j = await r.json();
  if (j && j.value && /invalid session|session does not exist/i.test((j.value.error || '') + ' ' + (j.value.message || ''))) { wdaSessions.delete(id); const e = new Error('会话失效'); e.staleSession = true; throw e; }
  if (j && j.value && j.value.error) throw new Error(`手机返回错误：${j.value.message || j.value.error}`);
  return j;
}

async function ensureSession(id) {
  const s = wdaSessions.get(id);
  if (s) return s;
  const r = await wda(id, 'POST', '/session', { capabilities: {} });
  const sid = r.sessionId || (r.value && r.value.sessionId);
  wdaSessions.set(id, sid);
  await wda(id, 'POST', `/session/${sid}/appium/settings`, {
    settings: { mjpegServerFramerate: 30, mjpegScalingFactor: 40, mjpegServerScreenshotQuality: 40,
      waitForIdleTimeout: 0, animationCoolOffTimeout: 0 }, // 不等动画停下来，群控要快
  });
  const size = await wda(id, 'GET', `/session/${sid}/window/size`);
  sizes.set(id, size.value);
  return sid;
}

function goIos(args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    execFile(IOS, args, { timeout: timeoutMs, maxBuffer: 20e6 }, (err, stdout) => {
      if (err && !stdout) return reject(new Error('go-ios 出错：' + err.message));
      const line = stdout.split('\n').reverse().find((l) => l.startsWith('[') || l.startsWith('{'));
      try { resolve(JSON.parse(line)); } catch (e) { reject(new Error('go-ios 输出看不懂')); }
    });
  });
}

// 操作日志：谁、什么时间、对哪台手机、做了什么（排查问题用）
const ACTLOG = path.join(DIR, '..', 'logs', 'actions.log');
function logAct(user, id, action, body, err) {
  const b = JSON.stringify(body || {}); const line = `${new Date().toLocaleString('zh-CN', { hour12: false })}\t${user}\t${id}\t${action}\t${b.length > 120 ? b.slice(0, 120) + '…' : b}${err ? '\t失败：' + err : ''}\n`;
  fs.appendFile(ACTLOG, line, () => {});
}

// ---------- 所有手机操作都走这里（单控、群控、任务、动作回放共用） ----------
async function doAction(id, action, body = {}) {
  try { return await doActionOnce(id, action, body); } catch (e) {
    if (e.staleSession) return doActionOnce(id, action, body); // 控制端重启过，会话已重建，再试一次
    throw e;
  }
}
async function doActionOnce(id, action, body = {}) {
  const dev = devices()[id];
  if (!dev) throw new Error('没有这台手机');
  if (action === 'apps') {
    const c = appCache.get(id);
    if (c && Date.now() - c.at < 300000) return c.list;
    const raw = await goIos(['apps', '--udid', dev.udid]);
    const list = (Array.isArray(raw) ? raw : []).map((a) => ({
      bundleId: a.CFBundleIdentifier, name: a.CFBundleDisplayName || a.CFBundleName || a.CFBundleIdentifier,
    })).filter((a) => a.bundleId && !/WebDriverAgent/i.test(a.bundleId)).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    appCache.set(id, { at: Date.now(), list });
    return list;
  }
  const sid = await ensureSession(id);
  const sz = sizes.get(id);
  const pt = (fx, fy) => ({ x: Math.round(Math.min(Math.max(fx, 0), 1) * sz.width), y: Math.round(Math.min(Math.max(fy, 0), 1) * sz.height) });
  const gesture = (a, b, ms, holdMs = 0, holdAfterMs = 0) => {
    const steps = [{ type: 'pointerMove', duration: 0, x: a.x, y: a.y }, { type: 'pointerDown', button: 0 }];
    if (holdMs) steps.push({ type: 'pause', duration: holdMs });
    if (b) steps.push({ type: 'pointerMove', duration: ms, x: b.x, y: b.y });
    if (holdAfterMs) steps.push({ type: 'pause', duration: holdAfterMs });
    steps.push({ type: 'pointerUp', button: 0 });
    return wda(id, 'POST', `/session/${sid}/actions`, {
      actions: [{ type: 'pointer', id: 'finger1', parameters: { pointerType: 'touch' }, actions: steps }],
    });
  };
  const ms = (v, lo = 80, hi = 1000) => Math.round(Math.min(Math.max(Number(v) || 200, lo), hi));
  const btn = (name) => wda(id, 'POST', `/session/${sid}/wda/pressButton`, { name });
  switch (action) {
    case 'info': return { size: sz };
    case 'tap': return gesture(pt(body.x, body.y), null, 0, 50);
    case 'longpress': return gesture(pt(body.x, body.y), null, 0, ms(body.ms || 900, 300, 5000));
    case 'swipe': return gesture(pt(body.x1, body.y1), pt(body.x2, body.y2), ms(body.ms));
    case 'back': return gesture(pt(0.005, 0.5), pt(0.7, 0.5), 250);
    case 'home': return btn('home');
    case 'appswitch': return gesture(pt(0.5, 0.998), pt(0.5, 0.62), 350, 0, 700); // 底部上划并停住 = 多任务
    case 'volup': return btn('volumeUp');
    case 'voldown': return btn('volumeDown');
    case 'lock': return wda(id, 'POST', '/wda/lock');
    case 'unlock': return wda(id, 'POST', '/wda/unlock'); // 有锁屏密码的手机只能亮屏，密码要人工输
    case 'type': return wda(id, 'POST', `/session/${sid}/wda/keys`, { value: [...String(body.text || '')] });
    // 剪贴板：iOS 只允许前台 App 读写，所以先把 WDA 切到前台，做完再切回原来的 App（手机会闪一下）
    case 'setclip': return withForeground(id, sid, () => wda(id, 'POST', `/session/${sid}/wda/setPasteboard`, {
      content: Buffer.from(String(body.text || ''), 'utf8').toString('base64'), contentType: 'plaintext' }));
    case 'getclip': return withForeground(id, sid, async () => {
      const r = await wda(id, 'POST', `/session/${sid}/wda/getPasteboard`, { contentType: 'plaintext' });
      return { text: Buffer.from(r.value || '', 'base64').toString('utf8') };
    });
    case 'launch': return wda(id, 'POST', `/session/${sid}/wda/apps/launch`, { bundleId: String(body.bundleId) });
    case 'terminate': return wda(id, 'POST', `/session/${sid}/wda/apps/terminate`, { bundleId: String(body.bundleId) });
    case 'screenshot': { const r = await wda(id, 'GET', '/screenshot', null, 30000); return { png: r.value }; }
    case 'wait': await sleep(ms(body.ms, 0, 60000)); return {};
    case 'pushmedia': return pushMedia(id, body.fileId);
    default: throw new Error('未知操作：' + action);
  }
}

async function withForeground(id, sid, fn) {
  const runner = (devices()[id].wdaBundle || CONFIG.wdaBundle) + '.xctrunner';
  let prev = 'com.apple.springboard';
  try { prev = (await wda(id, 'GET', '/wda/activeAppInfo')).value.bundleId || prev; } catch (e) { /* 用桌面 */ }
  await wda(id, 'POST', `/session/${sid}/wda/apps/activate`, { bundleId: runner });
  await sleep(500);
  try { return await fn(); } finally {
    await wda(id, 'POST', `/session/${sid}/wda/apps/activate`, { bundleId: prev }).catch(() => {});
  }
}

// ---------- 文件 → 手机相册 ----------
// 员工的浏览器把文件传到这台电脑（uploads/），再分块（每块 2MB）通过 USB 转发发给手机上的控制端，控制端存进相册
const UPLOADS = path.join(DIR, '..', 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });
for (const f of fs.readdirSync(UPLOADS)) { // 清掉一天前的旧文件
  try { const st = fs.statSync(path.join(UPLOADS, f)); if (Date.now() - st.mtimeMs > 86400000) fs.unlinkSync(path.join(UPLOADS, f)); } catch (e) { /* 忽略 */ }
}
const uploadPath = (fileId) => { if (!/^[\w.\u4e00-\u9fa5-]+$/.test(fileId || '') || fileId.includes('..')) throw new Error('文件编号不对'); return path.join(UPLOADS, fileId); };
async function pushMedia(id, fileId) {
  const fp = uploadPath(fileId);
  const name = fileId.replace(/^[0-9a-f]+_/, '');
  const fd = fs.openSync(fp, 'r'); const size = fs.fstatSync(fd).size; const CH = 2 * 1024 * 1024; const buf = Buffer.alloc(CH);
  try {
    for (let off = 0; off < size; off += CH) {
      const n = fs.readSync(fd, buf, 0, CH, off);
      await wda(id, 'POST', '/wda/qk/upload', { name, offset: off, data: buf.subarray(0, n).toString('base64') }, 60000);
    }
  } finally { fs.closeSync(fd); }
  const r = await wda(id, 'POST', '/wda/qk/saveMedia', { name }, 330000);
  return r.value;
}

function takeLock(id, user) {
  const l = locks.get(id);
  const now = Date.now();
  if (l && l.user !== user && now - l.at < 60000) return l.user;
  locks.set(id, { user, at: now });
  return null;
}

// ---------- 任务：自动滑屏、执行动作 ----------
function taskView(t) {
  const { stop, ...v } = t; return v;
}
async function runOnDevice(t, id, fn) {
  try { await fn(); t.done[id] = '完成'; } catch (e) { t.done[id] = '失败：' + e.message; }
}
async function startTask(t) {
  t.state = 'running';
  const runners = t.ids.map((id, i) => (async () => {
    await sleep(i * (t.params.deviceGapSec || 0) * 1000); // 多台手机之间错开启动
    if (t.stop) return;
    if (t.type === 'autoswipe') {
      const p = t.params; const end = p.minutes ? Date.now() + p.minutes * 60000 : Infinity;
      const dirs = { up: [0.5, 0.75, 0.5, 0.25], down: [0.5, 0.25, 0.5, 0.75], left: [0.85, 0.5, 0.15, 0.5], right: [0.15, 0.5, 0.85, 0.5] };
      await runOnDevice(t, id, async () => {
        for (let n = 0; !t.stop && (!p.count || n < p.count) && Date.now() < end; n++) {
          const d = dirs[p.dir] || dirs.up; const j = () => rand(-0.04, 0.04); // 每次位置带一点随机
          await doAction(id, 'swipe', { x1: d[0] + j(), y1: d[1] + j(), x2: d[2] + j(), y2: d[3] + j(), ms: rand(180, 320) });
          t.progress[id] = n + 1;
          const wait = rand(p.minSec || 3, Math.max(p.maxSec || 6, p.minSec || 3)) * 1000;
          for (let w = 0; w < wait && !t.stop; w += 250) await sleep(250);
        }
      });
    } else if (t.type === 'macro') {
      const steps = t.params.steps || [];
      await runOnDevice(t, id, async () => {
        for (let loop = 0; !t.stop && loop < (t.params.loops || 1); loop++) {
          for (const s of steps) {
            if (t.stop) break;
            if (s.delay) for (let w = 0; w < s.delay && !t.stop; w += 100) await sleep(Math.min(100, s.delay - w));
            await doAction(id, s.a, s.body || {});
          }
          t.progress[id] = loop + 1;
          for (let w = 0; w < (t.params.loopGapSec || 0) * 1000 && !t.stop; w += 250) await sleep(250);
        }
      });
    } else if (t.type === 'media') {
      // same：每台手机都存全部文件；distribute：第 1 个文件给第 1 台，第 2 个给第 2 台……
      const files = t.params.mode === 'distribute' ? [t.params.files[t.ids.indexOf(id)]].filter(Boolean) : t.params.files;
      await runOnDevice(t, id, async () => {
        for (const f of files) { if (t.stop) break; await pushMedia(id, f.fileId); t.progress[id] = (t.progress[id] || 0) + 1; }
      });
    } else if (t.type === 'distribute') {
      // 文字分发：每台手机输入不同的文字
      await runOnDevice(t, id, async () => {
        const text = t.params.texts[t.ids.indexOf(id)];
        if (text) await doAction(id, t.params.mode === 'clip' ? 'setclip' : 'type', { text });
        t.progress[id] = 1;
      });
    }
  })());
  await Promise.all(runners);
  t.state = t.stop ? 'stopped' : 'finished';
  if (t.type === 'media') for (const f of t.params.files) { try { fs.unlinkSync(uploadPath(f.fileId)); } catch (e) { /* 已删 */ } }
  t.endedAt = Date.now();
}

// ---------- 定时查每台手机状态（设备列表上的绿点） ----------
async function pollStatus() {
  for (const [id, dev] of Object.entries(devices())) {
    const st = { at: Date.now() };
    try { st.wda = (await fetch(dev.wda + '/status', { signal: AbortSignal.timeout(2500) })).ok; } catch (e) { st.wda = false; }
    if (dev.capture) {
      try { st.capture = (await fetch(dev.capture + '/snap?s=0.05', { signal: AbortSignal.timeout(2500) })).ok; } catch (e) { st.capture = false; }
    }
    status.set(id, st);
  }
}
setInterval(() => pollStatus().catch(() => {}), 8000);
pollStatus().catch(() => {});

// ---------- 路由 ----------
const page = () => fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/' && req.method === 'GET') return send(res, 200, page(), 'text/html; charset=utf-8');

    if (p === '/api/login' && req.method === 'POST') {
      const { username, password } = JSON.parse((await readBody(req)) || '{}');
      const u = users()[username];
      const ok = u && typeof password === 'string' &&
        crypto.timingSafeEqual(crypto.createHash('sha256').update(password).digest(), crypto.createHash('sha256').update(u.password).digest());
      if (!ok) return send(res, 401, { error: '用户名或密码不对' });
      const t = crypto.randomBytes(24).toString('hex');
      sessions.set(t, username);
      res.setHeader('Set-Cookie', `qk=${t}; HttpOnly; SameSite=Strict; Path=/`);
      return send(res, 200, { user: username });
    }

    const user = currentUser(req);
    if (!user || !users()[user]) return send(res, 401, { error: '请先登录' });

    if (p === '/api/logout') { sessions.delete(parseCookies(req).qk); return send(res, 200, { ok: true }); }
    if (p === '/api/me') return send(res, 200, { user, admin: isAdmin(user), devices: myDevices(user) });

    // 单台手机：画面流、缩略图、各种操作
    const m = p.match(/^\/api\/d\/([\w-]+)\/(\w+)$/);
    if (m) {
      const [, id, action] = m;
      if (!devices()[id] || !allowed(user, id)) return send(res, 403, { error: '这台手机没有分给你' });
      const dev = devices()[id];
      if (action === 'stream') {
        let up = null;
        if (dev.capture) {
          const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 3000);
          try { up = await fetch(dev.capture, { signal: ac.signal }); } catch (e) { up = null; }
          clearTimeout(t);
        }
        if (!up || !up.ok) { await ensureSession(id); up = await fetch(dev.mjpeg); }
        const tok = parseCookies(req).qk; const mine = streams.get(tok) || [];
        while (mine.length >= 2) { const old = mine.shift(); try { old.end(); old.destroy(); } catch (e) { /* 已断 */ } }
        mine.push(res); streams.set(tok, mine);
        res.on('close', () => { const l = streams.get(tok) || []; const i = l.indexOf(res); if (i >= 0) l.splice(i, 1); });
        res.writeHead(200, { 'Content-Type': up.headers.get('content-type'), 'Cache-Control': 'no-store' });
        const reader = up.body.getReader();
        req.on('close', () => reader.cancel().catch(() => {}));
        for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); }
        return res.end();
      }
      if (action === 'snap') {
        if (!dev.capture) return send(res, 404, { error: '这台手机没有接高帧率采集' });
        const r = await fetch(dev.capture + '/snap?s=' + (Number(url.searchParams.get('s')) || 0.22), { signal: AbortSignal.timeout(4000) });
        if (!r.ok) return send(res, 503, { error: '暂时没有画面' });
        return send(res, 200, Buffer.from(await r.arrayBuffer()), 'image/jpeg');
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      const readOnly = ['apps', 'getclip', 'screenshot', 'info'].includes(action);
      if (!readOnly) { const busy = takeLock(id, user); if (busy) return send(res, 409, { error: `${busy} 正在操作这台手机` }); }
      const body = JSON.parse((await readBody(req)) || '{}');
      try { const r = await doAction(id, action, body); if (!readOnly || action === 'getclip') logAct(user, id, action, action === 'setclip' || action === 'type' ? { len: String(body.text || '').length } : body); return send(res, 200, r || {}); }
      catch (e) { logAct(user, id, action, body, e.message); throw e; }
    }

    // 上传文件到这台电脑（浏览器直接发文件内容，文件名放在 X-Name 头里）
    if (p === '/api/upload' && req.method === 'POST') {
      const raw = decodeURIComponent(req.headers['x-name'] || 'file');
      const safe = path.basename(raw).replace(/[^\w.\u4e00-\u9fa5-]/g, '_').slice(-80) || 'file';
      const fileId = crypto.randomBytes(6).toString('hex') + '_' + safe;
      const fp = uploadPath(fileId); let size = 0; const LIMIT = 2 * 1024 ** 3;
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(fp);
        req.on('data', (c) => { size += c.length; if (size > LIMIT) { req.destroy(); ws.destroy(); reject(new Error('文件超过 2GB')); } });
        req.pipe(ws); ws.on('finish', resolve); ws.on('error', reject); req.on('error', reject);
      });
      return send(res, 200, { fileId, name: safe, size });
    }

    // 群控：同一个操作发给多台手机
    if (p === '/api/multi' && req.method === 'POST') {
      const { ids = [], action, body = {} } = JSON.parse((await readBody(req)) || '{}');
      const ok = ids.filter((id) => devices()[id] && allowed(user, id));
      const results = await Promise.allSettled(ok.map(async (id) => {
        const busy = takeLock(id, user); if (busy) throw new Error(`${busy} 正在操作`);
        try { const r = await doAction(id, action, body); logAct(user, id, action + '(群控)', body); return r; }
        catch (e) { logAct(user, id, action + '(群控)', body, e.message); throw e; }
      }));
      const out = {};
      ok.forEach((id, i) => { out[id] = results[i].status === 'fulfilled' ? 'ok' : results[i].reason.message; });
      return send(res, 200, { results: out });
    }

    // 任务（自动滑屏、执行动作、文字分发）
    if (p === '/api/tasks' && req.method === 'GET') {
      const list = [...tasks.values()].filter((t) => t.user === user || isAdmin(user)).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
      return send(res, 200, { tasks: list.map(taskView) });
    }
    if (p === '/api/tasks' && req.method === 'POST') {
      const { type, ids = [], params = {} } = JSON.parse((await readBody(req)) || '{}');
      if (!['autoswipe', 'macro', 'distribute', 'media'].includes(type)) return send(res, 400, { error: '未知任务类型' });
      const ok = ids.filter((id) => devices()[id] && allowed(user, id));
      if (!ok.length) return send(res, 400, { error: '没有选手机' });
      const busy = ok.filter((id) => [...tasks.values()].some((t) => t.state === 'running' && t.ids.includes(id)));
      if (busy.length) return send(res, 409, { error: `这些手机正在执行别的任务：${busy.map((id) => devices()[id].name || id).join('、')}` });
      if (type === 'macro') {
        const mac = (load('macros.json', {})[user] || []).find((x) => x.id === params.macroId);
        if (!mac) return send(res, 400, { error: '找不到这个动作' });
        params.steps = mac.steps; params.name = mac.name;
      }
      const t = { id: crypto.randomBytes(4).toString('hex'), user, type, ids: ok, params, state: 'pending',
        createdAt: Date.now(), progress: {}, done: {}, stop: false };
      tasks.set(t.id, t);
      ok.forEach((id) => logAct(user, id, '任务:' + type, { ...params, steps: undefined, texts: undefined }));
      startTask(t).catch((e) => { t.state = 'failed'; t.error = e.message; });
      return send(res, 200, { task: taskView(t) });
    }
    const tm = p.match(/^\/api\/tasks\/(\w+)$/);
    if (tm && req.method === 'DELETE') {
      const t = tasks.get(tm[1]);
      if (!t || (t.user !== user && !isAdmin(user))) return send(res, 404, { error: '没有这个任务' });
      if (t.state === 'running') t.stop = true; else tasks.delete(t.id);
      return send(res, 200, { ok: true });
    }

    // 动作库（录制好的操作步骤，每个员工自己一份）
    if (p === '/api/macros') {
      const all = load('macros.json', {});
      if (req.method === 'GET') return send(res, 200, { macros: all[user] || [] });
      if (req.method === 'POST') {
        const { id, name, steps } = JSON.parse((await readBody(req, 1e6)) || '{}');
        const list = all[user] || [];
        const mid = id || crypto.randomBytes(4).toString('hex');
        const i = list.findIndex((x) => x.id === mid);
        const item = { id: mid, name: String(name || '动作').slice(0, 30), steps: Array.isArray(steps) ? steps.slice(0, 500) : [] };
        if (i >= 0) list[i] = item; else list.push(item);
        all[user] = list; save('macros.json', all);
        return send(res, 200, { macro: item });
      }
    }
    const mm = p.match(/^\/api\/macros\/(\w+)$/);
    if (mm && req.method === 'DELETE') {
      const all = load('macros.json', {});
      all[user] = (all[user] || []).filter((x) => x.id !== mm[1]); save('macros.json', all);
      return send(res, 200, { ok: true });
    }

    // 快捷短语（每个员工自己一份）
    if (p === '/api/phrases') {
      const all = load('phrases.json', {});
      if (req.method === 'GET') return send(res, 200, { phrases: all[user] || [] });
      if (req.method === 'POST') {
        const { phrases } = JSON.parse((await readBody(req, 1e6)) || '{}');
        all[user] = (Array.isArray(phrases) ? phrases : []).slice(0, 400).map((x) => ({ group: String(x.group || '默认').slice(0, 10), text: String(x.text || '').slice(0, 500) }));
        save('phrases.json', all);
        return send(res, 200, { phrases: all[user] });
      }
    }

    // 管理员：账号、手机分配、手机改名和标签
    if (p.startsWith('/api/admin')) {
      if (!isAdmin(user)) return send(res, 403, { error: '只有管理员能用' });
      if (p === '/api/admin' && req.method === 'GET') {
        const devs = devices();
        return send(res, 200, {
          users: Object.entries(users()).map(([name, u]) => ({ name, password: u.password, devices: u.devices || [], role: u.role || '' })),
          devices: Object.entries(devs).map(([id, d]) => ({ id, name: d.name || id, tags: d.tags || [], udid: d.udid || '', ...(status.get(id) || {}) })),
        });
      }
      if (p === '/api/admin/user' && req.method === 'POST') {
        const { name, password, devices: dv, remove } = JSON.parse((await readBody(req)) || '{}');
        if (!/^[\w一-龥-]{1,20}$/.test(name || '')) return send(res, 400, { error: '账号名只能用字母、数字、中文，最多 20 个字' });
        const all = users();
        if (remove) { if (name === user) return send(res, 400, { error: '不能删自己' }); delete all[name]; }
        else {
          const cur = all[name] || {};
          all[name] = { ...cur, password: password || cur.password || crypto.randomBytes(6).toString('base64url'), devices: Array.isArray(dv) ? dv : (cur.devices || []) };
        }
        save('users.json', all);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/admin/device' && req.method === 'POST') {
        const { id, name, tags } = JSON.parse((await readBody(req)) || '{}');
        const all = devices();
        if (!all[id]) return send(res, 404, { error: '没有这台手机' });
        if (name !== undefined) all[id].name = String(name).slice(0, 30);
        if (Array.isArray(tags)) all[id].tags = tags.map((x) => String(x).slice(0, 10)).slice(0, 10);
        save('devices.json', all);
        return send(res, 200, { ok: true });
      }
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch (x) { /* 连接已断 */ } return; } // 画面流中途断了（比如拔了手机）
    return send(res, 500, { error: String(e.message || e) });
  }
});
process.on('uncaughtException', (e) => console.error('未处理的错误（已忽略，服务继续）：', e.message));

server.listen(PORT, '0.0.0.0', () => console.log(`群控控制台已启动：http://0.0.0.0:${PORT}`));
