#!/usr/bin/env bash
# Fails if the working tree or any commit (content, message, author) carries
# private data. Generic patterns live here; deployment-specific words (host
# names, domains, account names) go in a private file outside the repo, one
# extended regex per line, passed as LEAK_BLOCKLIST=/path/to/file.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

patterns=(
  '/home/[A-Za-z0-9_-]+'
  '(?-i)/Users/[A-Za-z0-9_-]+'
  '\b100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}\b'
  '\b192\.168\.[0-9]{1,3}\.[0-9]{1,3}\b'
  '\b10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\b'
  '\.ts\.net\b'
  '[A-Za-z0-9][A-Za-z0-9._%+-]*@(?!example\.(com|org)\b|users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
)
if [[ -n "${LEAK_BLOCKLIST:-}" ]]; then
  while IFS= read -r line; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    patterns+=("$line")
  done <"$LEAK_BLOCKLIST"
fi

# This file names the generic patterns themselves, so it is not scanned.
self='scripts/leak-scan.sh'
fail=0
for pat in "${patterns[@]}"; do
  if git grep --untracked -n -i -P -e "$pat" -- . ":(exclude)$self" ':(exclude)bun.lock'; then
    echo "leak-scan: working tree matches a blocked pattern" >&2
    fail=1
  fi
  git rev-parse -q --verify HEAD >/dev/null || continue
  if git log --all --format='%H %an <%ae> %cn <%ce>%n%B' | grep -i -P -e "$pat"; then
    echo "leak-scan: commit metadata matches a blocked pattern" >&2
    fail=1
  fi
  if git log --all -p --format= -- . ":(exclude)$self" ':(exclude)bun.lock' | grep -i -P -e "$pat" >/dev/null; then
    echo "leak-scan: history matches a blocked pattern (run: git log --all -p | grep -iP '<pattern>')" >&2
    fail=1
  fi
done

if command -v gitleaks >/dev/null; then
  gitleaks detect --no-banner --redact --no-git --source . || fail=1
  if git rev-parse -q --verify HEAD >/dev/null; then
    gitleaks detect --no-banner --redact --source . || fail=1
  fi
else
  echo "leak-scan: gitleaks not installed" >&2
  fail=1
fi
exit $fail
