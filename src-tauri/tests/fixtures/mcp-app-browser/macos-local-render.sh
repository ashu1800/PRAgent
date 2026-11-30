#!/usr/bin/env bash
set -euo pipefail

fixture=$1
scratch=$(mktemp -d "${RUNNER_TEMP:?}/pragent-local-render.XXXXXXXX")
xcrun swiftc -parse-as-library "$fixture/macos-local-render.swift" -o "$scratch/BrowserWorker"

for variant in plain signed-network signed-offline; do
  bundle="$scratch/$variant.app"
  mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources"
  cp "$fixture/macos-worker-info.plist" "$bundle/Contents/Info.plist"
  cp "$fixture/macos-local-render.html" "$bundle/Contents/Resources/local.html"
  cp "$scratch/BrowserWorker" "$bundle/Contents/MacOS/BrowserWorker"
  /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier ai.pragent.preflight.local-$variant" "$bundle/Contents/Info.plist"
  entitlements=''
  if [[ "$variant" == signed-network ]]; then
    entitlements="$fixture/macos-worker-network-control.entitlements"
  elif [[ "$variant" == signed-offline ]]; then
    entitlements="$fixture/macos-worker.entitlements"
  fi
  if [[ -n "$entitlements" ]]; then
    codesign --force --sign - --entitlements "$entitlements" "$bundle"
  else
    codesign --force --sign - "$bundle"
  fi
  codesign --verify --strict "$bundle"
done

capture_status=0
python3 - "$scratch" <<'PY' || capture_status=$?
import json
from pathlib import Path
import subprocess
import sys

root = Path(sys.argv[1])
controls_ok = True
offline_rendered = []
for variant in ('plain', 'signed-network', 'signed-offline'):
    executable = root / f'{variant}.app' / 'Contents' / 'MacOS' / 'BrowserWorker'
    for mode in ('html', 'file', 'scheme'):
        run = subprocess.run([executable, mode], cwd='/', env={}, stdout=subprocess.PIPE, timeout=15, check=True)
        report = json.loads(run.stdout)
        if report.get('mode') != mode:
            raise SystemExit('Mismatched local WKWebView probe report')
        print(f'{variant}: {json.dumps(report, sort_keys=True)}', flush=True)
        rendered = (
            report.get('result') == 'rendered'
            and all(report.get(field) is True for field in ('pageStarted', 'pageCommitted', 'pageFinished', 'scriptExecuted'))
            and (mode != 'scheme' or report.get('schemeRequested') is True)
        )
        if variant != 'signed-offline':
            controls_ok &= rendered
        elif rendered:
            offline_rendered.append(mode)
if not controls_ok:
    raise SystemExit('At least one local WKWebView positive control did not render')
if not offline_rendered:
    raise SystemExit('Offline App Sandbox did not render any local WKWebView source')
print(f'Offline local rendering observed for: {", ".join(offline_rendered)}; this is not admission.')
PY

if [[ "$capture_status" -ne 0 ]]; then
  /usr/bin/log show --last 3m --info --style compact --predicate \
    '(process == "com.apple.WebKit.WebContent" OR process == "com.apple.WebKit.Networking" OR process == "BrowserWorker") AND (eventMessage CONTAINS[c] "sandbox" OR eventMessage CONTAINS[c] "terminat" OR eventMessage CONTAINS[c] "denied" OR eventMessage CONTAINS[c] "NetworkProcess")' \
    | tail -n 45 || true
fi
exit "$capture_status"
