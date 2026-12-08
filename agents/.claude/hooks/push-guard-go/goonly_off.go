//go:build !pushguard_goonly

package main

// goOnlyBuild is false in the hook's binary: --go-only, which skips the Python
// reading, is an unknown argument there and denies. Only a test build
// (go build -tags pushguard_goonly) accepts it.
const goOnlyBuild = false
