package main

import "strings"

var gitPublishActions = map[string]string{"subtree": "push", "lfs": "push", "svn": "dcommit"}

var publishOptions = wrapper{
	short: "RP",
	long:  set("repo", "hostname", "prefix", "annotate", "branch", "message", "username", "config-dir"),
}

func gitFamilyPush(family string, args []value) *finding {
	if action := gitPublishActions[family]; action != "" {
		i, uncertain := actionPosition(args)
		if uncertain || i < len(args) && args[i].text == action {
			return pushFound("git " + family + " " + action)
		}
	}
	return nil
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
