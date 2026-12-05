#!/bin/sh
# The official Redis entrypoint still handles the data directory and drops privileges.
set -eu

if ! printf '%s' "${RELAYER_REDIS_PASSWORD:-}" | grep -Eq '^[a-f0-9]{64}$'; then
  echo 'redis: configure a 64-character lowercase hex Relayer password' >&2
  exit 78
fi
if ! printf '%s' "${RELAYER_REDIS_MAXMEMORY:-}" | grep -Eq '^[1-9][0-9]*(kb|mb|gb)?$'; then
  echo 'redis: configure a positive maxmemory value in bytes, kb, mb or gb' >&2
  exit 78
fi

umask 077
acl_dir=$(mktemp -d /run/tilcai-redis/acl.XXXXXX)
digest=$(printf '%s' "$RELAYER_REDIS_PASSWORD" | sha256sum)
unset RELAYER_REDIS_PASSWORD
{
  printf '%s\n' 'user default off'
  # The dedicated Redis contains only Relayer queues and repositories. Deny admin commands,
  # then add the client handshake and Lua commands used for queue operations explicitly.
  printf 'user relayer on #%s ~* &* -@all +@read +@write +@pubsub +@transaction -@admin -@dangerous +ping +hello +select +time +client|setname +client|setinfo +eval +evalsha +script|load +script|exists\n' "${digest%% *}"
} > "$acl_dir/users.acl"
chown redis:redis /run/tilcai-redis
chown -R redis:redis "$acl_dir"

exec /usr/local/bin/docker-entrypoint.sh redis-server \
  --aclfile "$acl_dir/users.acl" --protected-mode yes \
  --appendonly yes --appendfsync always --aof-load-truncated no --save 60 1 \
  --maxmemory "$RELAYER_REDIS_MAXMEMORY" --maxmemory-policy noeviction
