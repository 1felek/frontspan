#!/bin/bash -p
# Start with /bin/bash -p: Bash must not load the caller's BASH_ENV or functions.
set -eu
if [[ $- != *p* ]]; then
  printf '%s\n' 'Start the Studio UI launcher with /bin/bash -p' >&2
  exit 1
fi
if [[ -n ${NODE_OPTIONS+x} || -n ${NODE_PATH+x} || -n ${!DYLD_@} || -n ${!NAPI_RS_@} ]]; then
  printf '%s\n' 'Studio UI launcher refuses runtime or native binding overrides before starting Node' >&2
  exit 1
fi
version=${1-}
case "$version" in
  24.22.3|26.13.1) shift ;;
  *) printf '%s\n' 'Usage: /bin/bash -p packages/studio/scripts/build-ui.sh 24.22.3|26.13.1' >&2; exit 1 ;;
esac
if [[ ${HOME-} != /* ]]; then
  printf '%s\n' 'Studio UI launcher requires an absolute HOME for the pinned nvm installation' >&2
  exit 1
fi
node=$HOME/.nvm/versions/node/v$version/bin/node
if [[ ! -x $node ]]; then
  printf '%s\n' 'Studio UI launcher could not find the requested pinned nvm Node' >&2
  exit 1
fi
# Disable CDPATH lookup and use Bash's exec -c to start Node with no inherited environment.
unset CDPATH
cd -- "${BASH_SOURCE[0]%/*}/../../.."
exec -c "$node" --permission --allow-addons '--allow-fs-read=*' \
  --allow-fs-write=packages/studio/.cache '--allow-fs-write=packages/studio/.cache/*' \
  packages/studio/scripts/build-ui.mjs "$@"
