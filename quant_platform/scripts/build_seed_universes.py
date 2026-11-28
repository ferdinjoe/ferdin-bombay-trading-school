"""Build the vendored universe CSVs.

Run:  python scripts/build_seed_universes.py [--out data/seed/universe.csv] [--no-master]

Sources, and what each one is trusted for, measured from this machine on 2026-11-18:

| source                                   | answer     | used for                          |
|------------------------------------------|------------|-----------------------------------|
| nsearchives.nseindia.com (NSE official)  | 200 CSV    | NSE listing, Nifty 50/Next 50/100/200, sectoral |
| www.sec.gov (regulator's own file)       | 200 JSON   | the venue of every US row, and the NYSE/Nasdaq listing |
| api.nasdaq.com (Nasdaq official)         | 200 JSON   | Nasdaq-100 constituents           |
| en.wikipedia.org                         | 200 HTML   | S&P 500, SENSEX (with BSE codes), STI |
| www.nseindia.com/api                     | 403/503    | not used                          |
| api.bseindia.com                         | anti-bot   | not used; BSE coverage comes from Yahoo .BO |

The Wikipedia S&P 500 table has no exchange column, and never did on this page revision: an earlier build
defaulted every constituent to Nasdaq and stamped 343 NYSE names with an exchange that does not list them.
The SEC file is now the only thing that decides a US venue, and a US name the SEC does not place on the NYSE
or Nasdaq is left out by name in the log instead of being guessed. SEC fair access asks for a declared
User-Agent with a contact: `providers.sec_user_agent` carries it, and the default sends no contact details.

Every row keeps its source URL and retrieval timestamp: a universe is a snapshot, and a later
phase has to be able to say which snapshot a result came from.
"""
from __future__ import annotations

import argparse
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Mapping

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.config.settings import Settings                          # noqa: E402
from app.core.http import HttpClient                               # noqa: E402
from app.core.logs import get_logger, setup_logging                # noqa: E402
from ingestion.models import InstrumentType, UniverseRow           # noqa: E402
from ingestion.providers.nse_archive import NSE_INDEX_FILES, NseArchiveProvider  # noqa: E402
from ingestion.universes import SEED_COLUMNS, write_seed           # noqa: E402

log = get_logger("seed")
TICKER = re.compile(r"^[A-Z0-9][A-Z0-9_.\-&$^]{0,11}$")
WIKI = "https://en.wikipedia.org/wiki/"
NASDAQ100_API = "https://api.nasdaq.com/api/quote/list-type/nasdaq100"
SEC_LISTING_FILE = "company_tickers_exchange.json"
# The SEC spells its venue column for itself; these are the codes markets.py routes.
SEC_VENUES = {"NYSE": "NYSE", "NASDAQ": "NASDAQ"}


def now_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def is_ticker(value: str) -> bool:
    """A real ticker, not a footnote marker or a 'BSE: RELIANCE' label."""
    return bool(TICKER.match(value.strip())) and " " not in value and ":" not in value


def sec_key(symbol: str) -> str:
    """One key for BRK.B and BRK-B: the index tables and the regulator spell share classes apart."""
    return symbol.strip().upper().replace(".", "-")


def sec_listings(http: HttpClient, settings: Settings, log_lines: list[str]) -> dict[str, tuple[str, str, str]]:
    """ticker -> (exchange, company title, CIK) from the SEC's own registrant file.

    Only the two venues this platform routes are kept. OTC quotations and registrants with no listing
    are counted and named in the log rather than quietly stamped with an exchange they do not trade on.
    """
    url = settings.providers.sec_base_url.rstrip("/") + "/" + SEC_LISTING_FILE
    try:
        payload = http.get(url, provider="sec", headers={
            "Accept": "application/json", "User-Agent": settings.providers.sec_user_agent}).json()
    except Exception as exc:
        log_lines.append(f"SEC: {url} refused ({exc}) - no US row will carry a venue")
        return {}
    out: dict[str, tuple[str, str, str]] = {}
    left_out: dict[str, int] = {}
    for record in (payload or {}).get("data", []):
        if not isinstance(record, (list, tuple)) or len(record) < 4:
            continue
        cik, title, ticker, venue = str(record[0]), str(record[1]), str(record[2]), str(record[3])
        key = sec_key(ticker)
        exchange = SEC_VENUES.get(venue.strip().upper().replace(" ", ""))
        if exchange is None:
            left_out[venue.strip() or "unstated"] = left_out.get(venue.strip() or "unstated", 0) + 1
            continue
        if not is_ticker(key):
            continue
        out.setdefault(key, (exchange, " ".join(title.split()), cik))
    log_lines.append(
        f"SEC: {len(out)} tickers named on NYSE or Nasdaq; kept off the list by venue: "
        + (", ".join(f"{v}={n}" for v, n in sorted(left_out.items(), key=lambda kv: -kv[1])) or "none"))
    return out


def rows_from_nse(provider: NseArchiveProvider, log_lines: list[str],
                  include_master: bool = True) -> list[UniverseRow]:
    out: list[UniverseRow] = []
    for universe in sorted(NSE_INDEX_FILES):
        try:
            fetched = list(provider.fetch_universe(universe))
        except Exception as exc:
            log_lines.append(f"{universe}: not published at this path ({exc})")
            continue
        log_lines.append(f"{universe}: {len(fetched)} constituents from the exchange")
        out.extend(fetched)
    if include_master:
        try:
            master = list(provider.fetch_universe("NSE_LISTED"))
            log_lines.append(f"NSE_LISTED: {len(master)} companies on the exchange master file")
            out.extend(master)
        except Exception as exc:
            log_lines.append(f"NSE_LISTED: master file unavailable ({exc})")
    else:
        log_lines.append("NSE_LISTED: skipped by --no-master")
    return out


def table_of(html: str, min_rows: int = 3) -> list[list[list[str]]]:
    """Parse HTML tables with lxml: pandas.read_html's lxml flavour fails on this machine."""
    import lxml.html as lxml_html

    document = lxml_html.fromstring(html)
    tables: list[list[list[str]]] = []
    for element in document.iter("table"):
        rows: list[list[str]] = []
        for tr in element.xpath("./tr | ./tbody/tr | ./thead/tr"):
            cells: list[str] = []
            for cell in tr.xpath("./th | ./td"):
                for footnote in cell.xpath("./sup | ./span[contains(@class,'mw-ref')]"):
                    footnote.getparent().remove(footnote)
                cells.append(" ".join(cell.text_content().split()))
            if any(cells):
                rows.append(cells)
        if len(rows) >= min_rows:
            tables.append(rows)
    return tables


def as_mapping(rows: list[list[str]]) -> list[dict[str, str]]:
    """First row is the header; later rows are records. Duplicate headers get a numeric suffix."""
    header: list[str] = []
    for index, name in enumerate(rows[0]):
        base = name or f"col{index}"
        candidate, bump = base, 1
        while candidate in header:
            candidate, bump = f"{base} {bump}", bump + 1
        header.append(candidate)
    out: list[dict[str, str]] = []
    for row in rows[1:]:
        record = {header[i]: (row[i] if i < len(row) else "") for i in range(len(header))}
        if any(record.values()):
            out.append(record)
    return out


def pick(record: Mapping[str, str], *candidates: str) -> str:
    lowered = {key.lower().strip(): value.strip() for key, value in record.items()}
    for candidate in candidates:
        value = lowered.get(candidate.lower())
        if value:
            return value
    return ""


def wiki_records(http: HttpClient, page: str, log_lines: list[str]) -> list[dict[str, str]]:
    """Every table row on a Wikipedia page, flattened to header->cell mappings."""
    try:
        html = http.get(WIKI + page, headers={"Accept": "text/html"}, provider="wikipedia").text()
    except Exception as exc:
        log_lines.append(f"{page}: fetch failed ({exc})")
        return []
    records: list[dict[str, str]] = []
    for table in table_of(html):
        records.extend(as_mapping(table))
    log_lines.append(f"{page}: {len(records)} table rows parsed")
    return records


def rows_from_sp500(http: HttpClient, log_lines: list[str],
                    listings: Mapping[str, tuple[str, str, str]]) -> list[UniverseRow]:
    """The S&P 500 table, with its venue and its filing entity both checked against the SEC.

    The page has no exchange column, so the venue has to come from a source that states it; guessing
    NASDAQ for the whole index is what this script did before, and it minted 343 wrong instrument ids.
    """
    out: list[UniverseRow] = []
    unnamed: list[str] = []
    disagree: list[str] = []
    for record in wiki_records(http, "List_of_S%26P_500_companies", log_lines):
        symbol = pick(record, "Symbol", "Ticker").upper().split("[")[0].strip()
        if not is_ticker(symbol):
            continue
        entry = listings.get(sec_key(symbol))
        if entry is None:
            unnamed.append(symbol)
            continue
        exchange, _title, cik = entry
        # Both sources publish a CIK: if they disagree, this ticker names a different filing entity
        # than the regulator lists, and a stale identity is worse than a missing one.
        table_cik = pick(record, "CIK").lstrip("0")
        if table_cik and cik.lstrip("0") != table_cik:
            disagree.append(symbol)
            continue
        canonical = sec_key(symbol)          # Yahoo answers BRK-B and 404s on BRK.B
        out.append(UniverseRow(
            universe="SP500", market="US", exchange=exchange, symbol=canonical, provider_symbol=canonical,
            name=pick(record, "Security", "Company"), sector=pick(record, "GICS Sector"),
            local_code=pick(record, "CIK", "Founded"), source_url=WIKI + "List_of_S%26P_500_companies",
            retrieved_at=now_stamp(), currency="USD",
        ))
    log_lines.append(f"SP500: {len(out)} constituents whose venue the SEC states")
    if unnamed:
        log_lines.append(f"SP500: {len(unnamed)} left out, no NYSE or Nasdaq listing named for them "
                         f"({', '.join(unnamed[:6])})")
    if disagree:
        log_lines.append(f"SP500: {len(disagree)} left out, the CIK in the table disagrees with the SEC "
                         f"({', '.join(disagree[:6])})")
    return out


def rows_from_us_master(listings: Mapping[str, tuple[str, str, str]], log_lines: list[str],
                        source_url: str) -> list[UniverseRow]:
    """Every registrant the SEC names on the NYSE or Nasdaq: the US answer to the NSE master file.

    Index membership is not a universe - a seed built from indices can only ever find the names that
    are already famous, which is survivorship bias written into the data layer.
    """
    out = [
        UniverseRow(universe="US_LISTED", market="US", exchange=exchange, symbol=symbol,
                    provider_symbol=symbol, name=title, sector="", local_code=cik,
                    source_url=source_url, retrieved_at=now_stamp(), currency="USD")
        for symbol, (exchange, title, cik) in sorted(listings.items())
    ]
    log_lines.append(f"US_LISTED: {len(out)} companies on the SEC registrant file")
    return out


def rows_from_sensex(http: HttpClient, log_lines: list[str]) -> list[UniverseRow]:
    """Sensex 30, stored as BSE rows carrying the exchange's own numeric script code."""
    out: list[UniverseRow] = []
    for record in wiki_records(http, "BSE_SENSEX", log_lines):
        symbol = pick(record, "Symbol", "Ticker").upper().split(":")[-1].strip()
        if symbol.endswith(".BO"):
            symbol = symbol[: -len(".BO")]
        if not is_ticker(symbol):
            continue
        code = pick(record, "Ticker", "Symbol")
        script = re.search(r"\b(\d{6})\b", code)
        out.append(UniverseRow(
            universe="SENSEX", market="IN", exchange="BSE", symbol=symbol,
            provider_symbol=f"{symbol}.BO", name=pick(record, "Company", "Constituent"),
            sector=pick(record, "Industry", "Sector"),
            local_code=script.group(1) if script else "",
            source_url=WIKI + "BSE_SENSEX", retrieved_at=now_stamp(), currency="INR",
        ))
    log_lines.append(f"SENSEX: {len(out)} constituents (BSE rows; ingest expands India onto NSE too)")
    return out


def rows_from_sti(http: HttpClient, log_lines: list[str]) -> list[UniverseRow]:
    out: list[UniverseRow] = []
    for record in wiki_records(http, "Straits_Times_Index", log_lines):
        raw = pick(record, "Stock symbol", "Symbol", "Ticker").upper()
        symbol = raw.split(":")[-1].strip()
        if not is_ticker(symbol):
            continue
        out.append(UniverseRow(
            universe="STI", market="SG", exchange="SGX", symbol=symbol, provider_symbol=f"{symbol}.SI",
            name=pick(record, "Company", "Constituent"), sector=pick(record, "Sector"),
            local_code=pick(record, "Weight"), source_url=WIKI + "Straits_Times_Index",
            retrieved_at=now_stamp(), currency="SGD",
        ))
    log_lines.append(f"STI: {len(out)} constituents")
    return out


def rows_from_nasdaq100(http: HttpClient, log_lines: list[str]) -> list[UniverseRow]:
    """Nasdaq publishes the official list; this is the exchange speaking for its own index."""
    out: list[UniverseRow] = []
    try:
        payload: Mapping[str, Any] = http.get(NASDAQ100_API, provider="nasdaq", headers={
            "Accept": "application/json", "Referer": "https://www.nasdaq.com/"}).json()
        # Measured shape: data -> {totalrecords, data: {headers, rows: [...]}}.
        block = ((payload.get("data") or {}).get("data") or {}).get("rows") or []
    except Exception as exc:
        log_lines.append(f"NASDAQ100: api.nasdaq.com refused ({exc})")
        return out
    for record in block:
        symbol = str(record.get("symbol") or "").upper().strip()
        if not is_ticker(symbol):
            continue
        out.append(UniverseRow(
            universe="NASDAQ100", market="US", exchange="NASDAQ", symbol=symbol, provider_symbol=symbol,
            name=str(record.get("companyName") or "").strip(), sector="", local_code="",
            source_url=NASDAQ100_API, retrieved_at=now_stamp(), currency="USD",
        ))
    log_lines.append(f"NASDAQ100: {len(out)} constituents from the exchange")
    return out


def index_rows() -> list[UniverseRow]:
    entries = [
        ("IN", "NSE", "^NSEI", "Nifty 50"),
        ("IN", "NSE", "^NSEBANK", "Nifty Bank"),
        ("IN", "NSE", "^NIFTYIT", "Nifty IT"),
        ("IN", "BSE", "^BSESN", "BSE SENSEX"),
        ("US", "NASDAQ", "^IXIC", "Nasdaq Composite"),
        ("US", "NASDAQ", "^NDX", "Nasdaq-100"),
        ("US", "NYSE", "^DJI", "Dow Jones Industrial Average"),
        ("US", "NYSE", "^GSPC", "S&P 500"),
        ("US", "NYSE", "^NYA", "NYSE Composite"),
        ("SG", "SGX", "^STI", "Straits Times Index"),
    ]
    return [
        UniverseRow(universe="INDICES", market=market, exchange=exchange, symbol=symbol,
                    provider_symbol=symbol, name=name, sector="Index", instrument_type=InstrumentType.INDEX,
                    source_url="https://finance.yahoo.com/markets/indices/", retrieved_at=now_stamp(),
                    currency={"IN": "INR", "US": "USD", "SG": "SGD"}[market])
        for market, exchange, symbol, name in entries
    ]


def fx_rows() -> list[UniverseRow]:
    pairs = [("USD", "INR"), ("USD", "SGD"), ("USD", "MYR"), ("EUR", "USD"), ("GBP", "USD"), ("USD", "JPY")]
    return [
        UniverseRow(universe="FX", market="FX", exchange="FX", symbol=f"{base}{quote}",
                    provider_symbol=f"{base}{quote}=X", name=f"{base} against {quote}", sector="Currency",
                    instrument_type=InstrumentType.CURRENCY, currency=quote,
                    source_url="https://finance.yahoo.com/markets/currencies/", retrieved_at=now_stamp())
        for base, quote in pairs
    ]


def dedupe(rows: Iterable[UniverseRow]) -> list[UniverseRow]:
    seen: dict[tuple[str, str, str], UniverseRow] = {}
    for row in rows:
        key = (row.universe, row.exchange, row.symbol)
        if key in seen:
            continue
        seen[key] = row
    return list(seen.values())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", default=str(ROOT / "data" / "seed" / "universe.csv"))
    parser.add_argument("--no-master", action="store_true", help="skip the full NSE equity listing")
    parser.add_argument("--no-us-master", action="store_true",
                        help="skip the full SEC registrant listing, keeping only index members")
    parser.add_argument("--report", action="store_true", help="only summarise the CSV on disk")
    args = parser.parse_args()

    setup_logging("INFO")
    settings = Settings.load()
    http = HttpClient(timeout_s=settings.http.timeout_s, max_attempts=settings.http.max_attempts,
                      backoff_s=settings.http.backoff_s, min_interval_s=0.4, per_minute=40)
    log_lines: list[str] = []

    if args.report:
        _report(Path(args.out))
        return 0

    nse = NseArchiveProvider(settings, http=http)
    listings = sec_listings(http, settings, log_lines)
    rows: list[UniverseRow] = []
    rows.extend(rows_from_nse(nse, log_lines, include_master=not args.no_master))
    rows.extend(rows_from_sensex(http, log_lines))
    rows.extend(rows_from_sp500(http, log_lines, listings))
    rows.extend(rows_from_nasdaq100(http, log_lines))
    if not args.no_us_master:
        rows.extend(rows_from_us_master(listings, log_lines,
                                        settings.providers.sec_base_url.rstrip("/") + "/" + SEC_LISTING_FILE))
    else:
        log_lines.append("US_LISTED: skipped by --no-us-master")
    rows.extend(rows_from_sti(http, log_lines))
    rows.extend(index_rows())
    rows.extend(fx_rows())

    final = dedupe(rows)
    if not listings:
        # A seed without a US venue is not a smaller seed, it is a wrong one: the previous file on disk
        # has the names this run could not verify. Refuse, report, and leave it there.
        for line in log_lines:
            print("  -", line)
        log.error("the SEC venue file answered nothing, so no US row could be stamped; %s left untouched",
                  args.out)
        return 1
    path = write_seed(Path(args.out), final)
    print(f"wrote {path}: {len(final)} rows")
    _report(path)
    for line in log_lines:
        print("  -", line)
    return 0


def _report(path: Path) -> None:
    if not path.exists():
        print(f"{path} does not exist")
        return
    import csv

    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        rows = list(csv.DictReader(handle))
    by_universe: dict[str, dict[str, int]] = {}
    for row in rows:
        bucket = by_universe.setdefault(row["universe"], {})
        key = f"{row['market']}/{row['exchange']}"
        bucket[key] = bucket.get(key, 0) + 1
    print(f"{path}: {len(rows)} rows, columns={','.join(SEED_COLUMNS)}")
    for universe in sorted(by_universe):
        detail = ", ".join(f"{venue}={count}" for venue, count in sorted(by_universe[universe].items()))
        print(f"  {universe:14s} {detail}")


if __name__ == "__main__":
    sys.exit(main())
