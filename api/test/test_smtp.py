import importlib.util
import smtplib
import socket
import ssl
import threading
from pathlib import Path

import pytest

# Load the module by path: the chalicelib.utils package runs the SMTP check at import time.
_PATH = Path(__file__).resolve().parents[1] / "chalicelib" / "utils" / "smtp.py"


@pytest.fixture
def smtp(monkeypatch):
    monkeypatch.setenv("EMAIL_HOST", "smtp.example.com")
    monkeypatch.setenv("EMAIL_PORT", "587")
    monkeypatch.setenv("EMAIL_USE_SSL", "false")
    monkeypatch.setenv("EMAIL_SSL_KEY", "")
    monkeypatch.setenv("EMAIL_SSL_CERT", "")
    # has_smtp() caches its result in module globals, so every test gets a fresh module
    spec = importlib.util.spec_from_file_location("smtp_under_test", _PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _raise(error):
    def f(*args, **kwargs):
        raise error

    return f


def test_unresolvable_host_disables_smtp(monkeypatch, smtp):
    error = socket.gaierror(socket.EAI_NONAME, "Name or service not known")
    monkeypatch.setattr(socket.socket, "connect_ex", _raise(error))
    assert smtp.has_smtp() is False
    assert smtp.SMTP_ERROR is error


@pytest.mark.parametrize("port", ["99999", "smtp", ""])
def test_invalid_port_disables_smtp(monkeypatch, smtp, port):
    monkeypatch.setenv("EMAIL_HOST", "127.0.0.1")  # no name lookup, the port alone is wrong
    monkeypatch.setenv("EMAIL_PORT", port)
    assert smtp.has_smtp() is False
    assert isinstance(smtp.SMTP_ERROR, (OverflowError, ValueError))


@pytest.mark.parametrize("use_ssl", ["false", "true"])
def test_silent_server_disables_smtp(monkeypatch, smtp, use_ssl):
    # EMAIL_USE_SSL=false on port 465: the server waits for the client, so it never sends a greeting
    with socket.create_server(("127.0.0.1", 0)) as server:
        hang_up = threading.Timer(10, server.close)  # without a time limit in the check, fail instead of hanging
        hang_up.start()
        monkeypatch.setenv("EMAIL_HOST", "127.0.0.1")
        monkeypatch.setenv("EMAIL_PORT", str(server.getsockname()[1]))
        monkeypatch.setenv("EMAIL_USE_SSL", use_ssl)
        monkeypatch.setenv("EMAIL_CHECK_TIMEOUT", "1")
        assert smtp.has_smtp() is False
        hang_up.cancel()
    assert "timed out" in str(smtp.SMTP_ERROR)


def test_unreachable_port_disables_smtp(monkeypatch, smtp):
    monkeypatch.setattr(socket.socket, "connect_ex", lambda *args: 111)
    assert smtp.has_smtp() is False


@pytest.mark.parametrize("use_ssl, client, error", [
    # EMAIL_USE_SSL=true with a STARTTLS port such as 587
    ("true", "SMTP_SSL", ssl.SSLError(1, "[SSL: WRONG_VERSION_NUMBER] wrong version number")),
    ("false", "SMTP", smtplib.SMTPServerDisconnected("Connection unexpectedly closed")),
])
def test_failed_handshake_disables_smtp(monkeypatch, smtp, use_ssl, client, error):
    monkeypatch.setenv("EMAIL_USE_SSL", use_ssl)
    monkeypatch.setattr(socket.socket, "connect_ex", lambda *args: 0)
    monkeypatch.setattr(smtplib, client, _raise(error))
    assert smtp.has_smtp() is False
    assert smtp.SMTP_ERROR is error
