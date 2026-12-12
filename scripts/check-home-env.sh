#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

name=BOTLAKE_HOME
# Shell NAME==x assigns =x, but only match at a command's assignment words, not
# a pattern operand in [[ ... ]]. Property writes separately exclude equality reads.
flag="-[^[:blank:];()&|]*"
env_command="env([[:blank:]]+(-u[[:blank:]]+[^[:blank:]]+|$flag))*"
flag_command="(export|local|readonly|declare|typeset|command)([[:blank:]]+$flag)*"
keyword="(if|then|elif|else|while|until|do|$env_command|$flag_command)"
# A preceding assignment may itself contain quoted or escaped spaces.
value="([^[:blank:]'\"\\\\;()&|]|\\\\.|'[^']*'|\"([^\"\\\\]|\\\\.)*\")*"
word="[[:alpha:]_][[:alnum:]_]*=$value"
shell="(^|[;(&|])[[:blank:]]*(($keyword|$word)[[:blank:]]+)*${name}="
property="(\\.${name}|\\[['\"]${name}['\"]])[[:blank:]]*(=[^=]|=$)"
key="(^|[{,])[[:blank:]]*['\"]?${name}['\"]?[[:blank:]]*:"
setter="(setenv|Setenv|set_var|putenv|setdefault|\\.set)\\([[:blank:]]*['\"]${name}['\"][[:blank:]]*,"
if git grep -n -I -E "$shell|$property|$key|$setter"; then
  echo "Use BL_HOME, not $name, to select a disposable supervisor home." >&2
  exit 1
else
  result=$?
  if [[ $result != 1 ]]; then exit "$result"; fi
fi
