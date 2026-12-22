//go:build !linux

package trafficstats

import "net/netip"

func neighbours6() map[netip.Addr]string { return nil }
