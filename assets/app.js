/* socks5代理池 —— 纯静态聚合前端
 * 数据源：proxifly/free-proxy-list（上游每 5 分钟更新）
 * 无任何后端依赖，可直接部署到 Cloudflare Pages
 */
(function () {
  'use strict';

  // 多个镜像依次回退，避免单一 CDN 不可达
  var PATH = '/proxies/all/data.csv';
  var SOURCES = [
    'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main',
    'https://fastly.jsdelivr.net/gh/proxifly/free-proxy-list@main',
    'https://raw.githubusercontent.com/proxifly/free-proxy-list/main',
    'https://ghfast.top/https://raw.githubusercontent.com/proxifly/free-proxy-list/main',
    'https://gh-proxy.com/https://raw.githubusercontent.com/proxifly/free-proxy-list/main'
  ];
  var PROTOS = ['socks5', 'http', 'https', 'socks4'];
  var PROTO_LABEL = { all: '全部', socks5: 'SOCKS5', http: 'HTTP', https: 'HTTPS', socks4: 'SOCKS4' };
  var PREVIEW_ITEMS = 500;   // 预览最多渲染的条数，防止超长文本拖慢页面（按条截断，保证格式完整）
  var BIG_WARN = 5000;       // 超过该条数提示性能风险

  var $ = function (id) { return document.getElementById(id); };
  var nf = function (n) { return n.toLocaleString('zh-CN'); };

  var state = {
    regions: [],            // [{code, items:[[proxy, city]], topCity, protoCount:{}}]
    byCode: Object.create(null),
    selected: Object.create(null),
    proto: 'all',
    qty: 50,
    dist: 'balance',      // 多地区名额分配：'balance' 均摊（默认） | 'proportion' 按源数量比例
    fmt: 'json',
    total: 0,
    customUrl: '',
    live: true,             // 实时存活校验：调用 /api/proxies，失败自动回退本地快照
    current: { list: [], protoCount: { socks5: 0, http: 0, https: 0, socks4: 0 }, meta: { live: false, apiUsed: false, note: '' } },
    _liveKey: '',
    _gen: 0
  };

  /* ---------------- 数据加载 ---------------- */

  function load() {
    $('loading').hidden = false;
    $('body').hidden = true;
    $('panel').hidden = true;
    $('error').hidden = true;
    $('srcPill').textContent = '数据源加载中';
    var queue = state.customUrl ? [state.customUrl].concat(SOURCES) : SOURCES;
    tryFetch(queue, 0, null);
  }

  function tryFetch(queue, i, lastErr) {
    if (i >= queue.length) {
      showError(lastErr || new Error('全部镜像均无法访问'));
      return;
    }
    var url = queue[i] + PATH;
    var host = (i === 0 && state.customUrl) ? '自定义源' : new URL(queue[i]).hostname;
    $('loadingText').textContent = '正在拉取代理池数据…（' + host + '，' + (i + 1) + '/' + queue.length + '）';

    fetch(url, { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (text) {
        if (!text || text.length < 1000) throw new Error('返回内容异常');
        parse(text);
        $('srcPill').textContent = '数据源：' + host;
        $('loading').hidden = true;
        $('body').hidden = false;
        renderStats();
        renderGrid();
        fetchUpdatedAt();
      })
      .catch(function (e) { tryFetch(queue, i + 1, e); });
  }

  function showError(e) {
    $('loading').hidden = true;
    $('error').hidden = false;
    $('errorText').textContent = (e && e.message ? e.message : String(e)) +
      '。可能是网络无法访问 GitHub CDN，可尝试切换网络后重试，或在下方手动指定可访问的数据源地址。';
  }

  /* ---------------- 解析 ---------------- */

  function parse(text) {
    var map = Object.create(null);
    var lines = text.split('\n');
    var total = 0;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var a = line.indexOf(',');
      if (a < 0) continue;
      var b = line.indexOf(',', a + 1);
      var proxy = line.slice(0, a);
      var code = (b < 0 ? line.slice(a + 1) : line.slice(a + 1, b)).trim().toUpperCase();
      var city = b < 0 ? '' : line.slice(b + 1).trim();

      var sep = proxy.indexOf('://');
      var proto = sep < 0 ? 'http' : proxy.slice(0, sep).toLowerCase();
      if (PROTO_LABEL[proto] === undefined) proto = 'http';
      if (!code) code = 'ZZ';

      var r = map[code];
      if (!r) {
        r = map[code] = {
          code: code,
          items: [],
          protoCount: { socks5: 0, http: 0, https: 0, socks4: 0 },
          cityCount: Object.create(null)
        };
      }
      r.items.push([proxy, city]);
      r.protoCount[proto]++;
      if (city && city !== 'Unknown') r.cityCount[city] = (r.cityCount[city] || 0) + 1;
      total++;
    }

    var regions = [];
    for (var k in map) {
      var r2 = map[k];
      r2.topCity = topKey(r2.cityCount);
      regions.push(r2);
    }
    regions.sort(function (x, y) { return y.items.length - x.items.length; });

    state.regions = regions;
    state.byCode = map;
    state.total = total;
  }

  function topKey(obj) {
    var best = '', bn = 0;
    for (var k in obj) { if (obj[k] > bn) { bn = obj[k]; best = k; } }
    return best;
  }

  /* ---------------- 顶部统计 ---------------- */

  function renderStats() {
    var pc = { socks5: 0, http: 0, https: 0, socks4: 0 };
    state.regions.forEach(function (r) {
      PROTOS.forEach(function (p) { pc[p] += r.protoCount[p]; });
    });
    $('statTotal').textContent = nf(state.total);
    $('statRegion').textContent = nf(state.regions.length);
    $('statSocks5').textContent = nf(pc.socks5);
    $('statHttp').textContent = nf(pc.http);

    // 单一地区占比过高通常意味着上游某个抓取源误标
    var top = state.regions[0];
    var box = $('qualityNotice');
    if (top && top.items.length / state.total > 0.4) {
      var pct = (top.items.length / state.total * 100).toFixed(1);
      box.hidden = false;
      box.innerHTML = '数据质量提示：<strong>' + top.code + ' ' + I18N.country(top.code) +
        '</strong> 占了全量的 <strong>' + pct + '%</strong>（' + nf(top.items.length) + ' 条），' +
        '这通常是上游某个抓取源把出口网关归属地误标所致，实际可用性会明显低于其他地区，建议谨慎使用。';
    } else {
      box.hidden = true;
    }
  }

  function fetchUpdatedAt() {
    var el = $('statUpdated');
    el.textContent = '…';
    fetch('https://api.github.com/repos/proxifly/free-proxy-list/commits?per_page=1')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d[0]) throw new Error('n/a');
        var t = new Date(d[0].commit.committer.date);
        var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
        el.textContent = (t.getMonth() + 1) + '/' + pad(t.getDate()) + ' ' +
          pad(t.getHours()) + ':' + pad(t.getMinutes());
      })
      .catch(function () { el.textContent = '未知'; });
  }

  /* ---------------- 地区卡片 ---------------- */

  function visibleRegions() {
    var q = $('search').value.trim().toLowerCase();
    var min = $('hideTiny').checked ? 5 : 0;
    var sort = $('sort').value;

    var list = state.regions.filter(function (r) {
      if (r.items.length < min) return false;
      if (!q) return true;
      var cn = I18N.country(r.code);
      var cityEn = r.topCity || '';
      var cityCn = I18N.city(cityEn);
      // 两位字母查询只当国家码处理（精确匹配），避免城市英文名
      // （如 Tashkent/Bishkek 含 "hk"、Brussels/Vilnius 含 "us"）误命中
      var isCodeLike = /^[a-z]{2}$/.test(q);
      if (isCodeLike) return r.code.toLowerCase() === q;
      // 非两位查询：按中文名 / 城市名子串匹配
      return cn.indexOf(q) >= 0 ||
        cityEn.toLowerCase().indexOf(q) >= 0 ||
        cityCn.indexOf(q) >= 0;
    });

    list.sort(function (x, y) {
      if (sort === 'code') return x.code < y.code ? -1 : 1;
      if (sort === 'name') return I18N.country(x.code).localeCompare(I18N.country(y.code), 'zh');
      return y.items.length - x.items.length;
    });
    return list;
  }

  function renderGrid() {
    var grid = $('grid');
    grid.textContent = '';
    var list = visibleRegions();
    $('noResult').hidden = list.length > 0;

    var frag = document.createDocumentFragment();
    list.forEach(function (r) { frag.appendChild(buildCard(r)); });
    grid.appendChild(frag);
    updateClearBtn();
  }

  function buildCard(r) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'card' + (state.selected[r.code] ? ' on' : '');
    btn.dataset.code = r.code;
    btn.title = r.code + ' ' + I18N.country(r.code) + ' · ' + nf(r.items.length) + ' 条';

    var img = document.createElement('img');
    img.className = 'flag';
    img.loading = 'lazy';
    img.alt = '';
    img.src = 'https://flagcdn.com/w40/' + r.code.toLowerCase() + '.png';
    img.onerror = function () {
      var fb = document.createElement('span');
      fb.className = 'flag-fb';
      fb.textContent = r.code;
      img.parentNode.replaceChild(fb, img);
    };
    btn.appendChild(img);

    var body = document.createElement('div');
    body.className = 'card-body';

    var name = document.createElement('div');
    name.className = 'card-name';
    var cn = I18N.country(r.code);
    name.textContent = cn;
    var badge = document.createElement('span');
    badge.className = 'card-code';
    badge.textContent = ' ' + r.code;
    name.appendChild(badge);
    body.appendChild(name);

    var cityLine = document.createElement('div');
    cityLine.className = 'card-city';
    cityLine.textContent = r.topCity ? I18N.city(r.topCity) : '位置未知';
    body.appendChild(cityLine);

    btn.appendChild(body);

    var count = document.createElement('div');
    count.className = 'card-count';
    count.textContent = nf(r.items.length);
    btn.appendChild(count);

    btn.addEventListener('click', function () { toggle(r.code); });
    return btn;
  }

  function toggle(code) {
    if (state.selected[code]) delete state.selected[code];
    else state.selected[code] = true;

    var card = document.querySelector('.card[data-code="' + code + '"]');
    if (card) card.classList.toggle('on');

    renderPanel();
    updateClearBtn();
  }

  function updateClearBtn() {
    var n = Object.keys(state.selected).length;
    $('clearBtn').hidden = n === 0;
  }

  /* ---------------- 输出面板 ---------------- */

  function selectedCodes() { return Object.keys(state.selected); }

  // 本地模式下，按各选中地区的「符合协议的代理数」比例分配输出名额，
  // 避免出现「先点的地区占满名额、后面的地区看不到」的误导（与 API 的比例取样行为一致）。
  // mode: 'balance'（默认，按地区数均摊，保证每个已选地区都出现）
  //       'proportion'（按各地区源数量比例分配，大地区会占大头）
  function localDistributed(codes, proto, budget, mode) {
    mode = mode || 'balance';
    var perRegion = codes.map(function (c) {
      var r = state.byCode[c];
      var items = (r ? r.items : []).filter(function (it) {
        var sep = it[0].indexOf('://');
        var p = sep < 0 ? 'http' : it[0].slice(0, sep).toLowerCase();
        return proto === 'all' || p === proto;
      });
      return { code: c, items: items };
    });
    var total = perRegion.reduce(function (s, d) { return s + d.items.length; }, 0);
    var out = [];
    var pc = { socks5: 0, http: 0, https: 0, socks4: 0 };
    if (total === 0 || budget <= 0) return { list: out, protoCount: pc };

    // 只保留有货的地区（空地区不占名额，避免出现空份额）
    var assigned = perRegion.filter(function (d) { return d.items.length > 0; })
      .map(function (d) { return { code: d.code, items: d.items, take: 0 }; });
    var n = assigned.length;
    if (n === 0) return { list: out, protoCount: pc };

    if (mode === 'balance') {
      // 均摊：base 保底，余数按源数量从大到小依次 +1（总数精确等于 budget）
      var base = Math.floor(budget / n), rem = budget % n;
      assigned.forEach(function (d) { d.take = base; });
      var bigFirst = assigned.slice().sort(function (a, b) { return b.items.length - a.items.length; });
      for (var i = 0; i < rem; i++) bigFirst[i % n].take++;
    } else {
      assigned.forEach(function (d) {
        d.take = Math.max(1, Math.floor(budget * d.items.length / total));
      });
    }

    // 各自不超过自身可用量，并回收多余名额
    var used = 0;
    assigned.forEach(function (d) {
      if (d.take > d.items.length) d.take = d.items.length;
      used += d.take;
    });

    // 补足：某地区货不够时，把剩余名额让给还有空间的地区
    var guard = 0;
    while (used < budget && guard++ < 500) {
      var cands = assigned.filter(function (d) { return d.take < d.items.length; });
      if (!cands.length) break; // 全部饱和
      cands.sort(mode === 'balance'
        ? function (a, b) { return a.take - b.take; }        // 均衡：少者先补
        : function (a, b) { return b.items.length - a.items.length; }); // 比例：大者先补
      cands[0].take++; used++;
    }
    while (used > budget) {
      var big = assigned.reduce(function (m, x) { return x.take > m.take ? x : m; }, assigned[0]);
      if (!big || big.take <= 0) break;
      big.take--; used--;
    }

    assigned.forEach(function (d) {
      for (var i = 0; i < d.take; i++) {
        var it = d.items[i];
        var sep = it[0].indexOf('://');
        var p = sep < 0 ? 'http' : it[0].slice(0, sep).toLowerCase();
        pc[p]++;
        out.push({ proxy: it[0], proto: p, city: it[1], country: d.code });
      }
    });
    return { list: out, protoCount: pc };
  }

  function filtered() {
    return localDistributed(selectedCodes(), state.proto, state.qty, state.dist);
  }

  // 源里符合「选中地区 + 协议」的真实可用总数（不受 qty 上限影响），用于面板计数
  function availableCounts(codes, proto) {
    var total = 0, pc = { socks5: 0, http: 0, https: 0, socks4: 0 };
    codes.forEach(function (c) {
      var r = state.byCode[c];
      if (!r) return;
      r.items.forEach(function (it) {
        var sep = it[0].indexOf('://');
        var p = sep < 0 ? 'http' : it[0].slice(0, sep).toLowerCase();
        if (proto !== 'all' && p !== proto) return;
        pc[p]++; total++;
      });
    });
    return { total: total, protoCount: pc };
  }

  /* ---------------- 实时存活校验（/api/proxies） ---------------- */

  // 实时校验经 /api/proxies 转发第三方校验服务；免费档单次最多校验 50 个
  function apiLimit() { return Math.min(state.qty, 50); }

  // 调本站的 Pages Function：GET /api/proxies?region=&protocol=&format=json&check=1&limit=
  function fetchLiveFor(code, proto, limit) {
    var url = '/api/proxies?region=' + encodeURIComponent(code) +
      '&protocol=' + encodeURIComponent(proto) +
      '&format=json&check=1&limit=' + limit +
      // wait=1：浏览器手动刷新愿意等几秒，直接拿到真实校验结果。
      // 给订阅生成器用的聚合 URL 别加 wait —— 它只等 2~3 秒，必须走「永不阻塞」秒回。
      '&wait=1';
    return fetch(url, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('API ' + r.status); return r.json(); })
      .then(function (j) {
        var list = (j.proxies || []).map(function (p) {
          return { proxy: p.protocol + '://' + p.ip + ':' + p.port, proto: p.protocol, city: '', country: code };
        });
        return { list: list, source: j.total_in_source || list.length, alive: list.length, apiOk: true };
      });
  }

  // 本地快照兜底（单地区）
  function localFor(code, proto) {
    var r = state.byCode[code];
    var list = [];
    var pc = { socks5: 0, http: 0, https: 0, socks4: 0 };
    if (r) r.items.forEach(function (it) {
      var sep = it[0].indexOf('://');
      var p = sep < 0 ? 'http' : it[0].slice(0, sep).toLowerCase();
      if (proto !== 'all' && p !== proto) return;
      pc[p]++;
      list.push({ proxy: it[0], proto: p, city: it[1], country: code });
    });
    return { list: list, protoCount: pc };
  }

  // 返回当前应输出的数据集（同步本地 / 异步实时），并缓存结果
  function ensureList() {
    if (!state.live) {
      var f = filtered();
      state.current = { list: f.list, protoCount: f.protoCount, meta: { live: false, apiUsed: false, note: '' } };
      return Promise.resolve(state.current);
    }
    var codes = selectedCodes().sort();
    var key = codes.join(',') + '|' + state.proto;
    if (state._liveKey === key && state.current.meta.live && state.current.meta.apiUsed) {
      return Promise.resolve(state.current);
    }
    var limit = apiLimit();
    var jobs = codes.map(function (c) {
      return fetchLiveFor(c, state.proto, limit)
        .then(function (res) { return { code: c, res: res, fallback: false }; })
        .catch(function () {
          var l = localFor(c, state.proto);
          return { code: c, res: { list: l.list, source: l.list.length, alive: l.list.length, apiOk: false }, fallback: true };
        });
    });
    return Promise.all(jobs).then(function (results) {
      var anyApi = results.some(function (r) { return r.res && r.res.apiOk; });
      var list = [], pc = { socks5: 0, http: 0, https: 0, socks4: 0 };
      var perRegion = [];
      if (!anyApi) {
        // 全部回退：按源数量比例分配名额，避免先点地区占满、后点地区看不到
        var dist = localDistributed(codes, state.proto, state.qty, state.dist);
        dist.list.forEach(function (x) { pc[x.proto]++; list.push(x); });
        perRegion = results.map(function (r) { return r.code + '(本地)'; });
      } else {
        results.forEach(function (r) {
          r.res.list.forEach(function (x) { pc[x.proto]++; list.push(x); });
          perRegion.push(r.code + (r.fallback ? '(本地)' : ' ' + r.res.alive + '/' + r.res.source));
        });
      }
      var note = anyApi
        ? '实时校验 ✅ ' + perRegion.join(' · ')
        : '⚠️ /api/proxies 不可用，已回退本地快照（未校验）';
      state._liveKey = key;
      state.current = { list: list, protoCount: pc, meta: { live: true, apiUsed: anyApi, fallback: !anyApi, note: note } };
      return state.current;
    });
  }

  async function renderPanel() {
    var codes = selectedCodes();
    var panel = $('panel');
    if (!codes.length) { panel.hidden = true; $('apiUrlBox').hidden = true; return; }
    panel.hidden = false;
    updateApiUrl();

    var my = ++state._gen;
    if (state.live) $('out').textContent = '正在实时校验存活代理…（约 20–30 秒）';
    var data = await ensureList();
    if (my !== state._gen) return; // 已被更新的请求取代

    var f = data;
    var av = availableCounts(codes, state.proto);
    var liveOk = state.live && data.meta.apiUsed; // 实时模式且 API 真的成功
    var avail = liveOk ? f.list.length : av.total;

    // 标题
    var names = codes.map(function (c) { return I18N.country(c) + ' ' + c; });
    $('panelTitle').textContent = names.length <= 3 ? '已选：' + names.join(' · ') : '已选 ' + names.length + ' 个地区';
    $('panelCount').textContent = nf(avail) + ' 条可用';

    // 协议计数
    var pc = liveOk ? f.protoCount : av.protoCount;
    Array.prototype.forEach.call($('protoChips').children, function (chip) {
      var p = chip.dataset.proto;
      var n = p === 'all' ? avail : pc[p];
      var label = PROTO_LABEL[p];
      if (p === 'socks4') label += ' <span class="tag">旧</span>';
      chip.innerHTML = label + ' <span class="chip-n">' + nf(n) + '</span>';
      chip.disabled = p !== 'all' && n === 0;
    });
    $('protoNote').textContent = state.proto === 'all' ? '四种协议合计' : '仅 ' + PROTO_LABEL[state.proto];

    // 数量（上限 50：免费档单次最多校验 50 个代理）
    var take = Math.min(state.qty, avail);
    $('qtyNote').textContent = state.qty > avail
      ? '可用不足，实际 ' + nf(take) + ' 条'
      : '输出 ' + nf(take) + ' 条 / 共 ' + nf(avail) + ' 条';

    // 地区分配方式（单选时无意义，隐藏）
    var distField = $('distField');
    if (distField) distField.hidden = codes.length < 2;
    var distNote = $('distNote');
    if (distNote) {
      if (codes.length < 2) distNote.textContent = '';
      else if (state.dist === 'balance') {
        var base = Math.floor(take / codes.length);
        distNote.textContent = '每个地区约 ' + base + ' 条';
      } else distNote.textContent = '按源数量比例';
    }

    // 格式
    $('fmtNote').textContent = { json: '含协议与归属字段', txt: '一行一条', csv: 'proxy,地区码,城市' }[state.fmt];

    // 正文
    var out = f.list.slice(0, take);
    var text = serialize(out, state.fmt);
    var bytes = new Blob([text]).size;

    var warn = '';
    if (take > BIG_WARN) warn = ' · 条数较多，预览已截断，建议直接下载';
    $('outSummary').textContent =
      '将输出 ' + nf(take) + ' 条 · ' + (bytes / 1024).toFixed(1) + ' KB · ' +
      PROTO_LABEL[state.proto] + ' · ' + state.fmt.toUpperCase() + warn;

    // 预览按「条」截断后再序列化，避免把 JSON 对象从中间切断
    var shown = Math.min(take, PREVIEW_ITEMS);
    var preview = serialize(out.slice(0, shown), state.fmt);
    if (take > shown) {
      preview += '\n\n… 其余 ' + nf(take - shown) + ' 条已省略，完整内容请点「下载」';
    }
    $('out').textContent = preview || '（当前筛选条件下没有代理）';
    $('liveNote').textContent = (data.meta && data.meta.note) || '';
    $('downloadBtn').disabled = take === 0;
    $('copyBtn').disabled = take === 0;
  }

  function serialize(list, fmt) {
    if (fmt === 'json') {
      return JSON.stringify(list.map(function (x) {
        var sep = x.proxy.indexOf('://');
        var addr = sep < 0 ? x.proxy : x.proxy.slice(sep + 3);
        var c = addr.lastIndexOf(':');
        return {
          proxy: x.proxy,
          protocol: x.proto,
          ip: c < 0 ? addr : addr.slice(0, c),
          port: c < 0 ? 0 : parseInt(addr.slice(c + 1), 10),
          geolocation: { country: x.country, city: x.city || 'Unknown' }
        };
      }), null, 2);
    }
    if (fmt === 'txt') {
      // 带上 #地区码 作为别名：粘贴进订阅生成器后，节点列表里能看出用的是哪个地区
      return list.map(function (x) {
        return x.country ? x.proxy + '#' + x.country : x.proxy;
      }).join('\n');
    }
    return list.map(function (x) {
      return x.proxy + ',' + x.country + ',' + (x.city || 'Unknown');
    }).join('\n');
  }

  function currentText() {
    var list = state.current.list;
    var take = Math.min(state.qty, list.length);
    return serialize(list.slice(0, take), state.fmt);
  }

  // 生成可直接填到 Socks2VLESS 等生成器的聚合 API URL
  function updateApiUrl() {
    var codes = selectedCodes().sort();
    var box = $('apiUrlBox');
    if (!codes.length) { box.hidden = true; return; }
    box.hidden = false;
    var fmt = state.fmt === 'csv' ? 'txt' : state.fmt; // API 暂不支持 csv
    var limit = apiLimit();
    var params = new URLSearchParams({
      protocol: state.proto,
      format: fmt,
      check: '1',
      limit: String(limit)
    });
    // region 用重复参数（?region=US&region=JP），不用逗号分隔。
    // 原因：逗号在 URL 里会被编码成 %2C，若订阅生成器再编码一次会变成 %252C 而失效。
    codes.forEach(function (c) { params.append('region', c); });
    // 多地区时才需要声明分配方式
    if (codes.length > 1) params.set('distribute', state.dist);
    // 不加 wait=1：订阅生成器（Socks2VLESS 等）通常只等 2~3 秒，
    // 走默认的「永不阻塞」模式——缓存命中就秒回，没命中也秒回原始列表并在后台校验。
    $('apiUrlInput').value = location.origin + '/api/proxies?' + params.toString();
  }

  function fileName() {
    var codes = selectedCodes().join('-').toLowerCase();
    var stamp = new Date().toISOString().slice(0, 16).replace(/[:T-]/g, '');
    return 'proxies_' + codes + '_' + state.proto + '_' + stamp + '.' + state.fmt;
  }

  function download() {
    var text = currentText();
    var mime = { json: 'application/json', txt: 'text/plain', csv: 'text/csv' }[state.fmt];
    var blob = new Blob(['﻿' + text], { type: mime + ';charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fileName();
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }

  function copy() {
    var text = currentText();
    var btn = $('copyBtn');
    var done = function () {
      btn.textContent = '已复制';
      setTimeout(function () { btn.textContent = '复制'; }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();

    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { btn.textContent = '复制失败'; }
      document.body.removeChild(ta);
    }
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindChips(containerId, attr, onPick) {
    var box = $(containerId);
    box.addEventListener('click', function (e) {
      var chip = e.target.closest('.chip');
      if (!chip || chip.disabled) return;
      Array.prototype.forEach.call(box.children, function (c) { c.classList.remove('active'); });
      chip.classList.add('active');
      onPick(chip.dataset[attr]);
      renderPanel();
    });
  }

  function init() {
    bindChips('protoChips', 'proto', function (v) { state.proto = v; });
    bindChips('fmtChips', 'fmt', function (v) { state.fmt = v; });
    bindChips('qtyChips', 'qty', function (v) { state.qty = parseInt(v, 10); });
    bindChips('distChips', 'dist', function (v) { state.dist = v; });

    $('search').addEventListener('input', renderGrid);
    $('sort').addEventListener('change', renderGrid);
    $('hideTiny').addEventListener('change', renderGrid);

    $('clearBtn').addEventListener('click', function () {
      state.selected = Object.create(null);
      Array.prototype.forEach.call(document.querySelectorAll('.card.on'), function (c) {
        c.classList.remove('on');
      });
      renderPanel();
      updateClearBtn();
    });

    $('liveToggle').addEventListener('change', function () {
      state.live = !!this.checked;
      state._liveKey = '';           // 切换模式后强制重新取数
      renderPanel();
    });

    $('refreshBtn').addEventListener('click', load);
    $('retryBtn').addEventListener('click', load);
    $('copyBtn').addEventListener('click', copy);
    $('downloadBtn').addEventListener('click', download);
    $('apiUrlCopyBtn').addEventListener('click', function () {
      var input = $('apiUrlInput');
      var url = input.value;
      if (!url) return;
      var btn = $('apiUrlCopyBtn');
      var done = function () {
        var t = btn.textContent;
        btn.textContent = '已复制';
        setTimeout(function () { btn.textContent = t; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () { fallback(); });
      } else fallback();
      function fallback() {
        input.select();
        try { document.execCommand('copy'); done(); } catch (e) {}
      }
    });
    $('customBtn').addEventListener('click', function () {
      var u = $('customUrl').value.trim().replace(/[?#].*$/, '');
      if (!u) return;
      state.customUrl = u.replace(/\/+$/, '').replace(/\/proxies\/all\/data\.csv$/i, '');
      load();
    });

    load();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else init();
})();
