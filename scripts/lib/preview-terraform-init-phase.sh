#!/usr/bin/env bash
# Only emit a fixed progress label. Terraform diagnostics may contain credentials.
phase=not-reported
while IFS= read -r line || [[ -n "$line" ]]; do
  case "${line%$'\r'}" in
    "Initializing the backend...") phase=backend ;;
    "Initializing modules...") phase=modules ;;
    "Initializing provider plugins...") phase=provider-plugins ;;
  esac
done
printf '%s\n' "$phase"
