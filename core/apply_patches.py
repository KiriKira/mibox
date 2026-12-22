#!/usr/bin/env python3
"""Apply minimal, deterministic mi-singbox patches & overlay onto a sing-box v1.14.8 build tree."""
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OVERLAY = ROOT / "overlay"


def replace_once(path: Path, target: str, replacement: str) -> None:
    text = path.read_text(encoding="utf-8")
    # "Already applied" only counts when the replacement is not simply a part of the target:
    # a patch that deletes lines would otherwise be skipped without a word.
    if replacement and replacement in text and replacement not in target:
        return
    count = text.count(target)
    if count != 1:
        raise RuntimeError(f"Expected 1 occurrence in {path}, found {count} for:\n{target}")
    path.write_text(text.replace(target, replacement, 1), encoding="utf-8")


def patch_option_experimental(build_dir: Path) -> None:
    p = build_dir / "option/experimental.go"
    replace_once(
        p,
        "\tV2RayAPI  *V2RayAPIOptions  `json:\"v2ray_api,omitempty\"`\n\tDebug     *DebugOptions     `json:\"debug,omitempty\"`\n}",
        "\tV2RayAPI     *V2RayAPIOptions     `json:\"v2ray_api,omitempty\"`\n"
        "\tTrafficStats *TrafficStatsOptions `json:\"traffic_stats,omitempty\"`\n"
        "\tDebug        *DebugOptions        `json:\"debug,omitempty\"`\n"
        "}\n\n"
        "type TrafficStatsOptions struct {\n"
        "\tEnabled          bool               `json:\"enabled,omitempty\"`\n"
        "\tPath             string             `json:\"path,omitempty\"`\n"
        "\tFlushInterval    badoption.Duration `json:\"flush_interval,omitempty\"`\n"
        "\tRetentionDays    int                `json:\"retention_days,omitempty\"`\n"
        "\tMaxTargetsPerDay int                `json:\"max_targets_per_day,omitempty\"`\n"
        "\tUpdateScript     string             `json:\"update_script,omitempty\"`\n"
        "\tBypassDir        string             `json:\"bypass_dir,omitempty\"`\n"
        "\tConfigPath       string             `json:\"config_path,omitempty\"`\n"
        "}",
    )


def patch_trafficcontrol_manager(build_dir: Path) -> None:
    p = build_dir / "common/trafficcontrol/manager.go"
    # Reduce closed ring buffer (trafficstats tracks full history) and keep closed totals O(1)
    replace_once(
        p,
        "const closedConnectionsLimit = 1000",
        "const closedConnectionsLimit = 64",
    )
    replace_once(
        p,
        "\teventSubscriber *observable.Subscriber[ConnectionEvent]\n\teventObserver   *observable.Observer[ConnectionEvent]\n}",
        "\teventSubscriber *observable.Subscriber[ConnectionEvent]\n"
        "\teventObserver   *observable.Observer[ConnectionEvent]\n\n"
        "\tcloseHooksAccess sync.RWMutex\n"
        "\tcloseHooks       []func(*TrackerMetadata)\n"
        "}\n\n"
        "func (m *Manager) AddCloseHook(fn func(*TrackerMetadata)) {\n"
        "\tif fn == nil {\n"
        "\t\treturn\n"
        "\t}\n"
        "\tm.closeHooksAccess.Lock()\n"
        "\tm.closeHooks = append(m.closeHooks, fn)\n"
        "\tm.closeHooksAccess.Unlock()\n"
        "}",
    )
    replace_once(
        p,
        "\tif m.closedConnections.Len() >= closedConnectionsLimit {\n"
        "\t\tevicted := m.closedConnections.PopFront()\n"
        "\t\tm.closedUploadTotal += evicted.Upload.Load()\n"
        "\t\tm.closedDownloadTotal += evicted.Download.Load()\n"
        "\t}\n"
        "\tm.closedConnections.PushBack(metadataCopy)\n"
        "\tm.closedConnectionsAccess.Unlock()",
        "\tm.closedUploadTotal += metadataCopy.Upload.Load()\n"
        "\tm.closedDownloadTotal += metadataCopy.Download.Load()\n"
        "\tif m.closedConnections.Len() >= closedConnectionsLimit {\n"
        "\t\tm.closedConnections.PopFront()\n"
        "\t}\n"
        "\tm.closedConnections.PushBack(metadataCopy)\n"
        "\tm.closedConnectionsAccess.Unlock()\n"
        "\tm.closeHooksAccess.RLock()\n"
        "\thooks := m.closeHooks\n"
        "\tm.closeHooksAccess.RUnlock()\n"
        "\tfor _, fn := range hooks {\n"
        "\t\tfn(&metadataCopy)\n"
        "\t}",
    )
    # O(1) closed totals in Total() and Clear() (no O(N) closedConnections loop!)
    replace_once(
        p,
        "\tuplinkTotal = m.closedUploadTotal\n"
        "\tdownlinkTotal = m.closedDownloadTotal\n"
        "\tfor element := m.closedConnections.Front(); element != nil; element = element.Next() {\n"
        "\t\tuplinkTotal += element.Value.Upload.Load()\n"
        "\t\tdownlinkTotal += element.Value.Download.Load()\n"
        "\t}\n"
        "\tm.connections.Range(",
        "\tuplinkTotal = m.closedUploadTotal\n"
        "\tdownlinkTotal = m.closedDownloadTotal\n"
        "\tm.connections.Range(",
    )
    replace_once(
        p,
        "\tdefer m.closedConnectionsAccess.Unlock()\n"
        "\tfor element := m.closedConnections.Front(); element != nil; element = element.Next() {\n"
        "\t\tm.closedUploadTotal += element.Value.Upload.Load()\n"
        "\t\tm.closedDownloadTotal += element.Value.Download.Load()\n"
        "\t}\n"
        "\tm.closedConnections.Init()",
        "\tdefer m.closedConnectionsAccess.Unlock()\n"
        "\tm.closedConnections.Init()",
    )


def patch_box(build_dir: Path) -> None:
    p = build_dir / "box.go"
    replace_once(
        p,
        '\t"github.com/sagernet/sing-box/experimental/deprecated"\n',
        '\t"github.com/sagernet/sing-box/experimental/deprecated"\n'
        '\t"github.com/sagernet/sing-box/experimental/trafficstats"\n',
    )
    replace_once(
        p,
        '\tboxService "github.com/sagernet/sing-box/adapter/service"\n',
        '\tboxService "github.com/sagernet/sing-box/adapter/service"\n'
        '\t"github.com/sagernet/sing-box/common/antiloop"\n',
    )
    replace_once(
        p,
        '\t\treturn nil, E.Cause(err, "initialize router")\n\t}\n\tif needClashAPI',
        '\t\treturn nil, E.Cause(err, "initialize router")\n\t}\n'
        '\tif antiLoop := antiloop.New(ctx, logFactory.NewLogger("anti-loop"), options.Options); antiLoop != nil {\n'
        "\t\trouter.InsertRuleAfterSniff(antiLoop.Rule())\n"
        "\t\tinternalServices = append(internalServices, antiLoop)\n"
        "\t}\n"
        "\tif needClashAPI",
    )
    replace_once(
        p,
        "\t\ttrafficManager := trafficcontrol.NewManager()\n"
        "\t\tservice.MustRegisterPtr(ctx, trafficManager)\n"
        "\t\trouter.AppendTracker(trafficManager)\n"
        "\t\tinternalServices = append(internalServices, trafficManager)",
        "\t\ttrafficManager := trafficcontrol.NewManager()\n"
        "\t\tservice.MustRegisterPtr(ctx, trafficManager)\n"
        "\t\trouter.AppendTracker(trafficManager)\n"
        "\t\tinternalServices = append(internalServices, trafficManager)\n"
        "\t\ttrafficStats := trafficstats.NewService(ctx, logFactory.NewLogger(\"traffic-stats\"), trafficManager, experimentalOptions.TrafficStats)\n"
        "\t\tservice.MustRegisterPtr(ctx, trafficStats)\n"
        "\t\tinternalServices = append(internalServices, trafficStats)",
    )


def patch_clashapi_server(build_dir: Path) -> None:
    p = build_dir / "experimental/clashapi/server.go"
    replace_once(
        p,
        '\t"github.com/sagernet/sing-box/experimental/clashmode"\n',
        '\t"github.com/sagernet/sing-box/experimental/clashmode"\n'
        '\t"github.com/sagernet/sing-box/experimental/trafficstats"\n',
    )
    replace_once(
        p,
        "\t\ts.setupMetaAPI(r)\n\t})",
        "\t\ts.setupMetaAPI(r)\n"
        "\t\tif ts := service.PtrFromContext[trafficstats.Service](ctx); ts != nil {\n"
        "\t\t\tr.Mount(\"/api/stats\", ts.StatsRouter())\n"
        "\t\t\tr.Mount(\"/api/system\", ts.SystemRouter(s.clashMode.Mode, s.clashMode.ModeList))\n"
        "\t\t}\n"
        "\t})",
    )
    # Immutable caching + precompressed assets for the dashboard
    replace_once(
        p,
        'http.StripPrefix("/ui/", http.FileServer(Dir(s.externalUI)))',
        'http.StripPrefix("/ui/", trafficstats.UIHandler(Dir(s.externalUI)))',
    )
    # Allow browser visiting http://router:9999/ directly to redirect to /ui/ without 401
    replace_once(
        p,
        "\t\t\tif serverSecret == \"\" {\n\t\t\t\tnext.ServeHTTP(w, r)\n\t\t\t\treturn\n\t\t\t}",
        "\t\t\tif serverSecret == \"\" {\n"
        "\t\t\t\tnext.ServeHTTP(w, r)\n"
        "\t\t\t\treturn\n"
        "\t\t\t}\n"
        "\t\t\tif r.URL.Path == \"/\" && r.Header.Get(\"Authorization\") == \"\" && strings.Contains(r.Header.Get(\"Accept\"), \"text/html\") {\n"
        "\t\t\t\tnext.ServeHTTP(w, r)\n"
        "\t\t\t\treturn\n"
        "\t\t\t}",
    )


def patch_clashapi_connections(build_dir: Path) -> None:
    # The dashboard streams every open connection once a second. Encoding fixed structs
    # instead of nested map[string]any skips the key sorting and most allocations.
    p = build_dir / "experimental/clashapi/connections.go"
    text = p.read_text(encoding="utf-8")
    if "type connectionJSON struct" in text:
        return
    start = text.index("\treturn json.Marshal(map[string]any{\n\t\t\"id\": c.ID,")
    end = text.index("\n}\n", start)
    text = text[:start] + (
        "\treturn json.Marshal(connectionJSON{\n"
        "\t\tID: c.ID,\n"
        "\t\tMetadata: connectionMetadataJSON{\n"
        "\t\t\tNetwork:         c.Metadata.Network,\n"
        "\t\t\tType:            inbound,\n"
        "\t\t\tSourceIP:        c.Metadata.Source.Addr,\n"
        "\t\t\tDestinationIP:   c.Metadata.Destination.Addr,\n"
        "\t\t\tSourcePort:      strconv.Itoa(int(c.Metadata.Source.Port)),\n"
        "\t\t\tDestinationPort: strconv.Itoa(int(c.Metadata.Destination.Port)),\n"
        "\t\t\tHost:            domain,\n"
        "\t\t\tDNSMode:         \"normal\",\n"
        "\t\t\tProcessPath:     processPath,\n"
        "\t\t},\n"
        "\t\tUpload:   c.Upload.Load(),\n"
        "\t\tDownload: c.Download.Load(),\n"
        "\t\tStart:    c.CreatedAt,\n"
        "\t\tChains:   c.Chain,\n"
        "\t\tRule:     rule,\n"
        "\t})"
    ) + text[end:]
    text = text.replace(
        "type connectionObject trafficcontrol.TrackerMetadata\n",
        "type connectionObject trafficcontrol.TrackerMetadata\n\n"
        "type connectionMetadataJSON struct {\n"
        "\tNetwork         string     `json:\"network\"`\n"
        "\tType            string     `json:\"type\"`\n"
        "\tSourceIP        netip.Addr `json:\"sourceIP\"`\n"
        "\tDestinationIP   netip.Addr `json:\"destinationIP\"`\n"
        "\tSourcePort      string     `json:\"sourcePort\"`\n"
        "\tDestinationPort string     `json:\"destinationPort\"`\n"
        "\tHost            string     `json:\"host\"`\n"
        "\tDNSMode         string     `json:\"dnsMode\"`\n"
        "\tProcessPath     string     `json:\"processPath\"`\n"
        "}\n\n"
        "type connectionJSON struct {\n"
        "\tID          uuid.UUID              `json:\"id\"`\n"
        "\tMetadata    connectionMetadataJSON `json:\"metadata\"`\n"
        "\tUpload      int64                  `json:\"upload\"`\n"
        "\tDownload    int64                  `json:\"download\"`\n"
        "\tStart       time.Time              `json:\"start\"`\n"
        "\tChains      []string               `json:\"chains\"`\n"
        "\tRule        string                 `json:\"rule\"`\n"
        "\tRulePayload string                 `json:\"rulePayload\"`\n"
        "}\n",
        1,
    ).replace('\t"net/http"\n', '\t"net/http"\n\t"net/netip"\n', 1)
    p.write_text(text, encoding="utf-8")


def patch_log_audience(build_dir: Path) -> None:
    # With the Clash API enabled, upstream renders every debug/trace entry (rules turned into
    # strings, per connection and per DNS query) even when nobody is watching the log stream.
    p = build_dir / "log/observable.go"
    replace_once(
        p,
        "\tobserver          *observable.Observer[Entry]\n",
        "\tobserver          *observable.Observer[Entry]\n\tviewers           sync.Map // observable.Subscription[Entry] -> struct{}\n"
        "\tsubscriptions     atomic.Int32\n",
    )
    replace_once(
        p,
        "\treturn f.observer.Subscribe()\n",
        "\tsubscription, done, err = f.observer.Subscribe()\n"
        "\tif err == nil {\n"
        "\t\tf.viewers.Store(subscription, struct{}{})\n"
        "\t\tf.subscriptions.Add(1)\n"
        "\t}\n"
        "\treturn\n",
    )
    replace_once(
        p,
        "\tf.observer.UnSubscribe(sub)\n",
        # The observer ignores a second UnSubscribe, so the count has to as well.
        "\tif _, watching := f.viewers.LoadAndDelete(sub); watching {\n"
        "\t\tf.subscriptions.Add(-1)\n"
        "\t}\n"
        "\tf.observer.UnSubscribe(sub)\n",
    )
    replace_once(
        p,
        "\tif f.needObservable {\n\t\tf.subscriber.Emit(",
        "\tif f.subscriptions.Load() > 0 {\n\t\tf.subscriber.Emit(",
    )
    replace_once(
        p,
        "len(platformWriters) == 0 && !l.needObservable {",
        "len(platformWriters) == 0 && l.subscriptions.Load() == 0 {",
    )


def copy_overlay(build_dir: Path) -> None:
    for src in OVERLAY.rglob("*"):
        if src.is_dir():
            continue
        rel = src.relative_to(OVERLAY)
        dst = build_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def prune_unused_include_stubs(build_dir: Path) -> None:
    # Remove unused include files that were replaced by our minimal registry
    keep = {"registry.go", "quic.go", "quic_stub.go", "clashapi.go", "clashapi_stub.go", "ebpf.go", "ebpf_stub.go"}
    inc_dir = build_dir / "include"
    for f in inc_dir.iterdir():
        if f.is_file() and f.name not in keep:
            f.unlink()


def main() -> None:
    if len(sys.argv) != 2:
        print(f"Usage: {sys.argv[0]} <build_dir>", file=sys.stderr)
        sys.exit(1)
    build_dir = Path(sys.argv[1]).resolve()
    copy_overlay(build_dir)
    prune_unused_include_stubs(build_dir)
    patch_option_experimental(build_dir)
    patch_trafficcontrol_manager(build_dir)
    patch_box(build_dir)
    patch_clashapi_server(build_dir)
    patch_clashapi_connections(build_dir)
    patch_log_audience(build_dir)
    print("Patches and overlay applied cleanly to", build_dir)


if __name__ == "__main__":
    main()
