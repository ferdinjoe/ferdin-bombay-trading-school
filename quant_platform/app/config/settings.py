"""Configuration: defaults in code, overrides in config/settings.toml, secrets in the environment.

Nothing reads os.environ anywhere else, and no key is ever written to the database, the logs or
the raw archive. A run records a config fingerprint so two results can be told apart later.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import tomllib
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.core.errors import ConfigError
from app.core.ids import stable_hash

PROJECT_ROOT = Path(__file__).resolve().parents[2]


def load_env_file(path: Path | None = None, override: bool = False) -> dict[str, str]:
    """Parse a .env file into os.environ. Only KEY=VALUE lines; comments and blanks ignored."""
    source = path or (PROJECT_ROOT / ".env")
    loaded: dict[str, str] = {}
    if not source.exists():
        return loaded
    for raw_line in source.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if not key:
            continue
        loaded[key] = value
        if override or key not in os.environ:
            os.environ[key] = value
    return loaded


class PathSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    root: Path = PROJECT_ROOT
    raw_dirname: str = "data/raw"
    processed_dirname: str = "data/processed"
    features_dirname: str = "data/features"
    models_dirname: str = "data/models"
    logs_dirname: str = "data/logs"
    seed_dirname: str = "data/seed"
    db_filename: str = "quant.sqlite3"

    @property
    def raw(self) -> Path:
        return self.root / self.raw_dirname

    @property
    def processed(self) -> Path:
        return self.root / self.processed_dirname

    @property
    def features(self) -> Path:
        return self.root / self.features_dirname

    @property
    def models(self) -> Path:
        return self.root / self.models_dirname

    @property
    def logs(self) -> Path:
        return self.root / self.logs_dirname

    @property
    def seed(self) -> Path:
        return self.root / self.seed_dirname

    @property
    def database(self) -> Path:
        return self.root / "data" / self.db_filename


class HttpSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    timeout_s: float = 20.0
    max_attempts: int = 3
    backoff_s: float = 0.8
    min_interval_s: float = 0.25
    per_minute: int = 60
    impersonate: str = "chrome"


class ValidationSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    """Thresholds only. A validator that cannot be tuned per market is a validator people disable."""

    max_daily_move_pct: float = 25.0          # |close/prev_close - 1| above this is flagged
    max_intraday_range_pct: float = 40.0      # (high-low)/close above this is flagged
    stale_session_limit: int = 10             # trading days since the last stored bar
    max_calendar_gap: int = 5                 # missing weekdays inside a series before it is an error
    min_volume_nonzero_ratio: float = 0.5     # share of sessions that must carry volume


class IngestSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    universes: tuple[str, ...] = ("NIFTY50", "SENSEX", "SP500", "STI", "INDICES", "FX")
    lookback_days: int = 730                  # hourly history stops short of this; daily does not
    interval: str = "1d"
    max_instruments: int = 60                 # a bounded default: one free relay survives 60 calls, not 5000
    provider_order: tuple[str, ...] = ("yahoo", "nse_archive", "fixture")


class ProviderSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    yahoo_base_url: str = "https://query1.finance.yahoo.com/v8/finance/chart/"
    yahoo_fundamentals_enabled: bool = True
    nse_archive_base_url: str = "https://nsearchives.nseindia.com/content/"
    alpha_vantage_base_url: str = "https://www.alphavantage.co/query"
    alpha_vantage_api_key: str = ""           # only ever populated from ALPHAVANTAGE_API_KEY
    sec_base_url: str = "https://www.sec.gov/files/"
    # SEC fair access asks for a company name and an admin contact in the User-Agent. The default names
    # this tool honestly and nothing else; set QP__PROVIDERS__SEC_USER_AGENT before rebuilding the seed
    # from a shared or high-volume machine. It is never sent by a quote read, only by the seed builder.
    sec_user_agent: str = "quant-platform/0.1 (research seed builder; contact not configured)"
    fixture_dir: str = "tests/fixtures"
    store_raw: bool = True


class WebSettings(BaseModel):
    """Where the browser tab is served from. Loopback by default: this is a desk, not a website."""

    model_config = ConfigDict(extra="forbid")
    host: str = "127.0.0.1"
    port: int = 8961                          # clear of the desk's 8931 and the lectures' 8952
    open_browser: bool = True
    recent_limit: int = 40                    # how many rows the tables read before paging is real


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    app_name: str = "quant_platform"
    version: str = "0.1.0"
    log_level: str = "INFO"
    base_currency: str = "INR"
    paths: PathSettings = Field(default_factory=PathSettings)
    http: HttpSettings = Field(default_factory=HttpSettings)
    validation: ValidationSettings = Field(default_factory=ValidationSettings)
    ingest: IngestSettings = Field(default_factory=IngestSettings)
    providers: ProviderSettings = Field(default_factory=ProviderSettings)
    web: WebSettings = Field(default_factory=WebSettings)

    @property
    def url(self) -> str:
        return f"http://{self.web.host}:{self.web.port}/"

    @property
    def config_fingerprint(self) -> str:
        return stable_hash(
            [
                self.version,
                self.base_currency,
                self.http.model_dump(),
                self.validation.model_dump(),
                self.ingest.model_dump(),
                {k: v for k, v in self.providers.model_dump().items() if "api_key" not in k},
            ]
        )

    @classmethod
    def load(cls, config_path: Path | None = None, env_file: Path | None = None) -> "Settings":
        load_env_file(env_file)
        source = config_path or (PROJECT_ROOT / "config" / "settings.toml")
        data: dict[str, Any] = {}
        if source.exists():
            try:
                data = tomllib.loads(source.read_text(encoding="utf-8"))
            except tomllib.TOMLDecodeError as exc:
                raise ConfigError(f"{source} is not valid TOML: {exc}") from exc
        data = _apply_env_overrides(data)
        # No re-stamping of paths.root here: it defaults to PROJECT_ROOT in the model, and forcing it
        # after the overrides would silently discard a configured or QP__PATHS__ROOT relocated root.
        providers = data.setdefault("providers", {})
        key = os.environ.get("ALPHAVANTAGE_API_KEY", "").strip()
        if key:
            providers["alpha_vantage_api_key"] = key
        try:
            return cls.model_validate(data)
        except ValidationError as exc:
            raise ConfigError(f"invalid configuration: {exc}") from exc


def _apply_env_overrides(data: dict[str, Any]) -> dict[str, Any]:
    """Maps QP__SECTION__FIELD onto a nested model and QP__FIELD onto a top-level scalar.

    A ``QP__`` key that names nothing is an error rather than a silent no-op: an override that is
    quietly ignored is worse than a failed start, because the run looks configured when it is not.
    """
    top_level = set(Settings.model_fields)
    sections = {name: f.annotation for name, f in Settings.model_fields.items()
                if isinstance(f.annotation, type) and issubclass(f.annotation, BaseModel)}
    for env_key, env_value in sorted(os.environ.items()):
        if not env_key.startswith("QP__") or not env_key[4:].strip("_"):
            continue
        parts = [p.lower() for p in env_key[4:].strip("_").split("__") if p]
        if parts[0] in sections:
            section, field = parts[0], "_".join(parts[1:])
            if not field:
                raise ConfigError(f"{env_key} names a whole section; name a field, e.g. {env_key}_FIELD")
            known = set(sections[section].model_fields)
            if field not in known:
                # The models forbid extra keys, so an unknown field would otherwise die later as a pydantic
                # error about the section - true, but it does not say which key the operator typed.
                raise ConfigError(f"{env_key} names no field of [{section}]. "
                                  f"{section} has: {', '.join(sorted(known))}")
            target = data.setdefault(section, {})
            if not isinstance(target, dict):
                raise ConfigError(f"{env_key} cannot override {section!r}, which is not a section")
            target[field] = _coerce(env_value, target.get(field))
            continue
        flat = "_".join(parts)
        if flat not in top_level:
            raise ConfigError(f"{env_key} matches no setting; top level: {', '.join(sorted(top_level))}")
        data[flat] = _coerce(env_value, data.get(flat))
    return data


def _coerce(text: str, existing: Any) -> Any:
    stripped = text.strip()
    if isinstance(existing, bool) or stripped.lower() in ("true", "false"):
        return stripped.lower() in ("1", "true", "yes", "on")
    if isinstance(existing, int) or (stripped.lstrip("-").isdigit()):
        try:
            return int(stripped)
        except ValueError:
            pass
    if isinstance(existing, float):
        try:
            return float(stripped)
        except ValueError:
            pass
    if "," in stripped or isinstance(existing, (list, tuple)):
        return [part.strip() for part in stripped.split(",") if part.strip()]
    return stripped
