// A short-lived client for one Smart Store batch. No listening sockets,
// system routes, configurable destinations or inherited proxy settings.
package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

const host = "api.commerce.naver.com"
const orders = "/external/v1/pay-order/seller/product-orders"
const token = "/external/v1/oauth2/token"
const maxResponse = 16 << 20

var invalid = errors.New("invalid home request")

type config struct{ Endpoint, Address, PrivateKey, PublicKey, PresharedKey string }
type request struct {
	ID                                       int
	Method, Path, Query, Authorization, Body string
}
type reply struct {
	ID, Status        int
	Body              []byte
	RetryAfter, Trace string
}

func key(value string) (string, error) {
	b, err := base64.StdEncoding.DecodeString(value)
	if err != nil || len(b) != 32 || strings.Trim(string(b), "\x00") == "" {
		return "", invalid
	}
	return hex.EncodeToString(b), nil
}

func public(ip netip.Addr) bool {
	return ip.Is4() && ip.IsGlobalUnicast() && !ip.IsPrivate() && ip.As4()[0] != 0 && ip.As4()[0] < 224 &&
		!netip.MustParsePrefix("100.64.0.0/10").Contains(ip) &&
		!netip.MustParsePrefix("198.18.0.0/15").Contains(ip)
}

func resolve(ctx context.Context, name string) (netip.Addr, error) {
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", name)
	if err != nil || len(ips) == 0 || !public(ips[0].Unmap()) {
		return netip.Addr{}, invalid
	}
	return ips[0].Unmap(), nil
}

func connect(ctx context.Context, c config) (*http.Client, func(), error) {
	address, err := netip.ParseAddr(c.Address)
	if err != nil || !address.Is4() || !address.IsPrivate() {
		return nil, nil, invalid
	}
	private, err := key(c.PrivateKey)
	if err != nil {
		return nil, nil, err
	}
	peer, err := key(c.PublicKey)
	if err != nil {
		return nil, nil, err
	}
	settings := "private_key=" + private + "\npublic_key=" + peer + "\n"
	if c.PresharedKey != "" {
		psk, err := key(c.PresharedKey)
		if err != nil {
			return nil, nil, err
		}
		settings += "preshared_key=" + psk + "\n"
	}
	name, rawPort, err := net.SplitHostPort(c.Endpoint)
	port, e := strconv.ParseUint(rawPort, 10, 16)
	if err != nil || e != nil || port == 0 {
		return nil, nil, invalid
	}
	endpoint, err := resolve(ctx, name)
	if err != nil {
		return nil, nil, err
	}
	destination, err := resolve(ctx, host)
	if err != nil {
		return nil, nil, err
	}
	return tunnel(address, destination, settings, netip.AddrPortFrom(endpoint, uint16(port)))
}

func tunnel(address, destination netip.Addr, settings string, endpoint netip.AddrPort) (*http.Client, func(), error) {
	settings += fmt.Sprintf("endpoint=%s\nallowed_ip=%s/32\n", endpoint, destination)
	tun, stack, err := netstack.CreateNetTUN([]netip.Addr{address}, nil, 1280)
	if err != nil {
		return nil, nil, err
	}
	dev := device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	if dev.IpcSet(settings) != nil || dev.Up() != nil {
		dev.Close()
		return nil, nil, invalid
	}
	transport := &http.Transport{MaxConnsPerHost: 4, DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
		if addr != host+":443" {
			return nil, invalid
		}
		return stack.DialContext(ctx, "tcp4", net.JoinHostPort(destination.String(), "443"))
	}}
	client := &http.Client{Transport: transport, Timeout: 17 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return invalid }}
	return client, func() { transport.CloseIdleConnections(); dev.Close() }, nil
}

func build(r request) (*http.Request, error) {
	if r.ID < 1 || len(r.Body) > 512<<10 || len(r.Query) > 16384 {
		return nil, invalid
	}
	content := ""
	switch {
	case r.Path == token && r.Method == "POST" && r.Authorization == "" && r.Query == "":
		content = "application/x-www-form-urlencoded"
	case r.Path == orders+"/query" && r.Method == "POST" && r.Query == "":
		content = "application/json"
	case (r.Path == orders || r.Path == orders+"/last-changed-statuses") && r.Method == "GET" && r.Body == "":
	default:
		return nil, invalid
	}
	if r.Path != token && !strings.HasPrefix(r.Authorization, "Bearer ") {
		return nil, invalid
	}
	params, err := url.ParseQuery(r.Query)
	if err != nil {
		return nil, err
	}
	u := url.URL{Scheme: "https", Host: host, Path: r.Path, RawQuery: params.Encode()}
	req, err := http.NewRequest(r.Method, u.String(), strings.NewReader(r.Body))
	if err != nil {
		return nil, err
	}
	if content != "" {
		req.Header.Set("Content-Type", content)
	}
	if r.Authorization != "" {
		req.Header.Set("Authorization", r.Authorization)
	}
	return req, nil
}

func call(c *http.Client, r request) reply {
	failure := reply{ID: r.ID}
	req, err := build(r)
	if err != nil {
		return failure
	}
	resp, err := c.Do(req)
	if err != nil {
		return failure
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return failure
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil || len(data) > maxResponse {
		return failure
	}
	return reply{ID: r.ID, Status: resp.StatusCode, Body: data, RetryAfter: resp.Header.Get("Retry-After"), Trace: resp.Header.Get("GNCP-GW-Trace-ID")}
}

func main() {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 4096), 1<<20)
	var c config
	if !scanner.Scan() || json.Unmarshal(scanner.Bytes(), &c) != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	client, closeClient, err := connect(ctx, c)
	cancel()
	if err != nil {
		return
	}
	defer closeClient()
	out := json.NewEncoder(os.Stdout)
	// Serialize calls so only one response and one request occupy memory at once.
	for scanner.Scan() {
		var r request
		if json.Unmarshal(scanner.Bytes(), &r) != nil || out.Encode(call(client, r)) != nil {
			return
		}
	}
}
