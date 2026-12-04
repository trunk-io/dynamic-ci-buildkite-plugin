import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePlan } from "./support/contract";
import { PLUGIN_ROOT, vendoredJqPath } from "./support/jq";

const actionsFor = (plan: unknown): string =>
  execFileSync(
    vendoredJqPath(),
    ["-r", "-f", join(PLUGIN_ROOT, "lib", "notice-annotation.jq")],
    { input: JSON.stringify(plan), encoding: "utf8" },
  );

const gated = (message: string) => ({
  jobs: [{ jobKey: "unit", run: false, summary: "held", signals: [] }],
  notice: { code: "PR_GATED", message },
});

describe("notice-annotation.jq", () => {
  it("annotates a PR_GATED plan as a warning under a stable context", () => {
    expect(actionsFor(gated("Jobs are skipped: held."))).toBe(
      [
        "annotate warning trunk-dynamic-ci-pr-gated",
        "<p><strong>Trunk Dynamic CI</strong></p>",
        "<p>Jobs are skipped: held.</p>",
        "",
      ].join("\n"),
    );
  });

  it("escapes the message as HTML and Markdown, and keeps its lines", () => {
    const actions = actionsFor(
      gated(
        "<img src=x onerror=alert(1)> & \"q\" 'a' *b* _i_ `c` [l](u) ~s~ a|b \\\r\n\nnext",
      ),
    );

    expect(actions.split("\n")[2]).toBe(
      "<p>&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot; &#39;a&#39; &#42;b&#42; &#95;i&#95; &#96;c&#96; &#91;l&#93;(u) &#126;s&#126; a&#124;b &#92;<br><br>next</p>",
    );
  });

  it("removes the gated annotation for any other notice", () => {
    expect(
      actionsFor({
        jobs: [],
        notice: { code: "REPO_NOT_ENABLED", message: "Every job will run." },
      }),
    ).toBe("remove trunk-dynamic-ci-pr-gated\n");
  });

  it("removes it for an unknown code, and for a plan with no notice", () => {
    expect(
      actionsFor({ jobs: [], notice: { code: "NEW_CODE", message: "New." } }),
    ).toBe("remove trunk-dynamic-ci-pr-gated\n");
    expect(actionsFor({ jobs: [] })).toBe("remove trunk-dynamic-ci-pr-gated\n");
  });

  it("does not annotate a PR_GATED notice with no message to show", () => {
    expect(actionsFor(gated(""))).toBe("remove trunk-dynamic-ci-pr-gated\n");
  });

  it("reads a PR_GATED plan the published contract accepts", () => {
    expect(() => parsePlan(gated("Jobs are skipped: held."))).not.toThrow();
  });
});
