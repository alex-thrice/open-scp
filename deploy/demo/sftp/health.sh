#!/bin/sh
set -eu

test -s /run/demo-sftp-public/fingerprint
expected="$(cat /run/demo-sftp-public/fingerprint)"
actual="$(ssh-keyscan -t ed25519 -T 2 127.0.0.1 2>/dev/null | ssh-keygen -lf - -E sha256 | awk 'NR == 1 { print $2 }')"
test "$expected" = "$actual"
