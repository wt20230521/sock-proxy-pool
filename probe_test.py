"""抽样测试 proxifly 列表里 SOCKS5 代理的真实可用率（纯标准库，无需依赖）。"""
import json, socket, struct, sys, threading, urllib.request
from concurrent.futures import ThreadPoolExecutor

SRC = sys.argv[1] if len(sys.argv) > 1 else \
    "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/CN/data.json"
N = int(sys.argv[2]) if len(sys.argv) > 2 else 40
TIMEOUT = 6

data = json.load(urllib.request.urlopen(SRC, timeout=30))
cands = [x for x in data if x["protocol"] in ("socks5", "socks4")][:N]


def socks5_handshake(ip, port, timeout=TIMEOUT):
    """完成 SOCKS5 握手，返回是否成功 + 耗时(ms)。"""
    import time
    t0 = time.time()
    s = socket.create_connection((ip, port), timeout=timeout)
    try:
        s.sendall(b"\x05\x01\x00")
        if s.recv(2) != b"\x05\x00":
            return False, 0
        # CONNECT 到 example.com:80
        s.sendall(b"\x05\x01\x00\x03" + bytes([len(b"example.com")]) + b"example.com" + struct.pack(">H", 80))
        r = s.recv(10)
        ok = len(r) >= 2 and r[1] == 0x00
        return ok, int((time.time() - t0) * 1000)
    finally:
        s.close()


def check(item):
    try:
        ok, ms = socks5_handshake(item["ip"], item["port"])
        return item["proxy"], ok, ms
    except Exception as e:
        return item["proxy"], False, f"{type(e).__name__}"


with ThreadPoolExecutor(max_workers=20) as ex:
    results = list(ex.map(check, cands))

alive = [r for r in results if r[1] is True]
print(f"抽样 {len(results)} 条 -> 存活 {len(alive)} 条，可用率 {len(alive)/len(results)*100:.1f}%")
lat = sorted(r[2] for r in alive if isinstance(r[2], int))
if lat:
    print(f"延迟(ms): 最快 {lat[0]} / 中位 {lat[len(lat)//2]} / 最慢 {lat[-1]}")
print("\n存活样例:")
for p, ok, ms in alive[:10]:
    print("  ", p, f"{ms}ms")
