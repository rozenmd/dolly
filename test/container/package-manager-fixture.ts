                                                                                                
export const pnpmFallbackFixture = `set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export HOME="$root/home" XDG_CACHE_HOME="$root/cache" npm_config_cache="$root/npm-cache"
export DOLLY_SHIM_DIR="$root/shims" PATH="$root/bin:$root/shims:$PATH"
mkdir -p "$root/repo" "$root/bin" "$HOME" "$DOLLY_SHIM_DIR"
cd "$root/repo"
printf '%s' '{"private":true,"devEngines":{"packageManager":{"name":"pnpm","version":"12.20.0"}},"dependencies":{"is-number":"7.0.0"},"scripts":{"postinstall":"pnpm --version > lifecycle-version"}}' > package.json
printf 'registry=https://registry.npmjs.org/\\n' > .npmrc
cat > "$root/bin/npx" <<'FAKE'
#!/bin/sh
echo EAI_AGAIN >&2
exit 23
FAKE
chmod +x "$root/bin/npx"
python3 "\${SETUP:-/usr/local/lib/dolly-setup.py}"
test "$(cat lifecycle-version)" = 12.20.0
test "$("$DOLLY_SHIM_DIR/pnpm" --version)" = 12.20.0
node -e 'if (!require("is-number")(42)) process.exit(1)'
`;
