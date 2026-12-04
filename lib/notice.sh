#!/usr/bin/env bash
# The plan's `notice`, surfaced to the build log.
#
# A plan that skips nothing looks identical from here whatever the reason, and
# the reason is something only the server knows. `notice` is how it says which,
# and without surfacing it a customer's first build reads as "the plugin did
# nothing" with no way to find out why.

DCI_ANNOTATE_SECONDS=5

# shellcheck source-path=SCRIPTDIR
# shellcheck source=timeout.sh
source "$(dirname "${BASH_SOURCE[0]}")/timeout.sh"

# Logs the plan's notice, if it carries one. Never fails: a plan with no notice
# is the ordinary case, and a malformed one must not break an upload.
dci_log_notice() {
    local jq_bin="$1" plan="$2" message
    message="$("${jq_bin}" -r '.notice.message // empty' <<<"${plan}" 2>/dev/null)" || return 0
    if [[ -n ${message} ]]; then
        echo "--- :trunk: ${message}" >&2
    fi
    dci_sync_notice_annotations "${jq_bin}" "${plan}"
    return 0
}

# A remove is quiet because "no such annotation" is its ordinary answer. Agent
# stdout goes to stderr: in filter mode stdout is the pipeline being uploaded.
dci_sync_notice_annotations() {
    local jq_bin="$1" plan="$2" actions line header body
    actions="$("${jq_bin}" -r -f "$(dirname "${BASH_SOURCE[0]}")/notice-annotation.jq" \
        <<<"${plan}" 2>/dev/null)" || return 0
    if [[ -z ${actions} ]] || ! command -v buildkite-agent >/dev/null 2>&1; then
        return 0
    fi
    while [[ ${actions} == "remove "* ]]; do
        line="${actions%%$'\n'*}"
        with_timeout "${DCI_ANNOTATE_SECONDS}" buildkite-agent annotation remove \
            --context "${line#remove }" </dev/null >/dev/null 2>&1 || true
        [[ ${actions} == *$'\n'* ]] || return 0
        actions="${actions#*$'\n'}"
    done
    [[ ${actions} == "annotate "* ]] || return 0
    header="${actions%%$'\n'*}"
    header="${header#annotate }"
    body="${actions#*$'\n'}"
    if ! with_timeout "${DCI_ANNOTATE_SECONDS}" buildkite-agent annotate \
        --style "${header%% *}" --context "${header#* }" <<<"${body}" >&2; then
        echo "    (Dynamic CI could not add this notice to the build page as an annotation.)" >&2
    fi
    return 0
}
