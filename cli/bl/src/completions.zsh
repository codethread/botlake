# Source after compinit to enable bl completion: bl --completions zsh > FILE.
# Only dynamic bl completion requires jq and a running lake.

# Metadata is data, never shell code. Only these fixed actions reach _arguments.
_bl_value() {
  local kind=$argv[-1]
  argv[-1]=()
  if [[ $kind == payload ]]; then
    compset -P '*=' || { _message 'name=path'; return 1; }
    _files "$@"
  elif [[ $PREFIX == @* ]]; then
    compset -P '@'
    _files "$@"
  elif [[ $kind == boolean ]]; then
    compadd "$@" true false
  else
    _message "$kind"
  fi
}

_bl_command() {
  local node=$1 discovery=$2 curcontext="$curcontext" state child specs
  shift 2
  local -a command_path=( "$@" ) line candidates args
  local -A opt_args

  if [[ $(command jq -r 'has("commands")' <<< "$node") == true ]]; then
    args=( '1:command:->command' '*::arguments:->arguments' )
    [[ $discovery == yes ]] || args+=( '(-h --help)'{-h,--help}'[Show command help]' )
    _arguments -C -S -A '-*' "${args[@]}"
    case $state in
      command)
        candidates=( "${(@f)$(command jq -r '
          def escape: gsub("\\\\"; "\\\\") | gsub(":"; "\\:") | gsub("[\\r\\n\\t]"; " ");
          .commands | to_entries[] | (.key | escape) + ":" + (.value.description | escape)
        ' <<< "$node")}" )
        _describe command candidates
        ;;
      arguments)
        command_path+=( "${(Q)words[1]}" )
        child=$(command bl "${context_flags[@]}" help --json "${command_path[@]}" | command jq -ec '.[0].cli') || return 1
        _bl_command "$child" "$discovery" "${command_path[@]}"
        ;;
    esac
    return
  fi

  # Discovery completes paths only, never a leaf command's input arguments.
  [[ $discovery == yes ]] && return 1
  specs=$(command jq -r '
    def escape:
      gsub("\\\\"; "\\\\") | gsub("(?<char>[\\[\\]:])"; "\\\(.char)") | gsub("[\\r\\n\\t]"; " ");
    def action: "_bl_value " + .type;
    ((.flags // {}) | to_entries[] |
      (if .value.multiple then "*" else "" end) +
      "--" + (.key | escape) + (if .value.type == "boolean" then "=-" else "=" end) +
      "[" + ((.value.description // "") | escape) + "]" +
      (if .value.type == "boolean" then "::" else ":" end) +
      (.value.type | escape) + ":" + (.value | action)),
    ((.positionals // []) | to_entries[] |
      (if .value.multiple then "*" else ((.key + 1) | tostring) end) +
      (if .value.required then ":" else "::" end) +
      (.value.name | escape) + ":" + (.value | action))
  ' <<< "$node") || return 1
  args=( '(-h --help)'{-h,--help}'[Show command help]' )
  [[ -n $specs ]] && args+=( "${(@f)specs}" )
  _arguments -S "${args[@]}"
}

_bl() {
  local curcontext="$curcontext" state catalog node name key ret=1
  local -a line context_flags candidates
  local -A opt_args

  _arguments -C -A '-*' \
    '--workspace=[Select a workspace or published name]:workspace:' \
    '--cwd=[Set invocation context]:directory:_directories' \
    '--worktree-root=[Override Git worktree context]:directory:_directories' \
    '--git-common-dir=[Override Git common directory]:directory:_directories' \
    '--timeout=[Override operation deadline]:duration:' \
    '--identity=[Set caller identity (overrides BL_ACTOR)]:identity:' \
    '--input=[Supply JSON, @file or -]:input:_bl_value json' \
    '*--payload=[Attach a named text file]:name=path:_bl_value payload' \
    '--stdin[Attach stdin as text]' \
    '--dry-run[Print the request without invoking it]' \
    '--json[Force JSON output]' \
    '(-h --help)'{-h,--help}'[Show dispatcher help]' \
    '--version[Print this CLI build and protocol (offline)]' \
    '--completions=[Print the zsh completion script]:shell:(zsh)' \
    '1:operation:->operation' \
    '*::arguments:->arguments' && ret=0

  # Only selection/context flags and explicit caller identity belong on the help
  # request: input, payloads and dry-run would change its meaning. _arguments has
  # removed global options here.
  for key in workspace cwd worktree-root git-common-dir identity; do
    [[ -n ${opt_args[--$key]} ]] && context_flags+=( "--$key" "${(Q)opt_args[--$key]}" )
  done

  [[ -n $state ]] || return $ret
  (( $+commands[jq] )) || { _message 'bl completion requires jq'; return 1; }
  catalog=$(command bl "${context_flags[@]}" help --json) || return 1
  node=$(command jq -ec '
    {commands: (map({key: .name, value: .cli}) | from_entries)}
  ' <<< "$catalog") || return 1

  case $state in
    operation)
      candidates=( "${(@f)$(command jq -r '
        def escape: gsub("\\\\"; "\\\\") | gsub(":"; "\\:") | gsub("[\\r\\n\\t]"; " ");
        .[] | (.name | escape) + ":" + (.cli.description | escape)
      ' <<< "$catalog")}" )
      candidates+=( 'help:Discover commands' 'about:Read explanations' 'prime:Read runbooks' 'schema:Read declared JSON schemas' )
      _describe operation candidates
      ;;
    arguments)
      name=${(Q)words[1]}
      if [[ $name == (help|about|prime|schema) ]]; then
        # --json is recognized only immediately after the discovery operation.
        _arguments -C -A '-*' '--json[Force JSON output]' '1:operation:->operation' '*::arguments:->arguments'
        if [[ $state == operation ]]; then
          _bl_command "$node" yes
        elif [[ $state == arguments && $name != schema ]]; then
          name=${(Q)words[1]}
          node=$(command bl "${context_flags[@]}" help --json "$name" | command jq -ec '.[0].cli') || return 1
          _bl_command "$node" yes "$name"
        fi
      else
        node=$(command bl "${context_flags[@]}" help --json "$name" | command jq -ec '.[0].cli') || return 1
        _bl_command "$node" no "$name"
      fi
      ;;
  esac
}

compdef _bl bl
