#!/usr/bin/env bash
# The local spike: a ramp against one server on this box, the server pinned
# to SERVER_CPUS and the bots to BOT_CPUS. The scoring box has 8 vCPUs, which
# are 4 physical cores and their hyperthread siblings: on a 16-core, 32-thread
# box that is 0-3,16-19.
#
#   spike/ramp.sh tidepool      # the reference server, for a baseline
#   spike/ramp.sh nish          # ours
#
# Run ops/tune-linux.sh once as root first (socket buffers, fd limits).
# env: SERVER_BIN (build here) SERVER_CPUS (0-3,16-19) BOT_CPUS (4-15,20-31) WORKERS (the server CPUs) SEED (42) START (1000) STEP (1000)
#      STEP_SECS (60) WINDOW (45) MAX (0 = until a step fails) PORT (7000)
# Writes results/<who>-<time>/{ramp.json,bot.log,server.log,cpu.log}.
set -euo pipefail
WHO="${1:?usage: spike/ramp.sh tidepool|nish}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SERVER_CPUS="${SERVER_CPUS:-0-3,16-19}"
BOT_CPUS="${BOT_CPUS:-4-15,20-31}"
SEED="${SEED:-42}"
PORT="${PORT:-7000}"
START="${START:-1000}"
STEP="${STEP:-1000}"
STEP_SECS="${STEP_SECS:-60}"
WINDOW="${WINDOW:-45}"
MAX="${MAX:-0}"
# a server left on these ports (an earlier run, another session) would take
# the bots' traffic while ours fails to bind, and the ramp would measure it
if ss -Huln "( sport >= :$PORT and sport <= :$((PORT + 15)) )" | grep -q .; then
  echo "UDP ports $PORT-$((PORT + 15)) are in use; stop that server or set PORT" >&2
  ss -Hulnp "( sport >= :$PORT and sport <= :$((PORT + 15)) )" | head -3 >&2
  exit 69
fi
OUT="$HERE/results/$WHO-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"

# how many CPUs a taskset list like 8-31 or 0,2,4 names
count_cpus() { python3 -c "import sys;n=0
for p in sys.argv[1].split(','):
  a,_,b=p.partition('-'); n+=int(b or a)-int(a)+1
print(n)" "$1"; }
BOT_THREADS="$(count_cpus "$BOT_CPUS")"

(cd "$ROOT" && cargo build --release -q -p tide-bot -p tide-server)
BOT_MAP=()
case "$WHO" in
  tidepool)
    MAP="$ROOT/data/tidepool_terrain.txt"
    SERVER=("$ROOT/target/release/tide-server" --port "$PORT" --ports 16 --transport udp --terrain "$MAP")
    BOT_MAP=(--terrain "$MAP") ;;
  nish)
    # SERVER_BIN: ramp a binary built elsewhere (an A/B of two compilers) as is
    if [ -n "${SERVER_BIN:-}" ]; then SERVER=("$SERVER_BIN")
    else bash "$HERE/build.sh" >/dev/null; SERVER=("$HERE/bin/ping-of-doom"); fi ;;
  *) echo "unknown server: $WHO" >&2; exit 64 ;;
esac

ulimit -n 1000000 2>/dev/null || ulimit -n "$(ulimit -Hn)"
PORT="$PORT" HOTSPOT_SEED="$SEED" PIN_CPUS="$SERVER_CPUS" PIN="${PIN:-1}" taskset -c "$SERVER_CPUS" "${SERVER[@]}" > "$OUT/server.log" 2>&1 &
SPID=$!
# set -e also runs inside the trap: pkill -P fails when the server has no
# children (Tidepool), and that must not skip the kills after it
trap 'pkill -P $SPID 2>/dev/null || true; kill $SPID 2>/dev/null || true; kill $CPID 2>/dev/null || true; wait 2>/dev/null || true' EXIT
# the supervisor's and its workers' CPU use every 5 s, in % of one core (800 = all 8)
( prev=""; while sleep 5; do
    kill -0 "$SPID" 2>/dev/null || exit 0
    t=0
    for p in "$SPID" $(pgrep -P "$SPID"); do
      t=$(( t + $(awk '{print $14+$15}' "/proc/$p/stat" 2>/dev/null || echo 0) ))
    done
    [ -n "$prev" ] && echo "$(date +%T) $(( (t - prev) * 100 / ($(getconf CLK_TCK) * 5) ))%"
    prev=$t
  done ) > "$OUT/cpu.log" &
CPID=$!
sleep 2

ARGS=(--port "$PORT" --seed "$SEED" --transport udp --threads "$BOT_THREADS" --mode ramp
      --start "$START" --step "$STEP" --step-secs "$STEP_SECS" --window "$WINDOW" --out "$OUT/ramp.json")
[ "$MAX" != 0 ] && ARGS+=(--max "$MAX")
ARGS+=("${BOT_MAP[@]}")
set +e
taskset -c "$BOT_CPUS" "$ROOT/target/release/tide-bot" "${ARGS[@]}" 2>&1 | tee "$OUT/bot.log"
code=${PIPESTATUS[0]}
set -e
echo "bot exit $code; results in $OUT"
tail -n 3 "$OUT/server.log"
