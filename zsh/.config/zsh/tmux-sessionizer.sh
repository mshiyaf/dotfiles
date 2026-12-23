#!/usr/bin/env bash

set -euo pipefail
shopt -s nullglob

script_path="${BASH_SOURCE[0]}"
base_dir="$HOME/dev/github.com"
github_repos="$(dirname "$(readlink -f "$script_path")")/github-repos.sh"
force_github_flag="/tmp/tmux-sessionizer-force-github-$$"
search_dirs=(
    "$base_dir"/*/*
    "$base_dir/mshiyaf/dotfiles"
)

c_reset=$'\033[0m'
c_green=$'\033[32m'
c_yellow=$'\033[33m'
c_red=$'\033[31m'
c_dim=$'\033[2m'

cleanup() {
    rm -f "$force_github_flag"
}

trap cleanup EXIT

is_repo_ref() {
    [[ "$1" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]
}

# Your GitHub repos that are not cloned yet.
build_github_entries() {
    local ref visibility
    while IFS=$'\t' read -r ref visibility _; do
        [[ -d "$base_dir/$ref" ]] && continue
        printf '%s\t%s\t%s\t%s\n' "${c_dim}github${c_reset}" "$ref" "${c_dim}${visibility}${c_reset}" "gh:$ref"
    done < <("$github_repos" list)
}

collect_local_dirs() {
    local dirs=()
    local dir

    for dir in "${search_dirs[@]}"; do
        [[ -d "$dir" ]] && dirs+=("$dir")
    done

    if [[ ${#dirs[@]} -gt 0 ]]; then
        printf '%s\n' "${dirs[@]}" | sort -u
    fi
}

build_local_entries() {
    local dir owner repo rest

    while IFS= read -r dir; do
        [[ -z "$dir" ]] && continue
        dir="${dir%/}"
        repo="${dir##*/}"
        rest="${dir%/*}"
        owner="${rest##*/}"
        printf '%slocal%s\t%s/%s\t\t%s\n' "$c_dim" "$c_reset" "$owner" "$repo" "$dir"
    done < <(collect_local_dirs)
}

build_entries() {
    build_local_entries
    build_github_entries
}

ensure_repo_local() {
    local repo_ref="$1"
    local owner="${repo_ref%%/*}"
    local repo="${repo_ref##*/}"
    local target="$base_dir/$owner/$repo"

    if [[ ! -d "$target" ]]; then
        mkdir -p "$base_dir/$owner"
        gh repo clone "$repo_ref" "$target" >&2
    fi

    printf '%s\n' "$target"
}

pick_repo() {
    local result status

    rm -f "$force_github_flag"

    set +e
    result=$(build_entries | fzf \
        --height=40% \
        --reverse \
        --border \
        --ansi \
        --delimiter=$'\t' \
        --with-nth=1,2,3 \
        --accept-nth=4 \
        --bind="ctrl-g:execute-silent(sh -c 'printf github > \"$force_github_flag\"')+accept,alt-g:execute-silent(sh -c 'printf github > \"$force_github_flag\"')+accept,f3:execute-silent(sh -c 'printf github > \"$force_github_flag\"')+accept" \
        --print-query \
        --prompt="jump > " \
        --header="enter jump · owner/repo clones · ctrl-g public github" \
        --preview='target={4}; case "$target" in
            *) [[ -d "$target" ]] && eza --icons --git -l "$target";;
        esac' \
        --preview-window=right:40% \
    )
    status=$?
    set -e

    if [[ $status -ne 0 && -z "$result" ]]; then
        return 1
    fi

    mapfile -t PICK_LINES <<< "$result"

    if [[ -f "$force_github_flag" ]]; then
        PICK_KEY="force-github"
        if [[ ${#PICK_LINES[@]} -ge 3 ]]; then
            PICK_QUERY="${PICK_LINES[1]:-}"
            PICK_SELECTION="${PICK_LINES[2]:-}"
        else
            PICK_QUERY="${PICK_LINES[0]:-}"
            PICK_SELECTION="${PICK_LINES[1]:-}"
        fi
    elif [[ ${#PICK_LINES[@]} -ge 3 ]]; then
        PICK_KEY="${PICK_LINES[0]:-}"
        PICK_QUERY="${PICK_LINES[1]:-}"
        PICK_SELECTION="${PICK_LINES[2]:-}"
    else
        PICK_KEY=""
        PICK_QUERY="${PICK_LINES[0]:-}"
        PICK_SELECTION="${PICK_LINES[1]:-}"
    fi
}

if [[ $# -eq 1 ]]; then
    if [[ -d "$1" ]]; then
        selected="$1"
    elif is_repo_ref "$1"; then
        selected=$(ensure_repo_local "$1")
    else
        exit 1
    fi
else
    pick_repo || exit 0

    if [[ "$PICK_KEY" == "force-github" ]]; then
        repo_ref=$("$github_repos" pick "$PICK_QUERY" --height=55%) || exit 0
        selected=$(ensure_repo_local "$repo_ref")
    elif [[ "$PICK_SELECTION" == gh:* ]]; then
        selected=$(ensure_repo_local "${PICK_SELECTION#gh:}")
    elif [[ -n "$PICK_SELECTION" ]]; then
        selected="$PICK_SELECTION"
    elif is_repo_ref "$PICK_QUERY"; then
        selected=$(ensure_repo_local "$PICK_QUERY")
    else
        exit 0
    fi
fi

[[ -z "$selected" ]] && exit 0

parent=$(basename "$(dirname "$selected")")
repo=$(basename "$selected")
selected_name="${parent}/${repo}"
selected_name="${selected_name//\//_}"
selected_name="${selected_name//./_}"
selected_name="${selected_name//:/_}"

tmux has-session -t "$selected_name" 2>/dev/null || tmux new-session -ds "$selected_name" -c "$selected"

if [[ -z "${TMUX:-}" ]]; then
    exec tmux attach-session -t "$selected_name"
else
    target_client=$(tmux display-message -p '#{client_tty}' 2>/dev/null || true)
    if [[ -n "$target_client" ]]; then
        tmux switch-client -c "$target_client" -t "$selected_name"
    else
        tmux switch-client -t "$selected_name"
    fi
fi
