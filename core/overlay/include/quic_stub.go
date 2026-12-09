//go:build !with_quic

package include

import (
	"github.com/sagernet/sing-box/adapter/outbound"
	"github.com/sagernet/sing-box/dns"
)

func registerQUICOutbounds(registry *outbound.Registry) {
}

func registerQUICTransports(registry *dns.TransportRegistry) {
}
