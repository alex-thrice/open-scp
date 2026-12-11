#!/bin/sh
set -eu

state=/var/lib/demo-sftp
key="$state/hostkeys/ed25519"
public=/run/demo-sftp-public
files="$state/jail/files"

install -d -m 755 "$state" "$state/jail" "$public" /run/sshd
install -d -m 700 "$state/hostkeys"
install -d -m 750 -o openscp-demo -g openscp-demo "$files"
if [ ! -s "$key" ]; then
    ssh-keygen -q -t ed25519 -N '' -f "$key"
fi

ssh-keygen -lf "$key" -E sha256 | awk 'NR == 1 { print $2 }' > "$public/fingerprint.tmp"
test -s "$public/fingerprint.tmp"
mv "$public/fingerprint.tmp" "$public/fingerprint"

if [ ! -e "$state/files-initialized" ]; then
    install -m 640 -o openscp-demo -g openscp-demo /demo-files/README.txt "$files/README.txt"
    install -d -m 750 -o openscp-demo -g openscp-demo "$files/Загрузки"
    touch "$state/files-initialized"
fi

exec /usr/sbin/sshd -D -e
