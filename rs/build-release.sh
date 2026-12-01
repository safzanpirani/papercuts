#!/bin/sh
# Cross-build on Linux using mbx, cargo-zigbuild and cargo-xwin. Do not install.
set -eu
out=${1:?usage: sh build-release.sh /absolute/staging/directory}
case $out in /*) ;; *) echo 'staging directory must be absolute' >&2; exit 2;; esac
for target in aarch64-apple-darwin aarch64-unknown-linux-musl x86_64-unknown-linux-musl x86_64-pc-windows-msvc; do
    mkdir -p "$out/$target"
    case $target in
        x86_64-pc-windows-msvc) mbx xwin build --release --locked --target "$target"; ext=.exe ;;
        *) mbx zigbuild --release --locked --target "$target"; ext= ;;
    esac
    cp "target/$target/release/papercuts$ext" "$out/$target/"
    cp LICENSE-UNICODE "$out/$target/"
done
