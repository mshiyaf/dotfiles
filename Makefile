# Dotfiles management via GNU Stow
#
# Quick start:
#   make bootstrap                 # new machine: guided setup (docs/NEW-MACHINE.md)
#   make check                     # report linked packages and missing apps
#   make list                      # show all available packages
#   make agents-sync && make stow  # install default packages into $HOME
#   make stow PKG="nvim tmux"      # stow only the named packages
#   make stow-nvim                 # stow a single package (per-package target)
#   make agents-sync && make restow # refresh default packages after pulling
#   make restow PKG="nvim"         # re-sync only named packages
#   make unstow PKG="nvim"         # remove a package's symlinks
#   make TARGET=/tmp/test stow     # override the install target (default: $HOME)
#   make push-guard                # build the Go push guard reading (needs Go)
#
# Notes:
#   * --no-folding makes stow create real directories and symlink individual
#     files, so adding a new file to a package and re-stowing always links it.
#   * The default package list is explicit. Other packages remain available via
#     per-package targets, such as `make stow-rofi`.

STOW       ?= stow
TARGET     ?= $(HOME)
DIR        := $(CURDIR)
STOW_FLAGS ?= --no-folding -v

# Every available package directory. Hidden dirs like .git are not matched by */.
# `codex/` is intentionally ignored because its live config is machine-local.
ALL_PACKAGES := $(filter-out codex,$(patsubst %/,%,$(wildcard */)))

# Packages installed by `make stow` and `make restow`.
DEFAULT_PACKAGES := agents alacritty amp antigravity commandcode fastfetch git herdr herdr-app herdr-core kitty mimeapps mpv nautilus niri noctalia nvim pi scripts tmux zprofile zsh zshenv

# Packages to act on. Defaults to the active, tested package set. Override on
# the command line for a targeted operation, e.g.
#   make stow PKG="alacritty nvim tmux"
PKG ?= $(DEFAULT_PACKAGES)

.PHONY: help list stow restow unstow bootstrap check hooks agents-sync amp-global-sync verify-agent-workflow push-guard push-guard-test

help:
	@echo "Targets:"
	@echo "  make list                      List available packages"
	@echo "  make stow   [PKG=\"a b c\"]       Install default packages, or only PKG"
	@echo "  make restow [PKG=\"a b c\"]       Refresh default packages, or only PKG"
	@echo "  make unstow [PKG=\"a b c\"]       Remove package symlinks"
	@echo "  make bootstrap                  Guided new-machine setup (see docs/NEW-MACHINE.md)"
	@echo "  make check                      Report linked packages and missing apps"
	@echo "  make hooks                      Scan pushes for secrets with gitleaks (.githooks)"
	@echo "  make agents-sync                Regenerate Claude/Codex subagents and Codex skill links"
	@echo "  make amp-global-sync            Sync orb-safe skills/plugins to local Personal repo checkouts"
	@echo "  make verify-agent-workflow      Validate agent config, scripts, and safety tests"
	@echo "  make push-guard                 Build the Go push guard reading (static, offline, vendored)"
	@echo "  make push-guard-test            Run the Go push guard tests (offline, vendored)"
	@echo "  make stow-<pkg>                Stow a single package (e.g. stow-nvim)"
	@echo "  make unstow-<pkg>              Unstow a single package"
	@echo "  make restow-<pkg>             Restow a single package"
	@echo ""
	@echo "Standard flows:"
	@echo "  New machine:      make bootstrap"
	@echo "  Existing machine: make agents-sync && make restow"
	@echo ""
	@echo "Variables:"
	@echo "  TARGET=$(TARGET)  (install destination)"
	@echo "  PKG=\"$(PKG)\""

list:
	@echo "Default packages (TARGET=$(TARGET)):"
	@for p in $(DEFAULT_PACKAGES); do echo "  $$p"; done
	@echo ""
	@echo "Other packages (install explicitly):"
	@for p in $(filter-out $(DEFAULT_PACKAGES),$(ALL_PACKAGES)); do echo "  $$p"; done

# Packages stowed with directory folding instead of --no-folding.
# voxtype saves config.toml by writing a temp file and renaming it, which
# replaces a file symlink, so ~/.config/voxtype must be one directory link.
# systemd ignores a symlinked drop-in directory, so that one is created first
# and stays a real directory.
FOLDED_PACKAGES := voxtype
VOXTYPE_DROPIN  := $(TARGET)/.config/systemd/user/voxtype.service.d

# $(call run_stow,<-S|-R|-D>,<packages>)
define run_stow
	$(if $(filter voxtype,$(2)),$(if $(filter-out -D,$(1)),mkdir -p $(VOXTYPE_DROPIN)))
	$(if $(filter-out $(FOLDED_PACKAGES),$(2)),$(STOW) -d $(DIR) -t $(TARGET) $(STOW_FLAGS) $(1) $(filter-out $(FOLDED_PACKAGES),$(2)))
	$(if $(filter $(FOLDED_PACKAGES),$(2)),$(STOW) -d $(DIR) -t $(TARGET) $(filter-out --no-folding,$(STOW_FLAGS)) $(1) $(filter $(FOLDED_PACKAGES),$(2)))
endef

stow:
	$(call run_stow,-S,$(PKG))

restow:
	$(call run_stow,-R,$(PKG))

unstow:
	$(call run_stow,-D,$(PKG))

# Guided setup for a new machine: Arch check, desktop detection, backup of
# conflicting files, dependency install (with confirmation), then stow.
bootstrap:
	./bootstrap.sh

# Read-only report: which packages are linked and which apps they still need.
check:
	./bootstrap.sh --check

# Use the tracked hooks in .githooks: pre-push scans pushed commits with gitleaks.
hooks:
	git config core.hooksPath .githooks

agents-sync:
	./scripts/.local/bin/agents-sync

amp-global-sync:
	./scripts/.local/bin/amp-global-sync

verify-agent-workflow:
	./scripts/.local/bin/verify-agent-workflow

# The Go reading of the push guard (docs/push-guard-parser.md). Built offline from
# vendored modules into the repo tree; push-guard.sh finds it beside its real path.
# The binary is ignored by git; without it the hook runs the Python guard alone.
PUSH_GUARD_DIR := agents/.claude/hooks/push-guard-go
PUSH_GUARD_GO  := CGO_ENABLED=0 GOFLAGS=-mod=vendor GOPROXY=off GOTOOLCHAIN=local go

push-guard:
	cd $(PUSH_GUARD_DIR) && $(PUSH_GUARD_GO) build -trimpath -ldflags='-s -w' -o bin/push-guard .

push-guard-test:
	cd $(PUSH_GUARD_DIR) && $(PUSH_GUARD_GO) test ./...

# Per-package convenience targets: make stow-git / unstow-nvim / restow-tmux
stow-%:
	$(call run_stow,-S,$*)

unstow-%:
	$(call run_stow,-D,$*)

restow-%:
	$(call run_stow,-R,$*)
