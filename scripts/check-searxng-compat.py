"""Exercise the installed SearXNG without POSIX account APIs, even on Linux CI.

This detects the Windows import failure; it is not a Windows OS emulator.
No search provider or database connection is used.
"""
import builtins
import os
import sys
import subprocess
import shlex

if sys.platform == "win32":
    # This runs against the real private Windows curl build. Encoding a Unicode
    # CA path must not be required, and certificate verification stays enabled.
    from curl_cffi import Curl
    curl = Curl()
    curl._ensure_cacert()
    assert curl._is_cert_set and not curl._skip_cacert
    assert curl._cacert == "oca-ca-bundle.pem"
    curl.close()

original_run = subprocess.run


def without_git(args, *rest, **kwargs):
    words = shlex.split(args) if isinstance(args, str) else args
    if words and os.path.basename(str(words[0])).lower() in ("git", "git.exe"):
        raise AssertionError("Private SearXNG must not invoke system Git")
    return original_run(args, *rest, **kwargs)


subprocess.run = without_git

original_import = builtins.__import__
sys.modules.pop("pwd", None)


def without_pwd(name, *args, **kwargs):
    if name == "pwd":
        raise ModuleNotFoundError("No module named 'pwd'", name="pwd")
    return original_import(name, *args, **kwargs)


builtins.__import__ = without_pwd
if hasattr(os, "getuid"):
    del os.getuid

from searx.webapp import app  # noqa: E402
from searx import valkeydb  # noqa: E402
from unittest.mock import patch  # noqa: E402

assert valkeydb.pwd is None
assert valkeydb.initialize() is False
client = app.test_client()
config = client.get("/config")
assert config.status_code == 200 and isinstance(config.get_json()["engines"], list)
result = client.get("/search?q=compatibility&format=json&engines=__oca_no_external_engine__")
assert result.status_code == 200 and isinstance(result.get_json()["results"], list)

# Also exercise the actual exception branch: logging a failed connection must
# not turn the original database failure into another missing-POSIX-API crash.
with patch.object(valkeydb, "get_setting", side_effect=lambda key: "redis://127.0.0.1:1" if key == "valkey.url" else None):
    with patch.object(valkeydb.valkey.Valkey, "from_url", side_effect=valkeydb.valkey.exceptions.ConnectionError("injected connection failure")):
        assert valkeydb.initialize() is False

print("SEARXNG_WITHOUT_PWD_OK")
print("SEARXNG_WITHOUT_GIT_OK")
