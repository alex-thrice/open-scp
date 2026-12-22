#!/bin/sh
case "$1" in
  --help) printf 'Usage: mv [-fi] SOURCE DEST\n' ;;
  -f|-i) exec /bin/busybox mv "$@" ;;
  *) exit 1 ;;
esac
