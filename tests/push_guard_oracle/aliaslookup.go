//go:build ignore

// Prints the alias the fake git would use, for the oracle's self-test, which
// compares it with the real git. It never enters the sandbox.
//
// Usage: aliaslookup NAME [-c KEY=VALUE | --config-env=KEY=VAR | --git-dir=DIR]...
package main

import (
	"fmt"
	"os"
)

func main() {
	fmt.Println(aliasValue(os.Args[2:], os.Args[1]))
}
