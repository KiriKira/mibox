package trafficstats

import (
	"net/netip"

	"github.com/sagernet/netlink"
	"golang.org/x/sys/unix"
)

// neighbours6 maps the IPv6 addresses the kernel has resolved to their MAC.
func neighbours6() map[netip.Addr]string {
	list, err := netlink.NeighList(0, unix.AF_INET6)
	if err != nil {
		return nil
	}
	macs := make(map[netip.Addr]string, len(list))
	for _, n := range list {
		addr, ok := netip.AddrFromSlice(n.IP)
		if !ok || !addr.IsGlobalUnicast() || len(n.HardwareAddr) != 6 {
			continue
		}
		macs[addr] = n.HardwareAddr.String()
	}
	return macs
}
