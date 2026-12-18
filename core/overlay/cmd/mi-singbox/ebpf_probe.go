//go:build with_ebpf && (linux || android)

package main

import (
	"flag"
	"fmt"
	"os"
	"strings"

	commonEBPF "github.com/CHIZI-0618/sing-ebpf"
)

func runEBPFStatus(args []string) error {
	fs := flag.NewFlagSet("ebpf-status", flag.ExitOnError)
	mode := fs.String("mode", "shared", "Data path to inspect: all, local, or shared")
	localPlane := fs.String("local-data-plane", "", "Local data plane: cgroup or socket_assign")
	sharedPlane := fs.String("shared-data-plane", "", "Shared data plane: packet_rewrite or socket_assign")
	iface := fs.String("interface", "br-lan", "Configured shared interface (comma-separated)")
	localIface := fs.String("local-interface", "", "Interface to inspect for local TC")
	cgroupPath := fs.String("cgroup-path", "", "Cgroup v2 path to inspect")
	ipv6 := fs.Bool("ipv6", false, "Inspect IPv6 support")
	fakeipICMP := fs.Bool("fakeip-icmp", true, "Also inspect fakeip_icmp=reply support")
	jsonOut := fs.Bool("json", true, "Write probe report as JSON")
	_ = fs.Parse(args)

	if (*mode == "shared" || *mode == "all") && *sharedPlane == "" {
		*sharedPlane = "packet_rewrite"
	}
	if (*mode == "local" || *mode == "all") && *localPlane == "" {
		*localPlane = "cgroup"
	}

	var ifaces []string
	for _, s := range strings.Split(*iface, ",") {
		s = strings.TrimSpace(s)
		if s != "" {
			ifaces = append(ifaces, s)
		}
	}

	report, err := commonEBPF.ProbeKernel(commonEBPF.KernelProbeOptions{
		Mode:             commonEBPF.KernelProbeMode(*mode),
		LocalDataPlane:   commonEBPF.KernelProbeDataPlane(*localPlane),
		SharedDataPlane:  commonEBPF.KernelProbeDataPlane(*sharedPlane),
		Network:          []string{"tcp", "udp"},
		InterfaceNames:   ifaces,
		LocalInterface:   *localIface,
		CgroupPath:       *cgroupPath,
		EnableIPv6:       *ipv6,
		ICMPEchoReply:    *fakeipICMP,
		VerifyObjectLoad: true,
	})
	if err != nil {
		return err
	}
	if *jsonOut {
		if err := commonEBPF.WriteKernelProbeReportJSON(os.Stdout, report); err != nil {
			return err
		}
	} else {
		if err := commonEBPF.WriteKernelProbeReport(os.Stdout, report); err != nil {
			return err
		}
	}
	if issues := report.RequiredIssues(); issues > 0 {
		return fmt.Errorf("eBPF kernel probe found %d required issue(s): %w", issues, report.RequiredError())
	}
	return nil
}
