#!/bin/sh
# Install Onyx on this machine, and set it up for what it's for. One command for every machine:
#
#   curl -fsSL https://onyxresearch.ai/install.sh | bash
#
# It asks what the machine is for:
#
#   1  all        research and experiments on this machine        onyx and its site runner
#   2  research   research here, experiments on other machines    onyx
#   3  site       experiments only, for other people's research   onyx and its site runner, brought up
#
# Then it sets the machine up for that (onyx setup --role …; a site: onyx site up too). The role
# is remembered, and decides the commands onyx offers there. Without a terminal to ask at (CI, a
# script), say it, or it's all:
#
#   curl -fsSL https://onyxresearch.ai/install.sh | bash -s -- --role site
#
#   --role all|research|site   what this machine is for (or ONYX_ROLE)
#   --no-setup             install only: don't run onyx setup (or onyx site up) after
#   --yes                  don't ask before installing uv, which onyx-site is installed with
#
# What it needs, and what happens without it:
#   - Linux or macOS (x64 or arm64), curl, and a folder it can install into: without one it stops
#     before installing anything, and says which;
#   - git, a coding agent that's signed in (Claude Code or Codex; not for a site) and an Onyx
#     account: it installs anyway, and onyx setup marks each one that's missing as todo, with what
#     to do about it. Run onyx setup again once it's there.
#
# onyx is the release binary for this machine, checked against the release's SHA256SUMS; no Bun
# or Node needed. The site runner (the onyx-site package, which onyx site runs) is installed with
# uv into a Python of its own.
# ONYX_VERSION picks an onyx release (v0.2.0; the latest by default), ONYX_INSTALL_DIR where onyx
# goes (~/.local/bin by default). ONYX_RELEASE_URL is a folder with the binaries and SHA256SUMS to
# use instead of a GitHub release (a mirror, or file:// to try a local build). ONYX_SITE_FROM is
# what uv installs onyx-site from instead of PyPI (a version, `onyx-site==0.2.0`, or a checkout's
# path).
#
# Run it again to update: it says onyx is already here, keeps what the machine is for (asking
# nothing; --role changes it), your sign-in and your settings, replaces onyx and upgrades
# onyx-site, and restarts this machine's site on the new site runner if it's running and idle
# (one in the middle of an experiment is left running, and it says so).
#
# It exits 0 only when the machine is installed and set up: when onyx setup (or onyx site up)
# fails or stops short, it exits non-zero and says what to run to finish. The new onyx is checked
# (it runs here) before it replaces the one that's there. The site runner has versions of its own
# (PyPI's onyx-site, released apart from onyx), so ONYX_VERSION doesn't pick one: ONYX_SITE_FROM
# does.
#
# The whole script is one function, called on its last line: a download cut short runs nothing.
set -eu

fail() { echo "onyx install: $*" >&2; exit 1; }

main() {
[ -n "${HOME:-}" ] || fail "no home folder to install into (HOME isn't set)"
repo="https://github.com/onyx-robotics/onyx-agent/releases"
version="${ONYX_VERSION:-latest}"
dir="${ONYX_INSTALL_DIR:-$HOME/.local/bin}"
role="${ONYX_ROLE:-}"
setup=1
yes=0

while [ $# -gt 0 ]; do
  case "$1" in
    --role) [ $# -ge 2 ] || fail "--role: all, research or site"; role="$2"; shift ;;
    --role=*) role="${1#--role=}" ;;
    --no-setup) setup=0 ;;
    --yes | -y) yes=1 ;;
    *) fail "unknown option $1 (--role all|research|site, --no-setup, --yes)" ;;
  esac
  shift
done

# Piped from curl, this script is the shell's input: questions are asked at the terminal itself.
if [ -r /dev/tty ] && [ -w /dev/tty ] && (: >/dev/tty) 2>/dev/null; then tty=/dev/tty; else tty=""; fi
ask() { # ask <prompt>: the answer, or nothing where there's no one to ask
  [ -n "$tty" ] || { echo ""; return; }
  printf '%s' "$1" >"$tty"
  IFS= read -r answer <"$tty" || answer=""
  echo "$answer"
}
short() { # a path, with the home folder as ~
  case "$1" in "$HOME"/*) echo "~${1#"$HOME"}" ;; *) echo "$1" ;; esac
}

# ---------------------------------------------------------------- what it can't do without

command -v curl >/dev/null 2>&1 || fail "curl is needed to download onyx: install it, then run this again"
case "$(uname -s)" in
  Linux) os=linux; os_name=Linux ;;
  Darwin) os=darwin; os_name=macOS ;;
  *) fail "no onyx binary for $(uname -s): Linux and macOS only (on Windows, use WSL)" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "no onyx binary for $(uname -m): x64 and arm64 only" ;;
esac
# a shell under Rosetta says x86_64 on an Apple silicon Mac: take the native binary
if [ "$os-$arch" = darwin-x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
  arch=arm64
fi
bin="onyx-$os-$arch"
{ mkdir -p "$dir" 2>/dev/null && [ -w "$dir" ]; } ||
  fail "can't write to $dir: ONYX_INSTALL_DIR picks another folder to install onyx in"

# ---------------------------------------------------------------- what this machine is for

# Already installed here: this run is an update. What the machine is for is remembered (the role
# in onyx's config file), so it isn't asked again; --role changes it.
had=""
config="${ONYX_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/onyx/config.json}"
if [ -x "$dir/onyx" ]; then
  had="$(sed -n 's/^ *"role": *"\([a-z]*\)".*/\1/p' "$config" 2>/dev/null | head -n 1)"
  case "$had" in all | research | site) ;; *) had=unset ;; esac
fi
role_name() {
  case "$1" in
    all) echo "research and experiments" ;;
    research) echo "research only" ;;
    site) echo "experiments only, for others (a shared site)" ;;
  esac
}

if [ -z "$had" ]; then
  cat <<EOF

Onyx installer

  Installs the onyx command on this machine ($os_name, $arch) and sets the machine up for
  what you'll use it for. Everything goes under your home folder, and nothing needs sudo.
  Run it again any time to update.

EOF
else
  echo ""
  echo "Onyx installer"
  echo ""
  echo "  Onyx is already installed on this machine ($(short "$dir/onyx")): this updates it and"
  echo "  checks its setup again. Your sign-in and settings are kept."
  if [ "$had" != unset ] && [ -z "$role" ]; then
    role="$had"
    echo ""
    echo "  The machine is set up for $(role_name "$had"). To change that, run this again"
    echo "  with --role all, research or site."
  fi
  echo ""
fi

if [ -z "$role" ]; then
  if [ -n "$tty" ]; then
    cat >"$tty" <<'EOF'
What is this machine for?

  1) Research and experiments   (start here if you're not sure)
       You work here with your coding agent, and the experiments it runs happen here too.
       A laptop or workstation with the code, a simulator or a bench on it.
       Needs: git, Claude Code or Codex (signed in), an Onyx account.

  2) Research only
       You work here with your coding agent; the experiments run on other machines.
       Your laptop, when the robot or the GPUs are on a lab machine.
       Needs: git, Claude Code or Codex (signed in), an Onyx account.

  3) Experiments only, for others   (a shared site)
       This machine runs experiments for other people's research.
       A lab machine with a robot, a test stand, GPUs or a simulator farm.
       Needs: git, and an Onyx admin to approve it once, in the browser.

EOF
    while :; do
      case "$(ask 'Choose 1, 2 or 3 [1]: ')" in
        "" | 1) role=all; break ;;
        2) role=research; break ;;
        3) role=site; break ;;
        *) echo "  1, 2 or 3 (Enter for 1)" >"$tty" ;;
      esac
    done
    echo "" >"$tty"
  else
    role=all
  fi
fi
case "$role" in
  all | research | site) ;;
  *) fail "--role is all, research or site, not $role" ;;
esac

# ---------------------------------------------------------------- onyx

if [ -n "${ONYX_RELEASE_URL:-}" ]; then url="$ONYX_RELEASE_URL"
elif [ "$version" = latest ]; then url="$repo/latest/download"
else url="$repo/download/$version"; fi

if [ -z "$had" ]; then echo "Installing, for $(role_name "$role")"
else echo "Updating, for $(role_name "$role")"; fi
echo ""

tmp="$(mktemp -d)"
# the new onyx, beside where it goes (the same disk, so it replaces the old one in one step)
new="$dir/.onyx.new.$$"
trap 'rm -rf "$tmp" "$new"' EXIT
curl -fsSL -o "$tmp/$bin" "$url/$bin" || fail "couldn't download $url/$bin"
curl -fsSL -o "$tmp/SHA256SUMS" "$url/SHA256SUMS" || fail "couldn't download $url/SHA256SUMS"

want="$(awk -v f="$bin" '$2 == f { print $1 }' "$tmp/SHA256SUMS")"
if command -v sha256sum >/dev/null 2>&1; then
  got="$(sha256sum "$tmp/$bin" | awk '{ print $1 }')"
else
  got="$(shasum -a 256 "$tmp/$bin" | awk '{ print $1 }')"
fi
[ -n "$want" ] && [ "$want" = "$got" ] || fail "$bin doesn't match the release's SHA256SUMS"

# checked where it will live, before it replaces the onyx that's there: one that doesn't run here
# (the wrong binary, a folder that runs nothing) leaves the old one as it was
cp "$tmp/$bin" "$new" && chmod +x "$new" || fail "couldn't write to $dir"
if ! "$new" help >/dev/null 2>&1; then
  if [ -n "$had" ]; then fail "the new onyx doesn't run on this machine: the one in $dir is left as it was"
  else fail "the onyx downloaded ($bin) doesn't run on this machine: nothing was installed"; fi
fi
# The public main branch can have this installer while the previous release
# is still latest. Check the setup interface before replacing a working CLI.
if [ "$setup" = 1 ] && ! "$new" help setup 2>/dev/null | grep -q -- '--role'; then
  fail "the downloaded CLI does not support setup --role yet. Nothing was installed. Try again when the new release is available."
fi
mv -f "$new" "$dir/onyx"
echo "  onyx          $(short "$dir/onyx")"

case ":$PATH:" in
  *":$dir:"*) onpath=1 ;;
  *) onpath=0 ;;
esac
export PATH="$dir:$HOME/.local/bin:$PATH"

# ---------------------------------------------------------------- onyx-site

# Experiments run on a site: this machine as your own, which a research run brings up (all), or
# this machine as one for others (site). The site runner is a Python package: installed with uv,
# which keeps it and its Python apart from everything else here. A research-only machine has none.
if [ "$role" != research ]; then
  if ! command -v uv >/dev/null 2>&1; then
    echo ""
    echo "  The site runner, which runs experiments on this machine, is installed with uv"
    echo "  (https://docs.astral.sh/uv/), which isn't here yet. It goes under your home folder too."
    if [ "$yes" = 1 ]; then answer=y
    elif [ -n "$tty" ]; then answer="$(ask '  Install uv now? [Y/n]: ')"
    else answer=n; fi
    case "$answer" in
      "" | y | Y | yes)
        curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null 2>&1 || fail "couldn't install uv"
        export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
        echo ""
        ;;
      *)
        echo ""
        echo "Stopped: onyx is installed, the site runner isn't, and the machine isn't set up." >&2
        echo "To finish, install uv (or run this again with --yes, which installs it), then run:" >&2
        echo "  uv tool install ${ONYX_SITE_FROM:-onyx-site}" >&2
        if [ "$role" = site ]; then echo "  onyx setup --role site && onyx site up" >&2
        else echo "  onyx setup --role $role" >&2; fi
        exit 1
        ;;
    esac
  fi
  echo "  uv            $(short "$(command -v uv)")"
  # This machine's site, if it's running now: its service goes on running the site runner it
  # started with, so it's restarted on the new one, unless it's in the middle of an experiment.
  site_was=off
  if command -v onyx-site >/dev/null 2>&1; then
    st="$(onyx-site status --json 2>/dev/null | tr -d ' \n' || true)"
    case "$st" in
      *'"running":false'* | "") ;;
      *'"jobs":[]'*) site_was=idle ;;
      *'"sync"'*) site_was=busy ;;
    esac
  fi
  from="${ONYX_SITE_FROM:-onyx-site}"
  # --force: an earlier one is replaced, so running this again updates it
  uv tool install --quiet --force "$from" ||
    fail "couldn't install the site runner with uv (uv tool install $from)"
  echo "  site runner   $(short "$(command -v onyx-site || echo "not found on the PATH")")"
  case "$site_was" in
    idle)
      if "$dir/onyx" site down >/dev/null 2>&1 && "$dir/onyx" site up >/dev/null 2>&1; then
        echo "  site          running: restarted on the updated site runner"
      else
        echo "  site          didn't start again after the update: run onyx site up to see why"
      fi
      ;;
    busy)
      echo ""
      echo "  This machine's site is running an experiment, so it wasn't restarted: it keeps"
      echo "  running the site runner it started with. When it's idle: onyx site down, then"
      echo "  onyx site up."
      ;;
  esac
fi

if [ "$onpath" = 0 ]; then
  echo ""
  echo "  $(short "$dir") isn't on your PATH, so a new terminal won't find onyx there. Add this"
  echo "  line to your shell's profile (~/.zshrc, ~/.bashrc):"
  echo "    export PATH=\"$dir:\$PATH\""
fi

# ---------------------------------------------------------------- this machine's setup

echo ""
if [ "$setup" = 0 ]; then
  if [ "$role" = site ]; then echo "Installed. Next: onyx setup --role site, then onyx site up"
  else echo "Installed. Next: onyx setup --role $role"; fi
  exit 0
fi
# at the terminal when there is one: setup signs you in, and a site enrolls, in your browser
code=0
if [ -n "$tty" ]; then ONYX_INSTALLER=1 "$dir/onyx" setup --role "$role" --human <"$tty" || code=$?
else ONYX_INSTALLER=1 "$dir/onyx" setup --role "$role" --human || code=$?; fi
if [ "$code" != 0 ]; then
  echo "" >&2
  echo "onyx install: onyx is installed, but its setup didn't finish (onyx setup exited $code)." >&2
  echo "Fix what it says above, then run:" >&2
  if [ "$role" = site ]; then echo "  onyx setup --role site && onyx site up" >&2
  else echo "  onyx setup --role $role" >&2; fi
  exit 1
fi
if [ "$role" = site ]; then
  echo "Bringing the site up (onyx site up)"
  echo ""
  if [ -n "$tty" ]; then "$dir/onyx" site up <"$tty" || code=$?
  else "$dir/onyx" site up || code=$?; fi
  if [ "$code" != 0 ]; then
    echo "" >&2
    echo "onyx install: the site didn't come up (onyx site up exited $code). To finish, run:" >&2
    echo "  onyx site up" >&2
    exit 1
  fi
fi
}

main "$@"
