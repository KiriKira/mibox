#!/usr/bin/env bash
# Recompile the packet-rewrite program after changing sing-ebpf.patch.
# Needs clang and llvm-strip with the bpf target, and the kernel's UAPI headers (linux-libc-dev).
# Run core/build.sh once before, for the upstream checkout.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
CLANG="${CLANG:-clang}" LLVM_STRIP="${LLVM_STRIP:-llvm-strip}"
UPSTREAM_DIR="${UPSTREAM_DIR:-$PWD/../.upstream-ebpf}"
WORK="$(mktemp -d)"
trap 'chmod -R u+w "$WORK"; rm -rf "$WORK"' EXIT

tar -C "$UPSTREAM_DIR" --exclude=.git -cf - . | tar -C "$WORK" -xf -
EBPF="$(python3 ../patch_ebpf.py "$WORK" "${GO_BIN:-go}" --sources-only | tail -1)"
# The flags are upstream's (Makefile, BPF_CFLAGS).
(cd "$EBPF" && "$CLANG" -target bpfel -mcpu=v1 -O2 -g0 -ffreestanding \
  -mllvm -disable-block-placement -mllvm -disable-branch-fold -Wall -Werror -Wno-unused-function \
  -Inative -isystem "/usr/include/$(uname -m)-linux-gnu" -c native/shared_network.bpf.c -o "$WORK/object.o")
"$LLVM_STRIP" -g "$WORK/object.o"
cp "$WORK/object.o" shared_network_bpfel.o
python3 -c 'import pathlib, sys; sys.path.insert(0, ".."); import patch_ebpf; print(patch_ebpf.sources_hash(pathlib.Path(sys.argv[1])))' \
  "$EBPF" > shared_network.sha256
"$CLANG" --version | head -1
ls -l shared_network_bpfel.o
