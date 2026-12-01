#!/usr/bin/env bash
set -euo pipefail

fixture=$1
if [[ "${RUNNER_OS:-}" != 'macOS' || "${RUNNER_ENVIRONMENT:-}" != 'github-hosted' ]]; then
  printf 'The isolated persistent-store comparison requires a GitHub-hosted macOS runner.\n' >&2
  exit 1
fi
scratch=$(mktemp -d "${RUNNER_TEMP:?}/pragent-local-render.XXXXXXXX")
xcrun swiftc -target "$(uname -m)-apple-macos14.0" -parse-as-library \
  "$fixture/macos-local-render.swift" -o "$scratch/BrowserWorker"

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

capture_started=$(date '+%Y-%m-%d %H:%M:%S')
capture_status=0
python3 - "$scratch" <<'PY' || capture_status=$?
import json
from pathlib import Path
import subprocess
import sys

root = Path(sys.argv[1])
variants = ('plain', 'signed-network', 'signed-offline')
modes = ('html', 'file', 'scheme')

def read_report(launcher, variant, mode, store_mode):
    bundle = root / f'{variant}.app'
    if launcher == 'direct':
        executable = bundle / 'Contents' / 'MacOS' / 'BrowserWorker'
        run = subprocess.run([executable, mode, store_mode], cwd='/', env={}, stdout=subprocess.PIPE, timeout=15, check=True)
        output = run.stdout
    else:
        report_path = root / f'{variant}-{mode}-{store_mode}.json'
        report_path.touch(mode=0o600, exist_ok=False)
        subprocess.run([
            '/usr/bin/open', '-n', '-W', '-g', '--stdout', report_path, '--stderr', '/dev/null',
            '-a', bundle, '--args', mode, store_mode,
        ], cwd='/', env={}, timeout=20, check=True)
        with report_path.open('rb') as report_file:
            output = report_file.read(4097)
    if len(output) > 4096:
        raise ValueError('Local WKWebView report exceeded its limit')
    report = json.loads(output)
    if not isinstance(report, dict) or report.get('mode') != mode or report.get('storeMode') != store_mode:
        raise ValueError('Mismatched local WKWebView probe report')
    return report

rendered_sources = []
for launcher, store_mode, sources in (
    ('direct', 'ephemeral', modes),
    ('launch-services', 'ephemeral', modes),
    ('direct', 'isolatedPersistent', ('html',)),
    ('launch-services', 'isolatedPersistent', ('html',)),
):
    rendered = set()
    for variant in variants:
        for mode in sources:
            try:
                report = read_report(launcher, variant, mode, store_mode)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(f'{launcher} {store_mode} {variant} {mode}: no valid report ({type(error).__name__})', flush=True)
                continue
            print(f'{launcher} {store_mode} {variant}: {json.dumps(report, sort_keys=True)}', flush=True)
            if (
                report.get('result') == 'rendered'
                and all(report.get(field) is True for field in ('pageStarted', 'pageCommitted', 'pageFinished', 'scriptExecuted'))
                and (mode != 'scheme' or report.get('schemeRequested') is True)
            ):
                rendered.add((variant, mode))
    controlled_modes = [mode for mode in sources if all((variant, mode) in rendered for variant in variants[:2])]
    offline_rendered = [mode for mode in controlled_modes if ('signed-offline', mode) in rendered]
    print(f'{launcher}/{store_mode}: positive controls={controlled_modes}, offline rendering={offline_rendered}', flush=True)
    rendered_sources.extend(f'{launcher}/{store_mode}/{mode}' for mode in offline_rendered)
if not rendered_sources:
    raise SystemExit('Offline App Sandbox did not render a local WKWebView source with both positive controls')
print(f'Offline local rendering observed for: {", ".join(rendered_sources)}; this is not admission.')
PY

if [[ "$capture_status" -ne 0 ]]; then
  signature='Application does not have permission to communicate with network resources'
  if fault_count=$(/usr/bin/log show --start "$capture_started" --style compact --predicate \
    "subsystem == 'com.apple.WebKit' AND eventMessage CONTAINS '$signature'" \
    | awk -v signature="$signature" 'index($0, signature) { count++ } END { print count+0 }'); then
    printf 'WebKit XPC network permission fault count during fixture: %s\n' "$fault_count"
  else
    printf 'WebKit XPC network permission fault logs unavailable.\n' >&2
  fi
fi
exit "$capture_status"
