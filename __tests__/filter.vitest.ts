import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { type CiPlan, parsePlanRequest } from "./support/contract";
import { annotatingAgent, fakeAgentPath } from "./support/agent";
import { runFilter } from "./support/filter";
import { PLUGIN_ROOT } from "./support/jq";
import {
  AGENT_ENV,
  type CapturedRequest,
  withPlanServer,
} from "./support/plan-server";

const execFileAsync = promisify(execFile);

const PIPELINE = {
  steps: [
    { key: "unit", label: "Unit", command: "make test" },
    { key: "e2e", label: "E2E", command: "make e2e" },
    { key: "downstream", label: "Trigger", trigger: "core" },
  ],
};

const PLAN = {
  jobs: [
    { jobKey: "unit", run: false, summary: "passed 40/40", signals: [] },
    { jobKey: "e2e", run: true, summary: "paths changed", signals: [] },
    { jobKey: "downstream", run: false, summary: "would skip", signals: [] },
  ],
};

describe("filter mode", () => {
  it("marks the planned steps and writes the pipeline to stdout", async () => {
    const captured: { received?: unknown } = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stdout } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
      });

      expect(JSON.parse(stdout)).toEqual({
        steps: [
          {
            key: "unit",
            label: "Unit",
            command: "make test",
            skip: "Trunk Dynamic CI: passed 40/40",
          },
          { key: "e2e", label: "E2E", command: "make e2e" },
          // Planned as a skip and refused anyway: a trigger step's outcome is
          // in the build it launches.
          { key: "downstream", label: "Trigger", trigger: "core" },
        ],
      });
    });

    // The request the filter actually made, against the engine's own schema.
    expect(() => parsePlanRequest(captured.received)).not.toThrow();
  });

  it("does not ask for a verdict on a trigger step", async () => {
    const captured: { received?: unknown } = {};

    await withPlanServer(PLAN, captured, async (address) => {
      await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
      });
    });

    const request = parsePlanRequest(captured.received);
    expect(request.jobKeys).toEqual(["unit", "e2e"]);
  });

  it("prints the plan's notice when it carries one", async () => {
    const captured: CapturedRequest = {};
    const plan = {
      jobs: [],
      notice: {
        code: "REPO_NOT_ENABLED",
        message:
          "Every job will run: Dynamic CI is turned off for this repository.",
      },
    };

    await withPlanServer(plan, captured, async (address) => {
      const { stderr } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
      });

      expect(stderr).toContain("turned off for this repository");
    });
  });

  describe("the PR_GATED annotation", () => {
    const GATED_PLAN: CiPlan = {
      jobs: [
        { jobKey: "unit", run: false, summary: "held by a gate", signals: [] },
        { jobKey: "e2e", run: false, summary: "held by a gate", signals: [] },
      ],
      notice: {
        code: "PR_GATED",
        message:
          "Jobs are skipped: the Draft PR gate holds this pull request until it is ready for review.",
      },
    };
    const GATED_PIPELINE = {
      steps: [
        {
          key: "unit",
          label: "Unit",
          command: "make test",
          skip: "Trunk Dynamic CI: held by a gate",
        },
        {
          key: "e2e",
          label: "E2E",
          command: "make e2e",
          skip: "Trunk Dynamic CI: held by a gate",
        },
        { key: "downstream", label: "Trigger", trigger: "core" },
      ],
    };
    const ANNOTATE = [
      "annotate",
      "--style",
      "warning",
      "--context",
      "trunk-dynamic-ci-pr-gated",
    ];
    const REMOVE = [
      "annotation",
      "remove",
      "--context",
      "trunk-dynamic-ci-pr-gated",
    ];

    const filterWith = async (plan: CiPlan, path: string) => {
      let result = { stdout: "", stderr: "" };
      await withPlanServer(plan, {}, async (address) => {
        result = await runFilter(JSON.stringify(PIPELINE), {
          TRUNK_PUBLIC_API_ADDRESS: address,
          PATH: path,
        });
      });
      return result;
    };

    it("annotates the build and still logs the notice and applies the plan", async () => {
      const agent = annotatingAgent();

      const { stdout, stderr } = await filterWith(GATED_PLAN, agent.path);

      expect(agent.calls()).toEqual([
        {
          args: ANNOTATE,
          stdin:
            "<p><strong>Trunk Dynamic CI</strong></p>\n<p>Jobs are skipped: the Draft PR gate holds this pull request until it is ready for review.</p>\n",
        },
      ]);
      expect(stderr).toContain("--- :trunk: Jobs are skipped");
      expect(JSON.parse(stdout)).toEqual(GATED_PIPELINE);
    });

    it("removes it when a later plan in the same build is not gated", async () => {
      const agent = annotatingAgent();

      await filterWith(GATED_PLAN, agent.path);
      await filterWith(PLAN, agent.path);

      expect(agent.calls().map((call) => call.args)).toEqual([
        ANNOTATE,
        REMOVE,
      ]);
    });

    it("only removes it for another notice, which keeps its log line", async () => {
      const agent = annotatingAgent();
      const plan: CiPlan = {
        jobs: [],
        notice: {
          code: "REPO_NOT_ENABLED",
          message:
            "Every job will run: Dynamic CI is turned off for this repository.",
        },
      };

      const { stdout, stderr } = await filterWith(plan, agent.path);

      expect(agent.calls().map((call) => call.args)).toEqual([REMOVE]);
      expect(stderr).toContain(
        "--- :trunk: Every job will run: Dynamic CI is turned off for this repository.",
      );
      expect(JSON.parse(stdout)).toEqual(PIPELINE);
    });

    it("applies the plan when the annotation cannot be added", async () => {
      const agent = annotatingAgent(1);

      const { stdout, stderr } = await filterWith(GATED_PLAN, agent.path);

      expect(agent.calls()).toHaveLength(1);
      expect(stderr).toContain("could not add this notice");
      expect(JSON.parse(stdout)).toEqual(GATED_PIPELINE);
    });

    it("applies the plan, saying nothing, when the remove fails", async () => {
      const agent = annotatingAgent(1);

      const { stdout, stderr } = await filterWith(PLAN, agent.path);

      expect(agent.calls().map((call) => call.args)).toEqual([REMOVE]);
      expect(stderr).not.toContain("annotation");
      expect(JSON.parse(stdout)).toEqual({
        steps: [
          {
            key: "unit",
            label: "Unit",
            command: "make test",
            skip: "Trunk Dynamic CI: passed 40/40",
          },
          { key: "e2e", label: "E2E", command: "make e2e" },
          { key: "downstream", label: "Trigger", trigger: "core" },
        ],
      });
    });
  });

  // stdout is the data channel. If any message reached it, the customer's
  // `pipeline upload` would receive a corrupt pipeline.
  it("puts nothing but the pipeline on stdout", async () => {
    const captured: { received?: unknown } = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stdout } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
      });

      expect(() => {
        JSON.parse(stdout);
      }).not.toThrow();
    });
  });

  // The reason the input is buffered to a file rather than a shell variable:
  // command substitution strips trailing newlines, and "replays your exact
  // bytes" then quietly stops being true.
  it("replays the input byte for byte when the plan call fails", async () => {
    const yaml = "# a comment\nsteps:\n  - key: unit\n    command: make test\n";

    const { stdout } = await runFilter(yaml, {
      TRUNK_PUBLIC_API_ADDRESS: "http://127.0.0.1:1",
    });

    expect(stdout).toBe(yaml);
  });

  it("replays the input when there is no token to call with", async () => {
    const json = JSON.stringify(PIPELINE);

    const { stdout } = await runFilter(json, { TRUNK_TOKEN: "" });

    expect(stdout).toBe(json);
  });

  it("replays the input when no step has a key", async () => {
    const json = JSON.stringify({ steps: [{ command: "make test" }] });

    const { stdout } = await runFilter(json);

    expect(stdout).toBe(json);
  });
});

describe("Run Before Queue's dispatch id", () => {
  const DISPATCH_ID = "3f9d2c1e-7a4b-4e8f-9c2d-5b6a7e8f9a0b";

  it("sends it on the plan request and passes it to each trigger step's build", async () => {
    const captured: { received?: unknown } = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stdout } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
        TRUNK_RBQ_DISPATCH_ID: DISPATCH_ID,
      });

      expect(JSON.parse(stdout)).toEqual({
        steps: [
          {
            key: "unit",
            label: "Unit",
            command: "make test",
            skip: "Trunk Dynamic CI: passed 40/40",
          },
          { key: "e2e", label: "E2E", command: "make e2e" },
          {
            key: "downstream",
            label: "Trigger",
            trigger: "core",
            build: { env: { TRUNK_RBQ_DISPATCH_ID: DISPATCH_ID } },
          },
        ],
      });
    });

    expect(captured.received).toHaveProperty("rbqDispatchId", DISPATCH_ID);
  });

  it("leaves trigger steps and the request without it when unset", async () => {
    const captured: { received?: unknown } = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stdout } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
      });

      const { steps } = JSON.parse(stdout) as typeof PIPELINE;
      expect(steps[2]).toEqual({
        key: "downstream",
        label: "Trigger",
        trigger: "core",
      });
    });

    expect(captured.received).not.toHaveProperty("rbqDispatchId");
  });

  // A pipeline of nothing but trigger steps asks Trunk about nothing, and is
  // exactly where the child builds need the id.
  it("passes it to trigger steps when no step has a key", async () => {
    const { stdout } = await runFilter(
      JSON.stringify({ steps: [{ trigger: "core" }] }),
      { TRUNK_RBQ_DISPATCH_ID: DISPATCH_ID },
    );

    expect(JSON.parse(stdout)).toEqual({
      steps: [
        {
          trigger: "core",
          build: { env: { TRUNK_RBQ_DISPATCH_ID: DISPATCH_ID } },
        },
      ],
    });
  });

  it("passes it to trigger steps when the plan call fails", async () => {
    const { stdout } = await runFilter(JSON.stringify(PIPELINE), {
      TRUNK_PUBLIC_API_ADDRESS: "http://127.0.0.1:1",
      TRUNK_RBQ_DISPATCH_ID: DISPATCH_ID,
    });

    expect(JSON.parse(stdout)).toEqual({
      steps: [
        PIPELINE.steps[0],
        PIPELINE.steps[1],
        {
          ...PIPELINE.steps[2],
          build: { env: { TRUNK_RBQ_DISPATCH_ID: DISPATCH_ID } },
        },
      ],
    });
  });

  it("replays the input byte for byte when the plan call fails and it is unset", async () => {
    const json = `${JSON.stringify(PIPELINE, null, 2)}\n`;

    const { stdout } = await runFilter(json, {
      TRUNK_PUBLIC_API_ADDRESS: "http://127.0.0.1:1",
    });

    expect(stdout).toBe(json);
  });

  it("replays an unreadable pipeline and says the id was not passed down", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dci-agent-"));
    writeFileSync(
      join(dir, "buildkite-agent"),
      "#!/usr/bin/env bash\nexit 1\n",
      {
        mode: 0o755,
      },
    );
    const yaml = "steps:\n  - trigger: core\n";

    const { stdout, stderr } = await runFilter(yaml, {
      PATH: `${dir}:${process.env["PATH"] ?? ""}`,
      TRUNK_RBQ_DISPATCH_ID: DISPATCH_ID,
    });

    expect(stdout).toBe(yaml);
    expect(stderr).toContain(
      "could not pass TRUNK_RBQ_DISPATCH_ID to trigger steps",
    );
  });
});

describe("the summary of what was marked", () => {
  const LONG = "passed on the last 40 runs; no correlated paths changed here";

  const summaryFor = async (
    pipeline: unknown,
    plan: CiPlan,
  ): Promise<string> => {
    const captured: CapturedRequest = {};
    let stderr = "";

    await withPlanServer(plan, captured, async (address) => {
      ({ stderr } = await runFilter(JSON.stringify(pipeline), {
        TRUNK_PUBLIC_API_ADDRESS: address,
      }));
    });

    return stderr;
  };

  it("names each step it marked, with the reason", async () => {
    const stderr = await summaryFor(PIPELINE, {
      jobs: [
        { jobKey: "unit", run: false, summary: LONG, signals: [] },
        { jobKey: "e2e", run: true, summary: "paths changed", signals: [] },
      ],
    });

    expect(stderr).toContain("marked 1 step(s) to skip");
    expect(stderr).toContain(`unit — ${LONG}`);
  });

  // The `skip:` attribute is capped at 70 characters, so the reason in the
  // Buildkite UI is truncated. The log is the place the whole of it survives.
  it("logs the untruncated summary, not the 70-character skip value", async () => {
    const stderr = await summaryFor(PIPELINE, {
      jobs: [{ jobKey: "unit", run: false, summary: LONG, signals: [] }],
    });

    expect(LONG.length).toBeGreaterThan(70 - "Trunk Dynamic CI: ".length);
    expect(stderr).toContain(LONG);
  });

  it("does not name a step the mutation declined to mark", async () => {
    const stderr = await summaryFor(PIPELINE, PLAN);

    expect(stderr).toContain("marked 1 step(s) to skip");
    expect(stderr).not.toContain("downstream");
  });

  it("does not name a step that carried the customer's own skip", async () => {
    const stderr = await summaryFor(
      { steps: [{ key: "held", command: "make x", skip: "mine" }] },
      { jobs: [{ jobKey: "held", run: false, summary: "would", signals: [] }] },
    );

    expect(stderr).toContain("marked no steps to skip");
    expect(stderr).not.toContain("held");
  });

  it("caps a long list rather than burying the rest of the log", async () => {
    const keys = Array.from({ length: 30 }, (_, i) => `step-${String(i)}`);
    const stderr = await summaryFor(
      { steps: keys.map((key) => ({ key, command: "make x" })) },
      {
        jobs: keys.map((jobKey) => ({
          jobKey,
          run: false,
          summary: "no correlated paths changed",
          signals: [],
        })),
      },
    );

    expect(stderr).toContain("marked 30 step(s) to skip");
    expect(stderr).toContain("step-24 —");
    expect(stderr).not.toContain("step-25 —");
    expect(stderr).toContain("… and 5 more");
  });

  it("keeps the summary off stdout", async () => {
    const captured: CapturedRequest = {};
    let stdout = "";

    await withPlanServer(PLAN, captured, async (address) => {
      ({ stdout } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
      }));
    });

    expect(stdout).not.toContain("marked");
    expect(() => {
      JSON.parse(stdout);
    }).not.toThrow();
  });
});

describe("the interpolation warning", () => {
  const YAML = "steps:\n  - key: unit\n    command: make test\n";
  const NOTHING_TO_LOSE = { steps: [{ key: "unit", command: "make test" }] };
  const AT_STAKE = { steps: [{ key: "unit", command: "echo $$FX_INNER" }] };

  const renderAs = async (
    rendered: unknown,
    command: string,
  ): Promise<string> => {
    const captured: CapturedRequest = {};
    let stderr = "";

    await withPlanServer(PLAN, captured, async (address) => {
      ({ stderr } = await runFilter(YAML, {
        TRUNK_PUBLIC_API_ADDRESS: address,
        PATH: fakeAgentPath(rendered),
        BUILDKITE_COMMAND: command,
      }));
    });

    return stderr;
  };

  const PIPED =
    "cat p.yml | trunk-dynamic-ci-filter | buildkite-agent pipeline upload";

  it("says nothing when the pipeline has nothing to interpolate", async () => {
    expect(await renderAs(NOTHING_TO_LOSE, PIPED)).not.toContain(
      "interpolation",
    );
  });

  it("says nothing when the command is visible and does not pass the flag", async () => {
    expect(await renderAs(AT_STAKE, PIPED)).not.toContain("interpolation");
  });

  it("names the mistake when the command actually passes the flag", async () => {
    expect(await renderAs(AT_STAKE, `${PIPED} --no-interpolation`)).toContain(
      "remove --no-interpolation",
    );
  });

  it("falls back to the advisory when it cannot see the command", async () => {
    expect(await renderAs(AT_STAKE, "")).toContain(
      "must NOT pass --no-interpolation",
    );
  });

  it("still filters the pipeline on the YAML path", async () => {
    const captured: CapturedRequest = {};
    let stdout = "";

    await withPlanServer(PLAN, captured, async (address) => {
      ({ stdout } = await runFilter(YAML, {
        TRUNK_PUBLIC_API_ADDRESS: address,
        PATH: fakeAgentPath(NOTHING_TO_LOSE),
      }));
    });

    expect(JSON.parse(stdout)).toEqual({
      steps: [
        {
          key: "unit",
          command: "make test",
          skip: "Trunk Dynamic CI: passed 40/40",
        },
      ],
    });
  });
});

describe("the only-keys option", () => {
  it("asks about only the named keys", async () => {
    const captured: CapturedRequest = {};

    await withPlanServer(PLAN, captured, async (address) => {
      await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
        BUILDKITE_PLUGIN_DYNAMIC_CI_ONLY_KEYS: "unit",
      });
    });

    const request = parsePlanRequest(captured.received);
    expect(request.jobKeys).toEqual(["unit"]);
  });

  it("skips the named step and leaves the rest alone", async () => {
    const captured: CapturedRequest = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stdout } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
        BUILDKITE_PLUGIN_DYNAMIC_CI_ONLY_KEYS: "unit",
      });

      expect(JSON.parse(stdout)).toEqual({
        steps: [
          {
            key: "unit",
            label: "Unit",
            command: "make test",
            skip: "Trunk Dynamic CI: passed 40/40",
          },
          { key: "e2e", label: "E2E", command: "make e2e" },
          { key: "downstream", label: "Trigger", trigger: "core" },
        ],
      });
    });
  });

  it("never decides about a step in exclude-keys", async () => {
    const captured: CapturedRequest = {};

    const scoped = {
      jobs: [
        { jobKey: "e2e", run: true, summary: "paths changed", signals: [] },
      ],
    };

    await withPlanServer(scoped, captured, async (address) => {
      const { stdout } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
        BUILDKITE_PLUGIN_DYNAMIC_CI_EXCLUDE_KEYS: "unit",
      });

      expect(JSON.parse(stdout)).toEqual(PIPELINE);
    });

    const request = parsePlanRequest(captured.received);
    expect(request.jobKeys).toEqual(["e2e"]);
  });

  it("says the lists left nothing, not that no step has a key", async () => {
    const { stdout, stderr } = await runFilter(JSON.stringify(PIPELINE), {
      BUILDKITE_PLUGIN_DYNAMIC_CI_ONLY_KEYS: "renamed-last-week",
    });

    expect(stderr).toContain("no step left to consider");
    expect(stderr).toContain("renamed-last-week");
    expect(stderr).toContain("exclude-keys: <unset>");
    expect(stderr).not.toContain("found no step with a key");
    expect(JSON.parse(stdout)).toEqual(PIPELINE);
  });

  it("skips nothing and says so when exclude-keys covers every step", async () => {
    const { stdout, stderr } = await runFilter(JSON.stringify(PIPELINE), {
      BUILDKITE_PLUGIN_DYNAMIC_CI_EXCLUDE_KEYS: "unit,e2e",
    });

    expect(stderr).toContain("no step left to consider");
    expect(stderr).toContain("exclude-keys: unit,e2e");
    expect(JSON.parse(stdout)).toEqual(PIPELINE);
  });
});

describe("the debug option", () => {
  it("prints nothing extra when it is off", async () => {
    const captured: CapturedRequest = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stderr } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
      });

      expect(stderr).not.toContain("debug ·");
    });
  });

  it("prints the requested keys, the request body and the plan", async () => {
    const captured: CapturedRequest = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stderr } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
        BUILDKITE_PLUGIN_DYNAMIC_CI_DEBUG: "true",
      });

      expect(stderr).toContain("debug · requested step keys");
      expect(stderr).toContain("debug · request body");
      expect(stderr).toContain("debug · plan");
      // The values, not just the headings.
      expect(stderr).toContain('"unit"');
      expect(stderr).toContain("passed 40/40");
      expect(stderr).toContain("trunk2-pr");
    });
  });

  it("keeps stdout carrying nothing but the pipeline", async () => {
    const captured: CapturedRequest = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stdout } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
        BUILDKITE_PLUGIN_DYNAMIC_CI_DEBUG: "true",
      });

      expect(JSON.parse(stdout)).toEqual({
        steps: [
          {
            key: "unit",
            label: "Unit",
            command: "make test",
            skip: "Trunk Dynamic CI: passed 40/40",
          },
          { key: "e2e", label: "E2E", command: "make e2e" },
          { key: "downstream", label: "Trigger", trigger: "core" },
        ],
      });
    });
  });

  it("stays off for any value that is not the string true", async () => {
    const captured: CapturedRequest = {};

    await withPlanServer(PLAN, captured, async (address) => {
      const { stderr } = await runFilter(JSON.stringify(PIPELINE), {
        TRUNK_PUBLIC_API_ADDRESS: address,
        BUILDKITE_PLUGIN_DYNAMIC_CI_DEBUG: "1",
      });

      expect(stderr).not.toContain("debug ·");
    });
  });
});

describe("the environment hook", () => {
  const inHook = async (
    mode: string,
    script: string,
  ): Promise<{ stdout: string; status: number }> => {
    const full = `source "${join(PLUGIN_ROOT, "hooks/environment")}"; ${script}`;
    try {
      const { stdout } = await execFileAsync("bash", ["-c", full], {
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"] ?? "",
          BUILDKITE_PLUGIN_DYNAMIC_CI_MODE: mode,
        },
      });
      return { stdout, status: 0 };
    } catch (error) {
      const failure: unknown = error;
      if (
        typeof failure !== "object" ||
        failure === null ||
        !("code" in failure)
      ) {
        throw error;
      }
      return { stdout: "", status: Number(failure.code) };
    }
  };

  it("puts trunk-dynamic-ci-filter on PATH in filter mode", async () => {
    const { stdout, status } = await inHook(
      "filter",
      "command -v trunk-dynamic-ci-filter",
    );

    expect(status).toBe(0);
    expect(stdout.trim()).toBe(
      join(PLUGIN_ROOT, "bin/trunk-dynamic-ci-filter"),
    );
  });

  it("filters a pipeline when invoked by name", async () => {
    const { stdout, status } = await inHook(
      "filter",
      `printf '%s' '${JSON.stringify(PIPELINE)}' | trunk-dynamic-ci-filter`,
    );

    expect(status).toBe(0);
    // No token configured, so it fails open — replaying the input exactly.
    expect(JSON.parse(stdout)).toEqual(PIPELINE);
  });

  it("does not touch PATH in the other modes", async () => {
    const { status } = await inHook(
      "step",
      "command -v trunk-dynamic-ci-filter",
    );

    expect(status).not.toBe(0);
  });
});

describe("the command hand-back", () => {
  const runHook = (
    env: Readonly<Record<string, string>>,
  ): { stdout: string; status: number } => {
    try {
      const stdout = execFileSync(join(PLUGIN_ROOT, "hooks/command"), {
        encoding: "utf8",
        env: { PATH: process.env["PATH"] ?? "", ...AGENT_ENV, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { stdout, status: 0 };
    } catch (error) {
      const failure: unknown = error;
      if (
        typeof failure !== "object" ||
        failure === null ||
        !("status" in failure)
      ) {
        throw error;
      }
      return { stdout: "", status: Number(failure.status) };
    }
  };

  // Buildkite dispatches to a plugin's command hook by the file's existence, not
  // by our mode option — so shipping one for step mode means filter mode gets it
  // too, and has to exec the step's own command back.
  it("runs the customer's command in filter mode", () => {
    const { stdout, status } = runHook({
      BUILDKITE_PLUGIN_DYNAMIC_CI_MODE: "filter",
      BUILDKITE_COMMAND: "echo hello",
    });

    expect(status).toBe(0);
    expect(stdout.trim()).toBe("hello");
  });

  it("honours the agent's shell flags, so a failing line still fails", () => {
    const { status } = runHook({
      BUILDKITE_PLUGIN_DYNAMIC_CI_MODE: "filter",
      BUILDKITE_COMMAND: "false\necho reached",
    });

    expect(status).not.toBe(0);
  });

  it("does nothing for a step that has no command", () => {
    const { status } = runHook({
      BUILDKITE_PLUGIN_DYNAMIC_CI_MODE: "filter",
      BUILDKITE_COMMAND: "",
    });

    expect(status).toBe(0);
  });
});
