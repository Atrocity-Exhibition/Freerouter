#!/usr/bin/env bash
set -Eeuo pipefail

REPO_ARCHIVE="https://github.com/Atrocity-Exhibition/Freerouter/archive/refs/tags/v1.2.0.tar.gz"
INSTALL_PREFIX="${FREEROUTER_INSTALL_PREFIX:-${HOME}/.local}"
INSTALL_BIN="${INSTALL_PREFIX}/bin"
TEMP_DIR="$(mktemp -d)"

cleanup() {
	rm -rf "$TEMP_DIR"
}
trap cleanup EXIT

fail() {
	printf 'FreeRouter installer: %s\n' "$*" >&2
	exit 1
}

if ! command -v node >/dev/null 2>&1; then
	fail "Node.js 24 or newer is required. Install Node.js, then run this installer again."
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null)" ||
	fail "Could not determine the installed Node.js version."
if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ ]] || ((NODE_MAJOR < 24)); then
	fail "Node.js 24 or newer is required (found $(node --version))."
fi

for command_name in npm npx curl tar; do
	command -v "$command_name" >/dev/null 2>&1 ||
		fail "Required command '$command_name' was not found."
done

mkdir -p "$TEMP_DIR/source" "$INSTALL_BIN"
printf 'Downloading FreeRouter source...\n'
curl --fail --silent --show-error --location "$REPO_ARCHIVE" -o "$TEMP_DIR/source.tar.gz" ||
	fail "Could not download the FreeRouter source archive."
tar -xzf "$TEMP_DIR/source.tar.gz" -C "$TEMP_DIR/source" --strip-components=1 ||
	fail "Could not unpack the FreeRouter source archive."

printf 'Installing dependencies and building FreeRouter...\n'
(
	cd "$TEMP_DIR/source"
	npx --yes pnpm@9.12.0 install --frozen-lockfile
	npx --yes pnpm@9.12.0 build
)

printf 'Packaging FreeRouter for installation...\n'
(
	cd "$TEMP_DIR/source"
	npm pack --pack-destination "$TEMP_DIR" --silent
)
PACKAGE_ARCHIVE=""
for candidate in "$TEMP_DIR"/freerouter-*.tgz; do
	if [[ -f "$candidate" ]]; then
		PACKAGE_ARCHIVE="$candidate"
		break
	fi
done
[[ -n "$PACKAGE_ARCHIVE" ]] || fail "Could not create the FreeRouter package archive."

printf 'Installing the freerouter command under %s...\n' "$INSTALL_PREFIX"
npm install --global --prefix "$INSTALL_PREFIX" --no-audit --no-fund "$PACKAGE_ARCHIVE" ||
	fail "Could not install FreeRouter under $INSTALL_PREFIX."

if [[ ":$PATH:" != *":$INSTALL_BIN:"* ]]; then
	SHELL_NAME="$(basename "${SHELL:-}")"
	case "$SHELL_NAME" in
	bash)
		RC_FILE="${HOME}/.bashrc"
		RC_LINE='export PATH="$HOME/.local/bin:$PATH"'
		;;
	zsh)
		RC_FILE="${HOME}/.zshrc"
		RC_LINE='export PATH="$HOME/.local/bin:$PATH"'
		;;
	fish)
		RC_FILE="${HOME}/.config/fish/config.fish"
		RC_LINE='fish_add_path "$HOME/.local/bin"'
		;;
	*)
		printf '\nAdd this directory to your PATH to use freerouter:\n  %s\n' "$INSTALL_BIN"
		RC_FILE=""
		;;
	esac

	if [[ -n "$RC_FILE" ]]; then
		mkdir -p "$(dirname "$RC_FILE")"
		touch "$RC_FILE"
		if ! grep -Fqx "$RC_LINE" "$RC_FILE"; then
			printf '\n%s\n' "$RC_LINE" >>"$RC_FILE"
			printf 'Added %s to PATH in %s.\n' "$INSTALL_BIN" "$RC_FILE"
		fi
		printf 'Open a new terminal (or reload %s) to use the command.\n' "$RC_FILE"
	fi
fi

printf '\nFreeRouter is installed. Try: %s/freerouter setup\n' "$INSTALL_BIN"
