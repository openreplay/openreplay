#!/bin/bash

# Builds the audit report worker image (Enterprise Edition only).
# Usage: IMAGE_TAG=latest DOCKER_REPO=myDockerHubID bash build.sh [ee]

exit_err() {
    err_code=$1
    if [[ $err_code != 0 ]]; then
        exit $err_code
    fi
}

cd "$(dirname "$0")" || exit 1
source ../../scripts/lib/_docker.sh
ARCH=${ARCH:-'amd64'}
if [[ $ARCH == 'amd64' ]]; then
    ARCH='linux/amd64'
elif [[ $ARCH = 'arm64' ]]; then
    ARCH='linux/arm64'
fi

git_sha=$(git rev-parse --short HEAD)
image_tag=${IMAGE_TAG:-$git_sha}
image=${DOCKER_REPO:-'local'}/${IMAGE_NAME:-'audits'}
chart="audits"

[[ $PATCH -eq 1 ]] && {
    image_tag="$(grep -ER ^.ppVersion ../../scripts/helmcharts/openreplay/charts/$chart | xargs | awk '{print $2}' | awk -F. -v OFS=. '{$NF += 1 ; print}')-ee"
}

which docker || {
    echo "Docker not installed, please install docker."
    exit 1
}

docker build -f ./Dockerfile --platform ${ARCH} --build-arg GIT_SHA=$git_sha -t ${image}:${image_tag} . || exit_err $?
[[ $PUSH_IMAGE -eq 1 ]] && {
    docker push ${image}:${image_tag}
}
[[ $SIGN_IMAGE -eq 1 ]] && {
    cosign sign --key $SIGN_KEY ${image}:${image_tag}
}
echo "audits docker build completed"
