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

// lanMode, the first argument, serves the LAN listener instead of the Tailcat host.
const lanMode = "lan"

func main() {
	if err := serve(len(os.Args) > 1 && os.Args[1] == lanMode); err != nil {
		fmt.Fprintln(os.Stderr, "Mobile host failed")
		os.Exit(1)
	}
}

func serve(lan bool) error {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(nil, configBytes)
	if !scanner.Scan() {
		return fmt.Errorf("invalid configuration")
	}
	var host interface{ Close() }
	if lan {
		var config transport.LanConfig
		if json.Unmarshal(scanner.Bytes(), &config) != nil {
			return fmt.Errorf("invalid configuration")
		}
		started, err := transport.StartLanHost(config)
		if err != nil {
			return err
		}
		host = started
	} else {
		var config transport.HostConfig
		if json.Unmarshal(scanner.Bytes(), &config) != nil {
			return fmt.Errorf("invalid configuration")
		}
		ctx, cancel := context.WithTimeout(context.Background(), transport.RequestTimeout)
		defer cancel()
		started, err := transport.StartHost(ctx, config)
		if err != nil {
			return err
		}
		host = started
	}
	defer host.Close()
	if err := json.NewEncoder(os.Stdout).Encode(host); err != nil {
		return err
	}
	// Closing the parent process's pipe stops the host even when Electron crashes.
	_, err := io.Copy(io.Discard, os.Stdin)
	return err
}
