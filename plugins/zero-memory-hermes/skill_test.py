"""Tests for the memory-first skill — run with `python3 -m pytest` or plain python.

Same standalone shape as `briefing_leg_test.py`:
`python3 plugins/zero-memory-hermes/skill_test.py`.

Hermes serves a plugin skill by reading the registered path as the SKILL.md
file itself, and lists the skill only by the description registered with it.
The plugin is registered for real; the fake context keeps what it is handed.
"""

from __future__ import annotations

import importlib.util
import shutil
import sys
import tempfile
from pathlib import Path

_PLUGIN_DIR = Path(__file__).parent
_SKILL_MD = _PLUGIN_DIR / "skills" / "zero-memory" / "SKILL.md"


def _load_plugin(plugin_dir: Path = _PLUGIN_DIR, name: str = "zm_hermes_skill_under_test"):
    spec = importlib.util.spec_from_file_location(
        name,
        plugin_dir / "__init__.py",
        submodule_search_locations=[str(plugin_dir)],
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


plugin = _load_plugin()


class _Ctx:
    def __init__(self) -> None:
        self.skills: list = []

    def get_config(self, key, default=None):  # noqa: ANN001
        return default

    def register_hook(self, name, fn) -> None:  # noqa: ANN001
        pass

    def register_command(self, *args, **kwargs) -> None:  # noqa: ANN002, ANN003
        pass

    def register_skill(self, name, path, description="", frontmatter=None) -> None:  # noqa: ANN001
        self.skills.append((name, Path(path), description))


def _registered_skill(module=plugin):  # noqa: ANN001
    module.watcher_mod.resolve_binary = lambda configured="": "/fake/zero-memory-watcher"
    ctx = _Ctx()
    module.register(ctx)
    [skill] = ctx.skills
    return skill


def _assert_shipped_description(description: str) -> None:
    assert description
    frontmatter = _SKILL_MD.read_text(encoding="utf-8").split("---\n")[1]
    assert f"description: {description}" in frontmatter.splitlines()


def test_the_skill_reads_as_the_shipped_skill_file() -> None:
    name, path, _ = _registered_skill()
    assert name == "zero-memory"
    # skill_view reads the registered path as the skill's text.
    assert path.read_text(encoding="utf-8") == _SKILL_MD.read_text(encoding="utf-8")


def test_the_skill_is_listed_by_its_shipped_description() -> None:
    _, _, description = _registered_skill()
    _assert_shipped_description(description)


def test_the_listing_survives_what_the_host_reader_tolerates() -> None:
    # Hermes reads a skill file as utf-8-sig with errors="replace", so an editor's
    # BOM or a stray legacy byte still serves the skill; neither may cost its listing.
    with tempfile.TemporaryDirectory() as tmp:
        copy = Path(tmp) / "zero-memory-hermes"
        shutil.copytree(_PLUGIN_DIR, copy, ignore=shutil.ignore_patterns("__pycache__"))
        edited = copy / "skills" / "zero-memory" / "SKILL.md"
        edited.write_bytes(b"\xef\xbb\xbf" + _SKILL_MD.read_bytes() + b"\nA stray \x92 byte.\n")
        _, _, description = _registered_skill(_load_plugin(copy, "zm_hermes_skill_copy_under_test"))
    _assert_shipped_description(description)


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print("ok")
