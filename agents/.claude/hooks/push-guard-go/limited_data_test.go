package main

import "testing"

// A word past the brace limit is unknown. It asks wherever its text can become
// code or a program, and is fine as an operand of a program that runs none.
func TestLongBraceExpansions(t *testing.T) {
	digits := "{0,1,2,3,4,5,6,7,8,9}"
	expectCases(t, []string{
		`git push {1..300}`,
		`bash -c "$SCRIPT" {1..300}`,
		`sudo bash -c "$SCRIPT" {1..300}`,
		`bash -c "$1" _ {1..300}`,
		`zsh -c ls {1..300}`,
		`eval {1..300}`,
		`{1..300}`,
		`sudo {1..300}`,
		`sudo -u rm {1..300}`,
		`sudo -u {1..300} rm x`,
		`timeout {1..300} ls`,
		`xargs ls {1..300}`,
		`xargs rm {1..300}`,
		`env {1..300}`,
		`env rm {1..300}`,
		`find . -exec {1..300} ;`,
		`git {1..300}`,
		`git -C {1..300} add x`,
		`git -c x=y add {1..300}`,
		`git log {1..300}`,
		`git bisect run {1..300}`,
		`sudo ./rm {1..300}`,
		`rm() { eval "$1"; }; sudo rm {1..300}`,
		`git() { eval "$2"; }; git add {1..300}`,
		`sudo rm {1..300}; git push`,
		`sudo rm {1..300}$(git push)`,
	}, []string{
		`rm -f /var/log/*.{1..300}`,
		`sudo rm -f /var/log/*/*.` + digits + digits + digits,
		`sudo -u root nice -n 5 /usr/bin/rm -f x{1..300}`,
		`git add src/*/{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}.*`,
		`timeout 5 ls {1..300}`,
	})
}
