#!/bin/sh
# Call a pi-bridge tool. Usage: ./pb pi_status
#                            ./pb pi_text '{"limit":2000}'
#
# Every call has files of its own, so calls made side by side cannot read each other's replies,
# and the token reaches curl on stdin, never among the arguments the process list shows. Until
# 2026-12-10 every call shared /tmp/pb.req and /tmp/pb.out, the token was a curl argument, and a
# call slower than three seconds was abandoned and sent again through the fallback, so it acted
# twice.
tool="$1"; [ -z "$tool" ] && { echo "usage: pb <tool> [json]" >&2; exit 2; }
args="${2:-}"; [ -z "$args" ] && args='{}'
port="${PI_BRIDGE_HTTP_PORT:-8792}"
work=$(mktemp -d "${TMPDIR:-/tmp}/pb.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
trap 'exit 130' HUP INT TERM
req="$work/req"; out="$work/out"
printf '{"name":"%s","args":%s}' "$tool" "$args" > "$req"

# the door wants the install token as well as loopback: a page cannot send either
TOKEN=$(cat "$HOME/.pi-bridge/token" 2>/dev/null)
# no overall time limit: a call takes as long as its tool, and one abandoned early was then sent
# again below while the first was still running
# the session this shell belongs to, so the bridge keeps its tabs apart from another agent's: the
# harness's session id, or PI_BRIDGE_SESSION; a name the bridge would not accept is left out
session=${PI_BRIDGE_SESSION:-$PI_SESSION_ID}
case $session in (*[!A-Za-z0-9._:-]*|'') session=default ;; esac
printf 'x-pi-token: %s\nx-pi-session: %s\n' "$TOKEN" "$session" | curl -s --connect-timeout 2 -X POST "http://127.0.0.1:$port/call" \
  -H 'content-type: application/json' -H @- --data-binary @"$req" -o "$out"
code=$?
case $code in
  0) # a 401 means a server is running but refuses us, which the stdio path will still serve
     grep -q 'token required' "$out" 2>/dev/null && node "$(dirname "$0")/once.mjs" "$tool" "$args" > "$out" 2>/dev/null ;;
  7) # nothing is listening on the door: a one-off server answers instead
     node "$(dirname "$0")/once.mjs" "$tool" "$args" > "$out" 2>/dev/null ;;
  *) # the call may have reached the server already, so it is not sent a second time
     echo "pb: no reply from the door (curl exit $code); the call was not sent again" >&2 ;;
esac

python3 - "$out" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print('no response'); raise SystemExit(0)
c = (d.get('content') or [{}])[0]
if c.get('type') == 'image':
    print('[image ~%d KB]' % (len(c.get('data','')) * 3 // 4096))
else:
    print((c.get('text') or json.dumps(d))[:20000])
if d.get('isError'):
    print('(error)')
PY
