#!/usr/bin/env bash
set -euo pipefail

archive=$1
dmg=$2
cli=$3
if [[ ${APPLE_SIGNING_IDENTITY:-} != 'Developer ID Application: '* ]]; then
  echo 'Expected APPLE_SIGNING_IDENTITY to name a Developer ID Application certificate' >&2
  exit 1
fi

# Check the app extracted from the actual updater archive. The build tree may
# also contain a different copy of PRAgent.app.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$archive" -C "$work"
app="$work/PRAgent.app"
cmp "$app/Contents/MacOS/pragent-cli" "$cli"
for item in "$app" "$dmg" "$cli"; do
  codesign --verify --strict --verbose=2 --deep "$item"
  info=$(codesign --display --verbose=4 "$item" 2>&1)
  if ! grep -Fxq "Authority=$APPLE_SIGNING_IDENTITY" <<< "$info"; then
    echo "Unexpected Developer ID on $item" >&2
    exit 1
  fi
  # 独立 Mach-O 不支持装订票据，已与经过公证的应用内文件逐字节比对。
  if [[ "$item" != "$cli" ]]; then xcrun stapler validate "$item"; fi
  if [[ "$item" != "$dmg" ]]; then
    if ! grep -Eq 'flags=.*[(,]runtime[,)]' <<< "$info"; then
      echo "$item is missing the hardened runtime flag" >&2
      exit 1
    fi
    if [[ "$item" == "$app" ]]; then spctl --assess --type execute --verbose=2 "$item"; fi
  else
    spctl --assess --type open --context context:primary-signature --verbose=2 "$item"
  fi
done
