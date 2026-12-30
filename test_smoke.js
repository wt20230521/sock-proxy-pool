/* 端到端冒烟测试：用最小 DOM 桩运行真实的 assets/app.js
 * 覆盖：加载 -> 解析 -> 统计 -> 地区卡片 -> 选中 -> 协议/数量/格式 -> 输出
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = __dirname;
const CSV = fs.readFileSync(path.join(ROOT, 'all.csv'), 'utf8');

/* ---------- 最小 DOM 桩 ---------- */
let idSeq = 0;
const allCards = [];

function makeEl(tag, id) {
  const el = {
    tagName: tag, id: id || '', _uid: ++idSeq,
    _text: '', _html: '', hidden: false, disabled: false, value: '',
    title: '', loading: '', alt: '', src: '', href: '', download: '', max: '', min: '', step: '',
    checked: false,
    style: {}, dataset: {}, children: [], parentNode: null,
    _cls: new Set(), _lis: {},
  };
  el.classList = {
    add: (c) => el._cls.add(c),
    remove: (c) => el._cls.delete(c),
    contains: (c) => el._cls.has(c),
    toggle: (c) => (el._cls.has(c) ? (el._cls.delete(c), false) : (el._cls.add(c), true)),
  };
  Object.defineProperty(el, 'className', {
    get: () => [...el._cls].join(' '),
    set: (v) => { el._cls = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  Object.defineProperty(el, 'textContent', {
    get: () => el._text,
    set: (v) => { el._text = String(v); el.children.length = 0; },
  });
  Object.defineProperty(el, 'innerHTML', {
    get: () => el._html,
    set: (v) => { el._html = String(v); },
  });
  el.appendChild = (c) => {
    if (c && c._isFragment) { c.children.forEach((k) => el.appendChild(k)); c.children.length = 0; return c; }
    c.parentNode = el; el.children.push(c); return c;
  };
  el.replaceChild = (n, o) => {
    const i = el.children.indexOf(o);
    if (i >= 0) el.children[i] = n;
    return o;
  };
  el.addEventListener = (t, fn) => { (el._lis[t] = el._lis[t] || []).push(fn); };
  el.removeChild = (c) => { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); };
  el.closest = () => el;
  el.click = () => (el._lis.click || []).forEach((f) => f.call(el, { target: el }));
  el.fire = (t, ev) => (el._lis[t] || []).forEach((f) => f.call(el, ev || { target: el }));
  return el;
}

const registry = Object.create(null);
const IDS = ['loading', 'body', 'panel', 'error', 'srcPill', 'loadingText', 'statTotal', 'statRegion',
  'statSocks5', 'statHttp', 'statUpdated', 'qualityNotice', 'grid', 'noResult', 'search', 'sort',
  'hideTiny', 'clearBtn', 'panelTitle', 'panelCount', 'protoChips', 'protoNote', 'qtyChips', 'qtyNote',
  'fmtChips', 'fmtNote', 'outSummary', 'out', 'copyBtn', 'downloadBtn', 'refreshBtn',
  'retryBtn', 'customUrl', 'customBtn', 'errorText', 'liveToggle', 'liveNote',
  'apiUrlBox', 'apiUrlInput', 'apiUrlCopyBtn', 'distChips', 'distNote', 'distField'];
IDS.forEach((i) => { registry[i] = makeEl('div', i); });

function chip(label, key, val) {
  const c = makeEl('button');
  c.dataset[key] = val;
  c._text = label;
  return c;
}
['all', 'socks5', 'http', 'https', 'socks4'].forEach((p) => registry.protoChips.appendChild(chip(p, 'proto', p)));
['10', '20', '30', '40', '50'].forEach((q) => registry.qtyChips.appendChild(chip(q, 'qty', q)));
['json', 'txt', 'csv'].forEach((f) => registry.fmtChips.appendChild(chip(f, 'fmt', f)));
['balance', 'proportion'].forEach((d) => registry.distChips.appendChild(chip(d, 'dist', d)));

const document = {
  readyState: 'complete',
  getElementById: (id) => registry[id] || null,
  createElement: (t) => makeEl(t),
  createDocumentFragment: () => { const f = makeEl('fragment'); f._isFragment = true; return f; },
  querySelector: (sel) => {
    const m = /\.card\[data-code="?([A-Z]{2})"?\]/.exec(sel);
    if (m) return allCards.find((c) => c.dataset.code === m[1]) || null;
    return null;
  },
  querySelectorAll: (sel) => (sel === '.card.on' ? allCards.filter((c) => c._cls.has('on')) : []),
  addEventListener: () => {},
  body: makeEl('body'),
};

const origCreate = document.createElement;
document.createElement = function (t) {
  const el = origCreate(t);
  if (t === 'button') {
    const origAdd = el.addEventListener;
    el.addEventListener = (ty, fn) => { if (ty === 'click') allCards.push(el); origAdd(ty, fn); };
  }
  return el;
};

/* ---------- 假 fetch ---------- */
const calls = [];
let apiFail = false;
global.fetch = function (url) {
  calls.push(url);
  if (String(url).includes('api.github.com')) {
    return Promise.resolve({ ok: true, json: () => Promise.resolve([{ commit: { committer: { date: '2026-10-03T01:12:54Z' } } }]) });
  }
  if (String(url).includes('/api/proxies')) {
    if (apiFail) return Promise.resolve({ ok: false, status: 404 });
    const u = new URL(url, 'http://localhost');
    const region = (u.searchParams.get('region') || '').toUpperCase();
    const proto = (u.searchParams.get('protocol') || 'all').toLowerCase();
    const limit = parseInt(u.searchParams.get('limit') || '50', 10) || 50;
    const out = [];
    const rows = CSV.split('\n');
    for (const line of rows) {
      const t = line.trim(); if (!t) continue;
      const a = t.indexOf(','); if (a < 0) continue;
      const b = t.indexOf(',', a + 1);
      const proxy = t.slice(0, a);
      const code = (b < 0 ? t.slice(a + 1) : t.slice(a + 1, b)).trim().toUpperCase();
      const sep = proxy.indexOf('://');
      const p = sep < 0 ? 'http' : proxy.slice(0, sep).toLowerCase();
      if (code !== region) continue;
      if (proto !== 'all' && p !== proto) continue;
      const addr = sep < 0 ? proxy : proxy.slice(sep + 3);
      const c = addr.lastIndexOf(':');
      const ip = c < 0 ? addr : addr.slice(0, c);
      const port = c < 0 ? 0 : parseInt(addr.slice(c + 1), 10);
      out.push({ ip: ip, port: port, protocol: p });
      if (out.length >= limit) break;
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ region: region, protocol: proto, count: out.length, total_in_source: out.length, proxies: out }) });
  }
  if (String(url).includes('data.csv')) {
    return Promise.resolve({ ok: true, text: () => Promise.resolve(CSV) });
  }
  return Promise.resolve({ ok: false, status: 404 });
};

/* ---------- 运行 ---------- ----------*/
const sandbox = {
  document, window: {}, console, setTimeout, clearTimeout, Promise, Math, Date, JSON, URL, URLSearchParams, Blob,
  navigator: {}, Object, Array, String, Number, parseInt, Error, fetch: global.fetch,
  location: { origin: 'https://example.com' },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

vm.runInContext(fs.readFileSync(path.join(ROOT, 'assets', 'i18n.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'assets', 'app.js'), 'utf8'), sandbox);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function ok(cond, name, extra) {
  console.log((cond ? '  PASS  ' : '  FAIL  ') + name + (extra ? '  ->  ' + extra : ''));
  if (!cond) failures++;
}

(async () => {
  await wait(400);

  console.log('\n[1] 加载与统计');
  ok(calls.length > 0 && calls[0].includes('data.csv'), '发起数据请求', calls[0]);
  ok(registry.loading.hidden === true, '加载态已关闭');
  ok(registry.error.hidden === true, '无错误');
  ok(registry.statTotal.textContent === '45,912', '总数 = 45,912', registry.statTotal.textContent);
  ok(registry.statRegion.textContent === '149', '地区数 = 149', registry.statRegion.textContent);
  ok(registry.statSocks5.textContent === '38,706', 'SOCKS5 = 38,706', registry.statSocks5.textContent);
  ok(registry.statHttp.textContent === '5,588', 'HTTP = 5,588', registry.statHttp.textContent);
  ok(registry.qualityNotice.hidden === false && registry.qualityNotice.innerHTML.includes('71.5'),
    'LU 占比告警已触发', registry.qualityNotice.innerHTML.slice(0, 40));
  ok(registry.statUpdated.textContent !== '—', '上游更新时间已填充', registry.statUpdated.textContent);

  // 强制本地快照模式（输出上限已设为 50，[5b] 仅验证不超过该上限）
  registry.liveToggle.checked = false;
  registry.liveToggle.fire('change', { target: registry.liveToggle });
  await wait(30);

  console.log('\n[2] 地区卡片');
  const cards = registry.grid.children;
  ok(cards.length > 0, '卡片已渲染', cards.length + ' 个（已过滤 <5 条）');
  ok(cards[0].dataset.code === 'LU', '按数量排序首位 = LU', cards[0].dataset.code);
  const us = allCards.find((c) => c.dataset.code === 'US');
  ok(!!us, '存在 US 卡片');
  ok(us.children.some((c) => c.textContent === '3989' || c.textContent === '3,989'), 'US 数量显示 3,989',
    us.children.map((c) => c.textContent).join('|'));

  console.log('\n[3] 选中美国 + 默认 SOCKS5/50/json');
  us.fire('click');
  await wait(50);
  ok(registry.panel.hidden === false, '面板已展开');
  ok(registry.panelCount.textContent === '3,989 条可用', '可用条数 = 3,989', registry.panelCount.textContent);

  // 切到 SOCKS5
  const protoBox = registry.protoChips;
  const s5 = protoBox.children.find((c) => c.dataset.proto === 'socks5');
  protoBox.fire('click', { target: { closest: () => s5 } });
  await wait(50);
  const outJson = registry.out.textContent;
  ok(outJson.trim().startsWith('['), 'JSON 输出以 [ 开头');
  const parsed = JSON.parse(outJson);
  ok(parsed.length === 50, 'JSON 输出 50 条', String(parsed.length));
  ok(parsed.every((p) => p.protocol === 'socks5'), '全部为 socks5');
  ok(parsed[0].geolocation.country === 'US', 'geolocation.country = US');
  ok(typeof parsed[0].ip === 'string' && Number.isInteger(parsed[0].port), 'ip/port 已拆分',
    parsed[0].ip + ':' + parsed[0].port);
  ok(registry.outSummary.textContent.includes('50 条'), '摘要显示 50 条', registry.outSummary.textContent);

  console.log('\n[4] 切换 txt / csv');
  const fmtBox = registry.fmtChips;
  fmtBox.fire('click', { target: { closest: () => fmtBox.children.find((c) => c.dataset.fmt === 'txt') } });
  await wait(50);
  const txt = registry.out.textContent.trim().split('\n');
  ok(txt.length === 50 && txt[0].startsWith('socks5://'), 'TXT 一行一条且 50 条', txt[0]);

  fmtBox.fire('click', { target: { closest: () => fmtBox.children.find((c) => c.dataset.fmt === 'csv') } });
  await wait(50);
  const csv = registry.out.textContent.trim().split('\n');
  ok(csv.length === 50, 'CSV 50 行', String(csv.length));
  ok(/^socks5:\/\/[^,]+,US,[^,]+$/.test(csv[0]), 'CSV 格式 = proxy,US,city', csv[0]);

  console.log('\n[5] 数量控制');
  const qtyBox = registry.qtyChips;
  qtyBox.fire('click', { target: { closest: () => qtyBox.children.find((c) => c.dataset.qty === '50') } });
  await wait(50);
  ok(registry.out.textContent.trim().split('\n').length === 50, '50 条生效');
  qtyBox.fire('click', { target: { closest: () => qtyBox.children.find((c) => c.dataset.qty === '10') } });
  await wait(50);
  ok(registry.out.textContent.trim().split('\n').length === 10, '10 条生效');
  ok(registry.qtyNote.textContent.includes('输出'), '数量提示显示', registry.qtyNote.textContent);

  console.log('\n[5b] 数量上限约束（最多 50，无“全部”）');
  const vals = Array.from(registry.qtyChips.children).map((c) => parseInt(c.dataset.qty, 10));
  ok(Math.max.apply(null, vals) === 50, '按钮最大值 = 50', JSON.stringify(vals));
  ok(!vals.includes(0), '已移除“全部”选项', JSON.stringify(vals));
  ok(vals.join(',') === '10,20,30,40,50', '按钮序列 = 10/20/30/40/50', vals.join(','));
  ok(registry.out.textContent.trim().split('\n').length === 10, 'qty=10 时 US 输出 10 条', registry.out.textContent.trim().split('\n').length);

  console.log('\n[6] 多选与协议计数');
  const jp = allCards.find((c) => c.dataset.code === 'JP');
  ok(!!jp, '存在 JP 卡片');
  jp.fire('click');
  await wait(50);
  ok(registry.panelTitle.textContent.includes('美国') && registry.panelTitle.textContent.includes('日本'),
    '多选标题', registry.panelTitle.textContent);
  ok(registry.clearBtn.hidden === false, '清空按钮已显示');

  const all_ = protoBox.children.find((c) => c.dataset.proto === 'all');
  protoBox.fire('click', { target: { closest: () => all_ } });
  await wait(80);
  ok(registry.panelCount.textContent === '4,182 条可用', 'US+JP 合计 4,182', registry.panelCount.textContent);
  ok(!registry.apiUrlBox.hidden, '多选时显示聚合 API URL 框');
  const apiUrl = registry.apiUrlInput.value;
  ok(apiUrl.includes('JP') && apiUrl.includes('US'), '聚合 URL 包含 JP 与 US', apiUrl);

  console.log('\n[6b] 本地模式多地区：均衡分配（默认）');
  const mixRows = registry.out.textContent.trim().split('\n');
  ok(mixRows.length === 10, 'US+JP 本地模式合计 10 条（qty=10）', mixRows.length);
  const nUS = mixRows.filter((l) => l.split(',')[1] === 'US').length;
  const nJP = mixRows.filter((l) => l.split(',')[1] === 'JP').length;
  ok(nUS === 5 && nJP === 5,
    '均衡：US/JP 各 5 条（源数量 3,989 vs 193 悬殊仍均摊，每个已选地区都出现）', nUS + '/' + nJP);
  ok(registry.apiUrlInput.value.includes('distribute=balance'),
    '聚合 URL 带 distribute=balance', registry.apiUrlInput.value);
  ok(registry.distField && registry.distField.hidden === false, '多选时显示“地区分配”控件');

  console.log('\n[6c] 切换为“按源量”分配');
  const distBox = registry.distChips;
  distBox.fire('click', { target: { closest: () => distBox.children.find((c) => c.dataset.dist === 'proportion') } });
  await wait(80);
  const propRows = registry.out.textContent.trim().split('\n');
  const pUS = propRows.filter((l) => l.split(',')[1] === 'US').length;
  const pJP = propRows.filter((l) => l.split(',')[1] === 'JP').length;
  ok(propRows.length === 10, '按源量模式总数仍为 10', propRows.length);
  ok(pUS > pJP && pJP >= 1, '按源量：US 多于 JP，但 JP 仍至少 1 条', pUS + '/' + pJP);
  ok(registry.apiUrlInput.value.includes('distribute=proportion'),
    '聚合 URL 切换为 distribute=proportion', registry.apiUrlInput.value);
  // 切回均衡，避免影响后续用例
  distBox.fire('click', { target: { closest: () => distBox.children.find((c) => c.dataset.dist === 'balance') } });
  await wait(80);

  console.log('\n[7] 搜索与过滤');
  registry.search.value = '东京';
  registry.search.fire('input', { target: registry.search });
  await wait(50);
  ok(registry.grid.children.length === 1 && registry.grid.children[0].dataset.code === 'JP',
    '搜索“东京”命中 JP', String(registry.grid.children.length));
  registry.search.value = 'HK';
  registry.search.fire('input', { target: registry.search });
  await wait(50);
  ok(registry.grid.children.length === 1 && registry.grid.children[0].dataset.code === 'HK', '搜索“HK”命中 HK');

  console.log('\n[8] 实时存活校验（/api/proxies）接入');
  // 先把数量设回 50，确保实时模式每区请求 limit=50
  const qtyBox8 = registry.qtyChips;
  qtyBox8.fire('click', { target: { closest: () => qtyBox8.children.find((c) => c.dataset.qty === '50') } });
  await wait(50);
  const beforeCalls = calls.length;
  registry.liveToggle.checked = true;
  registry.liveToggle.fire('change', { target: registry.liveToggle });
  await wait(150);
  const apiCalls = calls.slice(beforeCalls);
  ok(apiCalls.some((u) => u.includes('/api/proxies?region=US')), '实时模式调用 /api/proxies region=US', apiCalls.find((u) => u.includes('region=US')) || '');
  ok(apiCalls.some((u) => u.includes('/api/proxies?region=JP')), '实时模式调用 /api/proxies region=JP');
  ok(registry.liveNote.textContent.includes('实时校验'), 'liveNote 显示实时校验状态', registry.liveNote.textContent);
  ok(registry.panelCount.textContent === '100 条可用', 'US+JP 实时各取 50 => 100', registry.panelCount.textContent);

  console.log('\n[9] /api/proxies 不可用时的回退');
  apiFail = true;
  registry.liveToggle.fire('change', { target: registry.liveToggle }); // 重新触发取数
  await wait(150);
  ok(registry.liveNote.textContent.includes('回退'), 'API 失败时回退本地快照', registry.liveNote.textContent);
  ok(registry.panelCount.textContent === '4,182 条可用', '回退后 US+JP 本地合计 4,182', registry.panelCount.textContent);
  apiFail = false;

  console.log('\n' + (failures === 0 ? '全部通过' : failures + ' 项失败'));
  process.exit(failures === 0 ? 0 : 1);
})();
