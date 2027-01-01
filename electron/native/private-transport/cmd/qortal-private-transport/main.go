package main

import (
	"context"
	"os"

	"qortal.org/qortal-hub/private-transport/internal/protocol"
	"qortal.org/qortal-hub/private-transport/internal/stamps"
)

func main() {
	// Asked for by presence_bridge.py and rnsd, see qortal_stamps.py.
	if len(os.Args) == 2 && os.Args[1] == "stamps" {
		if err := stamps.Serve(os.Stdin, os.Stdout); err != nil {
			os.Exit(1)
		}
		return
	}
	server := protocol.NewServer()
	if err := server.Serve(context.Background(), os.Stdin, os.Stdout); err != nil {
		os.Exit(1)
	}
}
