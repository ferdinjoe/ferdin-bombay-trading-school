"""A stdlib HTTP server for the one-page desk. No FastAPI, no Streamlit, no build step.

Three promises, all tested:

* loopback by default, and the page is the only thing that can ask for data — so the desk cannot
  become a server on the office network by accident;
* a route answers from `web.api` or it does not exist. Nothing here reads SQL directly, which is
  what keeps the browser and the CLI telling the same story;
* a second double-click is harmless: the port is already answered, so the launcher says so and the
  tab opens the server that is already running.
"""
from __future__ import annotations

import json
import socket
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

from app.config.settings import Settings
from app.core.errors import ConfigError, ProviderError, QuantPlatformError
from app.core.logs import get_logger
from web import api

log = get_logger("web.server")

STATIC_DIR = Path(__file__).resolve().parent / "static"
MAX_BODY = 64 * 1024
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml",
         ".ico": "image/x-icon"}


class Routes:
    """Path -> handler. Registered in one table so an unlisted path cannot be reached by guessing."""

    def __init__(self) -> None:
        self.get: dict[str, Callable[[dict[str, str]], Any]] = {}
        self.post: dict[str, Callable[[dict[str, Any]], Any]] = {}

    def add_get(self, path: str, handler: Callable[[dict[str, str]], Any]) -> None:
        self.get[path] = handler

    def add_post(self, path: str, handler: Callable[[dict[str, Any]], Any]) -> None:
        self.post[path] = handler


def build_routes(settings: Settings) -> Routes:
    routes = Routes()
    routes.add_get("/api/health", lambda q: {"ok": True, "database": str(settings.paths.database)})
    routes.add_get("/api/overview", lambda q: api.overview(settings))
    routes.add_get("/api/probe", lambda q: api.probe(settings))
    routes.add_get("/api/instruments", lambda q: {"instruments": api.instruments(settings)})
    routes.add_get("/api/tape", lambda q: api.tape(
        settings, q["instrument"], days=int(q.get("days", 180)), interval=q.get("interval", "1d")))
    routes.add_get("/api/quality", lambda q: api.quality(settings, limit=int(q.get("limit", 40))))
    routes.add_get("/api/issues", lambda q: {"issues": api.issues(
        settings, limit=int(q.get("limit", 60)), run_id=q.get("run") or None)})
    routes.add_get("/api/runs", lambda q: {"runs": api.runs(settings, limit=int(q.get("limit", 25)))})
    routes.add_get("/api/calendar", lambda q: api.calendar(
        settings, exchange=q.get("exchange", "NSE"), days=int(q.get("days", 40))))
    routes.add_get("/api/holdings", lambda q: api.book(
        settings, account=q.get("account") or None, as_of=q.get("as_of") or None))
    routes.add_get("/api/actions", lambda q: {"actions": api.ACTIONS})
    routes.add_post("/api/action", lambda body: api.run_action(
        settings, str(body.get("action") or ""), body.get("params") or {}))
    return routes


class DeskHandler(BaseHTTPRequestHandler):
    server_version = "QuantPlatform/0.1"
    routes: Routes = Routes()          # replaced by make_server
    settings: Settings = Settings.load()

    # ------------------------------------------------------------------ verbs
    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler spelling
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = {k: v[-1] for k, v in parse_qs(parsed.query).items()}
        if path in ("/", "/index.html"):
            return self._send_file(STATIC_DIR / "index.html")
        if path.startswith("/static/"):
            return self._send_static(path[len("/static/"):])
        handler = self.routes.get.get(path)
        if handler is None:
            return self._json(404, {"error": {"message": f"no route {path}",
                                              "routes": sorted(self.routes.get)}})
        return self._call(handler, query)

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._json(400, {"error": {"message": "bad Content-Length"}})
        handler = self.routes.post.get(path)
        if handler is None:
            self._drain(length)
            return self._json(404, {"error": {"message": f"no POST route {path}"}})
        if length <= 0 or length > MAX_BODY:
            return self._json(400, {"error": {"message": f"body must be 1..{MAX_BODY} bytes"}})
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            return self._json(400, {"error": {"message": f"body is not JSON: {exc}"}})
        if not isinstance(body, dict):
            return self._json(400, {"error": {"message": "body must be a JSON object"}})
        return self._call(handler, body)

    def _drain(self, length: int) -> None:
        """Read a body this request will not use. Hanging up before the client finishes writing
        turns a clean 404 into a connection abort, which the browser reports as a dead desk."""
        remaining = min(max(length, 0), MAX_BODY)
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 8192))
            if not chunk:
                break
            remaining -= len(chunk)

    # ------------------------------------------------------------------ plumbing
    def _call(self, handler, argument) -> None:
        try:
            payload = handler(argument)
        except (ConfigError, ProviderError, ValueError) as exc:
            # A bad argument is the caller's mistake, whatever form it arrived in - a refused action
            # name, a path outside the project, or ?days=abc typed into the address bar.
            log.warning("refused: %s", exc)
            return self._json(400, {"error": {"type": type(exc).__name__, "message": str(exc)}})
        except LookupError as exc:
            return self._json(404, {"error": {"type": type(exc).__name__, "message": str(exc)}})
        except OSError as exc:
            return self._json(503, {"error": {"type": type(exc).__name__, "message": str(exc)}})
        except QuantPlatformError as exc:
            return self._json(500, {"error": {"type": type(exc).__name__, "message": str(exc)}})
        except Exception as exc:  # a traceback belongs in the log, not in the page
            log.exception("route failed")
            return self._json(500, {"error": {"type": type(exc).__name__,
                                              "message": f"{exc}; see the server log"}})
        self._json(200, payload)

    def _json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, default=str, indent=1).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _send_static(self, relative: str) -> None:
        """Serve one file from web/static, and refuse anything that climbs out of it."""
        candidate = (STATIC_DIR / relative).resolve()
        if candidate != STATIC_DIR and STATIC_DIR not in candidate.parents:
            return self._json(403, {"error": {"message": f"{relative} is outside web/static"}})
        if not candidate.is_file():
            return self._json(404, {"error": {"message": f"{relative} is not in web/static"}})
        return self._send_file(candidate)

    def _send_file(self, path: Path) -> None:
        if not path.is_file():
            return self._json(404, {"error": {"message": f"{path.name} does not exist"}})
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", TYPES.get(path.suffix.lower(), "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - stdlib spelling
        log.debug("http %s %s", self.address_string(), format % args)


def make_server(settings: Settings, host: str | None = None, port: int | None = None,
                routes: Routes | None = None) -> ThreadingHTTPServer:
    handler = type("BoundDeskHandler", (DeskHandler,), {
        "routes": routes or build_routes(settings), "settings": settings})
    # `port or settings.web.port` would silently replace the legitimate port 0 - "give me any free
    # port", which the tests use - with the configured desk port, and the test would then drive
    # whichever desk was already listening there.
    address = (host if host is not None else settings.web.host,
               port if port is not None else settings.web.port)
    try:
        return ThreadingHTTPServer(address, handler)
    except OSError as exc:
        raise OSError(f"cannot bind {address[0]}:{address[1]} - {exc}") from exc


def port_is_live(host: str, port: int, timeout: float = 0.4) -> bool:
    """Is something already answering there? Used to make a second launch a no-op, not an error."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def serve(settings: Settings | None = None, *, host: str | None = None, port: int | None = None,
          open_browser: bool | None = None, block: bool = True) -> int:
    """Start the desk. Returns the exit code when ``block`` is False, else runs until interrupted."""
    settings = settings or Settings.load()
    bind_host = host if host is not None else settings.web.host
    bind_port = port if port is not None else settings.web.port
    if port_is_live(bind_host, bind_port):
        print(f"the desk is already serving http://{bind_host}:{bind_port}/ - nothing to start")
        if open_browser if open_browser is not None else settings.web.open_browser:
            webbrowser.open(f"http://{bind_host}:{bind_port}/")
        return 0
    server = make_server(settings, bind_host, bind_port)
    url = f"http://{bind_host}:{bind_port}/"
    print(f"quant platform desk  ->  {url}")
    print(f"  database {settings.paths.database}")
    print("  Ctrl-C here, or close this window, to stop the desk.")
    if open_browser if open_browser is not None else settings.web.open_browser:
        # The timer fires 0.2s after the socket is already bound, which is how the tab and the
        # listening port stay in step without a second process polling for readiness.
        threading.Timer(0.2, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")
    finally:
        server.server_close()
    return 0
