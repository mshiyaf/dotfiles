ZDOTDIR=~/.config/zsh

typeset -U PATH path
path=("$HOME/.local/bin" "$HOME/.local/share/mise/shims" "${path[@]}")

export EDITOR=nvim
export VISUAL=nvim
export SUDO_EDITOR=nvim
