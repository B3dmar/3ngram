#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Closing keywords fire only when a PR merges into the default branch (main).
# Feature PRs here merge into staging, so a "Closes #N" in their body closes
# nothing, and the issue stays open after the promotion unless the promotion
# PR names it too (#269, #411 and #427 were each closed by hand).
#
# Given a staging -> main promotion PR, this reads the PRs it carries, collects
# the issues their bodies name with a closing keyword, keeps the ones that are
# still open issues in this repository and that the promotion body does not
# close already, and prints one "Closes #N" line per issue, in number order.
#
#   scripts/promotion-closes.sh 428            # print the missing lines
#   scripts/promotion-closes.sh --apply 428    # append them to #428's body
#   scripts/promotion-closes.sh --self-test    # offline check of the parsing
#
# Carried PRs come from the promotion's commits whose headline is GitHub's
# "Merge pull request #N from ...": PRs merge with merge commits only
# (AGENTS.md, Workflow). Keywords follow GitHub's syntax: close, closes,
# closed, fix, fixes, fixed, resolve, resolves or resolved, any case, an
# optional colon, spaces or tabs, then #N, OWNER/REPO#N or an issue URL. Each
# reference needs its own keyword, so "Closes #1, #2" names #1 only, as on
# GitHub. Each body is rendered by GitHub itself (POST /markdown), so comments
# are gone and every form of code is a <pre> or <code> element, which is
# dropped. A reference to another repository is reported on stderr and left
# alone. The parser leans towards missing a reference: a missed one stays open,
# as it would without this script, while a wrong one closes an issue nobody
# meant to close.
#
#   scripts/promotion-closes.sh --self-test --live   # render the cases again
#
# Exit 0: the lines were printed (or appended), possibly none. Exit 2: usage,
# a failed API call, a PR that is not staging -> main, or (--apply) a body
# that changed while the script ran.
set -euo pipefail

# The closing references in one rendered body (HTML), as {repo, number} with
# repo lowercased and null for a bare #N. Shared by the run and the self-test.
read -r -d '' JQ_REFS <<'JQ' || true
# The text outside code. GitHub's HTML is well formed and escapes < and > in
# text and attributes, so splitting on "<" gives one tag and its text a time.
# Code leaves a word character, so it cannot join a keyword to a reference it
# separated (fixes `a` #5). So does a link GitHub did not make from an issue
# reference, with all its text: neither "closes [#5](https://example.com)" nor
# "[closes #5](https://example.com)" names an issue. Tags that do not end a
# line leave nothing, and any other tag leaves a line break.
def prose:
  split("<") as $parts
  | reduce $parts[1:][] as $part ({depth: 0, link: false, out: [$parts[0] // ""]};
      (($part | capture("^(?<tag>[^>]*)>(?<text>[\\s\\S]*)$")) // error("not well-formed HTML")) as $p
      | if $p.tag | test("^/?(?:pre|code)(?:\\s|$)")
        then .depth += (if $p.tag | startswith("/") then -1 else 1 end) | .out += ["x"]
        elif $p.tag | test("^a\\s") then (if $p.tag | test("class=\"issue-link ") then . else .link = true | .out += ["x"] end)
        elif $p.tag | test("^/a(?:\\s|$)") then .link = false
        elif $p.tag | test("^/?(?:b|del|em|i|ins|span|strong|sub|sup)(?:\\s|$)") then .
        else .out += ["\n"] end
      | if .depth == 0 and (.link | not) then .out += [$p.text] else . end)
  | .out | join("");
# GitHub shows a link to one comment as "#5 (comment)"; that is not a reference.
def closing_refs:
  [ prose | match("(?i)(?:^|[^\\w-])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \\t]+(?:https://github\\.com/(?<url>[\\w.-]+/[\\w.-]+)/issues/|(?<repo>[\\w.-]+/[\\w.-]+)#|#)(?<n>[0-9]+)(?![\\w#/-]| \\(comment\\))"; "g")
    | (.captures | map({key: .name, value: .string}) | from_entries) as $c
    | {repo: (($c.url // $c.repo) | if . == null then null else ascii_downcase end),
       number: ($c.n | tonumber)} ];
JQ

# Partition references against $repo (OWNER/NAME): same-repo numbers, the
# other repositories' references as "OWNER/NAME#N" strings, and same-repo
# numbers no issue can have: 0, or too large for GraphQL's Int (either could
# fail the whole states call).
read -r -d '' JQ_SPLIT <<'JQ' || true
def split_refs($repo):
  ($repo | ascii_downcase) as $r
  | [ .[] | select(.repo == null or .repo == $r) | .number ] as $mine
  | { local: [ $mine[] | select(. >= 1 and . <= 2147483647) ] | unique,
      foreign: [ .[] | select(.repo != null and .repo != $r) | "\(.repo)#\(.number)" ] | unique,
      invalid: [ $mine[] | select(. < 1 or . > 2147483647) | "#\(.)" ] | unique };
JQ

# Carried PR numbers from commit headlines.
read -r -d '' JQ_CARRIED <<'JQ' || true
def carried:
  [ .[] | capture("^Merge pull request #(?<n>[0-9]+) from ") | .n | tonumber ] | unique;
JQ

# The states response as {"N": {type, state}}. A number that resolves to
# nothing is null under its alias, with a NOT_FOUND error naming the alias;
# any other error means the answer cannot be trusted, and the call fails.
read -r -d '' JQ_STATES <<'JQ' || true
def states:
  if (.data.repository | type) != "object" or ([.errors[]? | select(.type != "NOT_FOUND")] | length) > 0
  then error("issue states unreadable")
  else .data.repository | with_entries(select(.value != null)
         | {key: (.key | ltrimstr("i")), value: {type: .value.__typename, state: .value.state}})
  end;
def not_found: [.errors[]? | .path[-1] | ltrimstr("i") | "#\(.)"];
JQ

# The lines to add, from candidate numbers, their states ({"N": {type, state}})
# and the numbers the promotion body already closes.
read -r -d '' JQ_MISSING <<'JQ' || true
def missing($states; $already):
  [ .[] | select(IN($already[]) | not)
        | select($states[tostring].type == "Issue" and $states[tostring].state == "OPEN") ]
  | map("Closes #\(.)");
JQ

# HOST/OWNER/REPO may name another GitHub host; empty means gh's default.
host=""
rest() { if [[ -n "$host" ]]; then gh api --hostname "$host" "$@"; else gh api "$@"; fi; }

# GitHub's HTML for the Markdown on stdin, as it reads in repository $1.
render() {
  jq -Rs --arg context "$1" '{text: ., mode: "gfm", context: $context}' | rest markdown --input -
}

self_test() {
  local live=$1 fail=0 got
  check() { # name, got, want
    if [[ "$2" == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1: got $2, want $3" >&2; fail=1; fi
  }
  # Each case holds a body, the HTML GitHub returned for it (only the class and
  # href attributes kept) and the references it closes. --live renders the
  # bodies again, to see whether GitHub's output still parses the same way.
  local cases i name html
  cases=$(cat "$(dirname "${BASH_SOURCE[0]}")/fixtures/promotion-closes.json")
  for ((i = 0; i < $(jq length <<<"$cases"); i++)); do
    name=$(jq -r ".[$i].name" <<<"$cases")
    if [[ $live -eq 1 ]]; then
      html=$(jq -r ".[$i].body" <<<"$cases" | render B3dmar/3ngram) || { echo "FAIL $name: not rendered" >&2; fail=1; continue; }
    else
      html=$(jq -r ".[$i].html" <<<"$cases")
    fi
    got=$(jq -Rsc "$JQ_REFS $JQ_SPLIT"' closing_refs | split_refs("B3dmar/3ngram")' <<<"$html") || got=error
    check "$name" "$got" "$(jq -c ".[$i].want" <<<"$cases")"
  done
  local long
  long=$(printf '%.0s<p>see <code class="notranslate">x</code> and more, </p>' $(seq 2000))
  got=$(jq -Rsc "$JQ_REFS"' closing_refs | map(.number)' <<<"<p>Closes #59</p>${long}<p>Closes #60</p>")
  check 'a 100 KB rendered body parses' "$got" '[59,60]'
  if jq -Rs "$JQ_REFS"' closing_refs' <<<'<p>Closes #1</p><p' >/dev/null 2>&1; then
    echo "FAIL cut-off HTML must fail the run" >&2; fail=1
  else
    echo "ok   cut-off HTML fails the run"
  fi
  got=$(jq -cn "$JQ_CARRIED"' ["Merge pull request #429 from B3dmar/fix/x", "fix(db): bind user_id", "Merge branch '"'"'main'"'"' into staging", "Merge pull request #433 from B3dmar/docs/y", "Merge pull request #429 from B3dmar/fix/x"] | carried')
  check 'carried PRs from merge headlines' "$got" '[429,433]'
  got=$(jq -cn "$JQ_MISSING"' [3,400,427,428,430] | missing({"3":{"type":"Issue","state":"CLOSED"},"400":{"type":"Issue","state":"OPEN"},"427":{"type":"Issue","state":"OPEN"},"428":{"type":"PullRequest","state":"MERGED"}}; [400])')
  check 'open issues not already closed' "$got" '["Closes #427"]'
  local partial='{"data":{"repository":{"i999999":null,"i427":{"__typename":"Issue","state":"OPEN"}}},"errors":[{"type":"NOT_FOUND","path":["repository","i999999"]}]}'
  got=$(jq -c "$JQ_STATES"' [states, not_found]' <<<"$partial")
  check 'a missing number is skipped' "$got" '[{"427":{"type":"Issue","state":"OPEN"}},["#999999"]]'
  if jq "$JQ_STATES"' states' <<<'{"data":{"repository":null},"errors":[{"type":"RATE_LIMITED"}]}' >/dev/null 2>&1; then
    echo "FAIL any other error must fail the run" >&2; fail=1
  else
    echo "ok   any other error fails the run"
  fi
  [[ $fail -eq 0 ]] || exit 1
  echo "self-test passed"
}

apply=0
case "${1:-}" in
  --self-test)
    case "${2:-}" in
      "") self_test 0 ;;
      --live) self_test 1 ;;
      *) echo "usage: $0 --self-test [--live]" >&2; exit 2 ;;
    esac
    exit 0 ;;
  --apply) apply=1; shift ;;
esac
if [[ $# -ne 1 || ! "$1" =~ ^[0-9]+$ ]]; then
  echo "usage: $0 [--apply] <promotion-pr> | --self-test [--live]" >&2
  exit 2
fi
promo=$1

repo=${GH_REPO:-}
if [[ -z "$repo" ]]; then
  repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner) || { echo "gh repo view failed" >&2; exit 2; }
fi
# GH_REPO may carry a leading host (HOST/OWNER/REPO); keep it for gh api.
[[ "$repo" == */*/* ]] && { host=${repo%%/*}; repo=${repo#*/}; }
owner=${repo%/*}
name=${repo#*/}

graphql() { rest graphql "$@"; }

meta=$(graphql -F n="$promo" -f owner="$owner" -f name="$name" -f query='
  query($owner: String!, $name: String!, $n: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $n) { baseRefName headRefName body } } }') ||
  { echo "could not read PR #$promo" >&2; exit 2; }
base=$(jq -r '.data.repository.pullRequest.baseRefName' <<<"$meta")
head=$(jq -r '.data.repository.pullRequest.headRefName' <<<"$meta")
if [[ "$base" != main || "$head" != staging ]]; then
  echo "#$promo is $head -> $base, not a staging -> main promotion" >&2
  exit 2
fi
promo_body=$(jq -r '.data.repository.pullRequest.body // ""' <<<"$meta")

# Every commit headline in the promotion, all pages.
headlines=$(graphql --paginate -F n="$promo" -f owner="$owner" -f name="$name" -f query='
  query($owner: String!, $name: String!, $n: Int!, $endCursor: String) {
    repository(owner: $owner, name: $name) { pullRequest(number: $n) {
      commits(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor } nodes { commit { messageHeadline } } } } } }' \
  --jq '.data.repository.pullRequest.commits.nodes[].commit.messageHeadline') ||
  { echo "could not read the commits of #$promo" >&2; exit 2; }
carried=$(jq -Rn "$JQ_CARRIED"' [inputs] | carried | .[]' <<<"$headlines")
if [[ -z "$carried" ]]; then
  echo "#$promo carries no merged PRs" >&2
  exit 0
fi

# One aliased field per carried PR: a single call for every body.
fields=""
for pr in $carried; do fields+=" p$pr: pullRequest(number: $pr) { body }"; done
bodies=$(graphql -f owner="$owner" -f name="$name" -f query="
  query(\$owner: String!, \$name: String!) { repository(owner: \$owner, name: \$name) { $fields } }") ||
  { echo "could not read the carried PRs' bodies" >&2; exit 2; }
# One render call per body that holds a keyword at all, kept as JSON strings.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
errfile=$tmp/err
for pr in $(jq -r '.data.repository | to_entries[]
    | select(.value.body // "" | test("clos|fix|resolv"; "i")) | .key' <<<"$bodies"); do
  jq -j --arg pr "$pr" '.data.repository[$pr].body' <<<"$bodies" | render "$owner/$name" | jq -Rs . >>"$tmp/html" ||
    { echo "could not render the body of #${pr#p}" >&2; exit 2; }
done
touch "$tmp/html"
refs=$(jq -sc --arg repo "$owner/$name" "$JQ_REFS $JQ_SPLIT"'
  [.[] | closing_refs[]] | split_refs($repo)' "$tmp/html") ||
  { echo "could not parse the carried PRs' bodies" >&2; exit 2; }
jq -r '(.foreign[] | "skipped, another repository: \(.)"), (.invalid[] | "skipped, not an issue number: \(.)")' <<<"$refs" >&2
candidates=$(jq -r '.local[]' <<<"$refs")
if [[ -z "$candidates" ]]; then
  echo "no carried PR names an issue in $owner/$name" >&2
  exit 0
fi

fields=""
for n in $candidates; do
  fields+=" i$n: issueOrPullRequest(number: $n) { __typename ... on Issue { state } ... on PullRequest { state } }"
done
# gh exits 1 when any alias is NOT_FOUND (a typo in an old body) but still
# prints the response; the states filter decides whether it is usable. An
# empty response (network, auth) yields no states and fails the same way.
response=$(graphql -f owner="$owner" -f name="$name" -f query="
  query(\$owner: String!, \$name: String!) { repository(owner: \$owner, name: \$name) { $fields } }" 2>"$errfile") || true
states=$(jq -c "$JQ_STATES"' states' <<<"$response" 2>/dev/null) || states=""
if [[ -z "$states" ]]; then
  cat "$errfile" >&2
  echo "could not read the named issues" >&2
  exit 2
fi
jq -r "$JQ_STATES"' not_found[] | "skipped, no such issue or PR: \(.)"' <<<"$response" >&2
jq -r --argjson states "$states" '"named by carried PRs: " + ([.local[] | tostring as $n
  | "#\($n) (\(($states[$n].type // "missing") | ascii_downcase) \(($states[$n].state // "") | ascii_downcase))"] | join(" "))' \
  <<<"$refs" >&2
already=$(printf '%s' "$promo_body" | render "$owner/$name" |
  jq -Rsc --arg repo "$owner/$name" "$JQ_REFS $JQ_SPLIT"' closing_refs | split_refs($repo) | .local') ||
  { echo "could not parse the body of #$promo" >&2; exit 2; }
lines=$(jq -r --argjson states "$states" --argjson already "$already" "$JQ_MISSING"'
  .local | missing($states; $already)[]' <<<"$refs")

if [[ -z "$lines" ]]; then
  echo "nothing to add: each one is closed, not an issue, or already closed by #$promo's body" >&2
  exit 0
fi
echo "$lines"
if [[ $apply -eq 1 ]]; then
  # The body is written back whole, so an edit made since it was read would be
  # lost: re-read it first and stop if it changed.
  current=$(graphql -F n="$promo" -f owner="$owner" -f name="$name" -f query='
    query($owner: String!, $name: String!, $n: Int!) {
      repository(owner: $owner, name: $name) { pullRequest(number: $n) { body } } }' \
    --jq '.data.repository.pullRequest.body // ""') ||
    { echo "could not re-read the body of #$promo" >&2; exit 2; }
  if [[ "$current" != "$promo_body" ]]; then
    echo "the body of #$promo changed while this ran; nothing written, run it again" >&2
    exit 2
  fi
  printf '%s\n\n%s\n' "$promo_body" "$lines" | gh pr edit "$promo" --body-file - >/dev/null ||
    { echo "could not update the body of #$promo" >&2; exit 2; }
  echo "appended to #$promo" >&2
fi
