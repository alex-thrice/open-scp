#!/bin/sh
set -eu

port=${DEMO_PORT:-8787}
origin=https://openscp.localhost:$port
issuer=$origin/realms/openscp-demo
response=$(
  printf 'GET /realms/openscp-demo/.well-known/openid-configuration HTTP/1.1\r\nHost: openscp.localhost:%s\r\nConnection: close\r\n\r\n' "$port" |
    openssl s_client -connect "127.0.0.1:$port" -servername openscp.localhost \
      -verify_hostname openscp.localhost -verify_return_error -CAfile /demo-ca/ca.crt \
      -quiet -ignore_unexpected_eof 2>/dev/null
)
printf '%s\n' "$response" | grep -q '^HTTP/1.1 200 '
printf '%s\n' "$response" | grep -Fq "\"issuer\":\"$issuer\""
