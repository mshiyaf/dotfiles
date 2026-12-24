package main

import (
	"maps"

	"mvdan.cc/sh/v3/syntax"
)

type functionScan struct {
	byName   map[string][]*syntax.FuncDecl
	decls    []*syntax.FuncDecl
	called   map[*syntax.FuncDecl]bool
	indirect bool
	calls    int
}

func collectFunctions(file *syntax.File) *functionScan {
	scan := &functionScan{
		byName: map[string][]*syntax.FuncDecl{},
		called: map[*syntax.FuncDecl]bool{},
	}
	syntax.Walk(file, func(node syntax.Node) bool {
		if decl, ok := node.(*syntax.FuncDecl); ok {
			names := decl.Names
			if decl.Name != nil {
				names = []*syntax.Lit{decl.Name}
			}
			if len(names) != 0 {
				scan.decls = append(scan.decls, decl)
				for _, name := range names {
					scan.byName[name.Value] = append(scan.byName[name.Value], decl)
				}
			}
		}
		return true
	})
	if len(scan.decls) == 0 {
		return nil
	}
	return scan
}

func (w *walker) invokeFunction(decl *syntax.FuncDecl, args []value, ctx gitContext) *finding {
	scan := w.functions
	scan.called[decl] = true
	scan.calls++
	if w.depth >= maxDepth || scan.calls > maxBraceFields {
		return &finding{Rule: "function-limit", Detail: "too many possible function calls"}
	}
	child := *w
	child.depth++
	child.base = ctx
	child.aliasArgs = nil
	child.positionals = append([]value{}, args...)
	child.callArgs = args
	for _, arg := range args {
		if !arg.known {
			child.positionals = nil
			break
		}
	}
	return first(child.words(decl.Args), child.stmt(decl.Body))
}

// apart runs an extra reading of a command. The functions it calls do not count
// as called, or unboundFunctions would skip their reading with any arguments.
func (w *walker) apart(read func(*walker) *finding) *finding {
	if w.functions == nil {
		return read(w)
	}
	child, scan := *w, *w.functions
	scan.called = maps.Clone(scan.called)
	child.functions = &scan
	f := read(&child)
	w.functions.indirect = w.functions.indirect || scan.indirect
	return f
}

func (w *walker) unboundFunctions() *finding {
	scan := w.functions
	if scan == nil {
		return nil
	}
	child := *w
	child.aliasArgs = nil
	child.positionals = nil
	child.callArgs = nil
	for _, decl := range scan.decls {
		if !scan.called[decl] {
			if f := first(child.words(decl.Args), child.stmt(decl.Body)); f != nil {
				return f
			}
		}
	}
	if scan.indirect {
		// An unresolved command can call any function with its own args.
		for _, decl := range scan.decls {
			if scan.called[decl] {
				if f := first(child.words(decl.Args), child.stmt(decl.Body)); f != nil {
					return f
				}
			}
		}
	}
	return nil
}
