// functions/api/proxies.js
// Pages Function: GET /api/proxies
//
// 查询参数：
//   region   ISO 国家码，可单个（US）或多地区逗号分隔（US,JP,HK），或 ALL 全量  [必填]
//   protocol all | socks5 | http | https | socks4  （默认 all）
//   format   json | txt                                （默认 json）
//   limit    返回（校验）的最大条数，默认 50，上限 200
//   check    1 | 0  是否做连通性校验，只回活代理（默认 1）
//   wait     1 | 0  是否同步等待校验完成（默认 0，即「永不阻塞」）
//
// 返回：
//   json -> { region, protocol, checked, total_in_source, count, checked_at,
//             cached?, pending?, notice?, proxies:[{ip,port,protocol,rt?,colo?}] }
//   txt  -> socks5://ip:port 每行一条
//
// 存活校验委托给第三方 Cloudflare Worker 校验服务：
//   https://check.socks5.cmliussss.net/check?proxy=socks5://ip:port
// 该服务支持 socks5 / http / https / turn / sstp，但不支持 socks4。
// 本函数仅做编排：拉取 proxifly 列表 -> 逐代理转发给校验服务 -> 汇总 success 的活代理。
//
// 资源说明：每次校验 = 一次出站子请求。Cloudflare 免费档单次调用上限 50 子请求，
// 故 check=1 时单区最多校验 maxChecks(默认 50) 个；多地区时总校验数仍不超过 maxChecks。
// 付费档可把环境变量 MAX_CHECKS 调大放开。
//
// 可选增强：
//   - 环境变量 MAX_CHECKS：覆盖单区/单次聚合最大校验条数（默认 50）。
//   - KV 绑定 PROXY_CACHE：缓存校验结果 15s，降低重复校验延迟与子请求消耗；
//     未配置该绑定时自动跳过缓存，接口照常工作。

const SOURCES = [
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main',
  'https://ghfast.top/https://raw.githubusercontent.com/proxifly/free-proxy-list/main'
];

const CHECKER_BASE = 'https://check.socks5.cmliussss.net/check';
const MAX_LIMIT = 200;          // check=0（不校验）时单区/单次最多返回条数
const MAX_CHECKS = 50;          // check=1 时默认最大校验条数（免费档安全线）
const CONCURRENCY = 50;         // 转发校验的并发数（= 单次全部并发，只跑一轮，缩短总耗时）
const CHECK_TIMEOUT = 7000;      // 单个校验请求超时(ms)：只掐超时的那一条，不影响其余并发
const GLOBAL_TIMEOUT = 20000;    // 整体兜底(ms)：超过后不再发起新校验，已完成的照常返回
const CACHE_SOFT_TTL_MS = 120000; // 缓存「新鲜」窗口(ms)：2 分钟内直接复用
const CACHE_HARD_TTL_MS = 86400000; // 缓存硬上限(ms)：24h，过期后 KV 自动清理
// 说明：实时校验需 7~16 秒，而订阅生成器（如 Socks2VLESS）通常只等 2~3 秒，
// 超时就会拿到空订阅。所以这里采用「永不阻塞」三段式 stale-while-revalidate：
//   1) 缓存命中（无论新鲜与否）-> 立刻秒回，必要时后台静默刷新；
//   2) 缓存未命中          -> 立刻秒回「未校验的原始取样列表」，后台真实校验并写缓存；
//   3) 只有显式 wait=1      -> 才同步等待校验（供浏览器手动刷新 / 调试用）。
// 这样订阅生成器任何一次请求都能在毫秒级拿到内容，不会超时；
// 实际新鲜度 ≈ 客户端的轮询间隔（第一次是原始列表，约 10 秒后重试即拿到已校验的存活列表）。

// ---------- 响应构造 ----------
function jsonResponse(obj, status = 200, extraHeaders = null) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    }, extraHeaders || {})
  });
}
function textResponse(text, status = 200, extraHeaders = null) {
  return new Response(text, {
    status,
    headers: Object.assign({
      'Content-Type': 'text/plain; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    }, extraHeaders || {})
  });
}

// ---------- 输出辅助 ----------
function toTxtLines(list) {
  return list.map(x => {
    let line = `${x.protocol}://${x.ip}:${x.port}`;
    // 把来源地区作为 URI fragment（#US、#HK-city），订阅工具会显示成节点别名
    if (x.country) line += '#' + x.country;
    return line;
  }).join('\n') + (list.length ? '\n' : '');
}

// ---------- KV 缓存（可选） ----------
function cacheKey(region, protocol, limit, dist) {
  return `check:${region}:${protocol}:${limit}:${dist || 'balance'}`;
}
// 后台静默刷新：本次请求已经秒回了缓存快照，这里再发一次带 _nocache=1 的
// 请求去真正校验并写回 KV，下次请求就能拿到新数据。
// 用 waitUntil 保证响应返回后 Worker 不被立刻回收。
function scheduleRefresh(ctx, request) {
  if (!ctx || typeof ctx.waitUntil !== 'function') return;
  try {
    const u = new URL(request.url);
    u.searchParams.set('_nocache', '1');
    ctx.waitUntil(
      fetch(u.toString(), { headers: { 'user-agent': 'proxy-pool-refresh/1.0' } })
        .then(r => r.text())
        .catch(() => { })
    );
  } catch (_) { /* 刷新失败无所谓，下次请求还会再试 */ }
}

// 读取缓存，返回 { obj, ageMs }（obj 可能已过期，交给调用方决定要不要用）
async function readCache(kv, key) {
  if (!kv) return null;
  try {
    const v = await kv.get(key);
    if (!v) return null;
    const obj = JSON.parse(v);
    if (!obj || !obj.checked_at) return null;
    const ageMs = Date.now() - new Date(obj.checked_at).getTime();
    // 超过硬上限的当作没有（KV 的 expirationTtl 兜底清理，这里再保险一次）
    if (ageMs > CACHE_HARD_TTL_MS) return null;
    return { obj, ageMs };
  } catch (_) { /* 解析失败按未命中 */ }
  return null;
}
async function writeCache(kv, key, obj) {
  if (!kv) return;
  try {
    await kv.put(key, JSON.stringify(obj), { expirationTtl: Math.ceil(CACHE_HARD_TTL_MS / 1000) });
  } catch (_) { /* KV 写入失败不应影响主流程 */ }
}

// ---------- 数据源 ----------
async function fetchSource(region) {
  const path = region === 'ALL'
    ? '/proxies/all/data.csv'
    : `/proxies/countries/${region}/data.csv`;
  let lastErr;
  for (const base of SOURCES) {
    try {
      const res = await fetch(base + path, { cf: { cacheTtl: 60 } });
      if (res.ok) {
        const text = await res.text();
        if (text && text.trim()) return text;
      }
      lastErr = new Error('HTTP ' + res.status);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('source unreachable');
}

// ---------- 解析 ----------
export function parseCsv(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split(',');
    const url = parts[0].trim();
    if (!url.includes('://')) continue;
    const idx = url.indexOf('://');
    const proto = url.slice(0, idx);
    const hostport = url.slice(idx + 3);
    const c = hostport.lastIndexOf(':');
    if (c < 0) continue;
    const ip = hostport.slice(0, c);
    const port = parseInt(hostport.slice(c + 1), 10);
    if (!ip || !port || port < 1 || port > 65535) continue;
    out.push({ ip, port, protocol: proto });
  }
  return out;
}

export function filterByProtocol(entries, protocol) {
  if (!protocol || protocol === 'all') return entries;
  return entries.filter(e => e.protocol === protocol);
}

// ---------- 多地区取样 ----------
// budget: 总校验预算；regionData: [{code,total,entries}]
// mode: 'balance'（默认）按地区数均摊，保证每个地区都出现
//       'proportion' 按各地区源数量比例分配（大地区占大头）
// 返回拼接后的 sample（已按协议过滤后的 entries），总条数 <= budget
function sampleMultiRegion(regionData, budget, mode) {
  mode = mode || 'balance';
  const total = regionData.reduce((s, d) => s + d.total, 0);
  if (total === 0 || budget <= 0) return [];

  // 只保留有货的地区，避免空地区占名额
  let assigned = regionData.filter(d => d.total > 0)
    .map(d => ({ ...d, take: 0 }));
  const n = assigned.length;
  if (n === 0) return [];

  if (mode === 'balance') {
    const base = Math.floor(budget / n), rem = budget % n;
    assigned.forEach(d => { d.take = base; });
    const bigFirst = [...assigned].sort((a, b) => b.total - a.total);
    for (let i = 0; i < rem; i++) bigFirst[i % n].take++;
  } else {
    assigned.forEach(d => { d.take = Math.max(1, Math.floor(budget * d.total / total)); });
  }

  // 先保证不超过各自总量，再调整总量到 budget
  assigned.forEach(d => { if (d.take > d.total) d.take = d.total; });
  let used = assigned.reduce((s, d) => s + d.take, 0);

  // 若还有余量（某地区货不够），把名额让给还有空间的地区
  let guard = 0;
  while (used < budget && guard++ < 500) {
    const cands = assigned.filter(d => d.take < d.total);
    if (!cands.length) break;
    cands.sort(mode === 'balance'
      ? (a, b) => a.take - b.take            // 均衡：少者先补
      : (a, b) => b.total - a.total);        // 比例：大者先补
    cands[0].take++;
    used++;
  }
  // 若超 budget（因 floor 后很少出现，但保险），从 take 最大者减
  while (used > budget) {
    const d = assigned.reduce((m, x) => x.take > m.take ? x : m, assigned[0]);
    if (!d || d.take <= 0) break;
    d.take--;
    used--;
  }

  return assigned.flatMap(d => d.entries.slice(0, d.take));
}

// 注：这里刻意「取头部」而非随机取样。实测（US socks5，各 50 条）：
//   头部前 50 条存活 31 条，随机 50 条仅存活 4 条。
// 该源列表靠前的更新鲜/质量更高，随机取样反而会大幅拉低存活量，故不要改成随机。

// ---------- 存活校验（委托第三方 Cloudflare Worker 校验服务） ----------
export async function checkViaExternal(entries) {
  const results = new Array(entries.length);
  let i = 0;
  let errCount = 0;
  let unsupportedCount = 0;
  // 整体兜底：到点后不再发起新请求，但已发出的不会被连坐取消
  const deadline = Date.now() + GLOBAL_TIMEOUT;

  async function worker() {
    while (i < entries.length) {
      const idx = i++;
      if (Date.now() > deadline) {
        results[idx] = { entry: entries[idx], ok: false, err: true };
        errCount++;
        continue;
      }
      const e = entries[idx];
      const link = `${e.protocol}://${e.ip}:${e.port}`;
      try {
        const res = await fetch(`${CHECKER_BASE}?proxy=${encodeURIComponent(link)}`, {
          signal: timeoutSignal(CHECK_TIMEOUT),
          redirect: 'follow'
        });
        const data = await res.json();
        if (data && data.success === true) {
          results[idx] = {
            entry: e, ok: true,
            rt: typeof data.responseTime === 'number' ? data.responseTime : null,
            colo: data.colo || null
          };
        } else if (e.protocol === 'socks4') {
          // 该校验服务不识别 socks4
          results[idx] = { entry: e, ok: false, unsupported: true };
          unsupportedCount++;
        } else {
          results[idx] = { entry: e, ok: false };
        }
      } catch (err) {
        errCount++;
        results[idx] = { entry: e, ok: false, err: true };
      }
    }
  }

  const n = Math.min(CONCURRENCY, entries.length) || 1;
  await Promise.all(Array.from({ length: n }, () => worker()));

  const alive = results
    .filter(r => r && r.ok)
    .map(r => ({
      ip: r.entry.ip, port: r.entry.port, protocol: r.entry.protocol,
      rt: r.rt, colo: r.colo, country: r.entry.country || null
    }))
    // 快的排前面，订阅生成器优先拿到低延迟节点
    .sort((a, b) => (a.rt == null ? Infinity : a.rt) - (b.rt == null ? Infinity : b.rt));
  const partialFail = errCount > 0 && errCount < entries.length;
  const unreachable = errCount === entries.length;
  return { alive, unsupportedCount, partialFail, unreachable };
}

// 单请求超时信号：优先用原生 AbortSignal.timeout，不支持时手动兜底
function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

// ---------- 解析 region 参数 ----------
// 支持四种写法，并对非法值/二次编码做容错，避免一个坏值让整个接口 502：
//   ?region=US                      单地区
//   ?region=US&region=JP&region=HK  重复参数（推荐，无逗号，不会被二次编码破坏）
//   ?region=US,JP,HK                逗号分隔（兼容旧写法）
//   ?region=US;JP;HK / ?region=US JP HK  分号或空格分隔
// 只保留合法的 2 位字母地区码，其余直接丢弃。
export function parseRegions(p) {
  const raws = p.getAll('region');
  const out = [];
  const seen = new Set();
  for (const raw of raws) {
    let v = String(raw == null ? '' : raw);
    // 容错二次编码：若值仍是百分号编码形式（如 DE%2CFR），最多再解两次
    for (let i = 0; i < 2; i++) {
      if (!/%[0-9A-Fa-f]{2}/.test(v)) break;
      let d;
      try { d = decodeURIComponent(v); } catch (_) { break; }
      if (d === v) break;
      v = d;
    }
    const parts = String(v).toUpperCase().split(/[,;\s]+/);
    for (const part of parts) {
      const code = part.trim();
      if (/^[A-Z]{2}$/.test(code) && !seen.has(code)) { seen.add(code); out.push(code); }
    }
  }
  return out;
}

// ---------- 入口 ----------
export async function onRequest(context) {
  const { request, env = {}, ctx } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': '*'
      }
    });
  }
  const u = new URL(request.url);
  const p = u.searchParams;
  const protocol = (p.get('protocol') || 'all').toLowerCase();
  const format = (p.get('format') || 'json').toLowerCase();
  const askedLimit = parseInt(p.get('limit') || '50', 10) || 50;
  const doCheck = p.get('check') !== '0';

  // 多地区名额分配方式：balance（默认）各地区均摊 | proportion 按源数量比例
  const distMode = (p.get('distribute') || 'balance').toLowerCase() === 'proportion'
    ? 'proportion' : 'balance';

  const regions = parseRegions(p);
  if (!regions.length) {
    return jsonResponse({
      error: 'missing or invalid region param',
      hint: 'use ?region=US  or  ?region=US&region=JP&region=HK (repeat param, no comma)',
      got: p.getAll('region')
    }, 400);
  }
  const isMultiRegion = regions.length > 1;
  // 返回给用户的 region 字段保持传入顺序
  const regionKey = isMultiRegion ? regions.join(',') : regions[0];
  // 缓存键按地区码排序，保证 ?region=US&region=JP 与 ?region=JP&region=US 命中同一份缓存
  const cacheRegionKey = isMultiRegion ? regions.slice().sort().join(',') : regions[0];

  // 有效最大校验条数：环境变量覆盖默认 50（免费档安全线）
  const maxChecks = (env.MAX_CHECKS && parseInt(env.MAX_CHECKS, 10) > 0)
    ? parseInt(env.MAX_CHECKS, 10) : MAX_CHECKS;

  const kv = env.PROXY_CACHE || null;
  const key = cacheKey(cacheRegionKey, protocol, askedLimit, distMode);

  // 校验模式优先读缓存（stale-while-revalidate）
  // _nocache=1 用于后台刷新自身，避免递归调度
  const noCache = p.get('_nocache') === '1';
  // 同步等待校验：只有显式 wait=1 才阻塞（浏览器手动刷新 / 调试用）。
  // 默认 0 —— 订阅生成器普遍只等 2~3 秒，绝不能让它干等 9 秒的实时校验。
  const waitSync = p.get('wait') === '1';
  if (doCheck && kv && !noCache) {
    const hit = await readCache(kv, key);
    if (hit) {
      const fresh = hit.ageMs < CACHE_SOFT_TTL_MS;
      // 不新鲜就顺手在后台刷新一份，本次仍秒回旧数据
      if (!fresh) scheduleRefresh(ctx, request);
      const staleHeader = { 'X-Proxy-Cache': fresh ? 'HIT' : 'STALE' };
      if (format === 'txt') {
        const text = toTxtLines(hit.obj.proxies);
        return textResponse(text, 200, staleHeader);
      }
      return jsonResponse(Object.assign({}, hit.obj, {
        cached: true,
        cache_age_ms: hit.ageMs,
        notice: fresh
          ? (hit.obj.notice || '')
          : ((hit.obj.notice ? hit.obj.notice + '；' : '') + '本次返回的是缓存快照，已在后台刷新')
      }), 200, staleHeader);
    }
  }

  // 拉取每个地区的 CSV（多地区并行）
  let regionData;
  try {
    const texts = await Promise.all(regions.map(code => fetchSource(code)));
    regionData = texts.map((text, idx) => {
      const all = parseCsv(text);
      const code = regions[idx];
      // 打上地区标记，便于下游知道这条代理是从哪个地区源取出来的
      const entries = filterByProtocol(all, protocol)
        .map(e => ({ ...e, country: code }));
      return { code, total: entries.length, entries };
    });
  } catch (e) {
    return jsonResponse({ error: 'source fetch failed', detail: String(e && e.message || e) }, 502);
  }

  const total = regionData.reduce((s, d) => s + d.total, 0);

  // 取样：单地区按 askedLimit；多地区按 distMode 分配名额，总量受 maxChecks 限制
  const cap = doCheck ? maxChecks : MAX_LIMIT;
  let sample;
  if (isMultiRegion) {
    const budget = Math.min(askedLimit, cap);
    sample = sampleMultiRegion(regionData, budget, distMode);
  } else {
    sample = regionData[0].entries.slice(0, Math.min(askedLimit, cap));
  }

  // 未校验的原始取样列表
  const blank = () => sample.map(e => ({
    ip: e.ip, port: e.port, protocol: e.protocol, rt: null, colo: null, country: e.country || null
  }));

  // ---------- 「永不阻塞」：缓存未就绪时先秒回未校验的原始取样列表 ----------
  // 场景：订阅生成器（Socks2VLESS 等）通常只等 2~3 秒。重新部署 / 首次访问时 KV 是空的，
  // 若让它同步等 9 秒的实时校验必然超时拿到 0 节点。这里改成：立刻把取样列表返回，
  // 同时 waitUntil 后台发起真实校验并写 KV；客户端下一次请求（约 10 秒后）就是已校验的存活列表。
  if (doCheck && kv && !noCache && !waitSync) {
    scheduleRefresh(ctx, request);
    const rawList = blank();
    const fb = {
      region: regionKey,
      protocol,
      checked: false,
      cached: false,
      pending: true,
      total_in_source: total,
      count: rawList.length,
      checked_at: new Date().toISOString(),
      notice: '缓存尚未就绪，本次先返回未校验的原始取样列表；后台正在校验，约 10 秒后重试即可拿到已校验的存活列表',
      proxies: rawList
    };
    if (format === 'txt') return textResponse(toTxtLines(rawList), 200, { 'X-Proxy-Cache': 'PENDING' });
    return jsonResponse(fb, 200, { 'X-Proxy-Cache': 'PENDING' });
  }

  let alive = blank();
  let notice = '';
  let cacheable = false;
  if (doCheck) {
    if (askedLimit > maxChecks) {
      notice = isMultiRegion
        ? `多地区聚合最多校验 ${maxChecks} 个，已按地区${distMode === 'proportion' ? '源量比例' : '均衡'}取样（调大环境变量 MAX_CHECKS 可放开）`
        : `单区最多校验 ${maxChecks} 个，已取前 ${maxChecks} 个校验（调大环境变量 MAX_CHECKS 可放开）`;
    }
    const r = await checkViaExternal(sample);
    if (r.unreachable) {
      notice = (notice ? notice + '；' : '') + '⚠️ 校验服务不可用，已返回未校验原始列表';
      alive = blank();
    } else {
      alive = r.alive;
      cacheable = true;
      if (r.unsupportedCount > 0) {
        notice = (notice ? notice + '；' : '') +
          `socks4 协议不被该校验服务支持，已排除 ${r.unsupportedCount} 条（用 check=0 可取原始 socks4）`;
      }
      if (r.partialFail) {
        notice = (notice ? notice + '；' : '') + '部分校验请求失败，已返回已确认存活的代理';
      }
    }
  }

  const proxies = alive.map(e => {
    const o = { ip: e.ip, port: e.port, protocol: e.protocol };
    if (e.country) o.country = e.country;   // 来源地区码（源数据标注，可能与 IP 真实归属地不一致）
    if (typeof e.rt === 'number') o.rt = e.rt;
    if (e.colo) o.colo = e.colo;
    return o;
  });

  const body = {
    region: regionKey,
    protocol,
    checked: doCheck,
    cached: false,
    total_in_source: total,
    count: proxies.length,
    checked_at: new Date().toISOString(),
    proxies
  };
  if (notice) body.notice = notice;
  if (doCheck && kv && cacheable) await writeCache(kv, key, body);

  if (format === 'txt') {
    return textResponse(toTxtLines(proxies), 200, { 'X-Proxy-Cache': 'MISS' });
  }
  return jsonResponse(body, 200, { 'X-Proxy-Cache': 'MISS' });
}


/* ============================================================
 * 本文件：deploy/worker.js
 * Cloudflare Workers 部署专用（「创建 Worker → 编辑代码 → 粘贴 → 部署」）
 * 仅提供 /api/proxies，不含静态站；要页面请用 Pages 部署包。
 *
 * 访问：https://<你的worker>.<子域>.workers.dev/api/proxies?region=HK&format=txt
 * ============================================================ */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    const path = url.pathname.replace(/\/+$/, '');

    if (path === '/api/proxies') {
      return onRequest({ request, env, ctx });
    }

    // 根路径返回用法说明（不触发校验，避免被爬虫/误访问消耗额度）
    if (path === '') {
      const guide = [
        'socks5 代理池 API',
        '',
        '用法：/api/proxies?region=<地区>&protocol=<协议>&format=<格式>&limit=<条数>',
        '',
        '示例：',
        '  /api/proxies?region=HK&protocol=socks5&format=txt&limit=50',
        '  /api/proxies?region=US,JP,HK&protocol=socks5&format=txt&limit=50&distribute=balance',
        '',
        '参数：',
        '  region      必填。US / HK / JP ... 或逗号分隔多地区，或 ALL',
        '  protocol    all | socks5 | http | https | socks4（默认 all）',
        '  format      json | txt（默认 json）',
        '  limit       条数（默认 50，免费档单次上限 50）',
        '  check       1 实时校验只回活代理（默认） | 0 不校验',
        '  distribute  balance 各地区均摊（默认） | proportion 按源数量比例',
        '',
        '注意：socks4 不被校验服务支持，check=1 时会自动排除。'
      ].join('\n');
      return new Response(guide, {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }

    return new Response('Not found. Try /api/proxies?region=HK&format=txt', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
};
