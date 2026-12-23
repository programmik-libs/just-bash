import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { ExecutionLimitError } from "./errors.js";

type Chunk = [stream: "stdout" | "stderr", data: string];

function recorder() {
  const chunks: Chunk[] = [];
  return {
    chunks,
    onOutput: (stream: "stdout" | "stderr", data: string) => {
      chunks.push([stream, data]);
    },
  };
}

describe("ExecOptions.onOutput", () => {
  it("delivers each command's output in order and keeps the full result", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec("echo a; echo b >&2; echo c", {
      onOutput,
    });
    expect(chunks).toEqual([
      ["stdout", "a\n"],
      ["stderr", "b\n"],
      ["stdout", "c\n"],
    ]);
    expect(result.stdout).toBe("a\nc\n");
    expect(result.stderr).toBe("b\n");
    expect(result.exitCode).toBe(0);
  });

  it("delivers output from inside loops, conditions and functions", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec(
      'greet() { echo "Привет, $1"; }\nfor n in Аня Борис; do if true; then greet "$n"; fi; done',
      { onOutput },
    );
    expect(chunks).toEqual([
      ["stdout", "Привет, Аня\n"],
      ["stdout", "Привет, Борис\n"],
    ]);
    expect(result.stdout).toBe("Привет, Аня\nПривет, Борис\n");
  });

  it("delivers a pipeline's output once, from its last stage", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec("echo a | tr a b; echo c", {
      onOutput,
    });
    expect(chunks).toEqual([
      ["stdout", "b\n"],
      ["stdout", "c\n"],
    ]);
    expect(result.stdout).toBe("b\nc\n");
  });

  it("keeps command substitution output captured", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec(
      'x=$(echo inner; echo note >&2); echo "got $x"',
      { onOutput },
    );
    expect(chunks).toEqual([
      ["stderr", "note\n"],
      ["stdout", "got inner\n"],
    ]);
    expect(result.stdout).toBe("got inner\n");
    expect(result.stderr).toBe("note\n");
  });

  it("does not deliver output that a redirection sends elsewhere", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec(
      [
        "{ echo a; echo b; } > group.txt",
        "f() { echo in-f; } > f.txt",
        "f",
        "echo hidden > /dev/null",
        "cat group.txt f.txt",
      ].join("\n"),
      { onOutput },
    );
    expect(chunks).toEqual([["stdout", "a\nb\nin-f\n"]]);
    expect(result.stdout).toBe("a\nb\nin-f\n");
  });

  it("delivers a group after its redirections apply", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec("{ echo a; echo b >&2; } 2>&1", {
      onOutput,
    });
    expect(chunks).toEqual([
      ["stdout", "a\n"],
      ["stdout", "b\n"],
    ]);
    expect(result.stdout).toBe("a\nb\n");
    expect(result.stderr).toBe("");
  });

  it("captures only the stream a redirection reroutes", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec(
      "{ echo out; echo err >&2; } 2>/dev/null; echo end",
      { onOutput },
    );
    expect(chunks).toEqual([
      ["stdout", "out\n"],
      ["stdout", "end\n"],
    ]);
    expect(result.stderr).toBe("");
  });

  it("delivers stderr of an earlier pipeline stage right away", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec(
      "{ echo err >&2; echo data; } | tr a-z A-Z",
      { onOutput },
    );
    expect(chunks).toEqual([
      ["stderr", "err\n"],
      ["stdout", "DATA\n"],
    ]);
    expect(result.stdout).toBe("DATA\n");
  });

  it("pipes stderr with |& instead of delivering it", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec(
      "{ echo err >&2; echo data; } |& tr a-z A-Z",
      { onOutput },
    );
    expect(chunks).toEqual([["stdout", "ERR\nDATA\n"]]);
    expect(result.stderr).toBe("");
  });

  it("respects a persistent exec redirection", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec("exec >out.txt; echo hidden", {
      onOutput,
    });
    expect(chunks).toEqual([]);
    expect(result.stdout).toBe("");
  });

  it("delivers errors the script continues after", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec("ecoh hi; echo after", { onOutput });
    expect(chunks).toEqual([
      ["stderr", "bash: ecoh: command not found\n"],
      ["stdout", "after\n"],
    ]);
    expect(result.exitCode).toBe(0);
  });

  it("delivers output written before exit", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec("echo a; exit 3; echo b", {
      onOutput,
    });
    expect(chunks).toEqual([["stdout", "a\n"]]);
    expect(result.stdout).toBe("a\n");
    expect(result.exitCode).toBe(3);
  });

  it("delivers a nested bash script's output as it runs", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec(
      "printf 'echo one\\necho two\\n' > s.sh; bash s.sh; echo after",
      { onOutput },
    );
    expect(chunks).toEqual([
      ["stdout", "one\n"],
      ["stdout", "two\n"],
      ["stdout", "after\n"],
    ]);
    expect(result.stdout).toBe("one\ntwo\nafter\n");
  });

  it("keeps a nested bash script captured under a pipe", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec(
      "printf 'echo one\\necho two\\n' > s.sh; bash s.sh | wc -l",
      { onOutput },
    );
    expect(chunks).toEqual([["stdout", "2\n"]]);
    expect(result.stdout).toBe("2\n");
  });

  it("delivers a syntax error found before anything runs", async () => {
    const { chunks, onOutput } = recorder();
    const result = await new Bash().exec("if true; then echo x", { onOutput });
    expect(chunks).toEqual([["stderr", result.stderr]]);
    expect(result.exitCode).toBe(2);
  });

  it("still enforces the output limit", async () => {
    const { chunks, onOutput } = recorder();
    const env = new Bash({ executionLimits: { maxOutputSize: 100 } });
    const result = await env.exec(
      "i=0; while [ $i -lt 50 ]; do echo 1234567890; i=$((i + 1)); done",
      { onOutput },
    );
    expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(result.stderr).toContain("total output size exceeded");
    const streamed = chunks
      .filter(([stream]) => stream === "stdout")
      .map(([, data]) => data)
      .join("");
    expect(streamed.length).toBeLessThanOrEqual(100);
    expect(result.stdout).toBe(streamed);
  });
});
