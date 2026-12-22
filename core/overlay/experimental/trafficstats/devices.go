package trafficstats

import (
	"bufio"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"

	"github.com/go-chi/render"
)

// DeviceRecord names one address. A device has several under IPv6; they share its MAC.
type DeviceRecord struct {
	IP   string `json:"ip"`
	MAC  string `json:"mac"`
	Name string `json:"name"`
}

type nameSources struct {
	leases     string // dnsmasq
	hosts      string // odhcpd: one file up to OpenWrt 24.10, later one per interface
	neighbours func() map[netip.Addr]string
}

var defaultNameSources = nameSources{
	leases:     "/tmp/dhcp.leases",
	hosts:      "/tmp/hosts/odhcpd*",
	neighbours: neighbours6,
}

func eachLine(path string, visit func(fields []string)) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		visit(strings.Fields(sc.Text()))
	}
}

// devices lists the DHCPv4 leases first, then the IPv6 addresses that belong to a known device.
//
// DHCPv6 leases alone would miss most IPv6 traffic: phones never ask for one and PCs prefer
// their temporary SLAAC address. The kernel's neighbour table knows the MAC behind each of
// those, and the MAC leads to the name.
func (n nameSources) devices() []DeviceRecord {
	devices := []DeviceRecord{}
	names := make(map[string]string) // by MAC; "" when known without a name
	known := make(map[netip.Addr]struct{})
	macs := n.neighbours()

	// "<expiry> <mac> <ip> <hostname|*> <client-id>"
	eachLine(n.leases, func(fields []string) {
		if len(fields) < 4 {
			return
		}
		addr, err := netip.ParseAddr(fields[2])
		if err != nil {
			return
		}
		mac, name := strings.ToLower(fields[1]), fields[3]
		if name == "*" {
			name = ""
		}
		if addr.Is6() {
			mac = macs[addr] // dnsmasq writes the IAID there
		}
		if mac != "" && names[mac] == "" {
			names[mac] = name
		}
		known[addr] = struct{}{}
		devices = append(devices, DeviceRecord{addr.String(), mac, name})
	})

	// "<ip>	[<fqdn>	]<hostname>", between "#" lines in the older format
	files, _ := filepath.Glob(n.hosts)
	for _, file := range files {
		eachLine(file, func(fields []string) {
			if len(fields) < 2 {
				return
			}
			addr, err := netip.ParseAddr(fields[0])
			if err != nil {
				return
			}
			if _, dup := known[addr]; dup {
				return
			}
			known[addr] = struct{}{}
			mac, name := macs[addr], fields[len(fields)-1]
			if mac != "" && names[mac] == "" {
				names[mac] = name
			}
			devices = append(devices, DeviceRecord{addr.String(), mac, name})
		})
	}

	for addr, mac := range macs {
		if _, dup := known[addr]; dup {
			continue
		}
		if name, ours := names[mac]; ours {
			devices = append(devices, DeviceRecord{addr.String(), mac, name})
		}
	}
	// A device may have told only one of the two servers its name.
	for i := range devices {
		if d := &devices[i]; d.Name == "" {
			d.Name = names[d.MAC]
		}
	}
	return devices
}

func (s *Service) handleDevices(w http.ResponseWriter, r *http.Request) {
	render.JSON(w, r, render.M{"devices": s.names.devices()})
}
