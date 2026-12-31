#!/usr/bin/env bash

# Herdr sessionizer: fuzzy-jump to projects, workspaces, and agents.
# Mixes our tmux-sessionizer (local repos + GitHub search/clone via gh) with
# ideas from andrewchng/herdr-sessionizer and thanhdat77/herdr-navigator:
# open workspaces and running agents are jump targets, projects open as
# new workspaces, your uncloned GitHub repos clone on enter, and public
# GitHub search is behind an explicit ctrl-g.
# Inside the Herdr GUI it drives spaces through herdr-app and hc instead.

# shellcheck disable=SC1010  # "herdr-app do" is a subcommand, not a loop keyword.
set -euo pipefail
shopt -s nullglob

# Popup commands inherit the server's minimal PATH. Herdr provides the client
# binary path explicitly, so make it available to this script and fzf previews.
if [[ -n "${HERDR_BIN_PATH:-}" ]]; then
    PATH="$(dirname "$HERDR_BIN_PATH"):$PATH"
    export PATH
fi

export PATH="$HOME/.local/bin:$PATH"

# The GUI's terminals carry HC_TERMINAL_ID; the TUI's carry HERDR_ENV.
gui=0
[[ -n "${HC_TERMINAL_ID:-}" && -z "${HERDR_ENV:-}" ]] && gui=1

script_path="${BASH_SOURCE[0]}"
base_dir="$HOME/dev/github.com"
github_repos="$(dirname "$(readlink -f "$script_path")")/github-repos.sh"
search_dirs=(
    "$base_dir"/*/*
    "$base_dir/mshiyaf/dotfiles"
)

c_reset=$'\033[0m'
c_green=$'\033[32m'
c_yellow=$'\033[33m'
c_red=$'\033[31m'
c_cyan=$'\033[36m'
c_dim=$'\033[2m'

if [[ "$gui" == 1 ]]; then
    if ! herdr-app status >/dev/null 2>&1; then
        echo "Herdr window not reachable." >&2
        exit 1
    fi
elif ! herdr workspace list >/dev/null 2>&1; then
    echo "herdr server not reachable; start herdr first." >&2
    exit 1
fi

is_repo_ref() {
    [[ "$1" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]
}

workspace_label() {
    local dir="${1%/}"
    local repo="${dir##*/}"
    local parent="${dir%/*}"
    local name="${parent##*/}/$repo"
    # GUI spaces are named after their folder, so match that name.
    [[ "$gui" == 1 ]] && name="$repo"
    name="${name//\//_}"
    name="${name//./_}"
    name="${name//:/_}"
    printf '%s\n' "$name"
}

# Machines are "" for this computer and an `hc machine ls` name otherwise.
# TSV rows write this computer as "-", since `read` merges empty tab fields,
# and put fields that may be empty last.
tsv_machine() {
    [[ "$1" == "-" ]] && return
    printf '%s' "$1"
}

machine_label() {
    if [[ -z "$1" ]]; then uname -n; else printf '%s' "$1"; fi
}

# Projects on another machine are `at:<machine>:<path>`; local ones are the path.
project_target() {
    if [[ -z "$1" ]]; then printf '%s' "$2"; else printf 'at:%s:%s' "$1" "$2"; fi
}

herdr_workspaces_tsv() {
    if [[ "$gui" == 1 ]]; then
        herdr-app ls 2>/dev/null \
            | jq -r '.spaces[] | [.id, (.machine // "-"), (.tabs | length), ([.tabs[].terminals[]] | length), (.name // "")] | @tsv'
        return
    fi
    herdr workspace list 2>/dev/null \
        | jq -r '.result.workspaces[] | [.workspace_id, "-", (.tab_count // 0), (.pane_count // 0), (.label // "")] | @tsv'
}

herdr_pane_cwds_tsv() {
    if [[ "$gui" == 1 ]]; then
        herdr-app ls 2>/dev/null | jq -r '.spaces[] | [.id, (.machine // "-"), (.folder // "")] | @tsv'
        return
    fi
    herdr pane list 2>/dev/null \
        | jq -r '.result.panes[] | [.workspace_id, "-", (.foreground_cwd // .cwd // "")] | @tsv'
}

herdr_agents_tsv() {
    if [[ "$gui" == 1 ]]; then
        herdr-app ls 2>/dev/null \
            | jq -r '.spaces[] | .id as $space | .tabs[].terminals[] | select(.app != null)
                | [.terminal, .app, (.status // "unknown"), $space, (.name // "")] | @tsv'
        return
    fi
    herdr agent list 2>/dev/null \
        | jq -r '.result.agents[] | [.terminal_id, (.agent // "agent"), (.agent_status // "unknown"), .workspace_id, (.terminal_title_stripped // "")] | @tsv'
}

find_workspace_id() {
    local label="$1" dir="$2" machine="$3"
    local id ws_machine ws_label ws_cwd

    if [[ -n "$label" ]]; then
        while IFS=$'\t' read -r id ws_machine _ _ ws_label; do
            if [[ "$(tsv_machine "$ws_machine")" == "$machine" && "$ws_label" == "$label" ]]; then
                printf '%s\n' "$id"
                return 0
            fi
        done < <(herdr_workspaces_tsv)
    fi

    while IFS=$'\t' read -r id ws_machine ws_cwd; do
        if [[ "$(tsv_machine "$ws_machine")" == "$machine" && "$ws_cwd" == "$dir" ]]; then
            printf '%s\n' "$id"
            return 0
        fi
    done < <(herdr_pane_cwds_tsv)

    return 1
}

show_preview() {
    local target="$1"
    case "$target" in
        agent:*)
            if [[ "$gui" == 1 ]]; then
                hc read "${target#agent:}" --lines 60 2>/dev/null || echo "(no agent output)"
            else
                herdr agent read "${target#agent:}" --lines 60 2>/dev/null | jq -r ".result.read.text // \"(no agent output)\""
            fi
            ;;
        ws:*)
            if [[ "$gui" == 1 ]]; then
                herdr-app ls 2>/dev/null | jq -C --arg id "${target#ws:}" '.spaces[] | select(.id == $id)'
            else
                herdr workspace get "${target#ws:}" 2>/dev/null | jq -C .result.workspace
            fi
            ;;
        at:*)
            local rest="${target#at:}"
            hc exec --on "${rest%%:*}" -- eza --icons --git --color=always -l "${rest#*:}" 2>/dev/null \
                || echo "(could not list ${rest#*:} on ${rest%%:*})"
            ;;
        *)
            if [[ -d "$target" ]]; then eza --icons --git -l "$target"; fi
            ;;
    esac
}

if [[ "${1:-}" == "--preview" ]]; then
    show_preview "${2:-}"
    exit 0
fi

# The GUI can open spaces on every connected machine; the TUI only here.
machines=("")
if [[ "$gui" == 1 ]]; then
    while IFS= read -r name; do
        [[ -n "$name" ]] && machines+=("$name")
    done < <(hc machine ls 2>/dev/null \
        | jq -r '.machines[] | select(.state == "connected" and (.temporary | not)) | .name')
fi
multi_machine=0
[[ ${#machines[@]} -gt 1 ]] && multi_machine=1

# Asks where to clone or create a project, the focused space's machine first.
pick_machine() {
    local focused machine
    local -a order=()
    [[ "$multi_machine" == 1 ]] || return 0

    focused=$(herdr-app status 2>/dev/null | jq -r '.space // ""')
    [[ "$focused" == */* ]] && focused="${focused%%/*}" || focused=""
    order+=("$focused")
    for machine in "${machines[@]}"; do
        [[ "$machine" != "$focused" ]] && order+=("$machine")
    done

    for machine in "${order[@]}"; do
        printf '%s\t%s\n' "$(machine_label "$machine")" "$machine"
    done | fzf --height=100% --reverse --border --no-sort --no-multi \
        --delimiter=$'\t' --with-nth=1 --accept-nth=2 \
        --prompt="machine > " --header="enter choose where $1 · esc cancel"
}

# Your GitHub repos that are not cloned yet.
build_github_entries() {
    local ref visibility
    while IFS=$'\t' read -r ref visibility _; do
        [[ -d "$base_dir/$ref" ]] && continue
        printf '%s\t\t%s\t%s\t%s\n' "${c_dim}github${c_reset}" "$ref" "${c_dim}${visibility}${c_reset}" "gh:$ref"
    done < <("$github_repos" list)
}

# Project folders on a machine, in the same layout as collect_local_dirs.
collect_dirs_on() {
    if [[ -z "$1" ]]; then
        collect_local_dirs
        return
    fi
    # shellcheck disable=SC2016  # Expanded by the remote sh.
    hc exec --on "$1" --timeout 10 -- sh -c \
        'for d in "$HOME"/dev/github.com/*/*/; do [ -d "$d" ] && printf "%s\n" "${d%/}"; done' \
        2>/dev/null | sort -u || true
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

agent_status_color() {
    case "$1" in
        working) printf '%s' "$c_yellow" ;;
        blocked) printf '%s' "$c_red" ;;
        done) printf '%s' "$c_green" ;;
        idle) printf '%s' "$c_cyan" ;;
        *) printf '%s' "$c_dim" ;;
    esac
}

# Rows are `kind \t name \t detail \t target` where target is a project
# path, `ws:<workspace_id>`, `agent:<terminal_id>`, or `gh:<owner/repo>`.
# Rows stream to fzf as they are ready: herdr-backed rows (workspaces,
# agents) print first, then local projects, then GitHub repos to clone.
build_entries() {
    local dir owner repo rest label id ws_machine ws_label tabs panes cwd wsid
    local tid agent status title color machine mname target
    local local_lines=""
    declare -A open_labels=() open_cwds=() ws_labels=() ws_meta=() ws_used=() ws_machines=()

    while IFS=$'\t' read -r id ws_machine tabs panes ws_label; do
        [[ -z "$id" ]] && continue
        ws_machine=$(tsv_machine "$ws_machine")
        ws_labels["$id"]="$ws_label"
        ws_machines["$id"]="$ws_machine"
        ws_meta["$id"]="${tabs} tabs · ${panes} panes"
        [[ -n "$ws_label" ]] && open_labels["$ws_machine|$ws_label"]="$id"
    done < <(herdr_workspaces_tsv)

    while IFS=$'\t' read -r id ws_machine cwd; do
        [[ -n "$cwd" ]] && open_cwds["$(tsv_machine "$ws_machine")|$cwd"]="$id"
    done < <(herdr_pane_cwds_tsv)

    for machine in "${machines[@]}"; do
        mname="${c_dim}$(machine_label "$machine")${c_reset}"
        while IFS= read -r dir; do
            [[ -z "$dir" ]] && continue
            dir="${dir%/}"
            repo="${dir##*/}"
            rest="${dir%/*}"
            owner="${rest##*/}"
            label="${owner}_${repo}"
            [[ "$gui" == 1 ]] && label="$repo"
            label="${label//./_}"
            label="${label//:/_}"
            target=$(project_target "$machine" "$dir")
            wsid="${open_labels["$machine|$label"]:-${open_cwds["$machine|$dir"]:-}}"
            if [[ -n "$wsid" ]]; then
                ws_used["$wsid"]=1
                printf '%s\t%s\t%s\t\t%s\n' "${c_green}open${c_reset}" "$mname" "$owner/$repo" "$target"
            else
                local_lines+="${c_dim}local${c_reset}"$'\t'"$mname"$'\t'"$owner/$repo"$'\t'$'\t'"$target"$'\n'
            fi
        done < <(collect_dirs_on "$machine")
    done

    # Workspaces with no matching project folder (worktrees, manual ones).
    for id in $(printf '%s\n' "${!ws_labels[@]}" | sort); do
        [[ -n "${ws_used[$id]:-}" ]] && continue
        printf '%s\t%s\t%s\t%s\t%s\n' "${c_green}open${c_reset}" \
            "${c_dim}$(machine_label "${ws_machines[$id]}")${c_reset}" "${ws_labels[$id]:-$id}" \
            "${c_dim}${ws_meta[$id]}${c_reset}" "ws:$id"
    done

    while IFS=$'\t' read -r tid agent status wsid title; do
        [[ -z "$tid" ]] && continue
        color=$(agent_status_color "$status")
        printf '%s\t%s\t%s\t%s\t%s\n' "${color}${status}${c_reset}" \
            "${c_dim}$(machine_label "${ws_machines[$wsid]:-}")${c_reset}" "${agent} · ${ws_labels[$wsid]:-$wsid}" \
            "${c_dim}${title}${c_reset}" "agent:$tid"
    done < <(herdr_agents_tsv)

    printf '%s' "$local_lines"
    build_github_entries
}

# Clones owner/repo on a machine ("" for this one) and prints its folder there.
ensure_repo_local() {
    local repo_ref="$1" machine="${2:-}"
    local owner="${repo_ref%%/*}"
    local repo="${repo_ref##*/}"
    local target="$base_dir/$owner/$repo"

    if [[ -n "$machine" ]]; then
        # shellcheck disable=SC2016  # Expanded by the remote sh.
        hc exec --on "$machine" --timeout 600 -- sh -c \
            't="$HOME/dev/github.com/$1"; [ -d "$t" ] || { mkdir -p "${t%/*}" && gh repo clone "$1" "$t" >&2; } && printf "%s\n" "$t"' \
            sh "$repo_ref" | tail -n 1
        return "${PIPESTATUS[0]}"
    fi

    if [[ ! -d "$target" ]]; then
        mkdir -p "$base_dir/$owner"
        gh repo clone "$repo_ref" "$target" >&2
    fi

    printf '%s\n' "$target"
}

select_project_owner() {
    local login orgs="" notice="" header="enter select owner · esc cancel"

    if ! login=$(gh api user --jq .login 2>/dev/null) || [[ -z "$login" ]]; then
        login=$(git config --get github.user 2>/dev/null) || login=""
        login="${login:-mshiyaf}"
        notice="GitHub login unavailable (offline or signed out)."
    elif ! orgs=$(gh api user/orgs --paginate --jq '.[].login' 2>/dev/null); then
        orgs=""
        notice="GitHub organization list unavailable."
    fi

    if [[ -n "$notice" ]]; then
        header+=$'\n'"${c_dim}$notice Using $login.${c_reset}"
    fi

    fzf --height=100% --reverse --border --ansi --no-sort --no-multi --no-select-1 \
        --prompt="owner > " --header="$header" <<< "$login${orgs:+$'\n'$orgs}"
}

validate_project_part() {
    local part="$1" value="$2" LC_ALL=C
    if [[ "$value" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]]; then
        return 0
    fi
    printf 'Invalid project %s %q. Start with a letter, number, or underscore and use only letters, numbers, underscores, dots, and hyphens.\n' \
        "$part" "$value" >&2
    return 1
}

# Creates the project on a machine ("" for this one) and prints its folder there.
prepare_new_project() {
    local query="$1" machine="${2:-}" owner name target status

    if [[ "$query" == */* ]]; then
        owner="${query%%/*}"
        name="${query#*/}"
        validate_project_part owner "$owner" || return 1
        validate_project_part name "$name" || return 1
    else
        name="$query"
        validate_project_part name "$name" || return 1
        owner=$(select_project_owner) || {
            status=$?
            [[ "$status" == 1 || "$status" == 130 ]] && return 0
            return "$status"
        }
        validate_project_part owner "$owner" || return 1
    fi

    if [[ -n "$machine" ]]; then
        # shellcheck disable=SC2016  # Expanded by the remote sh.
        hc exec --on "$machine" -- sh -c '
            t="$HOME/dev/github.com/$1/$2"
            mkdir -p "${t%/*}" || exit 1
            if mkdir "$t" 2>/dev/null; then
                git -C "$t" init >&2 || { rmdir "$t"; exit 1; }
            elif [ -d "$t" ]; then
                printf "Project folder already exists: %s\n" "$t" >&2
            else
                printf "Could not create project folder: %s\n" "$t" >&2
                exit 1
            fi
            printf "%s\n" "$t"' sh "$owner" "$name" | tail -n 1
        return "${PIPESTATUS[0]}"
    fi

    target="$base_dir/$owner/$name"
    mkdir -p "$base_dir/$owner" || return 1
    # Only the caller that creates the project directory initializes Git.
    if mkdir "$target" 2>/dev/null; then
        if ! git -C "$target" init >&2; then
            rmdir "$target" 2>/dev/null || true
            return 1
        fi
    elif [[ -d "$target" ]]; then
        printf 'Project folder already exists: %s\n' "$target" >&2
    else
        printf 'Could not create project folder: %s\n' "$target" >&2
        return 1
    fi

    printf '%s\n' "$target"
}

pick_target() {
    local result
    local -a lines

    result=$(build_entries | fzf \
        --height=100% \
        --reverse \
        --border \
        --ansi \
        --delimiter=$'\t' \
        --with-nth="$([[ "$multi_machine" == 1 ]] && echo 1,2,3,4 || echo 1,3,4)" \
        --accept-nth=5 \
        --bind='ctrl-g:print(force-github)+accept,alt-g:print(force-github)+accept,f3:print(force-github)+accept' \
        --bind="ctrl-n:transform[test -z {q} || printf '%s\n' 'print(ctrl-n)+accept']" \
        --print-query \
        --prompt="jump > " \
        --header="enter jump · owner/repo clones · ctrl-g public github · ctrl-n new" \
        --preview="$(printf '%q' "$script_path") --preview {5}" \
        --preview-window=right:40% \
    ) || [[ -n "$result" ]] || return 1

    mapfile -t lines <<< "$result"
    PICK_QUERY="${lines[0]:-}"
    PICK_SELECTION="${lines[1]:-}"
    PICK_KEY=""
    case "$PICK_SELECTION" in
        ctrl-n|force-github)
            PICK_KEY="$PICK_SELECTION"
            PICK_SELECTION="${lines[2]:-}"
            ;;
    esac
}

new_project=0
selected_machine=""
if [[ "${1:-}" == "--new" ]]; then
    if [[ $# -ne 2 ]]; then
        echo "Usage: hs --new [owner/]name" >&2
        exit 1
    fi
    new_project=1
    project_query="$2"
elif [[ $# -eq 1 ]]; then
    if [[ -d "$1" ]]; then
        selected="$1"
    elif is_repo_ref "$1"; then
        selected=$(ensure_repo_local "$1")
    else
        exit 1
    fi
else
    pick_target || exit 0

    if [[ "$PICK_KEY" == "ctrl-n" ]]; then
        [[ -n "$PICK_QUERY" ]] || exit 0
        selected_machine=$(pick_machine "to create $PICK_QUERY") || exit 0
        new_project=1
        project_query="$PICK_QUERY"
    elif [[ "$PICK_KEY" == "force-github" ]]; then
        repo_ref=$("$github_repos" pick "$PICK_QUERY" --height=100%) || exit 0
        selected_machine=$(pick_machine "to clone $repo_ref") || exit 0
        selected=$(ensure_repo_local "$repo_ref" "$selected_machine")
    elif [[ "$PICK_SELECTION" == gh:* ]]; then
        selected_machine=$(pick_machine "to clone ${PICK_SELECTION#gh:}") || exit 0
        selected=$(ensure_repo_local "${PICK_SELECTION#gh:}" "$selected_machine")
    elif [[ "$PICK_SELECTION" == at:* ]]; then
        rest="${PICK_SELECTION#at:}"
        selected_machine="${rest%%:*}"
        selected="${rest#*:}"
    elif [[ -n "$PICK_SELECTION" ]]; then
        selected="$PICK_SELECTION"
    elif is_repo_ref "$PICK_QUERY"; then
        selected_machine=$(pick_machine "to clone $PICK_QUERY") || exit 0
        selected=$(ensure_repo_local "$PICK_QUERY" "$selected_machine")
    else
        exit 0
    fi
fi

if [[ "$new_project" == 1 ]]; then
    selected=$(prepare_new_project "$project_query" "$selected_machine") || {
        status=$?
        if [[ "${1:-}" != "--new" ]]; then
            printf '\nPress any key to close. ' >&2
            IFS= read -r -s -n 1 || true
            printf '\n' >&2
        fi
        exit "$status"
    }
fi

[[ -z "$selected" ]] && exit 0

case "$selected" in
    agent:*)
        if [[ "$gui" == 1 ]]; then
            herdr-app do agent.focus --terminal "${selected#agent:}" >/dev/null
        else
            herdr agent focus "${selected#agent:}" >/dev/null
        fi
        exit 0
        ;;
    ws:*)
        if [[ "$gui" == 1 ]]; then
            herdr-app do space.select --id "${selected#ws:}" >/dev/null
        else
            herdr workspace focus "${selected#ws:}" >/dev/null
        fi
        exit 0
        ;;
esac

selected="${selected%/}"
label=$(workspace_label "$selected")

if [[ "$gui" == 1 ]]; then
    lookup_label="$label"
    # Different GitHub owners can have projects with the same GUI label.
    [[ "$new_project" == 1 ]] && lookup_label=""
    if ws_id=$(find_workspace_id "$lookup_label" "$selected" "$selected_machine"); then
        herdr-app do space.select --id "$ws_id" >/dev/null
    else
        herdr-app do space.new --name "$label" --folder "$selected" --machine "$selected_machine" >/dev/null
    fi
elif ws_id=$(find_workspace_id "$label" "$selected" ""); then
    herdr workspace focus "$ws_id" >/dev/null
else
    herdr workspace create --cwd "$selected" --label "$label" --focus >/dev/null
fi
