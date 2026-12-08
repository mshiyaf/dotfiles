//go:build pushguard_goonly

package main

// goOnlyBuild is true only in the test build (-tags pushguard_goonly), which
// accepts --go-only to print the Go reading alone. make push-guard never sets
// the tag, so the hook's binary cannot skip the Python reading.
const goOnlyBuild = true
