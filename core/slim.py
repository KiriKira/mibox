#!/usr/bin/env python3
"""Cut code the BE6500 Pro can never run from the sing-box build tree.

Runs after apply_patches.py. Every cut removes a dependency edge, so the linker drops the
whole subtree behind it. Each removed feature fails with a clear error instead of silently
misbehaving. Build with SLIM=0 to skip this step.
"""
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

from apply_patches import replace_once

EBPF = "github.com/CHIZI-0618/sing-ebpf"
QUIC = "github.com/sagernet/sing-quic"
CHI = "github.com/go-chi/chi/v5"
RENDER = "github.com/go-chi/render"


def localize(build_dir: Path, go: str, module: str) -> Path:
    """Copy a dependency into the build tree so it can be patched, and point go.mod at it."""
    dst = build_dir / "third_party" / re.sub(r"\W+", "-", module)
    if dst.exists():
        return dst
    info = json.loads(subprocess.check_output([go, "mod", "download", "-json", module], cwd=build_dir))
    shutil.copytree(info["Dir"], dst, copy_function=shutil.copyfile)
    for p in [dst, *dst.rglob("*")]:
        p.chmod(0o755 if p.is_dir() else 0o644)
    subprocess.check_call([go, "mod", "edit", f"-replace={module}=./{dst.relative_to(build_dir)}"], cwd=build_dir)
    return dst


def cut_cgroup_objects(ebpf: Path) -> None:
    # 16 cgroup objects (2.1 MB) exist to cover old kernels for the *local* data plane, i.e.
    # proxying the router's own processes. mibox only runs the shared plane on br-lan
    # (worker/src/builder.ts: local.enabled=false). TC / packet_rewrite objects stay.
    p = ebpf / "internal/core/loader.go"
    text, count = re.subn(r"(?m)^var (loadCgroup\w*) = BPFGen\.LoadCgroup\w*$", r"var \1 = localPlaneNotBuilt", p.read_text())
    if count != 16:
        raise RuntimeError(f"expected 16 cgroup loaders in {p}, found {count}")
    p.write_text(text + '''
func localPlaneNotBuilt() (*CiliumEBPF.CollectionSpec, error) {
	return nil, E.New("the local (cgroup) eBPF data plane is not part of this build, rebuild with SLIM=0")
}
''')


def cut_port_mapping(quic: Path) -> None:
    # UPnP / NAT-PMP / SSDP clients, only for Hysteria2 "realm" hole punching.
    (quic / "hysteria2/realm/portmap.go").write_text('''package realm

import (
	"context"
	"net/netip"
	"time"

	E "github.com/sagernet/sing/common/exceptions"
	"github.com/sagernet/sing/common/logger"
)

type PortMappingOptions struct {
	Timeout  time.Duration
	Lifetime time.Duration
}

type PortMapper struct{}

func NewPortMapper(ctx context.Context, logger logger.Logger, internalPort uint16, options PortMappingOptions) (*PortMapper, error) {
	return nil, E.New("port mapping is not part of this build, rebuild with SLIM=0")
}

func (m *PortMapper) Renew(ctx context.Context) (bool, error) { return false, nil }
func (m *PortMapper) ExternalAddr() netip.AddrPort            { return netip.AddrPort{} }
func (m *PortMapper) KeepAlive(done <-chan struct{})          {}
func (m *PortMapper) Close() error                            { return nil }
''')


def cut_profilers(build_dir: Path, chi: Path) -> None:
    # net/http/pprof + expvar register global handlers at init, so importing them is enough
    # to keep the whole profiler in the binary.
    (chi / "middleware/profiler.go").unlink()
    replace_once(build_dir / "experimental/clashapi/api_meta.go", '\t"github.com/go-chi/chi/v5/middleware"\n', "")
    replace_once(build_dir / "experimental/clashapi/api_meta.go", '\t\tr.Mount("/", middleware.Profiler())\n', "")
    p = build_dir / "debug_http.go"
    text = p.read_text()
    start, end = text.index('\t\tr.Route("/pprof"'), text.index("\t})\n\tserver := &http.Server{")
    text = (text[:start] + text[end:]).replace('\t"net/http/pprof"\n', "").replace('\t"strings"\n', "")
    p.write_text(text)
    # powerreport is the battery recorder of the mobile apps; only its types are referenced.
    p = build_dir / "service/powerreport/recorder.go"
    replace_once(p, '\t"runtime/pprof"\n', "")
    replace_once(p, "\terr = pprof.StartCPUProfile(file)\n", '\terr = E.New("profiling is not part of this build")\n')
    replace_once(p, "\tpprof.StopCPUProfile()\n", "")
    replace_once(p, '\tpprof.Lookup("goroutine").WriteTo(file, 0)\n', "")


def cut_xml(render: Path) -> None:
    # The API only ever speaks JSON.
    replace_once(render / "decoder.go", '\t"encoding/xml"\n', "")
    replace_once(render / "decoder.go", "\treturn xml.NewDecoder(r).Decode(v)\n", '\treturn errors.New("render: XML is not supported")\n')
    p = render / "responder.go"
    text = p.read_text()
    start = text.index("func XML(")
    end = text.index("\n}\n", start) + 3
    text = text[:start] + "func XML(w http.ResponseWriter, r *http.Request, v interface{}) {\n\tJSON(w, r, v)\n}\n" + text[end:]
    p.write_text(text.replace('\t"encoding/xml"\n', ""))


def cut_desktop(build_dir: Path) -> None:
    # D-Bus clients for systemd-resolved, NetworkManager, iwd and ConnMan. OpenWrt has none.
    settings, local = build_dir / "common/settings", build_dir / "dns/transport/local"
    for p in [*settings.glob("wifi_linux*.go"), local / "local_resolved_linux.go"]:
        p.unlink()
    replace_once(settings / "wifi_stub.go", "//go:build !linux && !windows\n", "//go:build !windows\n")
    replace_once(local / "local_resolved_stub.go", "//go:build !linux\n\n", "")


def cut_ui_download(build_dir: Path) -> None:
    # The dashboard ships with the bundle. An empty ui/ must not pull a third-party one.
    (build_dir / "experimental/clashapi/server_resources.go").write_text('''package clashapi

import E "github.com/sagernet/sing/common/exceptions"

func (s *Server) checkAndDownloadExternalUI() {
}

func (s *Server) downloadExternalUI() error {
	return E.New("the dashboard is updated together with mibox")
}
''')


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(f"Usage: {sys.argv[0]} <build_dir> <go binary>")
    build_dir, go = Path(sys.argv[1]).resolve(), sys.argv[2]
    cut_cgroup_objects(localize(build_dir, go, EBPF))
    cut_port_mapping(localize(build_dir, go, QUIC))
    cut_profilers(build_dir, localize(build_dir, go, CHI))
    cut_xml(localize(build_dir, go, RENDER))
    cut_desktop(build_dir)
    cut_ui_download(build_dir)
    print("Slimmed", build_dir)


if __name__ == "__main__":
    main()
