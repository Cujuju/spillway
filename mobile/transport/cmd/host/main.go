package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"

	"spillway/mobile/transport"
)

const configBytes = 64 << 10

func main() {
	if err := serve(); err != nil {
		fmt.Fprintln(os.Stderr, "Tailcat host failed")
		os.Exit(1)
	}
}

func serve() error {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(nil, configBytes)
	var config transport.HostConfig
	if !scanner.Scan() || json.Unmarshal(scanner.Bytes(), &config) != nil {
		return fmt.Errorf("invalid configuration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), transport.RequestTimeout)
	defer cancel()
	host, err := transport.StartHost(ctx, config)
	if err != nil {
		return err
	}
	defer host.Close()
	if err := json.NewEncoder(os.Stdout).Encode(host); err != nil {
		return err
	}
	// Closing the parent process's pipe stops the host even when Electron crashes.
	_, err = io.Copy(io.Discard, os.Stdin)
	return err
}
