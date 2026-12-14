package main

import "os"

func init() {
	// Read the selector before the batch driver replaces the environment
	// with each fixture's. This adapter only exists in the branch test binary.
	if os.Getenv("PUSH_GUARD_DIFF_INFERENCE_OFF") == "1" {
		differentialDecision = decideWithoutInference
	}
}

func decideWithoutInference(raw []byte, readings []reading) (string, *finding) {
	return decideWithInference(raw, readings, false)
}
