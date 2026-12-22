//go:build linux && with_ebpf

package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/sagernet/netlink"
	"github.com/vishvananda/netns"
	"golang.org/x/sys/unix"
)

// TestDataPlane runs the whole core, eBPF programs included, on a router
// between a LAN host and a WAN host, each in a network namespace of its own.
// It changes nothing outside of them. It needs root and Linux 6.6:
//
//	MIBOX_DATAPLANE_TEST=1 go test -tags ... -run TestDataPlane ./cmd/mi-singbox
//
// MIBOX_CORE names another core binary to test than this one.
//
// The core's only outbound is direct, so the WAN host tells the two ways apart
// by the address it sees: the router's for a proxied connection, the LAN host's
// own for one that was passed through (the router does not NAT).
func TestDataPlane(t *testing.T) {
	if os.Getenv("MIBOX_DATAPLANE_TEST") == "" {
		t.Skip("set MIBOX_DATAPLANE_TEST=1 to run, needs root")
	}
	n := newTestNet(t)
	families := []family{{
		name: "IPv4", lan: "192.168.31.10", router: "203.0.113.1", wan: "203.0.113.2",
		fakeIP: "198.18.0.0/15", flood: "45.0.0.0",
	}}
	if n.ipv6 {
		families = append(families, family{
			name: "IPv6", lan: "2001:db8:31::10", router: "2001:db8:1::1", wan: "2001:db8:1::2",
			fakeIP: "fc00::/16", flood: "2a00::",
		})
	} else {
		t.Log("the kernel has no IPv6, testing IPv4 only")
	}
	if os.Getenv("MIBOX_DATAPLANE_TEST") == "ipv6" && !n.ipv6 {
		t.Fatal("IPv6 was asked for")
	}

	before := make(map[string]net.Conn)
	for _, f := range families {
		before[f.name] = n.dial(t, n.lan, "tcp", f.wan, wanPort)
		n.expect(t, before[f.name], f.lan, "without the core")
	}
	core := n.startCore(t, nil)
	for _, f := range families {
		t.Run(f.name, func(t *testing.T) {
			t.Run("outgoing connections are proxied", func(t *testing.T) {
				for _, network := range []string{"tcp", "udp"} {
					n.expect(t, n.dial(t, n.lan, network, f.wan, wanPort), f.router, network)
				}
			})
			t.Run("a connection from before the start survives", func(t *testing.T) {
				for range 3 {
					n.expect(t, before[f.name], f.lan, "after the start")
				}
			})
			t.Run("incoming TCP", func(t *testing.T) {
				connection := n.dial(t, n.wan, "tcp", f.lan, lanPort)
				for range 3 {
					n.expect(t, connection, f.wan, "reply")
				}
			})
			t.Run("incoming UDP", func(t *testing.T) {
				connection := n.dial(t, n.wan, "udp", f.lan, lanPort)
				n.eventually(t, connection, f.wan) // not during the first seconds
				for range 10 {
					n.expect(t, connection, f.wan, "reply")
				}
			})
			t.Run("a peer already reached through the proxy connects in", func(t *testing.T) {
				var client, peer net.PacketConn
				n.lan.do(t, func() { client = must(net.ListenPacket("udp", net.JoinHostPort(f.lan, "6881")))(t) })
				n.wan.do(t, func() { peer = must(net.ListenPacket("udp", net.JoinHostPort(f.wan, "6881")))(t) })
				defer client.Close()
				defer peer.Close()
				if from := transfer(t, client, peer, peer.LocalAddr()); from != f.router {
					t.Fatalf("the client's own packet came from %s, want the router", from)
				}
				transfer(t, peer, client, client.LocalAddr())
				if from := transfer(t, client, peer, peer.LocalAddr()); from != f.lan {
					t.Fatalf("the answer to a direct packet came from %s, want %s", from, f.lan)
				}
			})
			t.Run("FakeIP", func(t *testing.T) {
				address := n.resolve(t, f)
				if !netip.MustParsePrefix(f.fakeIP).Contains(netip.MustParseAddr(address)) {
					t.Fatalf("x.test resolved to %s, want an address in %s", address, f.fakeIP)
				}
				for _, network := range []string{"tcp", "udp"} {
					// The core picks the family itself, so either of the router's addresses will do.
					got, err := ask(n.dial(t, n.lan, network, address, wanPort), 3*time.Second)
					if err != nil || !slices.ContainsFunc(families, func(f family) bool { return f.router == got }) {
						t.Fatalf("%s: the far end saw %q (%v), want the router", network, got, err)
					}
				}
				n.ping(t, address)
			})
		})
	}
	t.Run("the router's loopback stays private", func(t *testing.T) {
		n.router.do(t, func() {
			listener := must(net.Listen("tcp4", "127.0.0.1:7000"))(t)
			t.Cleanup(func() { listener.Close() })
			if value := readSysctl("ipv4/conf/br-lan/route_localnet"); value != "1" {
				t.Fatalf("route_localnet is %s, this test proves nothing", value)
			}
		})
		n.lan.do(t, func() {
			if connection, err := net.DialTimeout("tcp4", "127.0.0.1:7000", time.Second); err == nil {
				connection.Close()
				t.Fatal("a LAN host reached a service on the router's 127.0.0.1")
			}
		})
	})
	t.Run("reload", func(t *testing.T) { n.testReload(t, core, families) })
	for _, f := range families {
		t.Run("one UDP socket and many destinations "+f.name, func(t *testing.T) { n.testFlood(t, f) })
	}
	core.stop(t)

	core = n.startCore(t, func(_, shared map[string]any) { shared["proxy_port"] = []int{wanPort} })
	t.Run("only the listed ports of real addresses are proxied", func(t *testing.T) {
		for _, f := range families {
			for _, network := range []string{"tcp", "udp"} {
				n.expect(t, n.dial(t, n.lan, network, f.wan, wanPort), f.router, f.name+" listed "+network)
				n.expect(t, n.dial(t, n.lan, network, f.wan, slowPort), f.lan, f.name+" unlisted "+network)
				n.expect(t, n.dial(t, n.wan, network, f.lan, lanPort), f.wan, f.name+" in "+network)
			}
			address := n.resolve(t, f) // DNS is still answered here though port 53 is not listed
			for _, port := range []int{wanPort, slowPort} {
				for _, network := range []string{"tcp", "udp"} {
					got, err := ask(n.dial(t, n.lan, network, address, port), 3*time.Second)
					if err != nil || !slices.ContainsFunc(families, func(f family) bool { return f.router == got }) {
						t.Fatalf("FakeIP %s port %d %s: the far end saw %q (%v), want the router", f.name, port, network, got, err)
					}
				}
			}
		}
	})
	core.stop(t)

	// Everything but a proxy server is blocked now, so what gets through was recognized as one.
	core = n.startCore(t, func(config, _ map[string]any) {
		servers := config["dns"].(map[string]any)["servers"].([]any)
		servers[0].(map[string]any)["predefined"].(map[string]any)["node.test"] = []string{"203.0.113.2", "2001:db8:1::2"}
		config["outbounds"] = append(config["outbounds"].([]any),
			map[string]any{"type": "block", "tag": "blocked"},
			map[string]any{"type": "trojan", "tag": "node", "server": "node.test", "server_port": 443, "password": "x"})
		config["route"].(map[string]any)["final"] = "blocked"
	})
	t.Run("a client's own tunnel is not proxied again", func(t *testing.T) {
		for _, f := range families {
			var err error
			for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
				if err = n.try(f.wan, f.router); err == nil { // the server's domain has been resolved
					break
				}
			}
			if err != nil {
				t.Fatalf("%s: %v", f.name, err)
			}
			n.expect(t, n.dial(t, n.lan, "udp", f.wan, wanPort), f.router, f.name+" udp")
			other := netip.MustParseAddr(f.flood).Next().String()
			for what, address := range map[string]string{"another address": other, "FakeIP": n.resolve(t, f)} {
				if got, err := ask(n.dial(t, n.lan, "udp", address, wanPort), time.Second); err == nil {
					t.Fatalf("%s: %s was treated like the server, the far end saw %q", f.name, what, got)
				}
			}
		}
	})
	core.stop(t)

	core = n.startCore(t, func(_, shared map[string]any) { shared["exclude_mac_address"] = []string{lanMAC} })
	defer core.stop(t)
	t.Run("an excluded device is left alone", func(t *testing.T) {
		for _, f := range families {
			for _, network := range []string{"tcp", "udp"} {
				n.expect(t, n.dial(t, n.lan, network, f.wan, wanPort), f.lan, f.name+" out "+network)
				n.expect(t, n.dial(t, n.wan, network, f.lan, lanPort), f.wan, f.name+" in "+network)
			}
		}
	})
}

// testReload keeps traffic running over a SIGHUP. Proxied flows must not end up
// unproxied because of what slipped through while the programs were detached and
// is only answered once they are back. Directly connected peers must come back.
func (n *testNet) testReload(t *testing.T, core *testCore, families []family) {
	type stream struct {
		name, want string
		connection net.Conn
		last       atomic.Value
	}
	var streams []*stream
	for _, f := range families {
		outgoing := &stream{name: f.name + " outgoing", want: f.router, connection: n.dial(t, n.lan, "udp", f.wan, slowPort)}
		incoming := &stream{name: f.name + " incoming", want: f.wan, connection: n.dial(t, n.wan, "udp", f.lan, lanPort)}
		n.expect(t, outgoing.connection, f.router, "before the reload")
		n.eventually(t, incoming.connection, f.wan)
		streams = append(streams, outgoing, incoming)
	}
	stop := make(chan struct{})
	for _, s := range streams {
		s.connection.SetDeadline(time.Time{})
		go func() {
			for {
				select {
				case <-stop:
					return
				case <-time.After(20 * time.Millisecond):
					s.connection.Write([]byte("x"))
				}
			}
		}()
		go func() {
			buffer := make([]byte, 256)
			for {
				s.connection.SetReadDeadline(time.Now().Add(30 * time.Second))
				count, err := s.connection.Read(buffer)
				if errors.Is(err, net.ErrClosed) || errors.Is(err, os.ErrDeadlineExceeded) {
					return
				}
				if err == nil {
					s.last.Store(string(buffer[:count]))
				}
			}
		}()
	}
	core.reload(t)
	time.Sleep(6 * time.Second)
	for _, s := range streams {
		s.last.Store("nothing")
	}
	time.Sleep(time.Second)
	close(stop)
	for _, s := range streams {
		if got := s.last.Load(); got != s.want {
			t.Errorf("%s UDP: the far end saw %v after the reload, want %s", s.name, got, s.want)
		}
	}
}

// testFlood sends from one socket to more destinations than the flow table has
// entries, like a DHT crawl. Everyone else's connections must keep working.
func (n *testNet) testFlood(t *testing.T, f family) {
	const destinations = 48 << 10
	rate := 4000 // new destinations a second, more than a home network ever has
	if value := os.Getenv("MIBOX_FLOOD_RATE"); value != "" {
		rate = must(strconv.Atoi(value))(t) // for a slow machine, such as an emulated one
	}
	var flood net.PacketConn
	n.lan.do(t, func() { flood = must(net.ListenPacket("udp", net.JoinHostPort(f.lan, "0")))(t) })
	defer flood.Close()
	base := netip.MustParseAddr(f.flood)
	done := make(chan struct{})
	go func() {
		defer close(done)
		started := time.Now()
		for index := range uint32(destinations) {
			address := base.AsSlice()
			binary.BigEndian.PutUint32(address[len(address)-4:], binary.BigEndian.Uint32(address[len(address)-4:])+index+1)
			flood.WriteTo([]byte("d1:ad2:id20:"), &net.UDPAddr{IP: address, Port: 6881})
			if index%64 == 63 {
				time.Sleep(time.Until(started.Add(time.Duration(index) * time.Second / time.Duration(rate))))
			}
		}
	}()
	attempts, failed := 0, 0
	try := func() {
		attempts++
		if err := n.try(f.wan, f.router); err != nil {
			failed++
			t.Logf("connection %d during the flood: %v", attempts, err)
		}
	}
	for running := true; running && failed < 5; {
		select {
		case <-done:
			running = false
		case <-time.After(200 * time.Millisecond):
			try()
		}
	}
	try()
	if failed > 0 {
		t.Fatalf("%d of %d connections failed", failed, attempts)
	}
	t.Logf("%d destinations, %d connections, none failed", destinations, attempts)
}

const (
	lanPort  = 9000
	wanPort  = 9001
	slowPort = 9002 // answers after slowAnswer
	lanMAC   = "02:00:00:00:31:10"

	slowAnswer = 500 * time.Millisecond
)

type family struct{ name, lan, router, wan, fakeIP, flood string }

type testNet struct {
	lan, router, wan namespace
	ipv6             bool
}

type namespace struct{ handle netns.NsHandle }

// do runs f on a thread inside the namespace. The thread is not reused.
func (n namespace) do(t *testing.T, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread()
		if err := netns.Set(n.handle); err != nil {
			t.Errorf("enter namespace: %v", err)
			return
		}
		f()
	}()
	<-done
	if t.Failed() {
		t.FailNow()
	}
}

func must[T any](value T, err error) func(*testing.T) T {
	return func(t *testing.T) T {
		t.Helper()
		if err != nil {
			t.Error(err)
			runtime.Goexit()
		}
		return value
	}
}

func newNamespace(t *testing.T) (created namespace) {
	t.Helper()
	done := make(chan error)
	go func() {
		runtime.LockOSThread()
		handle, err := netns.New()
		created.handle = handle
		done <- err
	}()
	if err := <-done; err != nil {
		t.Fatal("create network namespace: ", err)
	}
	t.Cleanup(func() { created.handle.Close() })
	return created
}

func newTestNet(t *testing.T) *testNet {
	_, err := os.Stat("/proc/sys/net/ipv6")
	n := &testNet{lan: newNamespace(t), router: newNamespace(t), wan: newNamespace(t), ipv6: err == nil}
	link := func(name, peer string, to namespace) {
		attributes := netlink.NewLinkAttrs()
		attributes.Name = name
		must(0, netlink.LinkAdd(&netlink.Veth{LinkAttrs: attributes, PeerName: peer}))(t)
		must(0, netlink.LinkSetNsFd(must(netlink.LinkByName(peer))(t), int(to.handle)))(t)
	}
	up := func(name string, addresses ...string) netlink.Link {
		device := must(netlink.LinkByName(name))(t)
		for _, address := range addresses {
			parsed := must(netlink.ParseAddr(address))(t)
			if parsed.IP.To4() == nil {
				if !n.ipv6 {
					continue
				}
				parsed.Flags = unix.IFA_F_NODAD
			}
			must(0, netlink.AddrAdd(device, parsed))(t)
		}
		must(0, netlink.LinkSetUp(device))(t)
		return device
	}
	route := func(destination, gateway string) {
		if strings.Contains(gateway, ":") && !n.ipv6 {
			return
		}
		prefix := netip.MustParsePrefix(destination)
		must(0, netlink.RouteAdd(&netlink.Route{
			Dst: &net.IPNet{IP: prefix.Addr().AsSlice(), Mask: net.CIDRMask(prefix.Bits(), prefix.Addr().BitLen())},
			Gw:  net.ParseIP(gateway),
		}))(t)
	}
	n.router.do(t, func() {
		up("lo")
		attributes := netlink.NewLinkAttrs()
		attributes.Name = "br-lan"
		must(0, netlink.LinkAdd(&netlink.Bridge{LinkAttrs: attributes}))(t)
		link("lan0", "eth0", n.lan)
		link("wan0", "eth1", n.wan)
		must(0, netlink.LinkSetMaster(up("lan0"), must(netlink.LinkByName("br-lan"))(t)))(t)
		up("br-lan", "192.168.31.1/24", "2001:db8:31::1/64")
		up("wan0", "203.0.113.1/24", "2001:db8:1::1/64")
		writeSysctl(t, "ipv4/ip_forward", "1")
		if n.ipv6 {
			writeSysctl(t, "ipv6/conf/all/forwarding", "1")
		}
		route("0.0.0.0/0", "203.0.113.2")
		route("::/0", "2001:db8:1::2")
	})
	n.lan.do(t, func() {
		must(0, netlink.LinkSetHardwareAddr(must(netlink.LinkByName("eth0"))(t), must(net.ParseMAC(lanMAC))(t)))(t)
		up("eth0", "192.168.31.10/24", "2001:db8:31::10/64")
		// lo stays down, so 127.0.0.1 can be sent to the router.
		writeSysctl(t, "ipv4/conf/all/route_localnet", "1")
		route("127.0.0.1/32", "192.168.31.1")
		route("0.0.0.0/0", "192.168.31.1")
		route("::/0", "2001:db8:31::1")
		n.serve(t, lanPort, 0)
	})
	n.wan.do(t, func() {
		loopback := up("lo")
		up("eth1", "203.0.113.2/24", "2001:db8:1::2/64")
		route("192.168.31.0/24", "203.0.113.1")
		route("2001:db8:31::/64", "2001:db8:1::1")
		for _, destination := range []string{"45.0.0.0/8", "2a00::/16"} { // the flood's destinations end here
			prefix := netip.MustParsePrefix(destination)
			if prefix.Addr().Is4() || n.ipv6 {
				must(0, netlink.RouteAdd(&netlink.Route{
					LinkIndex: loopback.Attrs().Index, Type: unix.RTN_LOCAL, Table: unix.RT_TABLE_LOCAL, Scope: netlink.SCOPE_HOST,
					Dst: &net.IPNet{IP: prefix.Addr().AsSlice(), Mask: net.CIDRMask(prefix.Bits(), prefix.Addr().BitLen())},
				}))(t)
			}
		}
		n.serve(t, wanPort, 0)
		n.serve(t, slowPort, slowAnswer)
	})
	return n
}

func writeSysctl(t *testing.T, name, value string) {
	t.Helper()
	must(0, os.WriteFile("/proc/sys/net/"+name, []byte(value), 0))(t)
}

func readSysctl(name string) string {
	value, _ := os.ReadFile("/proc/sys/net/" + name)
	return strings.TrimSpace(string(value))
}

func host(address net.Addr) string {
	return netip.MustParseAddrPort(address.String()).Addr().Unmap().String()
}

// serve answers every TCP read and, after a delay, every UDP packet with the
// address it came from.
func (n *testNet) serve(t *testing.T, port int, delay time.Duration) {
	// One socket per family: Go only makes one for both if ::1 works, which it
	// does not in a namespace whose loopback interface is down.
	serveFamily(t, "4", port, delay)
	if n.ipv6 {
		serveFamily(t, "6", port, delay)
	}
}

func serveFamily(t *testing.T, version string, port int, delay time.Duration) {
	listener := must(net.Listen("tcp"+version, fmt.Sprint(":", port)))(t)
	packets := must(net.ListenPacket("udp"+version, fmt.Sprint(":", port)))(t)
	t.Cleanup(func() { listener.Close(); packets.Close() })
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer connection.Close()
				buffer := make([]byte, 64)
				for {
					if _, err := connection.Read(buffer); err != nil {
						return
					}
					io.WriteString(connection, host(connection.RemoteAddr()))
				}
			}()
		}
	}()
	go func() {
		buffer := make([]byte, 64)
		for {
			_, from, err := packets.ReadFrom(buffer)
			if err != nil {
				return
			}
			time.AfterFunc(delay, func() { packets.WriteTo([]byte(host(from)), from) })
		}
	}()
}

func (n *testNet) dial(t *testing.T, from namespace, network, address string, port int) (connection net.Conn) {
	t.Helper()
	from.do(t, func() {
		connection = must(net.DialTimeout(network, net.JoinHostPort(address, fmt.Sprint(port)), 3*time.Second))(t)
	})
	t.Cleanup(func() { connection.Close() })
	return connection
}

func ask(connection net.Conn, timeout time.Duration) (string, error) {
	connection.SetDeadline(time.Now().Add(timeout))
	if _, err := connection.Write([]byte("x")); err != nil {
		return "", err
	}
	buffer := make([]byte, 64)
	count, err := connection.Read(buffer)
	return string(buffer[:count]), err
}

func (n *testNet) expect(t *testing.T, connection net.Conn, want, what string) {
	t.Helper()
	if got, err := ask(connection, 3*time.Second); err != nil || got != want {
		t.Fatalf("%s: the far end saw %q (%v), want %s", what, got, err, want)
	}
}

func (n *testNet) eventually(t *testing.T, connection net.Conn, want string) {
	t.Helper()
	var got string
	var err error
	for deadline := time.Now().Add(6 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if got, err = ask(connection, 300*time.Millisecond); err == nil && got == want {
			return
		}
	}
	t.Fatalf("the far end saw %q (%v), want %s", got, err, want)
}

// try opens one connection from the LAN host without ending the test on failure.
func (n *testNet) try(address, want string) (err error) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread()
		if err = netns.Set(n.lan.handle); err != nil {
			return
		}
		var connection net.Conn
		if connection, err = net.DialTimeout("tcp", net.JoinHostPort(address, fmt.Sprint(wanPort)), 2*time.Second); err != nil {
			return
		}
		defer connection.Close()
		var got string
		if got, err = ask(connection, 2*time.Second); err == nil && got != want {
			err = fmt.Errorf("came from %s, want %s", got, want)
		}
	}()
	<-done
	return err
}

func transfer(t *testing.T, from, to net.PacketConn, address net.Addr) string {
	t.Helper()
	must(from.WriteTo([]byte("x"), address))(t)
	to.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, sender, err := to.ReadFrom(make([]byte, 64))
	if err != nil {
		t.Fatalf("%s -> %s: %v", from.LocalAddr(), address, err)
	}
	return host(sender)
}

// resolve asks a resolver on the internet, which the core has to intercept.
func (n *testNet) resolve(t *testing.T, f family) (address string) {
	t.Helper()
	n.lan.do(t, func() {
		connection := must(net.Dial("udp", net.JoinHostPort(f.wan, "53")))(t)
		defer connection.Close()
		queryType := byte(1)
		if f.name == "IPv6" {
			queryType = 28
		}
		query := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 'x', 4, 't', 'e', 's', 't', 0, 0, queryType, 0, 1}
		connection.SetDeadline(time.Now().Add(3 * time.Second))
		must(connection.Write(query))(t)
		answer := make([]byte, 512)
		count := must(connection.Read(answer))(t)
		length := 4
		if queryType == 28 {
			length = 16
		}
		if count < len(query)+12+length || answer[7] == 0 {
			t.Errorf("unexpected DNS answer %x", answer[:count])
			return
		}
		data, _ := netip.AddrFromSlice(answer[len(query)+12 : len(query)+12+length])
		address = data.String()
	})
	return address
}

func (n *testNet) ping(t *testing.T, address string) {
	t.Helper()
	n.lan.do(t, func() {
		network, request, reply := "ip4:icmp", byte(8), byte(0)
		if strings.Contains(address, ":") {
			network, request, reply = "ip6:ipv6-icmp", 128, 129
		}
		connection := must(net.Dial(network, address))(t)
		defer connection.Close()
		packet := []byte{request, 0, 0, 0, 0x31, 0x10, 0, 1}
		if request == 8 {
			sum := uint32(request)<<8 + 0x3110 + 1
			binary.BigEndian.PutUint16(packet[2:], ^uint16(sum))
		}
		connection.SetDeadline(time.Now().Add(2 * time.Second))
		must(connection.Write(packet))(t)
		for {
			answer := make([]byte, 128)
			count := must(connection.Read(answer))(t)
			answer = answer[:count]
			if request == 8 && count > 0 && answer[0]>>4 == 4 {
				answer = answer[int(answer[0]&15)*4:]
			}
			if answer[0] == reply {
				return
			}
		}
	})
}

type testCore struct {
	command *exec.Cmd
	log     *os.File
	net     *testNet
}

func (n *testNet) startCore(t *testing.T, change func(config, shared map[string]any)) *testCore {
	t.Helper()
	shared := map[string]any{
		"enabled": true, "data_plane": "packet_rewrite", "dns_mode": "respect_policy", "interface": []string{"br-lan"},
		"ipv6": n.ipv6, "bypass_private_address": true, "bypass_port": []int{3478},
	}
	config := map[string]any{
		"log": map[string]any{"level": "warn"},
		"inbounds": []any{map[string]any{
			"type": "ebpf", "tag": "ebpf-in", "network": []string{"tcp", "udp"}, "udp_timeout": "5m", "tc_priority": 1,
			"fakeip_icmp": "reply", "local": map[string]any{"enabled": false}, "shared": shared,
		}},
		"dns": map[string]any{
			"servers": []any{
				map[string]any{"type": "hosts", "tag": "hosts", "predefined": map[string]any{"x.test": []string{"203.0.113.2", "2001:db8:1::2"}}},
				map[string]any{"type": "fakeip", "tag": "fakeip", "inet4_range": "198.18.0.0/15", "inet6_range": "fc00::/16"},
			},
			"rules": []any{map[string]any{"query_type": []string{"A", "AAAA"}, "server": "fakeip"}},
			"final": "hosts",
		},
		"outbounds": []any{map[string]any{"type": "direct", "tag": "direct"}},
		"route": map[string]any{
			"default_domain_resolver": "hosts",
			"rules":                   []any{map[string]any{"port": 53, "action": "hijack-dns"}},
		},
	}
	if change != nil {
		change(config, shared)
	}
	directory := t.TempDir()
	path := filepath.Join(directory, "config.json")
	must(0, os.WriteFile(path, must(json.Marshal(config))(t), 0o600))(t)
	core := &testCore{net: n, log: must(os.Create(filepath.Join(directory, "log")))(t)}
	core.command = exec.Command("/proc/self/exe", "run", "-D", directory, "-c", path, "--disable-color")
	if binary := os.Getenv("MIBOX_CORE"); binary != "" {
		core.command.Path = binary
	}
	core.command.Env = append(os.Environ(), "MIBOX_DATAPLANE_CORE=1")
	core.command.Stdout, core.command.Stderr = core.log, core.log
	n.router.do(t, func() { must(0, core.command.Start())(t) })
	t.Cleanup(func() { core.command.Process.Kill(); core.printLog(t) })
	core.waitReady(t)
	return core
}

// waitReady waits until FakeIP is answered, which takes the whole data plane.
func (c *testCore) waitReady(t *testing.T) {
	t.Helper()
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if c.net.pingFakeIP() == nil {
			time.Sleep(200 * time.Millisecond)
			return
		}
	}
	t.Fatal("the core did not come up")
}

func (n *testNet) pingFakeIP() (err error) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread()
		if err = netns.Set(n.lan.handle); err != nil {
			return
		}
		var connection net.Conn
		if connection, err = net.Dial("ip4:icmp", "198.18.0.1"); err != nil {
			return
		}
		defer connection.Close()
		connection.SetDeadline(time.Now().Add(200 * time.Millisecond))
		if _, err = connection.Write([]byte{8, 0, 0xc6, 0xee, 0x31, 0x10, 0, 1}); err == nil {
			_, err = connection.Read(make([]byte, 64))
		}
	}()
	<-done
	return err
}

func (c *testCore) reload(t *testing.T) {
	t.Helper()
	must(0, c.command.Process.Signal(syscall.SIGHUP))(t)
	time.Sleep(200 * time.Millisecond)
	c.waitReady(t)
}

func (c *testCore) stop(t *testing.T) {
	t.Helper()
	c.command.Process.Signal(syscall.SIGTERM)
	if err := c.command.Wait(); err != nil {
		t.Errorf("the core did not stop cleanly: %v", err)
	}
	c.net.router.do(t, func() {
		if value := readSysctl("ipv4/conf/br-lan/route_localnet"); value != "0" {
			t.Errorf("route_localnet is still %s after the core stopped", value)
		}
	})
}

func (c *testCore) printLog(t *testing.T) {
	content, _ := os.ReadFile(c.log.Name())
	if lines := bytes.Split(bytes.TrimSpace(content), []byte("\n")); len(lines[0]) > 0 && t.Failed() {
		t.Logf("last lines of the core's log:\n%s", bytes.Join(lines[max(0, len(lines)-15):], []byte("\n")))
	}
}

func TestMain(m *testing.M) {
	if os.Getenv("MIBOX_DATAPLANE_CORE") != "" {
		main()
		return
	}
	os.Exit(m.Run())
}
