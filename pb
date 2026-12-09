#!/bin/sh
# Call a pi-bridge tool. Usage: ./pb pi_status
#                            ./pb pi_text '{"limit":2000}'
tool="$1"; [ -z "$tool" ] && { echo "usage: pb <tool> [json]" >&2; exit 2; }
args="${2:-}"; [ -z "$args" ] && args='{}'
printf '{"name":"%s","args":%s}' "$tool" "$args" > /tmp/pb.req

# the door wants the install token as well as loopback: a page cannot send either
TOKEN=$(cat "$HOME/.pi-bridge/token" 2>/dev/null)
if curl -s --max-time 3 -X POST http://127.0.0.1:8792/call \
     -H 'content-type: application/json' -H "x-pi-token: $TOKEN" \
     --data-binary @/tmp/pb.req -o /tmp/pb.out; then
  # a 401 means a server is running but refuses us, which the stdio path will still serve
  grep -q 'token required' /tmp/pb.out 2>/dev/null && node "$(dirname "$0")/once.mjs" "$tool" "$args" > /tmp/pb.out 2>/dev/null
else
  node "$(dirname "$0")/once.mjs" "$tool" "$args" > /tmp/pb.out 2>/dev/null
fi

python3 - <<'PY'
import json
try:
    d = json.load(open('/tmp/pb.out'))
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
