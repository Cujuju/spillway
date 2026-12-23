package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"

	"spillway/mobile/transport"
)

const configBytes = 64 << 10

// Modes, the first argument. Without one, this is the Tailcat host.
const (
	// lanMode serves the phones' LAN listener.
	lanMode = "lan"
	// identityMode makes a certificate for the web server's LAN listener, which runs in the parent process.
	identityMode = "identity"
	// discoverMode advertises that listener and looks for other Spillways.
	discoverMode = "discover"
)

func main() {
	mode := ""
	if len(os.Args) > 1 {
		mode = os.Args[1]
	}
	if err := serve(mode); err != nil {
		fmt.Fprintln(os.Stderr, "Mobile host failed")
		os.Exit(1)
	}
}

// started is what a mode runs: ready is its first line, close is nil when nothing keeps running.
type started struct {
	ready any
	close func()
	// again repeats a search on request; nil when there is none.
	again func()
}

func serve(mode string) error {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(nil, configBytes)
	if !scanner.Scan() {
		return fmt.Errorf("invalid configuration")
	}
	updates := make(chan any)
	host, err := start(mode, scanner.Bytes(), updates)
	if err != nil {
		return err
	}
	if host.close != nil {
		defer host.close()
	}
	encoder := json.NewEncoder(os.Stdout)
	if err := encoder.Encode(host.ready); err != nil || host.close == nil {
		return err
	}
	// Closing the parent process's pipe stops the host even when Electron crashes. Any line before that asks to search again.
	closed := make(chan error, 1)
	go func() {
		for scanner.Scan() {
			if host.again != nil {
				host.again()
			}
		}
		closed <- scanner.Err()
	}()
	for {
		select {
		case err := <-closed:
			return err
		case update := <-updates:
			if err := encoder.Encode(update); err != nil {
				return err
			}
		}
	}
}

func start(mode string, input []byte, updates chan<- any) (started, error) {
	switch mode {
	case lanMode:
		return startLan(input, updates)
	case identityMode:
		identity, err := transport.NewLanIdentity()
		return started{ready: identity}, err
	case discoverMode:
		return startDiscovery(input, updates)
	default:
		return startTailcat(input)
	}
}

func configure[T any](input []byte) (T, error) {
	var config T
	if json.Unmarshal(input, &config) != nil {
		return config, fmt.Errorf("invalid configuration")
	}
	return config, nil
}

// forward labels each update for the parent. It ends with the process.
func forward[T any](from <-chan T, name string, to chan<- any) {
	for update := range from {
		to <- map[string]T{name: update}
	}
}

func startLan(input []byte, updates chan<- any) (started, error) {
	config, err := configure[transport.LanConfig](input)
	if err != nil {
		return started{}, err
	}
	host, err := transport.StartLanHost(config)
	if err != nil {
		return started{}, err
	}
	go forward(host.Updates, "hosts", updates)
	return started{ready: host, close: host.Close}, nil
}

func startDiscovery(input []byte, updates chan<- any) (started, error) {
	config, err := configure[transport.WebDiscoveryConfig](input)
	if err != nil {
		return started{}, err
	}
	discovery, err := transport.StartWebDiscovery(config)
	if err != nil {
		return started{}, err
	}
	go forward(discovery.Updates, "found", updates)
	return started{ready: discovery, close: discovery.Close, again: discovery.SearchAgain}, nil
}

func startTailcat(input []byte) (started, error) {
	config, err := configure[transport.HostConfig](input)
	if err != nil {
		return started{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), transport.RequestTimeout)
	defer cancel()
	host, err := transport.StartHost(ctx, config)
	if err != nil {
		return started{}, err
	}
	return started{ready: host, close: host.Close}, nil
}
