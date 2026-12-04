package middleware

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

type proxyConnKey struct{}

// ProxyConnContext marks connections accepted by the private Unix listener.
func ProxyConnContext(ctx context.Context, conn net.Conn) context.Context {
	if conn.LocalAddr().Network() != "unix" {
		return ctx
	}
	return context.WithValue(ctx, proxyConnKey{}, true)
}

func IsProxyConn(ctx context.Context) bool {
	trusted, _ := ctx.Value(proxyConnKey{}).(bool)
	return trusted
}

type IPResolver struct{ trusted []netip.Prefix }

func NewIPResolver(trusted []netip.Prefix) IPResolver {
	return IPResolver{trusted: append([]netip.Prefix(nil), trusted...)}
}
func (p IPResolver) isTrusted(ip netip.Addr) bool {
	for _, prefix := range p.trusted {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}

func (p IPResolver) Resolve(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer, err := netip.ParseAddr(host)
	if err != nil {
		return "unknown"
	}
	peer = peer.Unmap()
	if !p.isTrusted(peer) {
		return peer.String()
	}
	if values := r.Header.Values("CF-Connecting-IP"); len(values) != 0 {
		if len(values) == 1 {
			if ip, err := netip.ParseAddr(strings.TrimSpace(values[0])); err == nil && ip.Zone() == "" {
				return ip.Unmap().String()
			}
		}
		return peer.String()
	}
	values := r.Header.Values("X-Forwarded-For")
	if len(values) == 0 {
		return peer.String()
	}
	parts := strings.Split(strings.Join(values, ","), ",")
	chain := make([]netip.Addr, len(parts))
	for i, part := range parts {
		ip, err := netip.ParseAddr(strings.TrimSpace(part))
		if err != nil || ip.Zone() != "" {
			return peer.String()
		}
		chain[i] = ip.Unmap()
	}
	// Walk from the trusted immediate peer; never select a spoofable leftmost IP
	// beyond the nearest untrusted hop.
	for i := len(chain) - 1; i >= 0; i-- {
		if !p.isTrusted(chain[i]) || i == 0 {
			return chain[i].String()
		}
	}
	return peer.String()
}

func (p IPResolver) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var ip string
		if IsProxyConn(r.Context()) {
			values := r.Header.Values("X-Forwarded-For")
			if len(values) != 1 {
				WriteError(w, http.StatusBadRequest)
				return
			}
			addr, err := netip.ParseAddr(strings.TrimSpace(values[0]))
			if err != nil || addr.Zone() != "" {
				WriteError(w, http.StatusBadRequest)
				return
			}
			ip = addr.Unmap().String()
		} else {
			ip = p.Resolve(r)
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), clientIPKey, ip)))
	})
}
