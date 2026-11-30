#!/bin/bash
# Sourced by the docker scripts.
#
# On a Linux host the bind-mounted graph keeps real uids. A root container leaves
# root-owned files behind (.jobs/, .logs/, files in the auth volume) that the host
# user's hooks and CLIs then can't write, so session captures stop being queued.
# There the container runs as the host user, which owns the graph already.
# Docker Desktop (macOS, Windows) maps ownership itself, so it keeps root with only
# the DAC_OVERRIDE/FOWNER capabilities (see docker-start.sh).
# GRAPH_MEMORY_DOCKER_AS_HOST_USER=1|0 forces it on or off (tests; unusual setups).
DOCKER_AS_HOST_USER=()
case "${GRAPH_MEMORY_DOCKER_AS_HOST_USER:-auto}" in
  1|true) _as_host_user=1 ;;
  0|false) _as_host_user=0 ;;
  *) if [ "$(uname -s)" = "Linux" ] && [ "$(id -u)" != "0" ]; then _as_host_user=1; else _as_host_user=0; fi ;;
esac
if [ "$_as_host_user" = 1 ]; then
  GRAPH_MEMORY_HOST_UID="$(id -u)"
  GRAPH_MEMORY_HOST_GID="$(id -g)"
  DOCKER_AS_HOST_USER=(--user "$GRAPH_MEMORY_HOST_UID:$GRAPH_MEMORY_HOST_GID")
fi
unset _as_host_user

# Linux only: give the host user back the auth volume (a new named volume is
# root-owned) and, with a graph path, any files under it owned by uid 0 that an
# earlier root container or import left behind. No-op elsewhere.
docker_host_user_repair() {
  [ ${#DOCKER_AS_HOST_USER[@]} -gt 0 ] || return 0
  local graph="${1:-}"
  local mounts=(-v "$GRAPH_MEMORY_DOCKER_AUTH_VOLUME:/auth")
  local cmd="chown -R $GRAPH_MEMORY_HOST_UID:$GRAPH_MEMORY_HOST_GID /auth"
  if [ -n "$graph" ]; then
    mounts+=(-v "$graph:/graph")
    cmd="find /graph -xdev -uid 0 -exec chown -h $GRAPH_MEMORY_HOST_UID:$GRAPH_MEMORY_HOST_GID {} + ; $cmd"
  fi
  docker run --rm --network none --entrypoint sh "${mounts[@]}" "$GRAPH_MEMORY_DOCKER_IMAGE" -c "$cmd"
}
