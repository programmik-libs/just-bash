/**
 * The shell's own stdout, stderr and stdin while a host streams them.
 *
 * Without a host listener every command's output is collected and returned
 * when the whole script finishes. With one (`ExecOptions.onOutput`), output
 * that reaches the shell's own stdout and stderr is handed over as soon as the
 * command that produced it finishes, and a `read` from the shell's own stdin
 * can wait for the host to supply more (`ExecOptions.readStdin`). That is what
 * an interactive program needs: its question must be visible before it waits
 * for the answer.
 *
 * Output stays collected wherever bash itself would not send it to the
 * terminal: pipeline stages before the last, command and process
 * substitution, and anything under a redirection of stdout or stderr. Those
 * scopes unset the listener while they run, so a command streams its output
 * only after its own redirections have been applied.
 */

import type { RedirectionNode } from "../ast/types.js";
import { decodedTextFromResult } from "../encoding.js";
import type { ExecResult, OutputListener } from "../types.js";
import type { InterpreterContext } from "./types.js";

/**
 * The listener for output produced right now, when that output reaches the
 * shell's own stdout and stderr.
 */
export function terminalOutput(
  ctx: InterpreterContext,
): OutputListener | undefined {
  if ((ctx.substitutionDepth ?? 0) > 0) return undefined;
  return ctx.state.streamOutput;
}

const INPUT_OPERATORS = new Set(["<", "<<", "<<-", "<<<", "<&"]);

/** Whether any of `redirections` reroutes stdout or stderr. */
export function redirectsOutput(
  redirections: readonly RedirectionNode[] | undefined,
): boolean {
  if (!redirections) return false;
  return redirections.some(
    (redirection) =>
      !INPUT_OPERATORS.has(redirection.operator) ||
      redirection.fd === 1 ||
      redirection.fd === 2,
  );
}

/**
 * Collect the output of `run` instead of streaming it, for a scope that
 * routes its output somewhere other than the terminal.
 */
export async function withCapturedOutput<T>(
  ctx: InterpreterContext,
  capture: boolean,
  run: () => Promise<T>,
): Promise<T> {
  const listener = ctx.state.streamOutput;
  if (!capture || !listener) return run();
  ctx.state.streamOutput = undefined;
  try {
    return await run();
  } finally {
    ctx.state.streamOutput = listener;
  }
}

/**
 * Hand a finished command's output to the terminal and return its result
 * without that output, so no enclosing scope delivers it a second time.
 */
export function streamResult(
  ctx: InterpreterContext,
  result: ExecResult,
  listener: OutputListener,
): ExecResult {
  if (!result.stdout && !result.stderr) return result;
  const accounted = ctx.executionScope.accountResult(result, "stream");
  const stdout = decodedTextFromResult(accounted);
  if (stdout) listener("stdout", stdout);
  if (accounted.stderr) listener("stderr", accounted.stderr);
  return {
    ...accounted,
    stdout: "",
    stderr: "",
    stdoutKind: undefined,
    stdoutEncoding: undefined,
    internalOutputAccounting: { stdout: 0, stderr: 0 },
  };
}

/**
 * Stop refilling stdin on demand while a scope reads another stream: a pipe,
 * a file or a here-document. Returns the function that undoes it.
 */
export function detachStdinReader(ctx: InterpreterContext): () => void {
  const source = ctx.state.stdinReader;
  if (!source) return () => {};
  ctx.state.stdinReader = undefined;
  return () => {
    ctx.state.stdinReader = source;
  };
}
