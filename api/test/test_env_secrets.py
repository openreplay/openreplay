import importlib.util
import logging
from pathlib import Path

import pytest

# Load the module by path: the chalicelib.utils package imports SMTP code at import time.
_PATH = Path(__file__).resolve().parents[1] / "chalicelib" / "utils" / "env_secrets.py"
_spec = importlib.util.spec_from_file_location("env_secrets", _PATH)
env_secrets = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(env_secrets)

LONG = "x" * 64


@pytest.fixture(autouse=True)
def valid_env(monkeypatch):
    for name in env_secrets.MIN_LENGTHS:
        monkeypatch.delenv(name, raising=False)
    for name in env_secrets.REQUIRED:
        monkeypatch.setenv(name, LONG)


@pytest.mark.parametrize("name, value", [
    ("JWT_SECRET", "x" * 20),  # v1.28.0 installs: randAlphaNum 20
    ("ASSIST_KEY", "x" * 16),  # dedicated terraform: length 16
    ("S3_SECRET", "x" * 5),  # optional secret, set but short
])
def test_short_secret_warns_and_starts(monkeypatch, caplog, name, value):
    monkeypatch.setenv(name, value)
    with caplog.at_level(logging.WARNING):
        env_secrets.check()
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert any(name in r.getMessage() and "too short" in r.getMessage() for r in warnings)


@pytest.mark.parametrize("value", [None, ""])
def test_missing_required_secret_fails(monkeypatch, value):
    if value is None:
        monkeypatch.delenv("JWT_SECRET")
    else:
        monkeypatch.setenv("JWT_SECRET", value)
    with pytest.raises(env_secrets.SecretError, match="JWT_SECRET"):
        env_secrets.check()


def test_valid_secrets_give_no_warning(caplog):
    with caplog.at_level(logging.WARNING):
        env_secrets.check()
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
