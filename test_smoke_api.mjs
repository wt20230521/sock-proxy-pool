// test_smoke_api.mjs — 验证 API 的解析/筛选/外部校验委托/格式化逻辑
import { readFileSync } from 'fs';

const code = readFileSync('functions/api/proxies.js', 'utf8');
const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const { parseCsv, filterByProtocol, checkViaExternal, onRequest } = mod;

// ---------- mock 数据源 + 外部校验服务 ----------
const SAMPLE_CSV = [
  'socks5://5.5.5.5:1080,US,NY',          // 会被判定为「活」（5.x）
  'socks5://1.1.1.1:1080,US,LA',          // 死
  'http://5.6.7.8:8080,US,SF',            // 活（5.x）
  'socks4://9.9.9.9:1080,US,DC',          // 该校验服务不支持 socks4
  'garbage line no colon',                // 跳过
  'socks5://11.22.33.44:notaport,US,BAD', // 端口 NaN 跳过
  'socks5://12.34.56.78:70000,US,BAD'     // 端口越界 跳过
].join('\n');

function mockFetch(url) {
  const u = String(url);
  if (u.includes('free-proxy-list') || u.includes('proxifly')) {
    return Promise.resolve(new Response(SAMPLE_CSV, { status: 200 }));
  }
  if (u.includes('check.socks5.cmliussss.net/check')) {
    const m = /proxy=([^&]+)/.exec(u);
    const link = decodeURIComponent(m ? m[1] : '');
    const proto = link.split('://')[0];
    const ip = link.split('://')[1] ? link.split('://')[1].split(':')[0] : '';
    let body;
    if (proto === 'socks4') {
      body = { success: false, error: 'Missing proxy parameter. Use /check?proxy=socks5://host:port' };
    } else if (ip.startsWith('5.')) {
      body = { success: true, type: proto, responseTime: 312, colo: 'SEA' };
    } else {
      body = { success: false, type: proto, error: proto + ' proxy connection timed out' };
    }
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }
  return Promise.resolve(new Response('', { status: 404 }));
}
globalThis.fetch = mockFetch;

let pass = 0, fail = 0;
function ok(c, m) { if (c) { pass++; console.log('✓', m); } else { fail++; console.log('✗', m); } }

// ---------- 纯函数：解析 / 筛选 ----------
const entries = parseCsv(SAMPLE_CSV);
ok(entries.length === 4, '解析有效行应=4（跳过 garbage/NaN/越界），实际=' + entries.length);
ok(entries[0].ip === '5.5.5.5' && entries[0].protocol === 'socks5', '首条解析正确');
ok(filterByProtocol(entries, 'socks5').length === 2, '筛选 socks5 => 2');
ok(filterByProtocol(entries, 'socks4').length === 1, '筛选 socks4 => 1');
ok(filterByProtocol(entries, 'all').length === 4, '筛选 all => 4');

// ---------- 外部校验委托 ----------
const r = await checkViaExternal(entries);
ok(r.alive.length === 2, '校验后应=2 个活代理（两条 5.x），实际=' + r.alive.length);
ok(r.alive.every(e => e.ip.startsWith('5.')), '活代理都是 5.x');
ok(r.unsupportedCount === 1, 'socks4 不支持计数=1，实际=' + r.unsupportedCount);
ok(r.unreachable === false, '校验服务可达（unreachable=false）');

// ---------- 端到端 onRequest（check=1）----------
const req1 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&protocol=all&format=json&check=1&limit=50' };
const res1 = await onRequest({ request: req1 });
ok(res1.status === 200, 'onRequest check=1 返回 200');
const j1 = await res1.json();
ok(j1.count === 2, 'check=1 返回 count=2，实际=' + j1.count);
ok(j1.checked === true, 'checked=true');
ok(/socks4/.test(j1.notice || ''), 'notice 提示 socks4 已排除：' + (j1.notice || ''));
ok(j1.proxies.every(x => 'ip' in x && 'port' in x && 'protocol' in x), 'proxies 字段完整');

// ---------- 端到端 onRequest（check=0，不校验）----------
const req2 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&protocol=all&format=json&check=0&limit=50' };
const j2 = await (await onRequest({ request: req2 })).json();
ok(j2.count === 4, 'check=0 返回全部 4 条（未校验），实际=' + j2.count);
ok(!j2.notice, 'check=0 无 socks4 排除提示');

// ---------- txt 格式 ----------
const req3 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&protocol=all&format=txt&check=1&limit=50' };
const t3 = await (await onRequest({ request: req3 })).text();
ok(t3.split('\n').filter(Boolean).length === 2, 'txt 格式活代理 2 行，实际=' + t3.split('\n').filter(Boolean).length);

// ---------- 缺 region 报错 ----------
const req4 = { method: 'GET', url: 'https://app.example.com/api/proxies?protocol=all' };
const res4 = await onRequest({ request: req4 });
ok(res4.status === 400, '缺 region 返回 400');

// ---------- rt 延迟字段 ----------
ok(j1.proxies.length > 0 && j1.proxies.every(x => typeof x.rt === 'number'), 'check=1 的 proxies 均带 rt 数字字段');
ok(j2.proxies.every(x => !('rt' in x)), 'check=0 的 proxies 不带 rt 字段（未校验）');

// ---------- 环境变量 MAX_CHECKS 覆盖 ----------
const req5 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&protocol=all&format=json&check=1&limit=50' };
const j5 = await (await onRequest({ request: req5, env: { MAX_CHECKS: '2' } })).json();
ok(j5.count <= 2, 'env.MAX_CHECKS=2 时校验上限=2，count=' + j5.count);
ok(/最多校验 2 个/.test(j5.notice || ''), 'notice 反映自定义上限 2：' + (j5.notice || ''));

// ---------- 可选 KV 缓存命中 ----------
class FakeKV {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.has(k) ? this.m.get(k) : null; }
  async put(k, v) { this.m.set(k, v); }
}
const fakeKV = new FakeKV();
// 首次请求显式 wait=1：同步等待校验完成（浏览器手动刷新走这条路径）
const req6 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&protocol=all&format=json&check=1&limit=50&wait=1' };
const j6a = await (await onRequest({ request: req6, env: { PROXY_CACHE: fakeKV } })).json();
ok(j6a.count === 2, 'KV 首次请求校验返回 2');
const j6b = await (await onRequest({ request: req6, env: { PROXY_CACHE: fakeKV } })).json();
ok(j6b.cached === true, 'KV 命中后 cached=true');
ok(j6b.count === 2, 'KV 命中返回同样的 2 条');
// KV 命中时不应再发起校验子请求（再次请求仍得到 2 条，且 rt 仍在）
ok(j6b.proxies.every(x => typeof x.rt === 'number'), 'KV 命中返回的 proxies 仍带 rt');

// ---------- stale-while-revalidate（订阅场景关键路径） ----------
// 模拟一条 1 小时前的旧缓存：订阅生成器只等 2~3 秒，必须秒回旧数据并后台刷新
const staleKV = new FakeKV();
const oldBody = {
  region: 'US', protocol: 'all', checked: true, cached: false,
  total_in_source: 4, count: 2,
  checked_at: new Date(Date.now() - 3600 * 1000).toISOString(),
  proxies: [
    { ip: '5.5.5.5', port: 1080, protocol: 'socks5', rt: 100 },
    { ip: '5.6.7.8', port: 8080, protocol: 'http', rt: 110 }
  ]
};
staleKV.m.set('check:US:all:50:balance', JSON.stringify(oldBody));

let waited = 0;
const fakeCtx = { waitUntil(p) { waited++; return p; } };
const reqS = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&protocol=all&format=json&check=1&limit=50' };
const js = await (await onRequest({ request: reqS, env: { PROXY_CACHE: staleKV }, ctx: fakeCtx })).json();
ok(js.cached === true, '过期缓存仍秒回（cached=true），实际=' + js.cached);
ok(js.count === 2, '秒回的是缓存里的 2 条，实际=' + js.count);
ok(/缓存快照/.test(js.notice || ''), 'notice 提示本次为缓存快照：' + (js.notice || ''));
ok(waited === 1, '已调度后台刷新（waitUntil 调用 1 次），实际=' + waited);
ok(js.cache_age_ms > 3000000, 'cache_age_ms 反映真实陈旧度，实际=' + js.cache_age_ms);

// _nocache=1 应绕过缓存、真正走一遍校验（后台刷新用的就是这个）
const js2 = await (await onRequest({
  request: { method: 'GET', url: reqS.url + '&_nocache=1' },
  env: { PROXY_CACHE: staleKV }, ctx: {}
})).json();
ok(js2.cached === false, '_nocache=1 绕过缓存实时校验，实际=' + js2.cached);
ok(js2.count === 2, '_nocache=1 实时校验后仍返回 2 条，实际=' + js2.count);

// ---------- 「永不阻塞」：缓存未命中时秒回原始列表（订阅冷启动关键路径） ----------
// 订阅生成器只等 2~3 秒，而实时校验要 7~16 秒。重新部署后 KV 是空的，
// 此时绝不能让它干等，必须先秒回未校验列表，后台再校验写 KV。
{
  const coldKV = new FakeKV();
  let coldWaited = 0;
  const coldCtx = { waitUntil(p) { coldWaited++; return p; } };
  const reqC = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&protocol=all&format=json&check=1&limit=50' };
  const resC = await onRequest({ request: reqC, env: { PROXY_CACHE: coldKV }, ctx: coldCtx });
  const jc = await resC.json();
  ok(jc.pending === true, '冷启动秒回 pending=true，实际=' + jc.pending);
  ok(jc.checked === false, '冷启动秒回的是未校验列表 checked=false，实际=' + jc.checked);
  ok(jc.count === 4, '冷启动秒回源里的全部 4 条（未过滤），实际=' + jc.count);
  ok(coldWaited === 1, '冷启动已调度后台校验（waitUntil 1 次），实际=' + coldWaited);
  ok(resC.headers.get('X-Proxy-Cache') === 'PENDING', '响应头 X-Proxy-Cache=PENDING，实际=' + resC.headers.get('X-Proxy-Cache'));
  ok(/后台正在校验/.test(jc.notice || ''), 'notice 提示后台校验中：' + (jc.notice || ''));

  // txt 格式同样秒回（订阅服务用的就是 txt）
  const resCt = await onRequest({
    request: { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&protocol=all&format=txt&check=1&limit=50' },
    env: { PROXY_CACHE: coldKV }, ctx: { waitUntil(p) { return p; } }
  });
  const tc = await resCt.text();
  ok(tc.split('\n').filter(Boolean).length === 4, '冷启动 txt 也秒回 4 行，实际=' + tc.split('\n').filter(Boolean).length);
  ok(resCt.headers.get('X-Proxy-Cache') === 'PENDING', 'txt 冷启动响应头也是 PENDING');

  // wait=1 时才同步阻塞校验 —— 这才是真正的存活数 2
  const resCw = await onRequest({
    request: { method: 'GET', url: reqC.url + '&wait=1' },
    env: { PROXY_CACHE: coldKV }, ctx: { waitUntil() { } }
  });
  const jw = await resCw.json();
  ok(jw.pending !== true && jw.checked === true, 'wait=1 时同步校验（pending 不存在、checked=true）');
  ok(jw.count === 2, 'wait=1 同步校验返回存活 2 条，实际=' + jw.count);
  ok(resCw.headers.get('X-Proxy-Cache') === 'MISS', '同步校验响应头 X-Proxy-Cache=MISS，实际=' + resCw.headers.get('X-Proxy-Cache'));

  // 未绑定 KV 时保持同步校验（没有缓存就无处写回，不能返回永久未校验的列表）
  const resNoKv = await onRequest({ request: reqC, env: {}, ctx: { waitUntil() { } } });
  const jn = await resNoKv.json();
  ok(jn.checked === true && jn.count === 2, '未绑定 KV 时同步校验返回存活 2 条，实际=' + jn.count);
  ok(jn.pending !== true, '未绑定 KV 时不走 pending 分支');
}

// ---------- 多地区聚合 ----------
const req7 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US,JP&protocol=all&format=json&check=1&limit=50' };
const j7 = await (await onRequest({ request: req7 })).json();
ok(j7.region === 'US,JP', '多地区 region 字段为 US,JP，实际=' + j7.region);
ok(j7.total_in_source === 8, 'US+JP 源总数=8（mock 两个区都返回 4 条），实际=' + j7.total_in_source);
ok(j7.count === 4, 'US+JP 聚合后存活=4（每区 2 条），实际=' + j7.count);
ok(j7.proxies.some(x => x.rt >= 0), '聚合结果带 rt');
// 新增：来源地区标记 + 按延迟升序
ok(j7.proxies.every(x => x.country === 'US' || x.country === 'JP'),
  '每条代理都带 country（US/JP），实际=' + JSON.stringify(j7.proxies.map(x => x.country)));
ok(j7.proxies.some(x => x.country === 'US') && j7.proxies.some(x => x.country === 'JP'),
  '聚合结果同时含 US 与 JP 标记');
{
  const rts = j7.proxies.map(x => (x.rt == null ? Infinity : x.rt));
  ok(rts.every((v, i) => i === 0 || rts[i - 1] <= v), '存活代理按 rt 升序（快的在前）', JSON.stringify(rts));
}
ok(j7.cached === false, '未命中缓存时 cached=false，实际=' + j7.cached);

const req8 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US,JP&protocol=all&format=json&check=1&limit=2' };
const j8 = await (await onRequest({ request: req8, env: { MAX_CHECKS: '1' } })).json();
ok(j8.count <= 1, '多地区 env.MAX_CHECKS=1 时总校验数不超过 1，count=' + j8.count);
ok(/多地区聚合最多校验 1 个/.test(j8.notice || ''), 'notice 提示多地区聚合上限：' + (j8.notice || ''));

const req9 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US,JP&protocol=all&format=txt&check=1&limit=50' };
const t9 = await (await onRequest({ request: req9 })).text();
ok(t9.split('\n').filter(Boolean).length === 4, '多地区 txt 聚合输出 4 行，实际=' + t9.split('\n').filter(Boolean).length);

// ---------- region 解析：无逗号写法 & 二次编码容错 ----------
// ① 重复参数（推荐写法，URL 里没有逗号，不会被二次编码破坏）
const reqR1 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&region=JP&protocol=all&format=json&check=1&limit=50' };
const jR1 = await (await onRequest({ request: reqR1 })).json();
ok(jR1.region === 'US,JP', '重复参数 region=US&region=JP 解析为 US,JP，实际=' + jR1.region);
ok(jR1.count === 4, '重复参数写法结果与逗号写法一致，count=' + jR1.count);

// ② 顺序无关：JP 在前也应命中同一份缓存键逻辑（返回值保持传入顺序）
const reqR2 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=JP&region=US&protocol=all&format=json&check=1&limit=50' };
const jR2 = await (await onRequest({ request: reqR2 })).json();
ok(jR2.region === 'JP,US', '重复参数顺序保持传入顺序 JP,US，实际=' + jR2.region);

// ③ 二次编码容错：逗号被编码两次（%2C -> %252C）时仍能解析，不再 502
const reqR3 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US%252CJP&protocol=all&format=json&check=1&limit=50' };
const jR3 = await (await onRequest({ request: reqR3 })).json();
ok(jR3.region === 'US,JP', '二次编码 %252C 被容错解析为 US,JP，实际=' + jR3.region);
ok(!jR3.error, '二次编码不再返回 502 source fetch failed');

// ④ 非法地区码被过滤，不影响其他地区（不会因一个坏值整体失败）
const reqR4 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=US&region=ZZZ&region=NOTACODE&protocol=all&format=json&check=1&limit=50' };
const jR4 = await (await onRequest({ request: reqR4 })).json();
ok(jR4.region === 'US', '非法地区码被过滤，只剩 US，实际=' + jR4.region);

// ⑤ 全部非法时返回 400 并给出提示，而不是 502
const reqR5 = { method: 'GET', url: 'https://app.example.com/api/proxies?region=%252C&protocol=all&format=json&check=1&limit=50' };
const rR5 = await onRequest({ request: reqR5 });
ok(rR5.status === 400, '全部地区码非法时返回 400，实际=' + rR5.status);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
