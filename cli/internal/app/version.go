package app

import (
	_ "embed"
	"os"
	"runtime/debug"
	"strings"
)

//go:embed VERSION
var releaseVersion string

var Version = strings.TrimSpace(releaseVersion)

// Set by the multi-CLI package build. Plain `go build` uses its own VCS stamp.
var packagedBuildID string

const protocolVersion = 1

func printVersion() int {
	encode(os.Stdout, map[string]any{"cli_version": Version, "cli_build_id": buildID(), "protocol_version": protocolVersion})

	return 0
}

func buildID() string {
	if packagedBuildID != "" {
		return packagedBuildID
	}

	if info, ok := debug.ReadBuildInfo(); ok {
		for _, setting := range info.Settings {
			if setting.Key == "vcs.revision" {
				return setting.Value
			}
		}
	}

	return "development"
}
