#!/usr/bin/env bash
set -euo pipefail

prefix=/opt/pragent-webrtc-webkit
version=2.54.3
sha256=2779c1b46f88762e8400650271ba14452dc4e30b37059981552d8b562b7d0862
workdir=$(mktemp -d "${RUNNER_TEMP:?}/pragent-webrtc-webkit.XXXXXXXX")
archive="$workdir/webkitgtk-$version.tar.xz"
if [[ -e "$prefix" ]]; then
  echo "Refusing to overwrite $prefix" >&2
  exit 1
fi

curl --fail --silent --show-error --location --retry 3 --max-time 300 \
  --output "$archive" "https://webkitgtk.org/releases/webkitgtk-$version.tar.xz"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum --check --strict
tar --extract --file "$archive" --directory "$workdir"

LDFLAGS=-fuse-ld=lld CC=clang CXX=clang++ cmake -S "$workdir/webkitgtk-$version" -B "$workdir/build" -G Ninja \
  -DPORT=GTK -DUSE_GTK4=OFF -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_INSTALL_LIBEXECDIR=libexec \
  -DENABLE_WEB_RTC=ON -DENABLE_MEDIA_STREAM=ON -DUSE_GSTREAMER_WEBRTC=ON -DUSE_LIBRICE=OFF \
  -DENABLE_BUBBLEWRAP_SANDBOX=ON -DENABLE_DOCUMENTATION=OFF -DENABLE_INTROSPECTION=OFF \
  -DENABLE_GAMEPAD=OFF -DENABLE_SPEECH_SYNTHESIS=OFF -DUSE_LIBBACKTRACE=OFF -DENABLE_WEBDRIVER=OFF \
  -DCMAKE_C_FLAGS_RELEASE='-O1 -DNDEBUG' -DCMAKE_CXX_FLAGS_RELEASE='-O1 -DNDEBUG'

for option in ENABLE_WEB_RTC ENABLE_MEDIA_STREAM USE_GSTREAMER_WEBRTC ENABLE_BUBBLEWRAP_SANDBOX; do
  grep -Fx "$option:BOOL=ON" "$workdir/build/CMakeCache.txt"
  grep -Fx "#define $option 1" "$workdir/build/cmakeconfig.h"
done
gst-inspect-1.0 webrtcbin >/dev/null
gst-inspect-1.0 nicesrc >/dev/null
jobs=$(( $(nproc) < 4 ? $(nproc) : 4 ))
cmake --build "$workdir/build" --parallel "$jobs"
DESTDIR="$workdir/install" cmake --install "$workdir/build" --strip

runtime="$workdir/install$prefix"
test -f "$runtime/lib/libwebkit2gtk-4.1.so.0"
test -x "$runtime/libexec/webkit2gtk-4.1/WebKitWebProcess"
test -x "$runtime/libexec/webkit2gtk-4.1/WebKitNetworkProcess"
sudo cp -a --no-preserve=ownership -- "$runtime" "$prefix"
