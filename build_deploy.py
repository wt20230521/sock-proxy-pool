#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成 Cloudflare 部署包。用法：

    python build_deploy.py

产物命名与部署方式一一对应（都在 deploy/ 下）：

  1. pages-dragdrop/   + pages-dragdrop.zip
     → Cloudflare **Pages 拖拽上传**。内含 _worker.js（Pages 硬性约定文件名，不可改）。
       ZIP 只能拖拽部署，Wrangler 不吃 zip。

  2. pages-wrangler/   + pages-wrangler.zip（zip 仅供留存，Wrangler 请用目录）
     → Cloudflare **Pages + Wrangler CLI**。内含 functions/api/proxies.js。
       npx wrangler pages deploy deploy/pages-wrangler --project-name=sock-proxy-pool

  3. worker.js
     → Cloudflare **Workers「复制粘贴代码」**。仅 API、不含静态站。
       Dashboard → Workers → Create → Edit code → 粘贴本文件 → Deploy。

说明：_worker.js / worker.js 均由 functions/api/proxies.js 原样拼接入口生成，
      源码改动后重跑本脚本即可同步。
"""
import pathlib
import shutil
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent
OUT = ROOT / 'deploy'
ASSETS = ['app.js', 'i18n.js', 'style.css']

# 追加到 proxies.js 尾部，构成 _worker.js（Pages 高级模式）
WORKER_TAIL = '''

/* ============================================================
 * Pages 高级模式入口（_worker.js）
 * ------------------------------------------------------------
 * 为什么需要这个文件：
 *   Cloudflare Pages 的「拖拽上传」不编译 functions/ 目录（官方限制），
 *   拖拽后 /api/proxies 会 404；但 _worker.js 拖拽与 Wrangler 都支持。
 *   故此处把 API 与静态站合并到单文件：
 *     /api/proxies  -> 代理池 API（上面导出的 onRequest）
 *     其他路径      -> 静态资源（Pages 自动注入的 ASSETS binding）
 * ============================================================ */
export default {
  async fetch(request, env, ctx) {
    let path = '';
    try {
      path = new URL(request.url).pathname.replace(/\\/+$/, '');
    } catch (e) { /* ignore */ }

    if (path === '/api/proxies') {
      return onRequest({ request, env, ctx });
    }

    // 其余请求回退到静态资源（index.html / assets/*）
    if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Static assets unavailable (ASSETS binding missing).', {
      status: 500,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
};
'''

# 纯 Worker 版（Workers 复制粘贴部署用）：只处理 API，不带静态站
WORKER_API_ONLY_TAIL = '''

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

    const path = url.pathname.replace(/\\/+$/, '');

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
      ].join('\\n');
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
'''


def copy_site(dst: pathlib.Path):
    """复制静态站：index.html + assets/"""
    dst.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / 'index.html', dst / 'index.html')
    (dst / 'assets').mkdir(exist_ok=True)
    for name in ASSETS:
        shutil.copy2(ROOT / 'assets' / name, dst / 'assets' / name)


def zip_dir(src: pathlib.Path, zpath: pathlib.Path):
    """打包目录，保证 index.html 位于 zip 根目录"""
    if zpath.exists():
        zpath.unlink()
    with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED) as z:
        for f in sorted(src.rglob('*')):
            if f.is_file():
                z.write(f, f.relative_to(src).as_posix())


def main():
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)

    proxies_src = (ROOT / 'functions' / 'api' / 'proxies.js').read_text(encoding='utf-8')

    # 1) Pages + Wrangler 版（functions/ 结构）
    d1 = OUT / 'pages-wrangler'
    copy_site(d1)
    (d1 / 'functions' / 'api').mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / 'functions' / 'api' / 'proxies.js', d1 / 'functions' / 'api' / 'proxies.js')
    zip_dir(d1, OUT / 'pages-wrangler.zip')

    # 2) Pages 拖拽版（_worker.js；文件名由 Pages 约定，不可更改）
    d2 = OUT / 'pages-dragdrop'
    copy_site(d2)
    (d2 / '_worker.js').write_text(proxies_src + WORKER_TAIL, encoding='utf-8')
    zip_dir(d2, OUT / 'pages-dragdrop.zip')

    # 3) Workers 复制粘贴版（纯 API，不含静态站）
    (OUT / 'worker.js').write_text(
        proxies_src + WORKER_API_ONLY_TAIL, encoding='utf-8')

    # 附一份说明文档到 deploy/ 根目录（不打进 zip，避免上传多余静态文件）
    readme = ROOT / 'README.md'
    if readme.exists():
        shutil.copy2(readme, OUT / 'README.md')

    print('已生成部署产物（文件名 = 部署方式）：')
    print('  1) deploy/pages-wrangler/   + pages-wrangler.zip   → Pages + Wrangler CLI')
    print('  2) deploy/pages-dragdrop/   + pages-dragdrop.zip   → Pages 拖拽上传  ★推荐')
    print('  3) deploy/worker.js                                → Workers 复制粘贴（仅 API）')
    print()
    for z in ['pages-wrangler.zip', 'pages-dragdrop.zip']:
        p = OUT / z
        print(f'  {z}: {p.stat().st_size / 1024:.1f} KB')


if __name__ == '__main__':
    main()
