#!/usr/bin/env python3
"""Push guard: decide whether a shell command publishes commits with `git push`.

Reads a tool-call hook payload (JSON) on stdin and prints a PreToolUse decision
(`ask` or `deny`, first argument, default `ask`) when the command contains a
push. Prints nothing when it does not. Any unresolved failure (empty stdin, bad
JSON, a shell tool payload without a recognised command field, a tokenizer error)
prints the chosen decision as well, so the guard fails closed.

Shared by Claude Code (ask), Codex (deny, workers run --yolo) and the Command
Code push guard (deny). Standard library only, no network.

The command is tokenized with shlex (quoting aware), split into simple
commands, and each one is checked structurally: leading VAR=value words and
wrappers (sudo, env, command, exec, nohup, time, nice, xargs, timeout, ...) are
skipped, git's global options are parsed so the first non-option word is the
real subcommand, and strings handed to a shell (`bash -c`, eval, here-strings,
`$(...)`, backticks, `find -exec`) are scanned recursively. A command word with
an expansion ($x, ${x}, `...`, braces, globs) is unknown: it is matched against
git and the shells as a wildcard, and any later word that starts a push denies.
A git subcommand with an expansion, glob or brace may be push and denies, as
does an unquoted one (which may split into more words) in git's options.

The command is also read a second way, by the guard's older logic (the legacy
section below). A push found by either reading denies, so a change to the
current reading can never allow what the older guard denied.

Known limit: a push fed to a shell through a pipe (`echo 'git push' | sh`) is
not seen, because only the shell's own arguments are scanned.
"""

import json
import os
import re
import shlex
import sys

MAX_DEPTH = 8
MAX_VANISHING = 6
SHELLS = {"bash", "sh", "zsh", "dash", "ksh"}
SHELL_TOOL_NAME = re.compile(r"bash|shell|exec|command|terminal", re.I)
COMMAND_FIELDS = ("command", "cmd", "argv", "script", "shell_command")
# Command keys Command Code also accepts, read only with --client commandcode.
COMMANDCODE_ALIASES = ("bash", "shell", "commandLine")
# Printed to allow with --client commandcode, so that silence (a damaged guard)
# is not an allow. The Go binary and Command Code's hook expect these bytes.
CLIENT_ALLOW = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}'
# Codex's file-edit tool: Codex runs PreToolUse hooks for it too (no matcher in
# agents/.codex/hooks.json), with the patch text, not a shell command, in
# tool_input.command. Only a tool_name exactly equal to this string is skipped;
# a shell command that runs apply_patch is still checked through its own payload.
FILE_EDIT_TOOL = "apply_patch"
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\+?=")
KEYWORDS = {"if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "coproc"}
PUNCT = ";()<>|&\n"
ATOMS = re.compile(r"<<<|<<-?|<>|>>|>&|<&|&>>|&>|>\||\|&|&&|\|\||;;&|;;|;&|[();|&\n<>]")
REDIRECTS = {"<<<", "<<", "<<-", "<>", ">>", ">&", "<&", "&>>", "&>", ">|", "<", ">"}

# A word with an expansion, brace or glob could become other text, or vanish.
UNKNOWN_WORD = re.compile(r"[$`{}*?\[]")
# Stands in for a $(...) or backtick substitution once its body is taken out, so the
# word stays whole (no parens or ; to split it) and still reads as an expansion.
SUB_MARK = "${_push_guard_sub}"
EXPANSION = re.compile(r"\$\{[^}]*\}?|\$\([^)]*\)?|`[^`]*`?|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?$!-]?|[*?\[\]{}]")

GIT_VALUE_OPTS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"}


class GuardError(Exception):
    pass


class Word(str):
    """A shell word from segments(). splits: it has an unquoted expansion, glob or
    brace, so it may become several words. A plain str (an argv entry) counts as
    splitting when it has such characters, to fail closed."""

    splits = True


# Characters that make an unquoted word expand, and so possibly split.
SPLITTERS = re.compile(r"[$`*?\[{]")


def may_split(word):
    return bool(UNKNOWN_WORD.search(word)) and getattr(word, "splits", True)


def mask_quoted(text):
    """text with every quoted or escaped expansion, glob or brace character replaced
    by _, so only unquoted ones are left. Word boundaries are unchanged (only word
    characters are replaced). "$@" and "${a[@]}" still split, so their $ is kept."""
    out, i, n = [], 0, len(text)
    special = "$`*?[]{}"

    def masked(c):
        return "_" if c in special else c

    while i < n:
        c = text[i]
        if c == "\\":
            out.append(c + masked(text[i + 1 : i + 2]) if i + 1 < n else c)
            i += 2
        elif c == "'":
            j = read_quoted(text, i, "'")
            out.append("".join(masked(ch) for ch in text[i:j]))
            i = j
        elif c == '"':
            j = i + 1
            out.append(c)
            while j < n and text[j] != '"':
                if text[j] == "\\":
                    out.append("\\" + masked(text[j + 1 : j + 2]) if j + 1 < n else "\\")
                    j += 2
                    continue
                if text[j] == "$":
                    close = text.find("}", j)
                    if text[j + 1 : j + 2] == "@" or (text[j + 1 : j + 2] == "{" and "@" in text[j : close if close > 0 else n]):
                        out.append("$")
                        j += 1
                        continue
                out.append(masked(text[j]))
                j += 1
            if j < n:
                out.append('"')
            i = j + 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def is_brace(word):
    return "{" in word and ("," in word or ".." in word)


def could_be(word, name):
    """True if word, after expansion, could be name (or a path ending in name)."""
    for text in (word, word.rsplit("/", 1)[-1]):
        if is_brace(text):
            return True  # brace expansion: any text
        first = EXPANSION.search(text)
        if first and first.start() and name.startswith(text[: first.start()]):
            # The expansion may finish name and then split the word: push${x}HEAD
            # with x=' origin ' is push, origin, HEAD.
            return True
        parts, pos = [], 0
        for m in EXPANSION.finditer(text):
            parts += [re.escape(text[pos : m.start()]), ".*"]
            pos = m.end()
        parts.append(re.escape(text[pos:]))
        if re.fullmatch("".join(parts), name, re.S):
            return True
    return False


def lex(text):
    """Return a list of (is_operator, text) tokens."""
    text = text.replace("\\\n", "")
    lexer = shlex.shlex(text, posix=True, punctuation_chars=PUNCT)
    lexer.whitespace = " \t\r"
    lexer.commenters = ""
    # Split words only at blanks and operators, as a shell does. Without this, shlex
    # also splits at characters such as $ and :, so PATH=$PATH:/x or $x became
    # several words and the real command word was misread.
    lexer.whitespace_split = True
    out = []
    for token in lexer:
        if token and all(c in PUNCT for c in token):
            out.extend((True, atom) for atom in ATOMS.findall(token))
        else:
            out.append((False, token))
    return out


def segments(text):
    """Split text into simple commands: (words, here_string_bodies)."""
    tokens = lex(text)
    masked = lex(mask_quoted(text))
    if len(masked) != len(tokens):
        raise GuardError("quote mask changed the words")
    for k, (is_op, token) in enumerate(tokens):
        if not is_op:
            word = Word(token)
            word.splits = bool(SPLITTERS.search(masked[k][1]))
            tokens[k] = (False, word)
    result = []
    words, heres = [], []

    def end():
        nonlocal words, heres
        if words or heres:
            result.append((words, heres))
        words, heres = [], []

    i = 0
    while i < len(tokens):
        is_op, token = tokens[i]
        if is_op and token in REDIRECTS:
            if words and words[-1].isdigit() and i > 0 and not tokens[i - 1][0]:
                words.pop()  # fd number of `2>`, `2>&1`
            if i + 1 < len(tokens) and not tokens[i + 1][0]:
                if token == "<<<":
                    heres.append(tokens[i + 1][1])
                i += 2
            else:
                i += 1
            continue
        if is_op:
            end()
        else:
            words.append(token)
        i += 1
    end()
    return result


def read_quoted(text, i, quote):
    """Index just past the quoted section that starts at text[i] (the quote char)."""
    j = i + 1
    while j < len(text):
        if text[j] == "\\" and quote != "'":
            j += 2
            continue
        if text[j] == quote:
            return j + 1
        j += 1
    return len(text)


ANSI_ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "f": "\f", "v": "\v", "e": "\x1b", "E": "\x1b", "\\": "\\", "'": "'", '"': '"', "?": "?"}


def decode_ansi_c(body):
    out, i = [], 0
    while i < len(body):
        c = body[i]
        if c != "\\" or i + 1 >= len(body):
            out.append(c)
            i += 1
            continue
        n = body[i + 1]
        m = re.match(r"x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}", body[i + 1 :])
        if n in ANSI_ESCAPES:
            out.append(ANSI_ESCAPES[n])
            i += 2
        elif m:
            digits = m.group(0)
            out.append(chr(int(digits[1:], 16) if digits[0] in "xuU" else int(digits, 8)))
            i += 1 + len(digits)
        else:
            out.append("\\" + n)
            i += 2
    return "".join(out)


def preprocess(text):
    """Return (text with $'...' decoded and $"..." unwrapped, substitution bodies).

    Substitutions ($(...) and backticks) are not looked for inside single quotes.
    Each one is replaced by SUB_MARK in the returned text.
    """
    out, subs, i, n = [], [], 0, len(text)
    while i < n:
        c = text[i]
        if c == "\\":
            out.append(text[i : i + 2])
            i += 2
        elif c == "'":
            j = read_quoted(text, i, "'")
            out.append(text[i:j])
            i = j
        elif c == "$" and text[i + 1 : i + 2] == "'":
            j = read_quoted(text, i + 1, "'")
            # Decode escapes, then re-quote safely.
            decoded = decode_ansi_c(text[i + 2 : j - 1])
            out.append("'" + decoded.replace("'", "'\\''") + "'")
            i = j
        elif c == "$" and text[i + 1 : i + 2] == '"':
            i += 1  # locale string: drop the $, keep the double-quoted part
        elif c == "$" and text[i + 1 : i + 2] == "(":
            depth, j = 1, i + 2
            while j < n and depth:
                if text[j] == "'":
                    j = read_quoted(text, j, "'")
                    continue
                depth += {"(": 1, ")": -1}.get(text[j], 0)
                j += 1
            subs.append(text[i + 2 : j - 1 if depth == 0 else j])
            out.append(SUB_MARK)
            i = j
        elif c == "`":
            j = text.find("`", i + 1)
            j = n if j < 0 else j
            subs.append(text[i + 1 : j])
            out.append(SUB_MARK)
            i = j + 1
        elif c == '"':
            # Copy a double-quoted section, still looking for substitutions inside it.
            j = i + 1
            out.append('"')
            while j < n and text[j] != '"':
                if text[j] == "\\":
                    out.append(text[j : j + 2])
                    j += 2
                elif text.startswith("$(", j) or text[j] == "`":
                    _, inner_subs, used = preprocess_sub(text, j)
                    subs += inner_subs
                    out.append(SUB_MARK)
                    j += used
                else:
                    out.append(text[j])
                    j += 1
            out.append('"')
            i = j + 1
        else:
            out.append(c)
            i += 1
    return "".join(out), subs


def preprocess_sub(text, start):
    """Find one $(...) or backtick substitution at text[start]; return (text, [body], length)."""
    n = len(text)
    if text[start] == "`":
        j = text.find("`", start + 1)
        j = n if j < 0 else j
        return text[start : j + 1], [text[start + 1 : j]], j + 1 - start
    depth, j = 1, start + 2
    while j < n and depth:
        if text[j] == "'":
            j = read_quoted(text, j, "'")
            continue
        depth += {"(": 1, ")": -1}.get(text[j], 0)
        j += 1
    return text[start:j], [text[start + 2 : j - 1 if depth == 0 else j]], j - start


HEREDOC = re.compile(r"(?<!<)<<(?!<)(-?)[ \t]*(?:'([^']*)'|\"([^\"]*)\"|\\?([A-Za-z0-9_.-]+))")


def split_heredocs(text):
    """Cut heredoc bodies out of text. Returns (text without bodies, [(owner_line_prefix, body)])."""
    lines = text.split("\n")
    kept, bodies, i = [], [], 0
    while i < len(lines):
        line = lines[i]
        kept.append(line)
        i += 1
        for m in HEREDOC.finditer(line):
            delim = next(g for g in m.groups()[1:] if g is not None)
            body = []
            while i < len(lines):
                check = lines[i].lstrip("\t") if m.group(1) else lines[i]
                i += 1
                if check == delim:
                    break
                body.append(lines[i - 1])
            bodies.append((line[: m.start()], "\n".join(body)))
    return "\n".join(kept), bodies


def feeds_shell(prefix):
    """True if the last simple command in prefix is a shell reading its script from stdin."""
    try:
        segs = segments(prefix)
    except ValueError:
        # The heredoc sits inside an open quote or substitution, such as "$(cat <<'EOF'.
        # Look only at what follows the innermost opener; if that still fails, scan the body.
        tail = re.split(r"\$\(|`|\(", prefix)[-1]
        try:
            segs = segments(tail)
        except ValueError:
            return True
    if not segs:
        return False
    words = list(segs[-1][0])
    while words:
        if ASSIGN.match(words[0]) or words[0] in KEYWORDS:
            words = words[1:]
            continue
        rest, more = unwrap(os.path.basename(words[0]), words[1:])
        if rest is None:
            break
        words = rest
    return bool(words) and os.path.basename(words[0]) in SHELLS and not shell_command_strings(words[1:])


def skip_options(args, value_short, value_long):
    """Return how many leading option words (and their values) to skip."""
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--":
            return i + 1
        if a.startswith("--"):
            i += 2 if "=" not in a and a[2:] in value_long else 1
        elif a.startswith("-") and len(a) > 1:
            if len(a) > 2 and a[1] in value_short:
                i += 1
            elif a[-1] in value_short:
                i += 2
            else:
                i += 1
        else:
            break
    return min(i, len(args))


def unwrap(prog, args):
    """Strip a wrapper command. Returns (remaining words, extra strings to scan)."""
    if prog in ("sudo", "doas"):
        n = skip_options(args, "ugpChDrtTUR", {"user", "group", "prompt", "chdir", "host", "role", "type", "close-from", "command-timeout", "other-user"})
        return args[n:], []
    if prog == "env":
        extra, i = [], 0
        while i < len(args):
            a = args[i]
            if a in ("-S", "--split-string") and i + 1 < len(args):
                extra.append(args[i + 1])
                i += 2
            elif a.startswith("--split-string="):
                extra.append(a.split("=", 1)[1])
                i += 1
            elif a.startswith("-") and not a.startswith("--") and "S" in a[1:]:
                # Cluster such as -iS: the split string is attached or the next word.
                attached = a[a.index("S") + 1 :]
                if attached:
                    extra.append(attached)
                    i += 1
                elif i + 1 < len(args):
                    extra.append(args[i + 1])
                    i += 2
                else:
                    i += 1
            elif a == "--":
                i += 1
                break
            elif a.startswith("--"):
                i += 2 if "=" not in a and a[2:] in {"unset", "chdir"} else 1
            elif a.startswith("-") and len(a) > 1:
                i += 2 if a[-1] in "uCP" and len(a) == 2 else 1
            elif ASSIGN.match(a):
                i += 1
            else:
                break
        return args[i:], extra
    if prog == "command":
        if any(a in ("-v", "-V") for a in args if a.startswith("-")):
            return [], []
        return args[skip_options(args, "", set()) :], []
    if prog == "exec":
        return args[skip_options(args, "a", set()) :], []
    if prog in ("nohup", "builtin", "setsid"):
        return args[skip_options(args, "", set()) :], []
    if prog == "time":
        return args[skip_options(args, "fo", {"format", "output"}) :], []
    if prog == "nice":
        return args[skip_options(args, "n", {"adjustment"}) :], []
    if prog == "xargs":
        n = skip_options(args, "adEILnPsR", {"arg-file", "delimiter", "max-args", "max-lines", "max-procs", "max-chars", "process-slot-var"})
        return args[n:], []
    if prog == "timeout":
        n = skip_options(args, "sk", {"signal", "kill-after"})
        return args[n + 1 :], []
    return None, []


def shell_command_strings(args):
    """Command strings a shell invocation would run (the -c argument)."""
    pending, i = False, 0
    while i < len(args):
        a = args[i]
        if a == "--":
            i += 1
            break
        if a.startswith("--"):
            i += 2 if a in ("--rcfile", "--init-file", "--emulate") else 1
        elif a[0] in "-+" and len(a) > 1:
            consumed = 1
            for k, flag in enumerate(a[1:], start=1):
                if flag == "c" and a[0] == "-":
                    pending = True
                elif flag in "oO":
                    # The option name is attached (-xoshwordsplit) or the next word.
                    if k == len(a) - 1:
                        consumed += 1
                    break
            i += consumed
        else:
            break
    return [args[i]] if pending and i < len(args) else []


def git_is_push(args, depth):
    aliases = {}
    i = 0
    while i < len(args):
        a = args[i]
        if not a.startswith("-") or a == "-":
            break
        name = a.split("=", 1)[0]
        if a == "--exec-path":
            # Ambiguous: a flag, or (per older docs) a spaced value. Check both readings.
            return git_is_push(args[i + 1 :], depth) or git_is_push(args[i + 2 :], depth)
        if may_split(a):
            # An unquoted expansion in an option may split off a push: --no-pager$x.
            return True
        if "=" not in a and (a in GIT_VALUE_OPTS or name in GIT_VALUE_OPTS):
            value = args[i + 1] if i + 1 < len(args) else ""
            if may_split(value):
                # -C .${x}origin with x=' push ' is -C ., push, origin.
                return True
            if value and EXPANSION.sub("", value) == "":
                # The value may vanish ($x empty), so the option takes the next word:
                # read it both ways. Too many such values to try them all: fail closed.
                if sum(1 for w in args if w in GIT_VALUE_OPTS) > MAX_VANISHING:
                    return True
                if git_is_push(args[: i + 1] + args[i + 2 :], depth):
                    return True
            if a == "-c" and i + 1 < len(args) and args[i + 1].startswith("alias."):
                key, _, value = args[i + 1][6:].partition("=")
                aliases[key] = value
            i += 2
        else:
            if name == "--config-env" and a.split("=", 1)[1:2] and a.split("=", 1)[1].startswith("alias."):
                aliases[a.split("=", 1)[1][6:].split("=")[0]] = "push"
            i += 1
    if i >= len(args):
        return False
    sub = args[i]
    if UNKNOWN_WORD.search(sub):
        # A subcommand with an expansion, glob or brace may be push, an alias of it,
        # or vanish so a later word is the subcommand: deny, quoted or not. This also
        # denies git $cmd wrappers.
        return True
    return alias_is_push(sub, aliases, depth)


def alias_is_push(sub, aliases, depth):
    for _ in range(5):
        if sub not in aliases:
            break
        value = aliases[sub]
        if value.startswith("!"):
            return scan_string(value[1:], depth + 1)
        words = shlex.split(value)
        sub = words[0] if words else ""
        if UNKNOWN_WORD.search(sub):
            return True  # alias.p=$y: the shell fills in the alias's subcommand
    return sub == "push"


def requote(word):
    """Shell text for word that keeps whether its expansions are quoted."""
    if not may_split(word):
        return shlex.quote(word)
    if re.search(r"[\s;&|()<>'\"\\]", word):
        raise GuardError("unquoted expansion next to shell syntax")  # cannot rebuild it: fail closed
    return word


def scan_words(words, heres, depth, suffixes=True):
    """suffixes=False: the caller already scans every later suffix of these words."""
    if depth > MAX_DEPTH:
        raise GuardError("nesting too deep")
    words = list(words)
    extra = []
    while words:
        if ASSIGN.match(words[0]) or words[0] in KEYWORDS:
            words = words[1:]
            continue
        if is_brace(words[0]):
            # {git,push} expands to several words: fail closed on any git ... push text.
            # Then still scan what env -S queued before it.
            if re.search(r"git.*push", " ".join(words), re.S):
                return True
            words = []
            break
        if len(words[0]) > 1 and words[0][0] in "!{}":
            # A keyword glued to the next word, such as !git: read it as the keyword.
            words = [words[0][1:]] + words[1:]
            continue
        rest, more = unwrap(os.path.basename(words[0]), words[1:])
        if rest is None:
            break
        # env -S "a b" c: the split string is the start of the command, the rest its arguments.
        extra += [m + " " + " ".join(requote(w) for w in rest) for m in more]
        words = rest
    for text in extra:
        if scan_string(text, depth + 1):
            return True
    if not words:
        return False
    if words[0] not in ("[", "[[") and UNKNOWN_WORD.search(words[0]):
        # Unknown program. It could be git or something that runs its arguments as code.
        # A bare expansion ($x) is not read as git itself, or every $EDITOR call would be denied.
        args, partial = words[1:], EXPANSION.sub("", words[0]) != ""
        if partial and could_be(words[0], "git") and git_is_push(args, depth):
            return True
        if partial and could_be(words[0], "git-push"):
            return True
        if could_be(words[0], "bash") and scan_words(["bash"] + args, heres, depth + 1):
            return True
        if could_be(words[0], "su") and scan_words(["su"] + args, [], depth + 1):
            return True
        # eval of plain words runs those words, which the scan below covers.
        if could_be(words[0], "eval") and any(re.search(r"[\s;&|()<>'\"]", a) for a in args):
            if scan_string(" ".join(args), depth + 1):
                return True
        # Or it vanishes or is a wrapper: deny if any later word could start a push.
        # Each suffix is scanned once here, so those scans skip their own suffixes.
        return suffixes and any(scan_words(words[k:], heres, depth, False) for k in range(1, len(words)))
    prog, args = os.path.basename(words[0]), words[1:]
    if prog == "git-push":
        return True
    if prog == "git":
        return git_is_push(args, depth)
    if prog in SHELLS:
        for text in shell_command_strings(args) + heres:
            if scan_string(text, depth + 1):
                return True
        return False
    if prog == "eval":
        return scan_string(" ".join(args), depth + 1)
    if prog == "su":
        for k, a in enumerate(args):
            if a in ("-c", "--command") and k + 1 < len(args) and scan_string(args[k + 1], depth + 1):
                return True
        return False
    if prog == "find":
        for k, a in enumerate(args):
            if a in ("-exec", "-execdir", "-ok", "-okdir") and scan_words(args[k + 1 :], [], depth + 1):
                return True
    return False


def scan_string(text, depth=0):
    if depth > MAX_DEPTH:
        raise GuardError("nesting too deep")
    text, bodies = split_heredocs(text)
    for prefix, body in bodies:
        # A heredoc fed to a shell is a script; anything else is data and never scanned.
        if feeds_shell(prefix) and scan_string(body, depth + 1):
            return True
    text, subs = preprocess(text)
    for inner in subs:
        if scan_string(inner, depth + 1):
            return True
    for words, heres in segments(text):
        if scan_words(words, heres, depth):
            return True
    return False


def current_is_push(value):
    """value is a command string or an argv list."""
    if isinstance(value, str):
        return scan_string(value)
    if isinstance(value, list) and all(isinstance(v, str) for v in value):
        if scan_words(value, [], 0):
            return True
        # An argv array is the command itself, but still look inside substitutions
        # and a lone "git push" string some tools put in a one-element array.
        return len(value) == 1 and scan_string(value[0])
    raise GuardError("unrecognised command field type")


# ---------------------------------------------------------------------------
# Legacy reading: the checking logic of the guard before word adjacency was kept
# (main at 2575aec), unchanged apart from the legacy_ prefix. It splits words at
# characters such as $ and :, so it denies some commands the current reading
# allows. A push found by either reading denies. An unresolved error also denies.
# Do not change this section;
# it shares only helpers both readings use the same way (read_quoted,
# decode_ansi_c, preprocess_sub, split_heredocs, unwrap, shell_command_strings).
# ---------------------------------------------------------------------------


def legacy_lex(text):
    """Return a list of (is_operator, text) tokens."""
    text = text.replace("\\\n", "")
    lexer = shlex.shlex(text, posix=True, punctuation_chars=PUNCT)
    lexer.whitespace = " \t\r"
    lexer.commenters = ""
    out = []
    for token in lexer:
        if token and all(c in PUNCT for c in token):
            out.extend((True, atom) for atom in ATOMS.findall(token))
        else:
            out.append((False, token))
    return out


def legacy_segments(text):
    """Split text into simple commands: (words, here_string_bodies)."""
    tokens = legacy_lex(text)
    result = []
    words, heres = [], []

    def end():
        nonlocal words, heres
        if words or heres:
            result.append((words, heres))
        words, heres = [], []

    i = 0
    while i < len(tokens):
        is_op, token = tokens[i]
        if is_op and token in REDIRECTS:
            if words and words[-1].isdigit() and i > 0 and not tokens[i - 1][0]:
                words.pop()  # fd number of `2>`, `2>&1`
            if i + 1 < len(tokens) and not tokens[i + 1][0]:
                if token == "<<<":
                    heres.append(tokens[i + 1][1])
                i += 2
            else:
                i += 1
            continue
        if is_op:
            end()
        else:
            words.append(token)
        i += 1
    end()
    return result


def legacy_preprocess(text):
    """Return (text with $'...' decoded and $"..." unwrapped, substitution bodies).

    Substitutions ($(...) and backticks) are not looked for inside single quotes.
    """
    out, subs, i, n = [], [], 0, len(text)
    while i < n:
        c = text[i]
        if c == "\\":
            out.append(text[i : i + 2])
            i += 2
        elif c == "'":
            j = read_quoted(text, i, "'")
            out.append(text[i:j])
            i = j
        elif c == "$" and text[i + 1 : i + 2] == "'":
            j = read_quoted(text, i + 1, "'")
            # Decode escapes, then re-quote safely.
            decoded = decode_ansi_c(text[i + 2 : j - 1])
            out.append("'" + decoded.replace("'", "'\\''") + "'")
            i = j
        elif c == "$" and text[i + 1 : i + 2] == '"':
            i += 1  # locale string: drop the $, keep the double-quoted part
        elif c == "$" and text[i + 1 : i + 2] == "(":
            depth, j = 1, i + 2
            while j < n and depth:
                if text[j] == "'":
                    j = read_quoted(text, j, "'")
                    continue
                depth += {"(": 1, ")": -1}.get(text[j], 0)
                j += 1
            subs.append(text[i + 2 : j - 1 if depth == 0 else j])
            out.append(text[i:j])
            i = j
        elif c == "`":
            j = text.find("`", i + 1)
            j = n if j < 0 else j
            subs.append(text[i + 1 : j])
            out.append(text[i : j + 1])
            i = j + 1
        elif c == '"':
            # Copy a double-quoted section, still looking for substitutions inside it.
            j = i + 1
            out.append('"')
            while j < n and text[j] != '"':
                if text[j] == "\\":
                    out.append(text[j : j + 2])
                    j += 2
                elif text.startswith("$(", j) or text[j] == "`":
                    inner_text, inner_subs, used = preprocess_sub(text, j)
                    subs += inner_subs
                    out.append(text[j : j + used])
                    j += used
                else:
                    out.append(text[j])
                    j += 1
            out.append('"')
            i = j + 1
        else:
            out.append(c)
            i += 1
    return "".join(out), subs


def legacy_feeds_shell(prefix):
    """True if the last simple command in prefix is a shell reading its script from stdin."""
    try:
        segs = legacy_segments(prefix)
    except ValueError:
        # The heredoc sits inside an open quote or substitution, such as "$(cat <<'EOF'.
        # Look only at what follows the innermost opener; if that still fails, scan the body.
        tail = re.split(r"\$\(|`|\(", prefix)[-1]
        try:
            segs = legacy_segments(tail)
        except ValueError:
            return True
    if not segs:
        return False
    words = list(segs[-1][0])
    while words:
        if ASSIGN.match(words[0]) or words[0] in KEYWORDS:
            words = words[1:]
            continue
        rest, more = unwrap(os.path.basename(words[0]), words[1:])
        if rest is None:
            break
        words = rest
    return bool(words) and os.path.basename(words[0]) in SHELLS and not shell_command_strings(words[1:])


def legacy_git_is_push(args, depth):
    aliases = {}
    i = 0
    while i < len(args):
        a = args[i]
        if not a.startswith("-") or a == "-":
            break
        name = a.split("=", 1)[0]
        if a == "--exec-path":
            # Ambiguous: a flag, or (per older docs) a spaced value. Check both readings.
            return legacy_git_is_push(args[i + 1 :], depth) or legacy_git_is_push(args[i + 2 :], depth)
        if "=" not in a and (a in GIT_VALUE_OPTS or name in GIT_VALUE_OPTS):
            if a == "-c" and i + 1 < len(args) and args[i + 1].startswith("alias."):
                key, _, value = args[i + 1][6:].partition("=")
                aliases[key] = value
            i += 2
        else:
            if name == "--config-env" and a.split("=", 1)[1:2] and a.split("=", 1)[1].startswith("alias."):
                aliases[a.split("=", 1)[1][6:].split("=")[0]] = "push"
            i += 1
    if i >= len(args):
        return False
    sub = args[i]
    for _ in range(5):
        if sub not in aliases:
            break
        value = aliases[sub]
        if value.startswith("!"):
            return legacy_scan_string(value[1:], depth + 1)
        words = shlex.split(value)
        sub = words[0] if words else ""
    return sub == "push"


def legacy_scan_words(words, heres, depth):
    if depth > MAX_DEPTH:
        raise GuardError("nesting too deep")
    words = list(words)
    extra = []
    while words:
        if ASSIGN.match(words[0]) or words[0] in KEYWORDS:
            words = words[1:]
            continue
        rest, more = unwrap(os.path.basename(words[0]), words[1:])
        if rest is None:
            break
        # env -S "a b" c: the split string is the start of the command, the rest its arguments.
        extra += [m + " " + " ".join(shlex.quote(w) for w in rest) for m in more]
        words = rest
    for text in extra:
        if legacy_scan_string(text, depth + 1):
            return True
    if not words:
        return False
    prog, args = os.path.basename(words[0]), words[1:]
    if prog == "git-push":
        return True
    if prog == "git":
        return legacy_git_is_push(args, depth)
    if prog in SHELLS:
        for text in shell_command_strings(args) + heres:
            if legacy_scan_string(text, depth + 1):
                return True
        return False
    if prog == "eval":
        return legacy_scan_string(" ".join(args), depth + 1)
    if prog == "su":
        for k, a in enumerate(args):
            if a in ("-c", "--command") and k + 1 < len(args) and legacy_scan_string(args[k + 1], depth + 1):
                return True
        return False
    if prog == "find":
        for k, a in enumerate(args):
            if a in ("-exec", "-execdir", "-ok", "-okdir") and legacy_scan_words(args[k + 1 :], [], depth + 1):
                return True
    return False


def legacy_scan_string(text, depth=0):
    if depth > MAX_DEPTH:
        raise GuardError("nesting too deep")
    text, bodies = split_heredocs(text)
    for prefix, body in bodies:
        # A heredoc fed to a shell is a script; anything else is data and never scanned.
        if legacy_feeds_shell(prefix) and legacy_scan_string(body, depth + 1):
            return True
    text, subs = legacy_preprocess(text)
    for inner in subs:
        if legacy_scan_string(inner, depth + 1):
            return True
    for words, heres in legacy_segments(text):
        if legacy_scan_words(words, heres, depth):
            return True
    return False


def legacy_is_push(value):
    """value is a command string or an argv list."""
    if isinstance(value, str):
        return legacy_scan_string(value)
    if isinstance(value, list) and all(isinstance(v, str) for v in value):
        if legacy_scan_words(value, [], 0):
            return True
        # An argv array is the command itself, but still look inside substitutions
        # and a lone "git push" string some tools put in a one-element array.
        return len(value) == 1 and legacy_scan_string(value[0])
    raise GuardError("unrecognised command field type")


# ---------------------------------------------------------------------------
# End of the legacy reading.
# ---------------------------------------------------------------------------


RECOVERY_PART = re.compile(
    r"""(?P<ansi>\$'(?:[^'\\]|\\')*')|(?P<quoted>'[^']*'|"[^"$\\`!]*")"""
    r"""|(?P<escaped>\\')|\$\{#[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z0-9_./=,:@%+#-]+"""
)
RECOVERY_HEREDOC = re.compile(r"<<[ \t]*'([A-Za-z0-9_.-]+)'(?=[ \t\n]|$)")
RECOVERY_COMMENT = re.compile(r"""#[\w \t'".,/#:-]*""")


def recovery_words_push(words, heredoc, depth):
    if legacy_scan_words(words, [], depth) or scan_words(words, [], depth):
        return True
    if heredoc:
        # The quoted body is data for these receivers. A shell or an unknown
        # receiver may interpret the body, so its error must still deny.
        if words in (["python3", "-"], ["node", "-"]):
            return False
    elif not words or words[0] in {"echo", "ls"}:
        return False
    elif len(words) == 3 and words[:2] == ["python3", "-c"]:
        return False
    elif words[:2] == ["git", "log"]:
        return False
    elif words[:2] == ["hc", "run"]:
        # hc executes its single command-line argument as shell text.
        i = 2
        while i < len(words) - 1:
            if words[i] == "--bg":
                i += 1
            elif words[i] in {"--name", "--cwd", "--label"} and i + 1 < len(words) - 1:
                i += 2
            else:
                break
        if i == len(words) - 1 and "\n" in words[i]:
            return recover_quote_error(words[i], depth + 1)
    raise GuardError("unsupported command in quote recovery")


def recover_quote_error(text, depth=0):
    """Read simple commands completely when the ordinary readers hit a quote error.

    Keep the exception for literal words, prose comments, escaped apostrophes
    and quoted heredocs. Compound syntax and unquoted heredocs need a full shell
    parser, so an error on those inputs still denies.
    """
    if depth > MAX_DEPTH or "\0" in text or "\\\n" in text:
        raise GuardError("unsupported text in quote recovery")
    words, delimiter, i = [], None, 0
    while i < len(text):
        c = text[i]
        if c in " \t":
            i += 1
        elif c == "#":
            end = text.find("\n", i)
            end = len(text) if end < 0 else end
            # Restrict the comment text in case an interactive shell reads it
            # as words. In particular, a separator or expansion could run code.
            if not RECOVERY_COMMENT.fullmatch(text, i, end):
                raise GuardError("ambiguous comment")
            i = end
        elif c in ";\n":
            if c == ";" and (not words or delimiter):
                raise GuardError("unexpected separator")
            if recovery_words_push(words, delimiter, depth):
                return True
            i += 1
            if delimiter:
                # Match a whole physical line. A quoted delimiter disables
                # both shell substitutions and continuation in the body.
                end = re.compile(rf"^{re.escape(delimiter)}(?=\n|$)", re.M).search(text, i)
                if not end:
                    raise GuardError("unterminated heredoc")
                i = min(end.end() + 1, len(text))
            words, delimiter = [], None
        elif not delimiter and (redirect := RECOVERY_HEREDOC.match(text, i)):
            delimiter = redirect[1]
            i = redirect.end()
        elif not delimiter and (part := RECOVERY_PART.match(text, i)):
            word = []
            while part:
                token = part[0]
                if part.lastgroup == "ansi":
                    word.append(token[2:-1].replace("\\'", "'"))
                elif part.lastgroup == "quoted":
                    word.append(token[1:-1])
                elif part.lastgroup == "escaped":
                    word.append("'")
                else:
                    word.append(token)
                i = part.end()
                part = RECOVERY_PART.match(text, i)
            words.append("".join(word))
        else:
            raise GuardError("unsupported shell syntax in quote recovery")
    if delimiter:
        raise GuardError("unterminated heredoc")
    return recovery_words_push(words, None, depth)


def is_push(value):
    """True if either reading finds a push. Unresolved errors fail closed."""
    quote_error = None
    for reading in (legacy_is_push, current_is_push):
        try:
            if reading(value):
                return True
        except ValueError as error:
            if not isinstance(value, str) or str(error) != "No closing quotation":
                raise
            quote_error = error
    if quote_error is None:
        return False
    try:
        return recover_quote_error(value)
    except GuardError:
        raise quote_error from None


def payload_commands(payload):
    """Return the command values to scan, [] to pass, or raise if unrecognised."""
    if not isinstance(payload, dict):
        raise GuardError("payload is not an object")
    if payload.get("tool_name") == FILE_EDIT_TOOL:
        return []
    tool_input = payload.get("tool_input")
    name = str(payload.get("tool_name") or "")
    if isinstance(tool_input, str):
        return [tool_input]
    found = []
    if isinstance(tool_input, dict):
        found = [tool_input[f] for f in COMMAND_FIELDS if f in tool_input]
    if found:
        return found
    if name and not SHELL_TOOL_NAME.search(name):
        return []
    raise GuardError("shell tool payload without a recognised command field")


def commandcode_commands(payload):
    """The other commands Command Code may run from this payload (--client commandcode).

    It renames key aliases (and drops a trailing ? or *) after the hook, and
    appends each of `args`, single-quoted, to the command. Every command field
    is returned on its own and with every args field; any one publishing denies.
    These are checked after payload_commands, so they can only add denials.
    """
    tool_input = payload.get("tool_input")
    if payload.get("tool_name") == FILE_EDIT_TOOL or not isinstance(tool_input, dict):
        return []
    commands, arg_lists = [], []
    for key, value in tool_input.items():
        name = key[:-1] if key.endswith(("?", "*")) else key
        if name not in COMMAND_FIELDS + COMMANDCODE_ALIASES + ("args",) or value is None or value == {}:
            continue
        if name == "args" and isinstance(value, str):
            try:
                parsed = json.loads(value)
            except ValueError:
                parsed = None
            value = parsed if isinstance(parsed, list) else [value]
        words = isinstance(value, list) and all(isinstance(word, str) for word in value)
        if name == "args":
            if not words:
                raise GuardError("unreadable args")
            arg_lists.append(value)
        else:
            if not (words or isinstance(value, str)):
                raise GuardError("unreadable command field")
            commands.append(value)
    combined = list(commands)
    for command in commands:
        for args in arg_lists:
            if isinstance(command, str):
                quoted = ["'" + arg.replace("'", "'\\''") + "'" for arg in args]
                combined.append(" ".join([command, *quoted]))
            else:
                combined.append(command + args)
    return combined


def emit(decision, reason):
    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": decision,
                    "permissionDecisionReason": reason,
                }
            }
        )
    )


def main():
    decision = sys.argv[1] if len(sys.argv) > 1 else "ask"
    if decision not in ("ask", "deny"):
        decision = "deny"
    try:
        payload = json.loads(sys.stdin.read())
        commands = payload_commands(payload)
        client = sys.argv[2:] == ["--client=commandcode"]
        if client:
            commands = commands + commandcode_commands(payload)
        for value in commands:
            if is_push(value):
                shown = value if isinstance(value, str) else " ".join(value)
                emit(decision, "push guard: this command publishes commits to a remote: " + shown[:100])
                return
        if client:
            print(CLIENT_ALLOW)
    except Exception as error:  # fail closed
        emit(decision, "push guard: could not check this command (%s) - stopping to stay safe" % type(error).__name__)


if __name__ == "__main__":
    main()
