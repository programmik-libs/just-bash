import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";

type Chunk = [stream: "stdout" | "stderr", data: string];

/**
 * A terminal that types the given answers one by one and records the output
 * seen at the moment each answer was requested.
 */
function terminal(answers: Array<string | null>) {
  const chunks: Chunk[] = [];
  const seenBeforeAnswer: Chunk[][] = [];
  let next = 0;
  return {
    chunks,
    seenBeforeAnswer,
    requests: () => seenBeforeAnswer.length,
    onOutput: (stream: "stdout" | "stderr", data: string) => {
      chunks.push([stream, data]);
    },
    readStdin: async () => {
      seenBeforeAnswer.push([...chunks]);
      // Answer on a later turn, as a person at a keyboard would.
      await new Promise((resolve) => setTimeout(resolve, 1));
      return next < answers.length ? answers[next++] : null;
    },
  };
}

describe("ExecOptions.readStdin", () => {
  it("waits for the answer after showing the question", async () => {
    const term = terminal(["Аня\n"]);
    const result = await new Bash().exec(
      'echo "Как тебя зовут?"\nread name\necho "Привет, $name!"',
      term,
    );
    expect(term.seenBeforeAnswer).toEqual([[["stdout", "Как тебя зовут?\n"]]]);
    expect(result.stdout).toBe("Как тебя зовут?\nПривет, Аня!\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("shows the read -p prompt on stderr before waiting", async () => {
    const term = terminal(["Аня\n"]);
    const result = await new Bash().exec(
      'read -p "Как тебя зовут? " name\necho "Привет, $name!"',
      term,
    );
    expect(term.seenBeforeAnswer).toEqual([[["stderr", "Как тебя зовут? "]]]);
    expect(result.stdout).toBe("Привет, Аня!\n");
    expect(result.stderr).toBe("Как тебя зовут? ");
  });

  it("keeps a conversation going in a loop", async () => {
    const term = terminal(["привет\n", "пока\n"]);
    const result = await new Bash().exec(
      [
        "while true; do",
        '  read -p "> " line',
        '  [ "$line" = "пока" ] && break',
        '  echo "Ты сказал: $line"',
        "done",
        'echo "Пока!"',
      ].join("\n"),
      term,
    );
    expect(term.chunks).toEqual([
      ["stderr", "> "],
      ["stdout", "Ты сказал: привет\n"],
      ["stderr", "> "],
      ["stdout", "Пока!\n"],
    ]);
    expect(term.seenBeforeAnswer[1]).toEqual(term.chunks.slice(0, 3));
    expect(result.exitCode).toBe(0);
  });

  it("treats null as end of input", async () => {
    const term = terminal([null]);
    const result = await new Bash().exec(
      'if read x; then echo "got $x"; else echo "eof [$x]"; fi',
      term,
    );
    expect(result.stdout).toBe("eof []\n");
    expect(term.requests()).toBe(1);
  });

  it("keeps a partial line when input ends without a newline", async () => {
    const term = terminal(["Аня", null]);
    const result = await new Bash().exec('read x; echo "$? [$x]"', term);
    expect(result.stdout).toBe("1 [Аня]\n");
  });

  it("joins a line typed in several pieces", async () => {
    const term = terminal(["Ан", "я\n"]);
    const result = await new Bash().exec('read x; echo "[$x]"', term);
    expect(result.stdout).toBe("[Аня]\n");
    expect(term.requests()).toBe(2);
  });

  it("waits for -n and -N characters", async () => {
    const term = terminal(["д", "ом\n"]);
    const result = await new Bash().exec(
      'read -n 1 a; read -N 2 b; echo "[$a] [$b]"',
      term,
    );
    expect(result.stdout).toBe("[д] [ом]\n");
  });

  it("uses the stdin given up front first", async () => {
    const term = terminal(["b\n"]);
    const result = await new Bash().exec('read x; read y; echo "$x $y"', {
      ...term,
      stdin: "a\n",
    });
    expect(result.stdout).toBe("a b\n");
    expect(term.requests()).toBe(1);
  });

  it("never asks for input a pipe, a file or a here-document supplies", async () => {
    const term = terminal(["typed\n"]);
    const result = await new Bash().exec(
      [
        "echo hi | read a",
        "true | read b",
        "read c < /dev/null",
        'read d <<< ""',
        "while read e; do :; done < /dev/null",
        "{ read f; } < /dev/null",
        "( read g ) < /dev/null",
        'eval "read h" < /dev/null',
        "echo done",
      ].join("\n"),
      term,
    );
    expect(result.stdout).toBe("done\n");
    expect(term.seenBeforeAnswer).toEqual([]);
  });

  it("does not show the prompt without a terminal", async () => {
    const result = await new Bash().exec('read -p "Q? " x; echo "[$x]"', {
      stdin: "a\n",
    });
    expect(result.stdout).toBe("[a]\n");
    expect(result.stderr).toBe("");
  });

  it("reads the terminal from a nested bash script", async () => {
    const term = terminal(["Аня\n"]);
    const result = await new Bash().exec(
      'printf \'read -p "Имя? " n\\necho "Привет, $n"\\n\' > ask.sh\nbash ask.sh\necho конец',
      term,
    );
    expect(term.chunks).toEqual([
      ["stderr", "Имя? "],
      ["stdout", "Привет, Аня\n"],
      ["stdout", "конец\n"],
    ]);
    expect(result.stdout).toBe("Привет, Аня\nконец\n");
  });

  it("reads the terminal inside command substitution", async () => {
    const term = terminal(["Аня\n"]);
    const result = await new Bash().exec(
      'x=$(read y; echo "[$y]"); echo "$x"',
      term,
    );
    expect(result.stdout).toBe("[Аня]\n");
  });

  it("shows a prompt asked from inside command substitution", async () => {
    const term = terminal(["Аня\n"]);
    const result = await new Bash().exec(
      'ask() { read -p "$1 " reply; echo "$reply"; }\nname=$(ask "Как тебя зовут?")\necho "Привет, $name!"',
      term,
    );
    expect(term.seenBeforeAnswer).toEqual([[["stderr", "Как тебя зовут? "]]]);
    expect(result.stdout).toBe("Привет, Аня!\n");
    expect(result.stderr).toBe("Как тебя зовут? ");
  });

  it("keeps the prompt hidden when stderr is redirected away", async () => {
    const term = terminal(["Аня\n"]);
    const result = await new Bash().exec(
      'read -p "Имя? " n 2>/dev/null; echo "[$n]"',
      term,
    );
    expect(term.seenBeforeAnswer).toEqual([[]]);
    expect(result.stdout).toBe("[Аня]\n");
    expect(result.stderr).toBe("");
  });

  it("stops when aborted while waiting", async () => {
    const controller = new AbortController();
    const result = await new Bash().exec("read x; echo never", {
      signal: controller.signal,
      readStdin: async () => {
        controller.abort();
        return "late\n";
      },
    });
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(124);
  });
});
