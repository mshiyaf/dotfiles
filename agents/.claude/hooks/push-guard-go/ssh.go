package main

import "strings"

const sshValues = "BbcDEeFIiJLlmOoPpQRSWw"

// Options of ssh that run a command, as in -o ProxyCommand='...'.
var sshCommandOptions = set("proxycommand", "localcommand", "remotecommand", "knownhostscommand")

// ssh reads the command for the remote host, or the input its shell reads.
func (w *walker) ssh(prog string, args []value, ctx gitContext) *finding {
	// Aliases on another host are unknown, and so are its variables.
	ctx.shellChanged = true
	valued := sshValues
	if prog == "autossh" {
		valued += "M"
	}
	host := false
	for len(args) > 0 {
		a := args[0]
		option := strings.HasPrefix(a.prefix, "-") && a.prefix != "-"
		if !a.known && (a.multi || option) {
			// It can hold options, the host or part of the command, or vanish,
			// so the command can start at any later word.
			for i := range args {
				if f := w.remoteCode(args[i:], ctx); f != nil {
					return f
				}
			}
		}
		args = args[1:]
		if a.known && a.text == "--" {
			if !host && len(args) > 0 {
				args = args[1:]
			}
			return w.remoteCode(args, ctx)
		}
		if !option {
			if host {
				return w.remoteCode(append([]value{a}, args...), ctx)
			}
			host = true
			continue
		}
		at := strings.IndexAny(a.prefix[1:], valued) + 1
		if at == 0 {
			continue
		}
		v := a
		v.prefix, v.text = a.prefix[at+1:], a.text[at+1:]
		if a.marked != "" {
			v.marked = a.marked[at+1:]
		}
		if a.known && v.text == "" {
			if len(args) == 0 {
				return nil
			}
			v, args = args[0], args[1:]
			if v.multi {
				// Its later fields can be the host and the command.
				if f := w.remoteCode(args, ctx); f != nil {
					return f
				}
			}
		}
		if a.prefix[at] == 'o' {
			if f := w.sshOption(v, ctx); f != nil {
				return f
			}
		}
	}
	return w.remoteCode(nil, ctx)
}

// sshOption checks the value of -o, NAME=VALUE or NAME VALUE. The user's shell
// runs it here.
func (w *walker) sshOption(v value, ctx gitContext) *finding {
	end := strings.IndexAny(v.prefix, "= \t")
	if end < 0 || !sshCommandOptions[strings.ToLower(v.prefix[:end])] {
		return nil
	}
	c := w.valueCode(v)
	c.texts[0] = strings.TrimLeft(c.texts[0][end:], "= \t")
	return first(w.laterCode(c, bash, ctx), w.laterCode(c, zsh, ctx))
}

// remoteCode reads the words of a remote command, or the input without any.
func (w *walker) remoteCode(args []value, ctx gitContext) *finding {
	ctx.elsewhere = true
	if len(args) == 0 {
		return first(w.inputCode(bash, ctx), w.inputCode(zsh, ctx))
	}
	c := w.joinedCode(args)
	// The remote shell does not have this shell's variables.
	remote := *w
	remote.constants = nil
	return first(remote.laterCode(c, bash, ctx), remote.laterCode(c, zsh, ctx))
}

// joinedCode is the text of words that a shell reads joined with spaces.
func (w *walker) joinedCode(args []value) *codeText {
	joined := &codeText{}
	texts := make([]string, len(args))
	for i, a := range args {
		c := w.valueCode(a)
		texts[i] = c.texts[0]
		joined.texts = append(joined.texts, c.texts[1:]...)
		joined.uncertain = joined.uncertain || c.uncertain
		joined.mentions = joined.mentions || c.mentions
	}
	joined.texts = append([]string{strings.Join(texts, " ")}, joined.texts...)
	return joined
}
