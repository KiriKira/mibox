#!/usr/bin/env python3
"""Apply mibox's changes to the eBPF data plane, with the kernel object built from them.

core/ebpf/sing-ebpf.patch  the packet-rewrite program and its loader (CHIZI-0618/sing-ebpf)
core/ebpf/sing-box.patch   its user in sing-box (protocol/ebpf)
core/ebpf/*.o              the program, compiled by generate.sh. Checked in like upstream's, so a
                           build needs no clang and always ships the object that was tested.
"""
import hashlib
import shutil
import subprocess
import sys
from pathlib import Path

from slim import EBPF, localize

HERE = Path(__file__).resolve().parent / "ebpf"
OBJECT = "shared_network_bpfel.o"
SOURCES_HASH = HERE / "shared_network.sha256"


def sources_hash(ebpf: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted((ebpf / "native").glob("*.[ch]")):
        digest.update(path.name.encode() + b"\0" + path.read_bytes())
    return digest.hexdigest()


def patch(tree: Path, name: str) -> None:
    # No fuzz: a hunk that no longer fits must be looked at, not guessed.
    subprocess.check_call(["patch", "-p1", "-F0", "-s", "-d", str(tree), "-i", str(HERE / name)])


def main() -> None:
    if len(sys.argv) not in (3, 4):
        sys.exit(f"Usage: {sys.argv[0]} <build_dir> <go binary> [--sources-only]")
    build_dir, go = Path(sys.argv[1]).resolve(), sys.argv[2]
    ebpf = localize(build_dir, go, EBPF)
    patch(ebpf, "sing-ebpf.patch")
    patch(build_dir, "sing-box.patch")
    if len(sys.argv) == 4:
        print(ebpf)
        return
    if SOURCES_HASH.read_text().strip() != sources_hash(ebpf):
        sys.exit(f"core/ebpf/{OBJECT} was not built from these sources, run core/ebpf/generate.sh")
    shutil.copyfile(HERE / OBJECT, ebpf / "internal/bpfgen" / OBJECT)
    print("Patched the eBPF data plane in", build_dir)


if __name__ == "__main__":
    main()
