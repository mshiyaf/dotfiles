package main

import "testing"

// zsh forms (docs/push-guard-parser.md, "Phase 3c status"). The oracle
// confirmed a push for the deny cases, except where a comment says otherwise.

// Glob qualifiers can run code for each file that matches.
func TestGlobQualifierCode(t *testing.T) {
	expectCases(t, []string{
		`ls *(e:'git push':)`,
		`ls *(e:git\ push:)`,
		`ls *(e:"git push":)`,
		`ls *(e['git push'])`,
		`ls *(e{git push})`,
		`ls *(.e:'git push':)`,
		`ls *(.Ne:'reply=(a); git push':)`,
		`ls *(L-1om[1,3]e:'git push':)`,
		`ls *(N,e:'git push':)`,
		`setopt extendedglob; ls *(#qe:'git push':)`,
		`ls *(oe:'git push':)`,
		`ls *(e:'g=git; $g push':)`,
		`x='git push'; ls *(e:$x:)`,
		`x='git push'; ls *(e:'eval $x':)`,
		`for i in *(e:'git push':); do :; done`,
		`a=(*(e:'git push':))`,
		`setopt extendedglob; [[ -n *(#qe:'git push':) ]]`,
		`echo x > *(e:'git push':)`,
		`zsh -c "ls *(e:'git push':)"`,
		`p='*(e:git push:)'; ls $~p`,
		`p='*(e:git push:)'; ls ${~p}`,
		`setopt globsubst; p='*(e:git push:)'; ls $p`,
		`p="*(e:'git push':)"; eval "ls $p"`,
	}, []string{
		`ls *(.om[1])`,
		`ls *(e:'[[ -s $REPLY ]]':)`,
		`ls *(e:'echo git push':)`,
		`ls *(N/) push`,
		`print -l *(P:git:) push`,
		`p="*(e:'git push':)"; echo "$p"`,
		`p="*(e:'git push':)"; ls $~p`,
	})
}
