#!/usr/bin/env bash
# Records assets/demo.gif: the real pi TUI, the real extension, real tool calls.
#
# The model replies come from assets/demo/mock-server.mjs, which replays
# assets/demo/script.mjs over an OpenAI-compatible endpoint. That keeps the
# recording free of API latency and byte-identical between runs, so the tape can
# rely on fixed sleeps instead of screen waits.
#
#   ./assets/demo/record.sh              # writes assets/demo.gif
#   ./assets/demo/record.sh -o out.mp4   # extra args go to vhs
#
# Needs: vhs, node, pi on PATH.

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
app="${PI_DEMO_APP:-/tmp/demo-app}"          # the project shown in the video
scratch="${PI_DEMO_SCRATCH:-/tmp/demo-app-record}" # wrapper, agent dir, request log
port="${PI_DEMO_PORT:-8787}"

command -v vhs >/dev/null || { echo "vhs not found" >&2; exit 1; }
command -v node >/dev/null || { echo "node not found" >&2; exit 1; }
pi_bin="$(command -v pi)" || { echo "pi not found" >&2; exit 1; }

# Fresh copy of the demo project and a throwaway agent dir, so every run starts
# from the same state and never touches ~/.pi/agent.
rm -rf "$app" "$scratch"
mkdir -p "$app" "$scratch/bin" "$scratch/agent"
cp -R "$repo/assets/demo/work/." "$app/"
cp -R "$repo/assets/demo/agent/." "$scratch/agent/"

# `pi` in the video is the real binary, with the demo model and this checkout loaded.
cat >"$scratch/bin/pi" <<EOF
#!/usr/bin/env bash
exec "$pi_bin" "\$@" \\
  -e "$repo/src/index.ts" \\
  --no-skills --no-mcp --no-context-files --no-session
EOF
chmod +x "$scratch/bin/pi"

node "$repo/assets/demo/mock-server.mjs" "$port" "$scratch/requests.log" &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT

for _ in $(seq 50); do
  curl -sf "http://127.0.0.1:$port/v1/models" >/dev/null && break
  sleep 0.1
done

cd "$app"
PATH="$scratch/bin:$PATH" \
  PI_CODING_AGENT_DIR="$scratch/agent" \
  PI_OFFLINE=1 \
  vhs "${PI_DEMO_TAPE:-$repo/assets/demo.tape}" -o "$repo/assets/demo.gif" "$@"
