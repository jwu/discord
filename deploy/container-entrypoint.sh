#!/bin/sh
set -eu
umask 077

socat TCP4-LISTEN:18118,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/egress/connect.sock &
socat TCP4-LISTEN:3425,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/egress/magpie.sock &
exec proxychains4 -q -f /app/container-proxy.conf "$@"
