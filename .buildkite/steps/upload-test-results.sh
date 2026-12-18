#!/usr/bin/env bash
# GitHub's "latest" release and the prod channel.json still name 0.17.x; channel-1.json names 1.x.
set -euo pipefail

readonly junit_paths="${1:?usage: upload-test-results.sh <junit paths>}"
readonly releases=https://trunk.io/releases/analytics-cli/prod

version="$(curl -fsSL --retry 3 "${releases}/channel-1.json" | sed -n 's/.*"latest": *"\([^"]*\)".*/\1/p')"
: "${version:?could not read the latest 1.x version from channel-1.json}"

echo "--- :trunk: analytics-cli ${version}"
curl -fsSL --retry 3 "${releases}/${version}/trunk-analytics-cli-x86_64-unknown-linux.tar.gz" | tar -xz
chmod +x trunk-analytics-cli

TRUNK_API_TOKEN="${TRUNK_STAGING_V2_TEST_UPLOAD_TOKEN:?}" ./trunk-analytics-cli upload \
    --junit-paths "${junit_paths}" \
    --org-url-slug "${TRUNK_ORG_URL_SLUG:?}" \
    --test-collection-id "${TRUNK_TEST_COLLECTION_ID:?}"
