"""A real socket, real HTTP, and the desk's own promises.

These tests drive ``web.server`` the way the browser tab does - over ``http://127.0.0.1`` on an
ephemeral port - because the parts that only exist in a server (path handling, body limits, status
codes, static files) cannot be proven by calling the Python functions directly. Nothing here reaches
a vendor: the one job that is run through ``POST /api/action`` is the offline replay.
"""
from __future__ import annotations

import json
import socket
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import closing
from pathlib import Path

from app.config.settings import PathSettings, Settings
from database import repository
from ingestion.models import Instrument
from web import api, server

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests" / "fixtures"
SEED = ROOT / "data" / "seed"


class HttpDesk(unittest.TestCase):
    """One server per test, on a port the operating system picks."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        settings = Settings.load()
        self.settings = settings.model_copy(update={
            "paths": PathSettings(root=self.tmp, seed_dirname=str(SEED)),
            "providers": settings.providers.model_copy(update={"fixture_dir": str(FIXTURES)}),
        })
        self.httpd = server.make_server(self.settings, "127.0.0.1", 0)
        self.port = self.httpd.server_address[1]
        thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (self.httpd.shutdown(), self.httpd.server_close(),
                                 thread.join(timeout=10)))
        self.assertTrue(server.port_is_live("127.0.0.1", self.port),
                        "a desk nobody can reach is not a desk")
        # The canary: whoever answers this port must be the server this test just built, because a
        # test that joins somebody else's desk writes its fixtures into somebody else's database.
        status, health = self.get("/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(Path(health["database"]), self.settings.paths.database,
                         f"port {self.port} is answering with a different desk's database")

    # ------------------------------------------------------------------ helpers
    def get(self, path: str):
        return self.request("GET", path)

    def post(self, path: str, payload):
        body = payload if isinstance(payload, (bytes, str)) else json.dumps(payload)
        return self.request("POST", path, body)

    def request(self, method: str, path: str, body=None):
        url = f"http://127.0.0.1:{self.port}{path}"
        data = None
        headers = {"Accept": "application/json"}
        if body is not None:
            data = body.encode("utf-8") if isinstance(body, str) else body
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.status, self.decode(response.read(), response.headers)
        except urllib.error.HTTPError as error:
            return error.code, self.decode(error.read(), error.headers)

    def decode(self, raw: bytes, headers):
        if "json" in (headers.get("Content-Type") or ""):
            return json.loads(raw.decode("utf-8"))
        return raw.decode("utf-8", "replace")

    def raw(self, request_line: bytes) -> str:
        """Send a request line urllib would normalise away, so traversal is really tested."""
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            sock.sendall(request_line + b"\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            chunks = []
            while True:
                piece = sock.recv(4096)
                if not piece:
                    break
                chunks.append(piece)
        return b"".join(chunks).decode("utf-8", "replace")

    def replay(self):
        status, payload = self.post("/api/action", {"action": "replay_tapes"})
        self.assertEqual(status, 200, payload)
        return payload


class PageTests(HttpDesk):
    def test_the_root_path_hands_over_the_desk_and_its_two_assets(self):
        status, page = self.get("/")
        self.assertEqual(status, 200)
        self.assertIn("<title>Quant Platform", page)
        self.assertIn('data-tab="tape"', page)
        self.assertIn('data-tab="book"', page)
        self.assertIn('id="pane-book"', page)
        for asset in ("app.js", "style.css"):
            code, body = self.get(f"/static/{asset}")
            self.assertEqual(code, 200, asset)
            self.assertTrue(len(body) > 500, asset)

    def test_a_missing_asset_is_a_404_rather_than_the_html_page_answering_every_url(self):
        status, payload = self.get("/static/not_there.js")
        self.assertEqual(status, 404)
        self.assertIn("not in web/static", payload["error"]["message"])

    def test_a_path_that_climbs_out_of_web_static_is_refused_before_the_file_is_opened(self):
        for attempt in (b"GET /static/../../main.py HTTP/1.1",
                        b"GET /static/../../../Windows/win.ini HTTP/1.1"):
            with self.subTest(attempt=attempt):
                response = self.raw(attempt)
                self.assertIn("403", response.splitlines()[0], response.splitlines()[0])
                self.assertNotIn("Traceback", response)

    def test_an_escaped_traversal_is_refused_or_missing_but_never_serves_a_source_file(self):
        # urllib folds ".." away client-side, so this goes out as literal percent-encoded segments.
        response = self.raw(b"GET /static/%2e%2e/%2e%2e/main.py HTTP/1.1")
        self.assertNotIn("200", response.splitlines()[0], response.splitlines()[0])
        self.assertNotIn("argparse", response, "main.py must not leak through the static route")


class ApiReadTests(HttpDesk):
    def test_an_empty_machine_answers_with_the_first_run_state_not_a_fault(self):
        status, payload = self.get("/api/overview")
        self.assertEqual(status, 200)
        self.assertFalse(payload["ready"])
        self.assertEqual(payload["hint"], api.FIRST_RUN)
        for path in ("/api/instruments", "/api/runs", "/api/issues", "/api/quality"):
            with self.subTest(path=path):
                code, body = self.get(path)
                self.assertEqual(code, 200, body)

    def test_a_read_route_that_needs_a_database_reports_the_same_state_as_the_overview(self):
        status, payload = self.get("/api/tape?instrument=IN:NSE:RELIANCE")
        self.assertEqual(status, 400, payload)
        self.assertEqual(payload["error"]["type"], "ConfigError")
        self.assertIn("nothing stored yet", payload["error"]["message"])

    def test_a_tape_is_served_by_id_and_a_stranger_is_a_404(self):
        self.replay()
        listed = self.get("/api/instruments")[1]["instruments"]
        ident = sorted(row["id"] for row in listed)[0]
        status, tape = self.get(f"/api/tape?instrument={ident}&days=400")
        self.assertEqual(status, 200)
        self.assertEqual(tape["instrument"]["id"], ident)
        self.assertTrue(tape["bars"])
        code, missing = self.get("/api/tape?instrument=IN:NSE:NOTSTORED")
        self.assertEqual(code, 404, missing)
        self.assertEqual(missing["error"]["type"], "LookupError")

    def test_an_unlisted_path_is_a_404_that_prints_the_table_it_was_checked_against(self):
        status, payload = self.get("/api/secrets")
        self.assertEqual(status, 404)
        self.assertIn("/api/overview", payload["error"]["routes"])
        self.assertNotIn("/api/action", payload["error"]["routes"], "GET routes list GET routes")

    def test_the_calendar_route_answers_for_either_indian_venue(self):
        self.replay()
        for exchange in ("NSE", "BSE"):
            status, payload = self.get(f"/api/calendar?exchange={exchange}&days=400")
            self.assertEqual(status, 200, payload)
            self.assertEqual(payload["exchange"], exchange)
            self.assertTrue(payload["sessions"], exchange)

    def test_the_health_route_names_the_database_the_server_is_actually_reading(self):
        status, payload = self.get("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(Path(payload["database"]), self.settings.paths.database)


class ActionRouteTests(HttpDesk):
    def test_the_page_is_told_which_jobs_exist_and_cannot_invent_one(self):
        status, payload = self.get("/api/actions")
        self.assertEqual(status, 200)
        self.assertEqual(set(payload["actions"]), set(api.ACTIONS))
        code, refusal = self.post("/api/action", {"action": "drop_table_bar"})
        self.assertEqual(code, 400, refusal)
        self.assertIn("unknown action", refusal["error"]["message"])

    def test_an_offline_replay_through_the_endpoint_fills_every_read_route(self):
        manifest = self.replay()
        self.assertEqual(manifest["exit_code"], 0, manifest)
        self.assertEqual(manifest["providers"],
                         {"fixture": manifest["counts"]["instruments_stored"]})
        overview = self.get("/api/overview")[1]
        self.assertTrue(overview["ready"])
        self.assertEqual(overview["counts"]["bar"], manifest["counts"]["bars_stored"])
        self.assertEqual(overview["latest_run"]["id"], manifest["run_id"])

    def test_the_validate_job_runs_over_stored_rows_and_returns_the_console_verdict(self):
        self.replay()
        status, verdict = self.post("/api/action", {"action": "validate", "params": {"days": 400}})
        self.assertEqual(status, 200, verdict)
        self.assertTrue(verdict["reports"])
        self.assertIsInstance(verdict["totals"], dict)

    def test_a_job_missing_its_arguments_is_refused_without_touching_a_vendor(self):
        status, payload = self.post("/api/action", {"action": "ingest_symbols", "params": {}})
        self.assertEqual(status, 400, payload)
        self.assertIn("needs symbols", payload["error"]["message"])

    def test_a_manual_tape_is_ingested_by_a_relative_path_only(self):
        status, manifest = self.post("/api/action", {"action": "manual_csv",
                                                    "params": {"file": "tests/fixtures/sample_bars.csv"}})
        self.assertEqual(status, 200, manifest)
        self.assertEqual(manifest["counts"]["bars_stored"], 36)
        code, escape = self.post("/api/action", {"action": "manual_csv",
                                                "params": {"file": "../../Windows/win.ini"}})
        self.assertEqual(code, 400, escape)
        self.assertIn("outside the project root", escape["error"]["message"])

    def test_migrate_through_the_endpoint_creates_the_database_the_page_then_reads(self):
        status, result = self.post("/api/action", {"action": "migrate"})
        self.assertEqual(status, 200, result)
        self.assertTrue(self.settings.paths.database.exists())
        self.assertTrue(self.get("/api/overview")[1]["ready"])


class HoldingsRouteTests(HttpDesk):
    """The owner's book over real HTTP: a read that never fetches, three writes that never invent."""

    def test_the_book_route_answers_the_first_run_state_without_a_database(self):
        status, payload = self.get("/api/holdings")
        self.assertEqual(status, 200, payload)
        self.assertFalse(payload["ready"])
        self.assertEqual(payload["rows"], [])
        self.assertEqual(payload["totals"]["positions"], 0)
        self.assertIn("instrument,", payload["template"][0], "the tab must show the header it expects")

    def test_a_declared_position_is_served_marked_from_the_replayed_tape(self):
        self.replay()
        code, answer = self.post("/api/action", {"action": "holding_set", "params": {
            "instrument": "NSE:RELIANCE", "quantity": "25", "average_cost": "1240.50"}})
        self.assertEqual(code, 200, answer)
        self.assertEqual(answer["status"], "new")
        self.assertEqual(answer["position"]["instrument"], "IN:NSE:RELIANCE")
        self.assertIsNotNone(answer["mark"]["mark"], "a replayed tape must price a position on it")
        status, book = self.get("/api/holdings")
        self.assertEqual(status, 200)
        self.assertEqual(len(book["rows"]), 1)
        row = book["rows"][0]
        self.assertEqual(row["mark"], answer["mark"]["mark"])
        self.assertEqual(row["value"], round(25 * row["mark"], 2))
        self.assertEqual(book["totals"]["priced"], 1)
        self.assertEqual(book["totals"]["excluded"], [])
        self.assertEqual([a["account"] for a in book["accounts"]], ["primary"])
        self.assertEqual(self.get("/api/overview")[1]["counts"]["holding"], 1)

    def test_an_ambiguous_bare_name_is_a_400_that_names_the_two_venues(self):
        self.replay()
        # The recorded tapes hold RELIANCE on NSE only, so the BSE twin is stored the way a live
        # ingest would store it: the refusal under test is about two venues, not about two fixtures.
        with closing(api.connect(self.settings, write=True)) as connection:
            repository.upsert_instrument(connection, Instrument(
                market="IN", exchange="BSE", symbol="RELIANCE", currency="INR",
                provider_symbol="RELIANCE.BO", name="Reliance Industries Limited"))
        code, refusal = self.post("/api/action", {"action": "holding_set", "params": {
            "instrument": "RELIANCE", "quantity": "10"}})
        self.assertEqual(code, 400, refusal)
        self.assertEqual(refusal["error"]["type"], "ConfigError")
        self.assertIn("more than one venue", refusal["error"]["message"])
        self.assertIn("IN:BSE:RELIANCE", refusal["error"]["message"])
        self.assertIn("IN:NSE:RELIANCE", refusal["error"]["message"])

    def test_a_name_the_repository_has_never_seen_is_refused_not_minted(self):
        self.replay()
        code, refusal = self.post("/api/action", {"action": "holding_set", "params": {
            "instrument": "NSE:NOTSTORED", "quantity": "10"}})
        self.assertEqual(code, 404, refusal)
        self.assertEqual(refusal["error"]["type"], "LookupError")

    def test_a_positions_file_outside_the_project_is_refused_before_it_is_opened(self):
        self.replay()
        code, refusal = self.post("/api/action", {"action": "holding_import", "params": {
            "file": str(Path(self.tmp) / "elsewhere.csv")}})
        self.assertEqual(code, 400, refusal)
        self.assertIn("outside the project root", refusal["error"]["message"])

    def test_the_shipped_template_imports_to_nothing_and_says_why(self):
        self.replay()
        code, answer = self.post("/api/action", {"action": "holding_import", "params": {
            "file": "data/seed/positions_template.csv"}})
        self.assertEqual(code, 200, answer)
        self.assertEqual(answer["positions_stored"], 0, answer["applied"])
        self.assertEqual(len(answer["refused"]), 2)
        self.assertTrue(all(row["code"] == "LookupError" for row in answer["refused"]),
                        answer["refused"])
        runs = self.get("/api/runs?limit=5")[1]["runs"]
        holdings_run = next(row for row in runs if row["kind"] == "holdings")
        self.assertEqual(holdings_run["status"], "partial")

    def test_a_foreign_position_uses_a_stored_rate_and_one_without_a_rate_is_named_not_guessed(self):
        self.replay()
        # USD->INR is in the recordings, SGD->INR is not: the book must add the first and refuse the
        # second, because a total that quietly marked a Singapore lot at 1.00 would be invented.
        for instrument in ("AAPL", "D05"):
            code, answer = self.post("/api/action", {"action": "holding_set", "params": {
                "instrument": f"{instrument}", "quantity": "10", "average_cost": "100"}})
            self.assertEqual(code, 200, answer)
        book = self.get("/api/holdings")[1]
        rows = {row["instrument"]: row for row in book["rows"]}
        usd = rows["US:NASDAQ:AAPL"]
        self.assertEqual(usd["fx"]["direction"], "direct")
        self.assertAlmostEqual(usd["value_base"], round(usd["value"] * usd["fx"]["rate"], 2))
        sgd = rows["SG:SGX:D05"]
        self.assertIsNone(sgd["fx"])
        self.assertIsNone(sgd["value_base"])
        self.assertEqual(book["totals"]["priced"], 1)
        self.assertEqual([x["instrument"] for x in book["totals"]["excluded"]], ["SG:SGX:D05"])
        self.assertIn("no stored SGD->INR rate", book["totals"]["excluded"][0]["why"])

    def test_an_account_filter_and_a_bad_date_are_answered_the_way_the_tab_can_use_them(self):
        self.replay()
        for account in ("primary", "huf"):
            code, answer = self.post("/api/action", {"action": "holding_set", "params": {
                "instrument": "NSE:RELIANCE", "quantity": "10", "account": account}})
            self.assertEqual(code, 200, answer)
        book = self.get("/api/holdings")[1]
        self.assertEqual(len(book["rows"]), 2)
        self.assertEqual([a["account"] for a in book["accounts"]], ["huf", "primary"])
        self.assertEqual({a["positions"] for a in book["accounts"]}, {1, 1})
        filtered = self.get("/api/holdings?account=huf")[1]
        self.assertEqual(len(filtered["rows"]), 1)
        self.assertEqual(filtered["rows"][0]["account"], "huf")
        self.assertEqual(filtered["totals"]["positions"], 1)
        code, refusal = self.get("/api/holdings?as_of=not-a-date")
        self.assertEqual(code, 400, refusal)

    def test_an_old_database_is_a_state_the_reader_can_act_on_not_a_server_fault(self):
        self.replay()
        with closing(api.connect(self.settings, write=True)) as connection:
            connection.execute("DROP TABLE holding")
        status, payload = self.get("/api/holdings")
        self.assertEqual(status, 200, payload)
        self.assertFalse(payload["ready"])
        self.assertIn("Migrate schema", payload["hint"])
        self.assertEqual(payload["rows"], [])
        code, answer = self.post("/api/action", {"action": "migrate"})
        self.assertEqual(code, 200, answer)
        book = self.get("/api/holdings")[1]
        self.assertTrue(book["ready"], book)

    def test_a_forgetting_leaves_the_tape_alone(self):
        self.replay()
        self.post("/api/action", {"action": "holding_set", "params": {
            "instrument": "NSE:RELIANCE", "quantity": "25"}})
        before = self.get("/api/overview")[1]["counts"]["bar"]
        code, answer = self.post("/api/action", {"action": "holding_remove", "params": {
            "instrument": "NSE:RELIANCE"}})
        self.assertEqual(code, 200, answer)
        self.assertEqual(answer["status"], "removed")
        self.assertEqual(self.get("/api/holdings")[1]["rows"], [])
        self.assertEqual(self.get("/api/overview")[1]["counts"]["bar"], before,
                         "forgetting a position must not touch the market's data")


class BodyTests(HttpDesk):
    def test_a_post_without_a_body_is_a_400_not_a_crash(self):
        response = self.raw(b"POST /api/action HTTP/1.1")
        self.assertIn("400", response.splitlines()[0])

    def test_a_body_larger_than_the_limit_is_refused_without_being_read(self):
        # Only the headers go out. If the desk answers 400 without waiting for the body, the limit
        # is a gate on the request line rather than a buffer it fills first.
        request = (f"POST /api/action HTTP/1.1\r\n"
                   f"Content-Type: application/json\r\n"
                   f"Content-Length: {server.MAX_BODY + 1}").encode()
        response = self.raw(request)
        self.assertIn("400", response.splitlines()[0], response.splitlines()[0])
        self.assertIn(str(server.MAX_BODY), response)

    def test_a_body_that_is_not_a_json_object_is_refused_by_kind(self):
        status, payload = self.post("/api/action", "[1, 2, 3]")
        self.assertEqual(status, 400, payload)
        self.assertIn("must be a JSON object", payload["error"]["message"])

    def test_a_body_that_is_not_json_at_all_is_refused_rather_than_half_parsed(self):
        status, payload = self.post("/api/action", "{not json")
        self.assertEqual(status, 400, payload)
        self.assertIn("not JSON", payload["error"]["message"])

    def test_a_get_only_route_refuses_the_post_verb(self):
        status, payload = self.post("/api/health", {"action": "migrate"})
        self.assertEqual(status, 404, payload)
        self.assertIn("no POST route", payload["error"]["message"])

    def test_the_server_never_lets_a_python_traceback_into_the_page(self):
        # /api/tape with a non-numeric days is a ValueError, which is mapped, not printed.
        status, payload = self.get("/api/tape?instrument=IN:NSE:RELIANCE&days=abc")
        self.assertEqual(status, 400, payload)
        self.assertNotIn("Traceback", json.dumps(payload))


class PortTests(unittest.TestCase):
    def test_asking_for_a_free_port_does_not_silently_take_the_configured_one(self):
        # ``port or settings.web.port`` reads 0 as "not given" on a desk port of 8961, which once
        # made a test drive whatever desk was already listening and write into the real database.
        settings = Settings.load()
        httpd = server.make_server(settings, "127.0.0.1", 0)
        self.addCleanup(httpd.server_close)
        port = httpd.server_address[1]
        self.assertNotEqual(port, settings.web.port)
        self.assertGreater(port, 1024)

    def test_a_port_nobody_is_listening_on_reads_as_dead(self):
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        self.assertFalse(server.port_is_live("127.0.0.1", port))

    def test_the_configured_port_is_clear_of_the_structure_desk_and_the_lectures(self):
        settings = Settings.load()
        self.assertNotIn(settings.web.port, (8931, 8952))
        self.assertTrue(settings.web.host.startswith("127."),
                        "a research desk on this machine must not bind a routable address by default")

    def test_the_cli_exposes_serve_with_the_overrides_the_launcher_needs(self):
        import main as cli

        args = cli.build_parser().parse_args(["serve", "--port", "8999", "--no-browser"])
        self.assertEqual(args.command, "serve")
        self.assertEqual(args.port, 8999)
        self.assertTrue(args.no_browser)
        self.assertTrue(callable(cli.command_serve))


if __name__ == "__main__":
    unittest.main()
