#!/usr/bin/env bash
# How the installers treat files that belong to the user — run with
# `bash scripts/installers.test.sh` (or `bun run test:installers`).
#
# Every installer edits files it does not own: an editor's settings, its MCP
# registry, its instruction file. These tests run the REAL installers against a
# scratch HOME, from a staged bundle whose watcher binary and client CLIs
# (codex, claude, curl) are stubs, and check the four promises zm-user-files.sh
# makes: a changed file is backed up first, an unchanged one is not touched, a
# symlinked file stays a symlink, and a managed block whose markers do not pair
# up leaves the file alone. They exist because an installer once deleted a
# hand-kept rule from a user's AGENTS.md on every run, with no backup.
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
PASS=0
FAIL=0
URL="https://zm.test/mcp"

ok() { PASS=$((PASS + 1)); printf 'ok     %s\n' "$1"; }
not_ok() { FAIL=$((FAIL + 1)); printf 'FAIL   %s\n' "$1"; }
check() { # check <name> <command...>
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then ok "$name"; else not_ok "$name"; fi
}
backups_in() { find "$1" -type f 2>/dev/null | wc -l | tr -d ' '; }

# --- a staged bundle: real scripts, stub binary, stub client CLIs -----------
BUNDLE="$T/bundle"
STUBS="$T/stubs"
mkdir -p "$BUNDLE/plugins" "$BUNDLE/.claude-plugin" "$STUBS"
for f in deploy-zm-codex.sh deploy-zm-cursor.sh deploy-zm-claude.sh deploy-zm-hermes.sh; do
  cp "$REPO/scripts/plugin-bundle/$f" "$BUNDLE/$f"
done
for f in zm-server-url.sh zm-user-files.sh zm-platform.sh wire-hooks.sh; do
  cp "$REPO/scripts/$f" "$BUNDLE/$f"
done
cp -r "$REPO/plugins/zero-memory-codex" "$REPO/plugins/zero-memory-cursor" \
  "$REPO/plugins/zero-memory-claude" "$REPO/plugins/zero-memory-hermes" "$BUNDLE/plugins/"
cp "$REPO/.claude-plugin/marketplace.json" "$BUNDLE/.claude-plugin/"

# The watcher stub answers what the installers ask it: the hook declaration
# wire-hooks.sh applies, and its version.
cat > "$BUNDLE/zero-memory-watcher" <<'SH'
#!/bin/sh
case "$1" in
  hooks) printf '[{"event":"Stop","identity":"zero-memory-watcher ingest","command":"%s ingest"}]\n' "$5" ;;
  version|--version) echo "zero-memory-watcher 0.0.0-test (build)" ;;
esac
exit 0
SH
chmod +x "$BUNDLE/zero-memory-watcher"
(cd "$BUNDLE" && sha256sum zero-memory-watcher > SHA256SUMS)

# Client CLI stubs log every call. `mcp get` reports the registration the test
# arranged through STUB_MCP_URL, or none.
cat > "$STUBS/codex" <<'SH'
#!/bin/sh
echo "codex $*" >> "$STUB_LOG"
if [ "$1 $2" = "mcp get" ]; then
  [ -n "${STUB_MCP_URL:-}" ] || exit 1
  printf '{"name":"zero-memory","transport":{"type":"streamable_http","url":"%s"}}\n' "$STUB_MCP_URL"
fi
exit 0
SH
cat > "$STUBS/claude" <<'SH'
#!/bin/sh
echo "claude $*" >> "$STUB_LOG"
if [ "$1 $2" = "mcp get" ]; then
  [ -n "${STUB_MCP_URL:-}" ] || exit 1
  printf 'zero-memory:\n  Scope: User config (available in all your projects)\n  Type: http\n  URL: %s\n' "$STUB_MCP_URL"
fi
exit 0
SH
# The hermes stub logs the profile each call runs in. Like the real CLI, any
# command seeds that profile: it is how an install into the wrong directory
# leaves a whole profile skeleton behind.
cat > "$STUBS/hermes" <<'SH'
#!/bin/sh
echo "HERMES_HOME=$HERMES_HOME hermes $*" >> "$STUB_LOG"
mkdir -p "$HERMES_HOME/logs"
[ -f "$HERMES_HOME/config.yaml" ] || : > "$HERMES_HOME/config.yaml"
[ "$1 $2" = "config get" ] && exit 1
exit 0
SH
printf '#!/bin/sh\nexit 0\n' > "$STUBS/curl"
chmod +x "$STUBS/codex" "$STUBS/claude" "$STUBS/hermes" "$STUBS/curl"

# run <home> <installer> [args...] — the installer in a clean environment.
run() {
  local home="$1"; shift
  env -i HOME="$home" PATH="$STUBS:/usr/bin:/bin" TERM=dumb \
    ZM_SERVER_URL="$URL" ZM_BACKUP_DIR="$home.backups" \
    STUB_LOG="$home.calls" STUB_MCP_URL="${STUB_MCP_URL:-}" \
    bash "$BUNDLE/$@" > "$home.out" 2>&1
}

# run_hermes <home> <HERMES_HOME> <HERMES_PROFILE, may be empty> [VAR=value...]
# — the Hermes installer, with a Hermes home that lives inside the scratch home.
run_hermes() {
  local home="$1" hermes_home="$2" profile="$3"; shift 3
  env -i HOME="$home" PATH="$STUBS:/usr/bin:/bin" TERM=dumb \
    ZM_SERVER_URL="$URL" ZM_BACKUP_DIR="$home.backups" STUB_LOG="$home.calls" \
    HERMES_HOME="$hermes_home" HERMES_PROFILE="$profile" "$@" \
    bash "$BUNDLE/deploy-zm-hermes.sh" > "$home.out" 2>&1
  local rc=$?
  echo "$rc" > "$home.rc"
  return "$rc"
}
# a Hermes profile directory, as Hermes leaves it
mk_profile() { mkdir -p "$1/plugins"; printf 'model: x\n' > "$1/config.yaml"; }
# installed_into <home> <profile dir> — the run succeeded and the plugin landed there
installed_into() { test "$(cat "$1.rc")" = 0 && test -f "$2/plugins/zero-memory/plugin.yaml"; }
# refused <home> <diagnostic> — the run failed with that message, before
# installing anything or calling hermes
refused() {
  local rc found
  rc="$(cat "$1.rc" 2>/dev/null)" || return 1
  [ -n "$rc" ] && [ "$rc" != 0 ] || return 1
  [ ! -s "$1.calls" ] || return 1
  found="$(find "$1" -type d -path '*/plugins/zero-memory' -print -quit)" || return 1
  [ -z "$found" ] || return 1
  grep -qF -- "$2" "$1.out"
}
# calls_only_in <calls log> <profile dir> — every hermes call ran in that profile
calls_only_in() {
  awk -v p="HERMES_HOME=$2 hermes " 'index($0, p) != 1 { bad = 1 } END { exit bad || NR == 0 }' "$1"
}

# =============================================================================
# The helper itself
# =============================================================================
(
  HOME="$T/h0"; mkdir -p "$HOME"
  ZM_BACKUP_DIR="$T/h0.backups"
  # shellcheck source=scripts/zm-user-files.sh
  . "$REPO/scripts/zm-user-files.sh" >/dev/null

  f="$HOME/a.json"; printf 'same\n' > "$f"; new="$(mktemp)"; printf 'same\n' > "$new"
  zm_write_file "$f" "$new" >/dev/null
  check "helper: an unchanged file is not backed up" test "$ZM_FILE_CHANGED$(backups_in "$ZM_BACKUP_DIR")" = "00"

  new="$(mktemp)"; printf 'new\n' > "$new"
  zm_write_file "$f" "$new" >/dev/null
  check "helper: a changed file holds the new content" grep -qx new "$f"
  check "helper: its old content is in the backup" grep -qx same "$ZM_BACKUP_DIR/home/a.json"

  mkdir -p "$HOME/dotfiles"; printf 'old\n' > "$HOME/dotfiles/b"; ln -s "$HOME/dotfiles/b" "$HOME/b"
  chmod 600 "$HOME/dotfiles/b"
  new="$(mktemp)"; printf 'new\n' > "$new"
  zm_write_file "$HOME/b" "$new" >/dev/null
  check "helper: a symlinked file stays a symlink" test -L "$HOME/b"
  check "helper: the link's target is what changed" grep -qx new "$HOME/dotfiles/b"
  check "helper: the file's mode survives" test "$(stat -c %a "$HOME/dotfiles/b")" = 600

  printf 'keep1\nBEGIN\nours\nEND\nkeep2\n' > "$HOME/c"
  zm_strip_block "$HOME/c" BEGIN END >/dev/null
  check "helper: a paired block is removed, the rest kept" test "$(cat "$HOME/c")" = "$(printf 'keep1\nkeep2')"

  printf 'keep1\nBEGIN\nmine\nmine too\n' > "$HOME/d"; cp "$HOME/d" "$T/d.orig"
  zm_strip_block "$HOME/d" BEGIN END > "$T/d.out" 2>&1
  check "helper: a lone BEGIN leaves the file untouched" cmp -s "$HOME/d" "$T/d.orig"
  check "helper: ...and says so" grep -q 'do not pair up' "$T/d.out"

  printf 'keep1\nEND\nkeep2\n' > "$HOME/e"; cp "$HOME/e" "$T/e.orig"
  zm_strip_block "$HOME/e" BEGIN END >/dev/null 2>&1
  check "helper: a stray END leaves the file untouched" cmp -s "$HOME/e" "$T/e.orig"

  printf 'v1\n' > "$HOME/g"; snap="$(zm_snapshot_file "$HOME/g")"
  zm_keep_snapshot "$HOME/g" "$snap" >/dev/null
  check "helper: an edit that changed nothing keeps no snapshot" test ! -e "$ZM_BACKUP_DIR/home/g"
  snap="$(zm_snapshot_file "$HOME/g")"; printf 'v2\n' > "$HOME/g"
  zm_keep_snapshot "$HOME/g" "$snap" >/dev/null
  check "helper: an edit that changed the file keeps the snapshot" grep -qx v1 "$ZM_BACKUP_DIR/home/g"

  printf 'old\n' > "$HOME/h"; new="$(mktemp)"; printf 'new\n' > "$new"
  safe_backup_dir="$ZM_BACKUP_DIR"; ZM_BACKUP_DIR="/proc/zero-memory-denied"
  if zm_write_file "$HOME/h" "$new" >/dev/null 2>&1; then backup_rc=0; else backup_rc=$?; fi
  check "helper: a failed backup refuses the write" test "$backup_rc$ZM_FILE_CHANGED$(cat "$HOME/h")" = "10old"
  check "helper: a refused write keeps the proposed content" grep -qx new "$new"
  rm -f "$new"

  if zm_remove_file "$HOME/h" >/dev/null 2>&1; then remove_rc=0; else remove_rc=$?; fi
  check "helper: a failed backup refuses the removal" test "$remove_rc$ZM_FILE_CHANGED$(cat "$HOME/h")" = "10old"

  ZM_BACKUP_DIR="$safe_backup_dir"; new="$(mktemp)"; printf 'new\n' > "$new"
  if zm_write_file /proc/self/status "$new" >/dev/null 2>&1; then write_rc=0; else write_rc=$?; fi
  check "helper: a failed target write is reported and keeps its input" test "$write_rc$ZM_FILE_CHANGED$(test -f "$new"; echo $?)" = "100"
  rm -f "$new"

  mktemp() { return 1; }
  if failed_snap="$(zm_snapshot_file "$HOME/h" 2>/dev/null)"; then snapshot_create_rc=0; else snapshot_create_rc=$?; fi
  unset -f mktemp
  check "helper: a failed snapshot creation is reported" test "$snapshot_create_rc$failed_snap" = 1

  printf 'old\n' > "$HOME/i"; snap="$(zm_snapshot_file "$HOME/i")"; printf 'new\n' > "$HOME/i"
  ZM_BACKUP_DIR="/proc/zero-memory-denied"
  if zm_keep_snapshot "$HOME/i" "$snap" >/dev/null 2>&1; then snapshot_rc=0; else snapshot_rc=$?; fi
  check "helper: a failed snapshot backup restores the user's file" test "$snapshot_rc$ZM_FILE_CHANGED$(cat "$HOME/i")" = "10old"
  rm -f "$snap"
  ZM_BACKUP_DIR="$safe_backup_dir"
  echo "$PASS $FAIL" > "$T/helper.counts"
)
read -r helper_pass helper_fail < "$T/helper.counts"
PASS="$helper_pass"
FAIL="$helper_fail"

# =============================================================================
# Codex
# =============================================================================
H="$T/codex"; mkdir -p "$H/.codex"
cat > "$H/.codex/AGENTS.md" <<'MD'
# Global instructions

## zero-memory (ZM): first knowledge source — only when available

My own words about memory, kept by hand.

## Another section
MD
cp "$H/.codex/AGENTS.md" "$T/agents.orig"
cat > "$H/.codex/config.toml" <<'TOML'
model = "x"
# >>> zero-memory hooks (managed by deploy-zm-codex.sh) >>>
[hooks]
old = true
# <<< zero-memory hooks <<<
[mcp_servers.other]
url = "https://other.test"
TOML
cp "$H/.codex/config.toml" "$T/config.orig"
STUB_MCP_URL="$URL" run "$H" deploy-zm-codex.sh
check "codex: a hand-kept ZM section in AGENTS.md is left byte-identical" cmp -s "$H/.codex/AGENTS.md" "$T/agents.orig"
check "codex: ...and the installer says it left it" grep -q 'left as it is' "$H.out"
check "codex: the legacy [hooks] block is removed" test "$(grep -c 'zero-memory hooks' "$H/.codex/config.toml")" = 0
check "codex: config.toml keeps the user's own servers" grep -q 'mcp_servers.other' "$H/.codex/config.toml"
check "codex: config.toml's old content is in the backup" cmp -s "$H.backups/home/.codex/config.toml" "$T/config.orig"
check "codex: a registration already at this URL is not re-added" test "$(grep -c -E 'codex mcp (remove|add)' "$H.calls")" = 0

H="$T/codex2"; mkdir -p "$H/.codex"
printf 'model = "x"\n# >>> zero-memory hooks (managed by deploy-zm-codex.sh) >>>\n[hooks]\nmine = true\n' > "$H/.codex/config.toml"
cp "$H/.codex/config.toml" "$T/config2.orig"
STUB_MCP_URL="https://elsewhere.test/mcp" run "$H" deploy-zm-codex.sh
check "codex: a block with no END marker leaves config.toml untouched" cmp -s "$H/.codex/config.toml" "$T/config2.orig"
check "codex: a registration at another URL is re-pointed" grep -q "codex mcp add zero-memory --url $URL" "$H.calls"

# =============================================================================
# Cursor
# =============================================================================
H="$T/cursor"; mkdir -p "$H/.cursor" "$H/dotfiles"
printf '{"mcpServers":{"other":{"url":"https://other.test"}}}\n' > "$H/dotfiles/mcp.json"
ln -s "$H/dotfiles/mcp.json" "$H/.cursor/mcp.json"
cat > "$H/.cursor/hooks.json" <<'JSON'
{"version":1,"hooks":{"stop":[{"command":"mine.sh"},{"command":"zero-memory-watcher ingest --client cursor"}]}}
JSON
run "$H" deploy-zm-cursor.sh
check "cursor: a symlinked mcp.json stays a symlink" test -L "$H/.cursor/mcp.json"
check "cursor: it registers zero-memory beside the user's server" \
  jq -e --arg url "$URL" '.mcpServers.other and .mcpServers["zero-memory"].url == $url' "$H/dotfiles/mcp.json"
check "cursor: mcp.json's old content is in the backup" \
  jq -e '.mcpServers["zero-memory"] == null' "$H.backups/home/.cursor/mcp.json"
check "cursor: legacy hooks are stripped, the user's own kept" \
  jq -e '.hooks.stop == [{"command":"mine.sh"}]' "$H/.cursor/hooks.json"
check "cursor: hooks.json's old content is in the backup" grep -q -- '--client cursor' "$H.backups/home/.cursor/hooks.json"
rm -rf "$H.backups"
run "$H" deploy-zm-cursor.sh
check "cursor: a re-run with nothing to change backs nothing up" test "$(backups_in "$H.backups")" = 0

# =============================================================================
# Claude Code
# =============================================================================
H="$T/claude"; mkdir -p "$H/.claude" "$H/dotfiles"
printf '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"my-guard.sh"}]}]}}\n' > "$H/dotfiles/settings.json"
ln -s "$H/dotfiles/settings.json" "$H/.claude/settings.json"
printf '# Rules\n\nmine\n<!-- zero-memory promoted rules: BEGIN (managed by deploy-zm-claude --rules-file) -->\nmy notes, no END marker\n' > "$H/.claude/CLAUDE.md"
cp "$H/.claude/CLAUDE.md" "$T/claude-md.orig"
printf 'Rule one.\n' > "$T/rules.md"
STUB_MCP_URL="$URL" run "$H" deploy-zm-claude.sh --with-ingest --rules-file="$T/rules.md"
check "claude: a symlinked settings.json stays a symlink" test -L "$H/.claude/settings.json"
check "claude: the capture hook is wired beside the user's guard" \
  jq -e '.hooks.PreToolUse[0].hooks[0].command == "my-guard.sh" and (.hooks.Stop | length) == 1' "$H/dotfiles/settings.json"
check "claude: settings.json's old content is in the backup" \
  jq -e '.hooks.Stop == null' "$H.backups/home/.claude/settings.json"
check "claude: --rules-file with no END marker leaves CLAUDE.md untouched" cmp -s "$H/.claude/CLAUDE.md" "$T/claude-md.orig"
check "claude: ...and says so" grep -q 'do not pair up' "$H.out"
check "claude: a registration already at this URL is not re-added" test "$(grep -c -E 'claude mcp (remove|add)' "$H.calls")" = 0

H="$T/claude2"; mkdir -p "$H/.claude"
printf '# Rules\n\nmine\n' > "$H/.claude/CLAUDE.md"
run "$H" deploy-zm-claude.sh --rules-file="$T/rules.md"
check "claude: --rules-file appends the managed block" grep -qx 'Rule one.' "$H/.claude/CLAUDE.md"
check "claude: CLAUDE.md's old content is in the backup" grep -qx mine "$H.backups/home/.claude/CLAUDE.md"
rm -rf "$H.backups"
run "$H" deploy-zm-claude.sh --rules-file="$T/rules.md"
check "claude: re-materializing the same rules backs nothing up" test "$(backups_in "$H.backups")" = 0
check "claude: the block is replaced, not stacked" test "$(grep -c 'Rule one.' "$H/.claude/CLAUDE.md")" = 1

# =============================================================================
# Hermes: which profile it installs into
# =============================================================================
# The Hermes home is itself the profile Hermes calls `default`; named profiles
# live under profiles/, beside the hidden profiles/.deleted that holds the
# tombstones of removed ones. A directory there is a profile only when Hermes
# counts it as one: a valid name, a file that marks a profile, no tombstone.
H="$T/hermes-tomb"; R="$H/.hermes"
mk_profile "$R"; mkdir -p "$R/profiles/.deleted"; printf 'deleted\n' > "$R/profiles/.deleted/coder"
ls -A "$R/profiles/.deleted" > "$T/tomb.before"
run_hermes "$H" "$R" ""
check "hermes: a tombstone dir alone under profiles/ installs into the home" installed_into "$H" "$R"
check "hermes: ...every hermes call runs in the home" calls_only_in "$H.calls" "$R"
check "hermes: ...nothing is seeded in the tombstone dir" \
  bash -c 'ls -A "$1" | cmp -s - "$2"' _ "$R/profiles/.deleted" "$T/tomb.before"
check "hermes: ...and the profile is reported as default" grep -q 'Hermes profile: default ' "$H.out"

H="$T/hermes-default"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/me-coder"
run_hermes "$H" "$R" default
check "hermes: HERMES_PROFILE=default installs into the home" installed_into "$H" "$R"
check "hermes: ...every hermes call runs in the home" calls_only_in "$H.calls" "$R"
check "hermes: ...and the named profile is left alone" test ! -e "$R/profiles/me-coder/plugins/zero-memory"

H="$T/hermes-home"; R="$H/.hermes"
mk_profile "$R"
run_hermes "$H" "$R" default
check "hermes: HERMES_PROFILE=default is the home when it has no profiles/" installed_into "$H" "$R"

H="$T/hermes-one"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/me-coder"; mkdir -p "$R/profiles/.deleted"
run_hermes "$H" "$R" ""
check "hermes: the one named profile beside a tombstone dir is picked" installed_into "$H" "$R/profiles/me-coder"
check "hermes: ...every hermes call runs in it" calls_only_in "$H.calls" "$R/profiles/me-coder"

H="$T/hermes-skip"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/coder"; mkdir -p "$R/profiles/.deleted"
printf 'deleted\n' > "$R/profiles/.deleted/coder"
mkdir -p "$R/profiles/shell/logs"; mk_profile "$R/profiles/Bad_Name"
run_hermes "$H" "$R" ""
check "hermes: removed, unmarked and misnamed dirs are not counted" installed_into "$H" "$R"
check "hermes: ...every hermes call runs in the home" calls_only_in "$H.calls" "$R"

H="$T/hermes-many"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/a"; mk_profile "$R/profiles/b"; mkdir -p "$R/profiles/.deleted"
run_hermes "$H" "$R" ""
check "hermes: several named profiles and none chosen is refused" refused "$H" "2 Hermes profiles found"
check "hermes: ...the listing names them, not the tombstone dir" \
  bash -c 'grep -qx "  a" "$1" && grep -qx "  b" "$1" && ! grep -q "\.deleted" "$1"' _ "$H.out"

H="$T/hermes-named"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/a"; mk_profile "$R/profiles/b"
run_hermes "$H" "$R" b
check "hermes: a chosen named profile is the one installed into" installed_into "$H" "$R/profiles/b"
check "hermes: ...every hermes call runs in it" calls_only_in "$H.calls" "$R/profiles/b"

H="$T/hermes-removed"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/coder"; mkdir -p "$R/profiles/.deleted"
printf 'deleted\n' > "$R/profiles/.deleted/coder"
run_hermes "$H" "$R" coder
check "hermes: a removed profile chosen by name is refused" refused "$H" "was removed"

H="$T/hermes-hidden"; R="$H/.hermes"
mk_profile "$R"; mkdir -p "$R/profiles/.deleted"
run_hermes "$H" "$R" .deleted
check "hermes: a hidden dir chosen as the profile is refused" refused "$H" "is not a Hermes profile name"
check "hermes: ...and nothing is seeded in it" test -z "$(ls -A "$R/profiles/.deleted")"

H="$T/hermes-tomb-home"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/.deleted"
run_hermes "$H" "$R/profiles/.deleted" ""
check "hermes: HERMES_HOME naming the tombstone dir is refused" refused "$H" "is not a Hermes profile name"

H="$T/hermes-removed-home"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/coder"; mkdir -p "$R/profiles/.deleted"
printf 'deleted\n' > "$R/profiles/.deleted/coder"
run_hermes "$H" "$R/profiles/coder" ""
check "hermes: HERMES_HOME naming a removed profile is refused" refused "$H" "was removed"

H="$T/hermes-session"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/me-coder"
run_hermes "$H" "$R/profiles/me-coder" ""
check "hermes: HERMES_HOME naming a profile installs into it" installed_into "$H" "$R/profiles/me-coder"

H="$T/hermes-session-default"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/me-coder"
run_hermes "$H" "$R/profiles/me-coder" default
check "hermes: HERMES_HOME naming a profile refuses HERMES_PROFILE=default" refused "$H" "but HERMES_PROFILE=default was given"

H="$T/hermes-relative"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/me-coder"
(cd "$R/profiles/me-coder" && run_hermes "$H" . default)
check "hermes: HERMES_HOME=. inside a profile refuses HERMES_PROFILE=default" refused "$H" "but HERMES_PROFILE=default was given"

H="$T/hermes-relative2"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/me-coder"
(cd "$R/profiles/me-coder" && run_hermes "$H" . "")
check "hermes: HERMES_HOME=. inside a profile installs into it" installed_into "$H" "$R/profiles/me-coder"
check "hermes: ...every hermes call names it by its full path" calls_only_in "$H.calls" "$R/profiles/me-coder"

H="$T/hermes-removed-nested"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/coder"; mkdir -p "$R/profiles/coder/profiles" "$R/profiles/.deleted"
printf 'deleted\n' > "$R/profiles/.deleted/coder"
run_hermes "$H" "$R/profiles/coder" default
check "hermes: a removed profile holding its own profiles/ is refused" refused "$H" "was removed"

H="$T/hermes-reserved"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/default"
run_hermes "$H" "$R/profiles/default" ""
check "hermes: HERMES_HOME naming profiles/default is refused" refused "$H" "reserved for the Hermes home"

H="$T/hermes-env-only"; R="$H/.hermes"
mk_profile "$R"; mkdir -p "$R/profiles/envonly"; : > "$R/profiles/envonly/.env"
run_hermes "$H" "$R/profiles/envonly" ""
check "hermes: HERMES_HOME naming a profile marked only by .env installs into it" \
  installed_into "$H" "$R/profiles/envonly"

H="$T/hermes-symlink"; R="$H/.hermes"
mk_profile "$R"; mkdir -p "$R/profiles"; mk_profile "$H/elsewhere/real"
ln -s "$H/elsewhere/real" "$R/profiles/linked"
run_hermes "$H" "$R" ""
check "hermes: a symlinked profile is counted, as Hermes counts it" installed_into "$H" "$R/profiles/linked"
check "hermes: ...every hermes call runs in it" calls_only_in "$H.calls" "$R/profiles/linked"

if [ "$(id -u)" != 0 ]; then # permissions do not bind root
  H="$T/hermes-unreadable"; R="$H/.hermes"
  mk_profile "$R"; mk_profile "$R/profiles/me-coder"; chmod 000 "$R/profiles"
  run_hermes "$H" "$R" ""
  chmod 755 "$R/profiles"
  check "hermes: an unreadable profiles/ is refused, not read as empty" refused "$H" "cannot read"
fi

H="$T/hermes-dotdot"
mk_profile "$H/a"; mk_profile "$H/b"; mkdir -p "$H/b/child"; ln -s "$H/b/child" "$H/a/link"
run_hermes "$H" "$H/a/link/.." ""
check "hermes: HERMES_HOME=<link>/.. is the directory the filesystem reaches" installed_into "$H" "$H/b"
check "hermes: ...not the one its spelling collapses to" test ! -e "$H/a/plugins/zero-memory"

H="$T/hermes-noglob"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$R/profiles/me-coder"
run_hermes "$H" "$R" "" SHELLOPTS=noglob
check "hermes: an inherited noglob does not hide the one named profile" installed_into "$H" "$R/profiles/me-coder"

H="$T/hermes-profiles-link"; R="$H/.hermes"
mk_profile "$R"; mk_profile "$H/store/profiles/me-coder"; ln -s "$H/store/profiles" "$R/profiles"
run_hermes "$H" "$R" ""
check "hermes: a symlinked profiles/ is read through" installed_into "$H" "$R/profiles/me-coder"

H="$T/hermes-posix-dotdot"
mkdir -p "$H/a" "$H/b/child"; mk_profile "$H/b/hermes"; ln -s "$H/b/child" "$H/a/link"
run_hermes "$H" "$H/a/link/../hermes" "" POSIXLY_CORRECT=1
check "hermes: a logical lookup that fails falls back to the physical path" installed_into "$H" "$H/b/hermes"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
