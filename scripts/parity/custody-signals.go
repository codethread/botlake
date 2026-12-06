package main

import (
	"encoding/json"
	"log"
	"os"
	"syscall"
)

type signalName struct {
	Number int    `json:"number"`
	Name   string `json:"name"`
}

func main() {
	names := make([]signalName, 0, 67)
	for n := -1; n <= 65; n++ {
		names = append(names, signalName{n, syscall.Signal(n).String()})
	}
	if err := json.NewEncoder(os.Stdout).Encode(names); err != nil {
		log.Fatal(err)
	}
}
