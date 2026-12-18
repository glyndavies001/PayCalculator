#!/bin/sh
# Builds Vaulted with an in-memory database in place of Supabase, signed in as the owner with two-step done, for
# run.js (does it open, any errors?) and test2.js (payslips and documents from email, crash saving).
#   tools/apptest/make.sh [path/to/App.js]      (default: src/App.js; builds into /tmp/apptest/build)
#   (cd /tmp/apptest/build && python3 -m http.server 8773 >/dev/null 2>&1 &)
#   node tools/apptest/run.js 8773 open      and      node tools/apptest/test2.js 8773
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
APP="${1:-$REPO/src/App.js}"
W=/tmp/apptest
rm -rf "$W" && mkdir -p "$W/src"
cp "$REPO/package.json" "$W/package.json"
cp -r "$REPO/public" "$W/public"
ln -s "$REPO/node_modules" "$W/node_modules"
cp -r "$REPO/src/." "$W/src/"            # charts.js and anything else App.js imports
cp "$HERE/index.js" "$W/src/index.js"
python3 - "$APP" "$HERE/mock.js" "$W/src/App.js" <<'PY'
import re, sys
src = open(sys.argv[1], encoding="utf-8").read()
mock = open(sys.argv[2], encoding="utf-8").read()
lines = src.split("\n")
i = [k for k, l in enumerate(lines) if l.startswith("const supabase = createClient(")]
assert len(i) == 1, "couldn't find the Supabase client line"
lines[i[0]] = mock
# what test2.js calls, where this App.js has it (an older one may not)
names = ["autoFileChoice", "policyFromProvider", "monthNum", "extraPayLine", "addPayslip", "normaliseMonth",
         "carTrips", "carLevelColour", "carFillGauge", "carGaugeLitres", "carStats", "carAlerts", "carWeekStart"]
have = [n for n in names if re.search(r"^(function|const) " + n + r"\b", src, re.M)]
lines.append("export { " + ", ".join(have) + " };" if have else "")
open(sys.argv[3], "w", encoding="utf-8").write("\n".join(lines))
PY
cd "$W" && CI=true GENERATE_SOURCEMAP=false npx react-scripts build > build.log 2>&1 || { tail -40 build.log; exit 1; }
echo "built $W/build"
