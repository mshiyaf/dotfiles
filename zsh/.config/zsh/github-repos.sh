#!/usr/bin/env bash

# GitHub repo search shared by tmux-sessionizer.sh and herdr-sessionizer.sh.
#
#   list                   cached repos you can access (personal, org, collaborator),
#                          then refresh the cache in the background for next time
#   pick QUERY [FZF_ARGS]  search your repos and public GitHub, print owner/repo
#   search QUERY           rows for pick: your matching repos first, public repos after
#   refresh                refetch the cache
#
# Cache rows are `owner/repo \t private|public \t description`, last pushed first.

set -euo pipefail

self=$(readlink -f "${BASH_SOURCE[0]}")
cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/github-repos"
cache="$cache_dir/repos.tsv"

c_reset=$'\033[0m'
c_green=$'\033[32m'
c_red=$'\033[31m'
c_dim=$'\033[2m'

refresh() {
    umask 077
    mkdir -p "$cache_dir"
    exec 9>"$cache_dir/lock"
    # Someone else is already fetching: their result is as good as ours.
    flock -n 9 || { flock 9; return 0; }

    gh api --paginate 'user/repos?per_page=100&sort=pushed' \
        --jq '.[] | [.full_name, (if .private then "private" else "public" end), (.description // "")] | @tsv' \
        > "$cache.tmp" 2>/dev/null || return 1
    mv "$cache.tmp" "$cache"
}

list() {
    [[ ! -e "$cache" ]] || cat "$cache"
    # Detached, so closing the picker neither waits for it nor kills it.
    setsid -f "$self" refresh </dev/null >/dev/null 2>&1 || true
}

search() {
    local query="$1" public

    [[ -e "$cache" ]] || refresh || true
    if [[ -e "$cache" ]]; then
        # Exact, because loose fuzzy matches would bury the public results.
        { fzf --exact --filter="$query" --delimiter=$'\t' --nth=1 < "$cache" || true; } \
            | awk -F'\t' -v kind="${c_green}mine${c_reset}" '{ print kind "\t" $1 "\t" $2 "  " $3 }'
    fi

    # GitHub allows 30 searches a minute, so wait for a pause in typing.
    # fzf kills this process when the query changes.
    [[ ${#query} -ge 2 ]] || return 0
    sleep 0.4
    if ! public=$(gh search repos --limit 30 --json fullName,description,stargazersCount \
        --jq '.[] | [.fullName, "★ \(.stargazersCount)  \(.description // "")"] | @tsv' -- "$query" 2>/dev/null); then
        printf '%s\t\t%s\n' "${c_red}error${c_reset}" "public search failed (offline, or over 30 searches a minute)"
        return 0
    fi
    [[ -n "$public" ]] || return 0
    awk -F'\t' -v kind="${c_dim}public${c_reset}" -v cache="$cache" '
        BEGIN { while ((getline line < cache) > 0) { split(line, repo, "\t"); mine[repo[1]] = 1 } }
        !($1 in mine) { print kind "\t" $1 "\t" $2 }
    ' <<< "$public"
}

pick() {
    local query="$1" reload_cmd selected
    shift
    reload_cmd="$(printf '%q' "$self") search {q}"

    selected=$(fzf \
        --reverse \
        --border \
        --ansi \
        --disabled \
        --query "$query" \
        --delimiter=$'\t' \
        --accept-nth=2 \
        --prompt="gh > " \
        --header="your repos first, public below · enter clone · esc back" \
        --input-label=" Query " \
        --list-label=" Searching GitHub... " \
        --info=inline-right \
        --bind "start:reload($reload_cmd)" \
        --bind "change:change-list-label( Searching GitHub... )+reload($reload_cmd)" \
        --bind "load:change-list-label( GitHub repos )" \
        "$@" \
        </dev/null) || return 1

    # The error row has no repo.
    [[ -n "$selected" ]] || return 1
    printf '%s\n' "$selected"
}

case "${1:-}" in
    list | refresh) "$1" ;;
    search) search "${2:-}" ;;
    pick) shift; pick "$@" ;;
    *)
        echo "Usage: github-repos.sh list | pick QUERY [FZF_ARGS] | search QUERY | refresh" >&2
        exit 1
        ;;
esac
