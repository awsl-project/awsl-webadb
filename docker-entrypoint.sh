#!/bin/sh
set -eu

mkdir -p "${HOME}/.android"

if [ "${WEBADB_EXPOSE_ADB:-0}" = 1 ]; then
  adb -a -P "${ADB_SERVER_PORT:-5037}" nodaemon server &
else
  adb -P "${ADB_SERVER_PORT:-5037}" start-server
fi

exec ./awsl-webadb serve
