#!/usr/bin/env bash
# Keeps one open incident per title: file-incident.sh file|resolve|resolve-all <title> <body>
#   file         comment on the open incident, or create it as a native Bug
#   resolve      close the open incident with the body as its comment
#   resolve-all  the same for every open incident whose title starts with the title and a space
#   has-open     print whether resolve-all would close any, and take no body: file-incident.sh has-open <title>
# An empty title is refused because its search could match an unrelated open issue.
set -euo pipefail

action="${1:-}"
title="${2:-}"
body="${3:-}"
arguments=3
if [ "$action" = "has-open" ]; then arguments=2; fi
if [[ $# -ne $arguments || ! "$action" =~ ^(file|resolve|resolve-all|has-open)$ || -z "$title" ]]; then
  echo "Usage: file-incident.sh file|resolve|resolve-all <title> <body>, or has-open <title>" >&2
  exit 2
fi

if [ "$action" = "resolve-all" ] || [ "$action" = "has-open" ]; then
  # The search also finds titles that only contain these words, so the filter decides.
  open_issues="$(
    TITLE="$title" gh issue list \
      --repo "${GITHUB_REPOSITORY}" \
      --state open \
      --search "\"${title}\" in:title" \
      --limit 200 \
      --json number,title \
      --jq '.[] | select(.title | startswith(env.TITLE + " ")) | [.number, .title] | @tsv'
  )"
  if [ "$action" = "has-open" ]; then
    if [ -n "$open_issues" ]; then echo true; else echo false; fi
    exit 0
  fi
  if [ -z "$open_issues" ]; then
    echo "No incident is open."
    exit 0
  fi
  while IFS=$'\t' read -r number issue_title; do
    gh issue close "$number" --repo "${GITHUB_REPOSITORY}" --comment "$body"
    echo "Closed incident #${number}: ${issue_title}"
  done <<< "$open_issues"
  exit 0
fi

existing_issue="$(
  gh issue list \
    --repo "${GITHUB_REPOSITORY}" \
    --state open \
    --search "\"${title}\" in:title" \
    --json number \
    --jq '.[0].number // empty'
)"

if [ "$action" = "resolve" ]; then
  if [ -n "$existing_issue" ]; then
    gh issue close "$existing_issue" --repo "${GITHUB_REPOSITORY}" --comment "$body"
    echo "Closed incident #${existing_issue}."
  else
    echo "No incident is open."
  fi
elif [ -n "$existing_issue" ]; then
  gh issue comment "$existing_issue" --repo "${GITHUB_REPOSITORY}" --body "$body"
  echo "Updated incident #${existing_issue}."
else
  created_type="$(gh api --method POST "repos/${GITHUB_REPOSITORY}/issues" \
    -f type=Bug \
    -f title="$title" \
    -f body="$body" \
    -f 'labels[]=kind:ops' \
    -f 'labels[]=area:infrastructure' \
    --jq '.type | select(.is_enabled == true) | .name')"
  if [ "$created_type" != "Bug" ]; then
    echo "ISSUE_CREATION_TYPE_MISMATCH: expected enabled native Bug in create response." >&2
    exit 1
  fi
  echo "Created the incident."
fi
