package main

import "strings"

var gitPublishActions = map[string]map[string]bool{
	"subtree": set("push"),
	"lfs":     set("push"),
	"svn":     set("dcommit", "set-tree", "branch"),
}

var publishOptions = wrapper{
	short: "RP",
	long:  set("repo", "hostname", "prefix", "annotate", "branch", "message", "username", "config-dir"),
}

func gitFamilyPush(family string, args []value) *finding {
	if family == "flow" {
		return gitFlowPush(args)
	}
	actions := gitPublishActions[family]
	if actions == nil {
		return nil
	}
	i, uncertain := actionPosition(args)
	if uncertain {
		return &finding{Rule: "push", Detail: "an unknown git " + family + " action can publish"}
	}
	if i < len(args) && actions[args[i].text] {
		return pushFound("git " + family + " " + args[i].text)
	}
	return nil
}

var moreSVNActions = set("tag", "commit-diff")

// morePublishing holds the publishing forms only the inference reading asks
// for: git svn tag and commit-diff, and git flow BRANCH delete -r.
func morePublishing(family string, args []value) *finding {
	i, uncertain := actionPosition(args)
	if uncertain || i == len(args) {
		return nil // gitFamilyPush decides an unknown action.
	}
	action := args[i].text
	switch {
	case family == "svn" && moreSVNActions[action]:
		return pushFound("git svn " + action)
	case family == "flow" && gitFlowBranches[action]:
		rest := args[i+1:]
		j, _ := actionPosition(rest)
		if j == len(rest) || rest[j].text != "delete" {
			return nil
		}
		for _, a := range rest[j+1:] {
			remote := strings.HasPrefix("--remote", a.prefix) && len(a.prefix) > 2 || a.prefix == "--remote=true"
			short := strings.HasPrefix(a.prefix, "-") && !strings.HasPrefix(a.prefix, "--") && strings.Contains(a.prefix, "r")
			if remote || short || !a.known && (a.multi || a.prefix == "" || a.prefix[0] == '-') {
				return pushFound("git flow " + action + " delete -r")
			}
		}
	}
	return nil
}

var gitFlowBranches = set("feature", "bugfix", "release", "hotfix")

func gitFlowPush(args []value) *finding {
	i, uncertain := actionPosition(args)
	if uncertain {
		return &finding{Rule: "push", Detail: "an unknown git flow action can publish"}
	}
	if i == len(args) {
		return nil
	}
	command := "git flow"
	branch := ""
	if gitFlowBranches[args[i].text] {
		branch = args[i].text
		command += " " + branch
		args = args[i+1:]
		i, uncertain = actionPosition(args)
		if uncertain {
			return &finding{Rule: "push", Detail: "an unknown " + command + " action can publish"}
		}
		if i == len(args) {
			return nil
		}
	}
	action := args[i].text
	if action == "publish" || action == "finish" && gitFlowFinishPush(branch, args[i+1:]) {
		return pushFound(command + " " + action)
	}
	return nil
}

var gitFlowFinishValues = wrapper{
	short: "umfT",
	long:  set("signingkey", "message", "messagefile", "tagname"),
}

var gitFlowPushFlags = set("--push", "--pushproduction", "--pushdevelop", "--pushtag")

func gitFlowFinishPush(branch string, args []value) bool {
	// In feature and bugfix finish, -p means preserve merges.
	shortPush := branch != "feature" && branch != "bugfix"
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !a.known {
			if a.multi || a.prefix == "" || strings.HasPrefix(a.prefix, "-") {
				return true
			}
			continue
		}
		t := a.text
		if t == "--" {
			return false
		}
		if !strings.HasPrefix(t, "-") || t == "-" {
			continue
		}
		flag, _, _ := strings.Cut(t, "=")
		name, _, attached := wrapperValueOption(t, gitFlowFinishValues)
		if gitFlowPushFlags[flag] || shortPush && strings.ContainsRune(shortFlags(t, name), 'p') {
			return true
		}
		if name != "" && !attached {
			i++
			if i < len(args) && (args[i].multi || args[i].brace) {
				return true
			}
		}
	}
	return false
}

func ghPush(args []value) *finding {
	i, uncertain := actionPosition(args)
	if uncertain {
		return &finding{Rule: "publish-unknown", Detail: "unknown gh command could be repo sync"}
	}
	if i < len(args) && args[i].text == "repo" {
		rest := args[i+1:]
		j, uncertain := actionPosition(rest)
		if uncertain || j < len(rest) && rest[j].text == "sync" {
			return pushFound("gh repo sync")
		}
	}
	return nil
}

func actionPosition(args []value) (int, bool) {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !a.known {
			return i, true
		}
		if a.text == "--" {
			next := i + 1
			return next, next < len(args) && !args[next].known
		}
		if !strings.HasPrefix(a.text, "-") || a.text == "-" {
			return i, false
		}
		if takesWrapperValue(a.text, publishOptions) {
			i++
			if i < len(args) && (args[i].multi || args[i].brace) {
				return i, true
			}
		}
	}
	return len(args), false
}
