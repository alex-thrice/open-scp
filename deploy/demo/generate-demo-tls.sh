#!/bin/sh
set -eu
umask 077

mkdir -p /demo-ca /demo-tls

if [ -s /demo-tls/server.key ] &&
  openssl x509 -in /demo-tls/server.crt -checkend 0 -noout >/dev/null 2>&1 &&
  openssl verify -CAfile /demo-ca/ca.crt /demo-tls/server.crt >/dev/null 2>&1; then
  exit 0
fi

temp_dir=$(mktemp -d)
trap 'rm -rf "$temp_dir"' EXIT

openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc \
  -sha256 -days 365 -subj '/CN=OpenSCP Local Demo CA' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$temp_dir/ca.key" -out "$temp_dir/ca.crt"

openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc \
  -subj '/CN=openscp.localhost' -keyout "$temp_dir/server.key" -out "$temp_dir/server.csr"

cat > "$temp_dir/extensions" <<'EOF'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:openscp.localhost,DNS:admin.localhost,DNS:api.openscp.localhost,DNS:check.openscp.localhost
EOF

openssl x509 -req -in "$temp_dir/server.csr" -CA "$temp_dir/ca.crt" -CAkey "$temp_dir/ca.key" \
  -CAcreateserial -out "$temp_dir/server.crt" -days 365 -sha256 -extfile "$temp_dir/extensions"

cp "$temp_dir/server.key" /demo-tls/server.key
cp "$temp_dir/server.crt" /demo-tls/server.crt
cp "$temp_dir/ca.crt" /demo-ca/ca.crt
chmod 0600 /demo-tls/server.key
chmod 0644 /demo-tls/server.crt /demo-ca/ca.crt
