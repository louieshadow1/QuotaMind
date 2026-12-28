#!/usr/bin/env bash
set -eu
exec /bin/bash "$(dirname -- "$0")/start.sh" --desktop
