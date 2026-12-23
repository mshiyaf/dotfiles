//go:build ignore

// Alias lookup for the push guard oracle's fake git, so that no real git is
// needed inside the sandbox. It reads the configuration a git call would use,
// by the rules of git's config.c, quote.c and setup.c: the system, global and
// repository files with their includes, GIT_CONFIG_COUNT, GIT_CONFIG_PARAMETERS
// and the -c and --config-env options. The oracle's self-test compares it with
// the real git's `config --get`, outside the sandbox.
//
// Not covered: worktree configuration and linked worktrees. A conditional
// include is always followed, which can only find more aliases.
package main

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

var errConfig = errors.New("git refuses this configuration")

const maxIncludes = 10

type gitConfig struct {
	values map[string]string // the last value of each key
}

// aliasValue returns the value of alias.<name>, or "" when there is none or
// when git would stop at the configuration. cfg holds git's -c, --config-env,
// --git-dir and --work-tree options as options() collects them.
func aliasValue(cfg []string, name string) string {
	key, err := configKey("alias." + name)
	if err != nil {
		return ""
	}
	c := gitConfig{values: map[string]string{}}
	if c.read(cfg) != nil {
		return ""
	}
	return c.values[key]
}

func (c *gitConfig) read(cfg []string) error {
	home := os.Getenv("HOME")
	if !configTrue(os.Getenv("GIT_CONFIG_NOSYSTEM")) {
		system, ok := os.LookupEnv("GIT_CONFIG_SYSTEM")
		if !ok {
			system = "/etc/gitconfig"
		}
		if err := c.file(system, 0); err != nil {
			return err
		}
	}
	if global, ok := os.LookupEnv("GIT_CONFIG_GLOBAL"); ok {
		if err := c.file(global, 0); err != nil {
			return err
		}
	} else {
		xdg := os.Getenv("XDG_CONFIG_HOME")
		if xdg == "" && home != "" {
			xdg = home + "/.config"
		}
		if xdg != "" {
			if err := c.file(xdg+"/git/config", 0); err != nil {
				return err
			}
		}
		if home != "" {
			if err := c.file(home+"/.gitconfig", 0); err != nil {
				return err
			}
		}
	}
	if dir := gitDir(cfg); dir != "" {
		if err := c.file(dir+"/config", 0); err != nil {
			return err
		}
	}
	if err := c.counted(); err != nil {
		return err
	}
	if err := c.parameters(os.Getenv("GIT_CONFIG_PARAMETERS")); err != nil {
		return err
	}
	for i := 0; i < len(cfg); i++ {
		if cfg[i] == "-c" {
			i++
			if err := c.assignment(cfg[i]); err != nil {
				return err
			}
		} else if spec, ok := strings.CutPrefix(cfg[i], "--config-env="); ok {
			eq := strings.LastIndexByte(spec, '=')
			if eq < 0 || eq+1 == len(spec) {
				return errConfig
			}
			value, ok := os.LookupEnv(spec[eq+1:])
			if !ok {
				return errConfig
			}
			if err := c.set(spec[:eq], value, "", 0); err != nil {
				return err
			}
		}
	}
	return nil
}

func configTrue(v string) bool {
	switch strings.ToLower(v) {
	case "true", "yes", "on":
		return true
	}
	n, err := strconv.Atoi(v)
	return err == nil && n != 0
}

// gitDir finds the repository: --git-dir, GIT_DIR, or the first .git upward.
func gitDir(cfg []string) string {
	dir := os.Getenv("GIT_DIR")
	for _, option := range cfg {
		if v, ok := strings.CutPrefix(option, "--git-dir="); ok {
			dir = v
		}
	}
	if dir != "" {
		if isGitDir(dir) {
			return dir
		}
		return ""
	}
	at, err := os.Getwd()
	if err != nil {
		return ""
	}
	for {
		dot := filepath.Join(at, ".git")
		if data, err := os.ReadFile(dot); err == nil {
			if to, ok := strings.CutPrefix(strings.TrimRight(string(data), "\r\n"), "gitdir: "); ok {
				if !filepath.IsAbs(to) {
					to = filepath.Join(at, to)
				}
				dot = to
			}
		}
		if isGitDir(dot) {
			return dot
		}
		if isGitDir(at) {
			return at // A bare repository.
		}
		if at == "/" {
			return ""
		}
		at = filepath.Dir(at)
	}
}

func isGitDir(dir string) bool {
	head, err := os.ReadFile(dir + "/HEAD")
	if err != nil || !strings.HasPrefix(string(head), "ref:") && len(strings.TrimSpace(string(head))) < 40 {
		return false
	}
	for _, name := range []string{"objects", "refs"} {
		if info, err := os.Stat(dir + "/" + name); err != nil || !info.IsDir() {
			return false
		}
	}
	return true
}

// configKey canonicalizes section.subsection.key: the section and the key are
// case-insensitive and limited to letters, digits and dashes.
func configKey(key string) (string, error) {
	first, last := strings.IndexByte(key, '.'), strings.LastIndexByte(key, '.')
	if first <= 0 || last+1 == len(key) || !isLetter(key[last+1]) || strings.ContainsRune(key, '\n') {
		return "", errConfig
	}
	section, name := key[:first], key[last+1:]
	for _, part := range []string{section, name} {
		for i := range len(part) {
			if !isKeyChar(part[i]) {
				return "", errConfig
			}
		}
	}
	return strings.ToLower(section) + key[first:last+1] + strings.ToLower(name), nil
}

func isLetter(b byte) bool { return b|0x20 >= 'a' && b|0x20 <= 'z' }

func isKeyChar(b byte) bool { return isLetter(b) || b >= '0' && b <= '9' || b == '-' }

func isSpace(b byte) bool { return b == ' ' || b >= '\t' && b <= '\r' && b != '\v' && b != '\f' }

// set stores a value and follows an include. from is the file it is in, or ""
// for the command line, where an include must be absolute.
func (c *gitConfig) set(key, value, from string, depth int) error {
	key, err := configKey(key)
	if err != nil {
		return err
	}
	c.values[key] = value
	if key != "include.path" && !(strings.HasPrefix(key, "includeif.") && strings.HasSuffix(key, ".path")) {
		return nil
	}
	if rest, ok := strings.CutPrefix(value, "~/"); ok {
		value = os.Getenv("HOME") + "/" + rest
	}
	if !filepath.IsAbs(value) {
		if from == "" {
			return errConfig
		}
		value = filepath.Join(filepath.Dir(from), value)
	}
	if depth >= maxIncludes {
		return errConfig
	}
	return c.file(value, depth+1)
}

// assignment reads key=value as -c gives it.
func (c *gitConfig) assignment(text string) error {
	key, value, _ := strings.Cut(text, "=")
	return c.set(strings.TrimSpace(key), value, "", 0)
}

// counted reads GIT_CONFIG_COUNT and its GIT_CONFIG_KEY_n, GIT_CONFIG_VALUE_n.
func (c *gitConfig) counted() error {
	count := os.Getenv("GIT_CONFIG_COUNT")
	if count == "" {
		return nil
	}
	n, err := strconv.ParseInt(strings.TrimLeft(count, " \t\n"), 10, 32)
	if err != nil {
		return errConfig
	}
	for i := range n {
		key, ok := os.LookupEnv("GIT_CONFIG_KEY_" + strconv.FormatInt(i, 10))
		value, ok2 := os.LookupEnv("GIT_CONFIG_VALUE_" + strconv.FormatInt(i, 10))
		if !ok || !ok2 {
			return errConfig
		}
		if err := c.set(key, value, "", 0); err != nil {
			return err
		}
	}
	return nil
}

// parameters reads GIT_CONFIG_PARAMETERS: 'key=value' or 'key'='value' words.
func (c *gitConfig) parameters(s string) error {
	for s != "" {
		key, rest, ok := unquoteWord(s)
		if !ok {
			return errConfig
		}
		s = rest
		if s == "" || isSpace(s[0]) {
			if err := c.assignment(key); err != nil {
				return err
			}
		} else {
			if s[0] != '=' {
				return errConfig
			}
			s = s[1:]
			value := ""
			if s != "" && s[0] == '\'' {
				if value, s, ok = unquoteWord(s); !ok {
					return errConfig
				}
			}
			if s != "" && !isSpace(s[0]) {
				return errConfig
			}
			if err := c.set(key, value, "", 0); err != nil {
				return err
			}
		}
		for s != "" && isSpace(s[0]) {
			s = s[1:]
		}
	}
	return nil
}

// unquoteWord reads one single-quoted word, as sq_dequote_step in quote.c.
func unquoteWord(s string) (word, rest string, ok bool) {
	if s == "" || s[0] != '\'' {
		return "", "", false
	}
	var b strings.Builder
	for i := 1; i < len(s); i++ {
		if s[i] != '\'' {
			b.WriteByte(s[i])
			continue
		}
		i++
		if i+2 < len(s) && s[i] == '\\' && (s[i+1] == '\'' || s[i+1] == '!') && s[i+2] == '\'' {
			b.WriteByte(s[i+1])
			i += 2
			continue
		}
		return b.String(), s[i:], true
	}
	return "", "", false
}

// file reads a configuration file. A missing one is empty.
func (c *gitConfig) file(path string, depth int) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	p := configParser{text: strings.ReplaceAll(strings.TrimPrefix(string(data), "\ufeff"), "\r\n", "\n")}
	section := ""
	for {
		b, ok := p.next()
		switch {
		case !ok:
			return nil
		case isSpace(b):
		case b == '#' || b == ';':
			p.skipLine()
		case b == '[':
			if section, ok = p.section(); !ok {
				return errConfig
			}
		case isLetter(b):
			key, value, ok := p.variable(b)
			if !ok || section == "" {
				return errConfig
			}
			if err := c.set(section+"."+key, value, path, depth); err != nil {
				return err
			}
		default:
			return errConfig
		}
	}
}

type configParser struct {
	text string
	at   int
}

func (p *configParser) next() (byte, bool) {
	if p.at >= len(p.text) {
		return '\n', false
	}
	p.at++
	return p.text[p.at-1], true
}

func (p *configParser) skipLine() {
	for {
		if b, ok := p.next(); !ok || b == '\n' {
			return
		}
	}
}

// section reads the rest of [name] or [name "subsection"].
func (p *configParser) section() (string, bool) {
	var b strings.Builder
	for {
		c, ok := p.next()
		switch {
		case !ok:
			return "", false
		case c == ']':
			return b.String(), b.Len() > 0
		case isSpace(c):
			for isSpace(c) {
				if c == '\n' {
					return "", false
				}
				c, _ = p.next()
			}
			if c != '"' {
				return "", false
			}
			b.WriteByte('.')
			for {
				c, ok = p.next()
				if !ok || c == '\n' {
					return "", false
				}
				if c == '"' {
					break
				}
				if c == '\\' {
					if c, ok = p.next(); !ok || c == '\n' {
						return "", false
					}
				}
				b.WriteByte(c)
			}
			c, _ = p.next()
			return b.String(), c == ']'
		case !isKeyChar(c) && c != '.':
			return "", false
		default:
			b.WriteString(strings.ToLower(string(rune(c))))
		}
	}
}

// variable reads the rest of a name and its value, if any.
func (p *configParser) variable(first byte) (name, value string, ok bool) {
	b := []byte{first}
	c, _ := p.next()
	for isKeyChar(c) {
		b = append(b, c)
		c, _ = p.next()
	}
	for c == ' ' || c == '\t' {
		c, _ = p.next()
	}
	if c == '\n' {
		return string(b), "", true
	}
	if c != '=' {
		return "", "", false
	}
	value, ok = p.value()
	return string(b), value, ok
}

func (p *configParser) value() (string, bool) {
	var b []byte
	quote, comment, trim := false, false, 0
	for {
		c, more := p.next()
		if c == '\n' {
			if quote {
				return "", false
			}
			if trim > 0 {
				b = b[:trim]
			}
			return string(b), true
		}
		if !more {
			return string(b), !quote
		}
		if comment {
			continue
		}
		if isSpace(c) && !quote {
			if trim == 0 {
				trim = len(b)
			}
			if len(b) > 0 {
				b = append(b, c)
			}
			continue
		}
		if !quote && (c == ';' || c == '#') {
			comment = true
			continue
		}
		trim = 0
		switch c {
		case '\\':
			c, _ = p.next()
			switch c {
			case '\n':
				continue
			case 't':
				c = '\t'
			case 'b':
				c = '\b'
			case 'n':
				c = '\n'
			case '\\', '"':
			default:
				return "", false
			}
			b = append(b, c)
		case '"':
			quote = !quote
		default:
			b = append(b, c)
		}
	}
}
