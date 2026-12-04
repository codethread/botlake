package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"

	"golang.org/x/term"
)

func cliFailure(err error, forceJSON bool) int {
	raw, _ := json.Marshal(map[string]any{"type": "local", "code": "cli", "message": err.Error(), "details": nil})

	return renderError(raw, forceJSON)
}

func renderError(raw json.RawMessage, forceJSON bool) int {
	mode := os.Getenv("BL_ERROR_FORMAT")
	if forceJSON || mode == "json" {
		fmt.Fprintln(os.Stderr, string(raw))

		return 1
	}

	var failure struct {
		Code, Message string
		Details       json.RawMessage
	}
	if err := json.Unmarshal(raw, &failure); err != nil {
		fmt.Fprintln(os.Stderr, string(raw))

		return 1
	}

	pretty := mode == "pretty" || (mode == "" && term.IsTerminal(int(os.Stderr.Fd())))
	prefix := "error"
	if failure.Code != "" {
		prefix += " [" + failure.Code + "]"
	}

	_, noColor := os.LookupEnv("NO_COLOR")
	if pretty && !noColor && term.IsTerminal(int(os.Stderr.Fd())) {
		prefix = "\x1b[1;31m" + prefix + "\x1b[0m"
	}

	fmt.Fprintf(os.Stderr, "%s: %s\n", prefix, failure.Message)

	if len(failure.Details) > 0 && string(failure.Details) != "null" {
		var out bytes.Buffer
		if pretty && json.Indent(&out, failure.Details, "  ", "  ") == nil {
			fmt.Fprintln(os.Stderr, "  "+out.String())
		} else {
			fmt.Fprintln(os.Stderr, string(failure.Details))
		}
	}

	return 1
}

func Relay(req Request) int {
	var output bytes.Buffer
	if err := Dial(req, &output); err != nil {
		return cliFailure(err, false)
	}

	var frame struct {
		OK          bool            `json:"ok"`
		Result      json.RawMessage `json:"result"`
		Error       json.RawMessage `json:"error"`
		ContentType string          `json:"content_type"`
		Diagnostics string          `json:"diagnostics"`
	}
	if err := json.Unmarshal(output.Bytes(), &frame); err != nil {
		return cliFailure(err, false)
	}

	if frame.Diagnostics != "" {
		fmt.Fprint(os.Stderr, frame.Diagnostics)
	}
	if !frame.OK {
		return renderError(frame.Error, false)
	}

	return renderResult(frame.Result, frame.ContentType, false)
}

func renderResult(raw json.RawMessage, contentType string, forceJSON bool) int {
	if !json.Valid(raw) {
		return cliFailure(fmt.Errorf("malformed result"), forceJSON)
	}

	if contentType != "" && contentType != "text/plain" {
		return cliFailure(fmt.Errorf("unsupported result content type: %s", contentType), forceJSON)
	}

	if contentType == "text/plain" && !forceJSON {
		var text string
		if err := json.Unmarshal(raw, &text); err != nil {
			return cliFailure(fmt.Errorf("text result is not a string"), forceJSON)
		}
		fmt.Fprintln(os.Stdout, text)

		return 0
	}

	if forceJSON || !term.IsTerminal(int(os.Stdout.Fd())) {
		fmt.Fprintln(os.Stdout, string(raw))

		return 0
	}

	var text string
	if json.Unmarshal(raw, &text) == nil {
		fmt.Fprintln(os.Stdout, text)

		return 0
	}

	var pretty bytes.Buffer
	if err := json.Indent(&pretty, raw, "", "  "); err != nil {
		return cliFailure(err, forceJSON)
	}

	fmt.Fprintln(os.Stdout, pretty.String())

	return 0
}
