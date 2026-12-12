"""NDJSON adapter for Bear's pinned public-web browser. No Bear files are written."""
import argparse
import asyncio
import contextlib
import json
import http.client
import ipaddress
from pathlib import Path
import sys
import ssl
from urllib.parse import urlsplit, urlunsplit

def parse_proxy(value):
    if not value:
        return None
    url = urlsplit(value)
    if (url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port
            or url.username is not None or url.password is not None
            or url.path not in ("", "/") or url.query or url.fragment):
        raise ValueError("The browser proxy must be an explicit loopback HTTP proxy")
    return (url.hostname, url.port)


def proxy_request(proxy, url, address, method, headers, max_bytes):
    """CONNECT a validated literal public IP, with the original origin's TLS identity."""
    parsed = urlsplit(url)
    numeric = ipaddress.ip_address(address)
    if not numeric.is_global or numeric.is_multicast:
        raise ValueError("Nonpublic proxy target")
    origin_port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if origin_port not in (80, 443) or method not in ("GET", "HEAD"):
        raise ValueError("Unsupported proxy route")
    host = f"[{numeric}]" if numeric.version == 6 else str(numeric)

    class PinnedTunnel(http.client.HTTPConnection):
        def connect(self):
            super().connect()  # HTTPConnection establishes the preconfigured numeric CONNECT.
            if parsed.scheme == "https":
                self.sock = ssl.create_default_context().wrap_socket(self.sock, server_hostname=parsed.hostname)

    with contextlib.closing(PinnedTunnel(*proxy, timeout=4)) as client:
        client.set_tunnel(host, origin_port)
        target = urlunsplit(("", "", parsed.path or "/", parsed.query, ""))
        permitted = {"accept", "accept-language", "origin", "referer", "user-agent"}
        forwarded = {key: val for key, val in headers.items() if key.lower() in permitted}
        forwarded.update({"Host": parsed.netloc, "Accept-Encoding": "identity", "Connection": "close"})
        client.request(method, target, headers=forwarded)
        with contextlib.closing(client.getresponse()) as response:
            response_headers = {key.lower(): value for key, value in response.getheaders()}
            redirect = response.status in {301, 302, 303, 307, 308}
            if not redirect and response_headers.get("content-encoding", "identity").lower() != "identity":
                raise ValueError("Proxy response used unsupported compression")
            body = b"" if redirect else response.read(max_bytes + 1)
            if len(body) > max_bytes:
                raise ValueError("Proxy response size limit exceeded")
            return response.status, response_headers, body


async def run(library_path, proxy):
    sys.path.insert(0, str(library_path))
    from bear_agent.web_browser import BrowserTurn, _browser_url
    from bear_agent.web import UnsafeURL, public_addresses

    class PublicBrowserTurn(BrowserTurn):
        async def _request(self, url, method, headers):
            if proxy is None:
                return await super()._request(url, method, headers)
            async with self.fetch_slots:
                if self.requests >= 192 or self.bytes_left <= 0:
                    self.resource_limit_reached = True
                    raise UnsafeURL("本轮网页资源超出限额")
                self.requests += 1
                addresses = await public_addresses(url, self.resolver)
                limit = min(self.bytes_left, 4 * 1024 * 1024)
                for address in addresses[:4]:
                    try:
                        response = await asyncio.to_thread(proxy_request, proxy, url, address, method, headers, limit)
                    except (OSError, http.client.HTTPException):
                        continue
                    self.bytes_left -= len(response[2])
                    if self.bytes_left < 0:
                        self.resource_limit_reached = True
                        raise UnsafeURL("本轮网页资源超出限额")
                    return response
                raise UnsafeURL("无法通过已配置代理访问已校验的公网地址")

    browser = None
    try:
        while line := await asyncio.to_thread(sys.stdin.readline, 16385):
            if len(line) > 16384 or not line.endswith("\n"):
                raise ValueError("Invalid browser worker frame")
            req = json.loads(line)
            action = req["action"]
            try:
                if action == "open":
                    if browser is not None:
                        await browser.close()
                    url = _browser_url(req["url"])
                    browser = PublicBrowserTurn([{"source_id": "visible-link", "url": url}],
                                          is_visible=lambda source: source == "visible-link")
                    output = await browser.execute({"action": "open", "source_id": "visible-link", "url": url})
                elif browser is not None and action == "read":
                    output = await browser.execute({"action": "read"})
                elif browser is not None and action == "click":
                    output = await browser.execute({"action": "click", "control_id": req["control_id"]})
                else:
                    raise ValueError("No current browser session")
            except (PermissionError, ValueError, OSError, KeyError, ModuleNotFoundError):
                output = {"status": "unavailable", "reason": "浏览器请求被拒绝或运行条件不可用"}
            print(json.dumps(output, ensure_ascii=True), flush=True)
    finally:
        if browser is not None:
            with contextlib.suppress(Exception):
                await browser.close()


def check_runtime(library, proxy):
    """Inspect local imports, never launch Chromium or request a URL."""
    from importlib.metadata import PackageNotFoundError, version
    from inspect import iscoroutinefunction, signature
    sys.path.insert(0, str(library))
    report = {"ready": False, "reason": "dependencies", "versions": {"python": sys.version.split()[0]}}
    versions = report["versions"]
    pins = dict(line.strip().split("==", 1) for line in
                Path(__file__).with_name("requirements-browser.txt").read_text(encoding="utf-8").splitlines()
                if line.strip() and not line.startswith("#"))
    for name in pins:
        try:
            versions[name] = version(name)
        except PackageNotFoundError:
            versions[name] = "missing"
    report["pinned"] = all(versions[k] == v for k, v in pins.items())
    if "missing" in versions.values():
        return report
    try:
        report["reason"] = "proxy"
        parse_proxy(proxy)
        report["reason"] = "imports"
        import bear_agent
        from bear_agent import web_browser, web
        from playwright.async_api import BrowserContext, async_playwright
        versions["bear"] = getattr(bear_agent, "__version__", "unknown")
        report["reason"] = "contract"
        if any(not Path(m.__file__).resolve().is_relative_to(library) for m in (web, web_browser)):
            return report
        turn = web_browser.BrowserTurn
        signature(turn).bind([], is_visible=lambda _: False)
        signature(turn._request).bind(None, "", "GET", {})
        if not all(iscoroutinefunction(fn) for fn in (turn._request, turn.execute, turn.close, web.public_addresses)):
            return report
        if not all(callable(fn) for fn in (web_browser._browser_url, web.UnsafeURL, async_playwright, BrowserContext.route_web_socket)):
            return report
    except Exception:
        return report
    return {**report, "ready": True, "reason": "ok"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--library", type=Path, required=True)
    parser.add_argument("--proxy", default="")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    library = args.library.resolve(strict=True)
    if not (library / "bear_agent/web_browser.py").is_file():
        raise ValueError("Browser runtime library unavailable")
    if args.check:
        print(json.dumps(check_runtime(library, args.proxy)))
        return
    asyncio.run(run(library, parse_proxy(args.proxy)))


if __name__ == "__main__":
    main()
