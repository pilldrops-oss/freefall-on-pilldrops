"""Checks the usage events the app sends against Drop's service's lists. Run: python3 scripts/check-events.py

The app's EVENT_ENUMS (docs/app.js) must match the demo stand-in's (scripts/demo_fakes.py), which mirrors
drop-api; every event name the app sends must be allowed; and every literal the call sites pass for an
enum prop must be in its list.
"""
import ast
import json
import re
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
app = (root / "docs/app.js").read_text()
fakes = (root / "scripts/demo_fakes.py").read_text()

js = re.search(r"const EVENT_ENUMS = (\{.*?\n\})", app, re.S).group(1)
app_enums = json.loads(re.sub(r"(\w+):", r'"\1":', js.replace("'", '"')).replace(",\n}", "\n}"))
tree = ast.parse(fakes)
py = {t.targets[0].id: ast.literal_eval(t.value) for t in tree.body if isinstance(t, ast.Assign) and getattr(t.targets[0], "id", "") in ("EVENT_ENUMS", "EVENT_NAMES")}

failures = []
if app_enums != py["EVENT_ENUMS"]:
    failures.append(f"enum lists differ: app {app_enums} vs demo {py['EVENT_ENUMS']}")
sent = set(re.findall(r"track\('([a-z_0-9]+)'", app))
if sent - py["EVENT_NAMES"]:
    failures.append(f"names not allowed: {sorted(sent - py['EVENT_NAMES'])}")
# Literal values at the call sites that feed enum props.
uses = {
    ("capacity_wait_started", "plan"): re.findall(r"plan: machine\.free \? '(\w+)' : '(\w+)'", app),
    ("capacity_wait_ended", "outcome"): [re.findall(r"done\('(\w+)'", app)],
    ("agent_paused", "reason"): [re.findall(r"stopAgent\([^,()]+, '(\w+)'\)", app)],
}
for (name, prop), groups in uses.items():
    values = {v for g in groups for v in g}
    if not values:
        failures.append(f"no call site found for {name}.{prop}: update this check")
    elif values - set(app_enums[name][prop]):
        failures.append(f"{name}.{prop} sends {sorted(values - set(app_enums[name][prop]))}, not in {app_enums[name][prop]}")
    else:
        print(f"ok   {name}.{prop}: {sorted(values)}")

print("ok   enums match the demo stand-in" if app_enums == py["EVENT_ENUMS"] else "")
print(f"ok   {len(sent)} event names allowed" if not sent - py["EVENT_NAMES"] else "")
for f in failures:
    print("FAIL " + f)
sys.exit(1 if failures else 0)
