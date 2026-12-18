//go:build !with_ebpf || (!linux && !android)

package main

import E "github.com/sagernet/sing/common/exceptions"

func runEBPFStatus(args []string) error {
	return E.New("eBPF is not included in this build (rebuild with -tags with_ebpf)")
}
