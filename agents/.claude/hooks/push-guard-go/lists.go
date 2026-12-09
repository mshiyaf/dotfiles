package main

import (
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

type arrayLiteral struct {
	end    uint
	fields []value
}

// A standalone top-level assignment establishes the array for later uses.
// The constant collection pass drops the literal if it sees another write.
func literalArrays(file *syntax.File) map[string]arrayLiteral {
	literals := map[string]arrayLiteral{}
	for _, stmt := range file.Stmts {
		call, ok := stmt.Cmd.(*syntax.CallExpr)
		if !ok || len(call.Args) != 0 || len(stmt.Redirs) != 0 ||
			stmt.Background || stmt.Coprocess || stmt.Negated {
			continue
		}
		for _, a := range call.Assigns {
			if a.Name == nil || a.Append || a.Index != nil || a.Array == nil {
				continue
			}
			fields, ok := literalArrayFields(a.Array)
			if ok {
				literals[a.Name.Value] = arrayLiteral{a.End().Offset(), fields}
			}
		}
	}
	return literals
}

func literalArrayFields(array *syntax.ArrayExpr) ([]value, bool) {
	if len(array.Elems) > maxBraceFields {
		return nil, false
	}
	fields := make([]value, 0, len(array.Elems))
	for _, elem := range array.Elems {
		if elem.Index != nil || elem.Value == nil {
			return nil, false
		}
		word := *elem.Value
		if syntax.SplitBraces(&word) {
			return nil, false
		}
		v := evalWord(&word)
		if !v.known {
			return nil, false
		}
		fields = append(fields, v)
	}
	return fields, true
}

// Only whole-word list expansions replace an argv segment. Other forms keep
// the ordinary conservative reading, including expansions embedded in a word.
func (w *walker) literalListFields(word *syntax.Word) ([]value, bool) {
	p, quoted := wholeParameter(word)
	if p == nil {
		return nil, false
	}
	fields, ok := w.parameterFields(p, quoted)
	if !ok || quoted {
		return fields, ok
	}
	// Fall back to unknown when splitting, globbing, or empty-element
	// removal could change an unquoted argument list.
	if _, changedIFS := w.constants["IFS"]; changedIFS {
		return nil, false
	}
	for _, field := range fields {
		if field.text == "" || strings.ContainsAny(field.text, " \t\n*?[^#~(<|") {
			return nil, false
		}
	}
	return fields, true
}

func wholeParameter(word *syntax.Word) (*syntax.ParamExp, bool) {
	if len(word.Parts) != 1 {
		return nil, false
	}
	parts := word.Parts
	q, quoted := parts[0].(*syntax.DblQuoted)
	if quoted {
		parts = q.Parts
	}
	if len(parts) != 1 {
		return nil, false
	}
	p, _ := parts[0].(*syntax.ParamExp)
	return p, quoted
}

func (w *walker) parameterFields(p *syntax.ParamExp, quoted bool) ([]value, bool) {
	base := *p
	base.Index = nil
	name := simpleParam(&base)
	if name == "" {
		return nil, false
	}
	if paramIsPositional(p) && p.Index == nil {
		if _, changed := w.constants["@"]; changed || w.positionals == nil {
			return nil, false
		}
		if name == "@" {
			return w.positionals, true
		}
		i, err := strconv.Atoi(name)
		if err != nil || i <= 0 {
			return nil, false
		}
		return fieldAt(w.positionals, i-1, quoted), true
	}
	array, ok := w.arrayLiterals[name]
	_, unknownWrites := w.constants[""]
	if !ok || unknownWrites || p.Pos().Offset() < array.end {
		return nil, false
	}
	for _, call := range w.indirectCalls {
		if call != p {
			return nil, false
		}
	}
	if p.Index == nil {
		if w.dialect == zsh {
			if quoted {
				return nil, false
			}
			return array.fields, true
		}
		return fieldAt(array.fields, 0, quoted), true
	}
	subscript, ok := p.Index.(*syntax.Word)
	if !ok {
		return nil, false
	}
	index := subscript.Lit()
	if index == "@" {
		return array.fields, true
	}
	i, err := strconv.Atoi(index)
	if err != nil || strconv.Itoa(i) != index || i < 0 {
		return nil, false
	}
	if w.dialect == zsh {
		i--
	}
	return fieldAt(array.fields, i, quoted), true
}

func fieldAt(fields []value, i int, quoted bool) []value {
	if i >= 0 && i < len(fields) {
		return fields[i : i+1]
	}
	if quoted {
		return []value{knownValue("")}
	}
	return nil
}
