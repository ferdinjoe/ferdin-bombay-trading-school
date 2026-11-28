-- Phase 1 storage. SQLite because it needs no service to start and every number below can be
-- opened with a tool that is already on this machine.
--
-- Rules the schema enforces rather than the code hoping for:
--   * a bar is keyed by (instrument, interval, session_date) so a re-run updates instead of duplicating;
--   * every observation carries the provider and the raw response it came from (provenance);
--   * nothing is stored for a session that no provider reported - there is no default price column;
--   * index membership is a dated record, not a list, so survivorship bias can be undone later.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migration (
    version     INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    applied_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS instrument (
    id               TEXT PRIMARY KEY,          -- MARKET:EXCHANGE:SYMBOL
    market           TEXT NOT NULL,
    exchange         TEXT NOT NULL,
    symbol           TEXT NOT NULL,
    provider_symbol  TEXT NOT NULL,
    name             TEXT,
    currency         TEXT NOT NULL,
    instrument_type  TEXT NOT NULL,             -- EQUITY | INDEX | CURRENCY | ETF
    timezone         TEXT NOT NULL,
    isin             TEXT,
    series           TEXT,                      -- NSE series tag (EQ, BE, ...)
    industry         TEXT,
    lot_size         REAL,
    face_value       REAL,
    listed_on        TEXT,                      -- ISO date, NULL when the exchange does not say
    universe_code    TEXT,                      -- last seed universe it arrived on
    local_code       TEXT,                      -- BSE numeric script code, NSE symbol for a BSE row, ...
    active           INTEGER NOT NULL DEFAULT 1,
    first_seen_at    TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    provenance       TEXT                       -- JSON: which provider last described this row
);
CREATE INDEX IF NOT EXISTS instrument_exchange ON instrument(exchange, active);
CREATE INDEX IF NOT EXISTS instrument_symbol ON instrument(symbol);

CREATE TABLE IF NOT EXISTS universe (
    code          TEXT PRIMARY KEY,
    name          TEXT,
    market        TEXT,
    description   TEXT,
    source_url    TEXT,
    retrieved_at  TEXT,
    member_count  INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL
);

-- Point-in-time membership. effective_to stays NULL while a name is in the index; a later run that
-- no longer sees it closes the record instead of deleting it, which is how the platform builds its
-- own history of who was in the index on a given day.
CREATE TABLE IF NOT EXISTS universe_member (
    universe       TEXT NOT NULL,
    instrument_id  TEXT NOT NULL REFERENCES instrument(id),
    effective_from TEXT NOT NULL,
    effective_to   TEXT,
    source_url     TEXT,
    first_seen_at  TEXT NOT NULL,
    last_seen_at   TEXT NOT NULL,
    PRIMARY KEY (universe, instrument_id, effective_from)
);
CREATE INDEX IF NOT EXISTS member_lookup ON universe_member(universe, effective_to);

CREATE TABLE IF NOT EXISTS raw_response (
    id            TEXT PRIMARY KEY,             -- short(sha256(body))
    provider      TEXT NOT NULL,
    endpoint      TEXT NOT NULL,
    params_json   TEXT,
    http_status   INTEGER,
    bytes         INTEGER,
    sha256        TEXT NOT NULL,
    path          TEXT NOT NULL,
    fetched_at    TEXT NOT NULL,
    transport     TEXT
);
CREATE INDEX IF NOT EXISTS raw_provider_time ON raw_response(provider, fetched_at);

CREATE TABLE IF NOT EXISTS bar (
    instrument_id  TEXT NOT NULL REFERENCES instrument(id),
    interval       TEXT NOT NULL,
    session_date   TEXT NOT NULL,               -- exchange-local trading day
    session_start  TEXT,                        -- ISO timestamp of the bar open, exchange clock
    open           REAL,
    high           REAL,
    low            REAL,
    close          REAL,
    adj_close      REAL,                        -- NULL unless the provider actually published one
    volume         REAL,                        -- NULL means "not reported", never zero
    turnover       REAL,                        -- traded value in the instrument currency, when given
    currency       TEXT NOT NULL,
    provider       TEXT NOT NULL,
    raw_id         TEXT REFERENCES raw_response(id),
    quality        INTEGER NOT NULL DEFAULT 0,  -- 0 clean, 1 warning, 2 error (kept, never dropped silently)
    quality_codes  TEXT,
    ingested_at    TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    PRIMARY KEY (instrument_id, interval, session_date)
);
CREATE INDEX IF NOT EXISTS bar_session ON bar(interval, session_date);
CREATE INDEX IF NOT EXISTS bar_provider ON bar(provider, ingested_at);

CREATE TABLE IF NOT EXISTS corporate_action (
    instrument_id      TEXT NOT NULL REFERENCES instrument(id),
    action_type        TEXT NOT NULL,           -- dividend | split | bonus
    ex_date            TEXT NOT NULL,           -- exchange-local effective day
    amount             REAL,                    -- per share, instrument currency (dividend)
    ratio_numerator    REAL,
    ratio_denominator  REAL,
    currency           TEXT,
    provider           TEXT NOT NULL,
    raw_id             TEXT REFERENCES raw_response(id),
    observed_at        TEXT NOT NULL,
    PRIMARY KEY (instrument_id, action_type, ex_date)
);

CREATE TABLE IF NOT EXISTS fx_rate (
    base_ccy       TEXT NOT NULL,
    quote_ccy      TEXT NOT NULL,
    session_date   TEXT NOT NULL,
    rate           REAL NOT NULL,
    provider       TEXT NOT NULL,
    raw_id         TEXT REFERENCES raw_response(id),
    ingested_at    TEXT NOT NULL,
    PRIMARY KEY (base_ccy, quote_ccy, session_date)
);

-- Long form on purpose: a fixed column list would silently drop every metric a provider knows
-- and this schema does not, and as_of_date is what makes a point-in-time fundamentals query possible.
CREATE TABLE IF NOT EXISTS fundamental_fact (
    instrument_id  TEXT NOT NULL REFERENCES instrument(id),
    metric         TEXT NOT NULL,
    as_of_date     TEXT NOT NULL,               -- period end or announcement date the value describes
    available_at   TEXT NOT NULL,               -- when the platform could first have known it
    value          REAL,
    unit           TEXT,
    provider       TEXT NOT NULL,
    raw_id         TEXT REFERENCES raw_response(id),
    PRIMARY KEY (instrument_id, metric, as_of_date)
);
CREATE INDEX IF NOT EXISTS fact_asof ON fundamental_fact(metric, as_of_date);

-- The trading calendar is learned from what providers actually published; a hard-coded holiday
-- list would be a claim about a market this platform has not verified.
CREATE TABLE IF NOT EXISTS observed_session (
    exchange      TEXT NOT NULL,
    session_date  TEXT NOT NULL,
    instruments   INTEGER NOT NULL,
    first_seen_at TEXT NOT NULL,
    PRIMARY KEY (exchange, session_date)
);

-- What the owner of this machine says they hold. User-declared, never inferred from a price series,
-- and one row per (instrument, account) so a re-import states the position as it stands rather than
-- appending a history. average_cost stays NULL when the owner does not know it: the platform will
-- print a holding with no cost basis, but it will not invent one.
CREATE TABLE IF NOT EXISTS holding (
    instrument_id  TEXT NOT NULL REFERENCES instrument(id),
    account        TEXT NOT NULL DEFAULT 'primary',   -- the owner's own label for where it is held
    quantity       REAL NOT NULL,
    average_cost   REAL,                              -- per unit, in the instrument currency
    currency       TEXT NOT NULL,                     -- copied from the instrument row, never typed freely
    opened_on      TEXT,                              -- ISO date the position was first taken, when known
    source         TEXT NOT NULL,                     -- manual | csv
    note           TEXT,
    recorded_at    TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    PRIMARY KEY (instrument_id, account)
);
CREATE INDEX IF NOT EXISTS holding_account ON holding(account);

CREATE TABLE IF NOT EXISTS ingest_run (
    id                 TEXT PRIMARY KEY,
    kind               TEXT NOT NULL,
    status             TEXT NOT NULL,            -- running | completed | partial | failed
    started_at         TEXT NOT NULL,
    finished_at        TEXT,
    provider           TEXT,
    config_fingerprint TEXT,
    params_json        TEXT,
    counts_json        TEXT,
    error              TEXT
);

CREATE TABLE IF NOT EXISTS data_quality_issue (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id         TEXT REFERENCES ingest_run(id),
    instrument_id  TEXT,
    session_date   TEXT,
    code           TEXT NOT NULL,
    severity       TEXT NOT NULL,                -- error | warning | info
    detail_json    TEXT,
    created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS issue_run ON data_quality_issue(run_id, severity);
CREATE INDEX IF NOT EXISTS issue_instrument ON data_quality_issue(instrument_id, code);
