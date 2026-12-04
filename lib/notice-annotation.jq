# What a served plan does to the build's notice annotations: for each context
# in `annotated`, `remove <context>`, or `annotate <style> <context>` followed by
# the body, which comes last since it runs to the end of the output. PR_GATED is the one notice whose
# plan skips jobs, so a skipped build should say why on the build page; the
# remove keeps a retry in the same build, after the gate cleared, from leaving
# that note on a build whose jobs now run. Every other code keeps only its log line.
#
# The message is escaped as HTML inside a `<p>`, which Markdown leaves raw, with
# Markdown's own characters escaped too and line breaks as `<br>` so no blank
# line can end the HTML block early.

def annotated:
  {
    PR_GATED: { style: "warning", context: "trunk-dynamic-ci-pr-gated" }
  };

def escaped:
  {
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
    "`": "&#96;", "*": "&#42;", "_": "&#95;", "[": "&#91;", "]": "&#93;",
    "~": "&#126;", "|": "&#124;", "\\": "&#92;", "\n": "<br>"
  } as $entity
  | gsub("\r\n?"; "\n")
  | split("")
  | map($entity[.] // .)
  | join("");

(.notice // {}) as $notice
| ($notice.message // "") as $message
| (if ($message | type) == "string" and $message != "" then $notice.code else null end) as $code
| [ annotated
  | to_entries[]
  | if .key == $code then
      "annotate \(.value.style) \(.value.context)\n<p><strong>Trunk Dynamic CI</strong></p>\n<p>\($message | escaped)</p>"
    else
      "remove \(.value.context)"
    end
  ]
| sort_by(startswith("annotate"))[]
