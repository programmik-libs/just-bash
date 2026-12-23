/**
 * The shell's own stdout, stderr and stdin while a host streams them.
 *
 * Without a host listener every command's output is collected and returned
 * when the whole script finishes. With one (`ExecOptions.onOutput`), output
 * that reaches the shell's own stdout or stderr is handed over as soon as the
 * command that produced it finishes, and a `read` from the shell's own stdin
 * can wait for the host to supply more (`ExecOptions.readStdin`). That is what
 * an interactive program needs: its question must be visible before it waits
 * for the answer.
 *
 * A stream stays collected wherever bash itself would not write it to the
 * terminal: stdout of a pipeline stage before the last and of a command
 * substitution, both streams of a process substitution, and whatever a
 * redirection reroutes. Those scopes mark the stream captured while they run,
 * so a command streams its output only after its own redirections apply.
 */

import type { RedirectionNode } from "../ast/types.js";
import { decodedTextFromResult } from "../encoding.js";
import type { ExecResult, OutputListener } from "../types.js";
import type { InterpreterContext } from "./types.js";

/** Bit of `capturedOutput` for stdout. */
export const CAPTURE_STDOUT = 1;
/** Bit of `capturedOutput` for stderr. */
export const CAPTURE_STDERR = 2;
const CAPTURE_BOTH = CAPTURE_STDOUT | CAPTURE_STDERR;

/** The host listener and which streams written right now reach it. */
export interface TerminalStreams {
  listener: OutputListener;
  stdout: boolean;
  stderr: boolean;
}

/** Where output written right now goes, if any of it reaches the terminal. */
export function terminalStreams(
  ctx: InterpreterContext,
): TerminalStreams | undefined {
  const listener = ctx.state.streamOutput;
  const captured = ctx.state.capturedOutput ?? 0;
  if (!listener || captured === CAPTURE_BOTH) return undefined;
  return {
    listener,
    stdout: (captured & CAPTURE_STDOUT) === 0,
    stderr: (captured & CAPTURE_STDERR) === 0,
  };
}

/** Which of stdout and stderr `redirections` reroute. */
export function redirectedStreams(
  redirections: readonly RedirectionNode[] | undefined,
): number {
  let mask = 0;
  for (const redirection of redirections ?? []) {
    if (redirection.fdVariable) continue;
    switch (redirection.operator) {
      case "&>":
      case "&>>":
        mask |= CAPTURE_BOTH;
        break;
      case ">":
      case ">>":
      case ">|":
      case ">&":
        mask |= streamBit(redirection.fd ?? 1);
        break;
      default:
        // Input operators default to fd 0; one aimed at 1 or 2 still
        // replaces that stream.
        mask |= streamBit(redirection.fd ?? 0);
    }
  }
  return mask;
}

function streamBit(fd: number): number {
  if (fd === 1) return CAPTURE_STDOUT;
  if (fd === 2) return CAPTURE_STDERR;
  return 0;
}

/**
 * Collect the streams in `mask` while `run` executes instead of streaming
 * them, for a scope that sends them somewhere other than the terminal.
 */
export async function withCapturedOutput<T>(
  ctx: InterpreterContext,
  mask: number,
  run: () => Promise<T>,
): Promise<T> {
  const saved = ctx.state.capturedOutput ?? 0;
  if (!ctx.state.streamOutput || (saved | mask) === saved) return run();
  ctx.state.capturedOutput = saved | mask;
  try {
    return await run();
  } finally {
    ctx.state.capturedOutput = saved;
  }
}

/**
 * Hand a finished command's output to the terminal and return its result
 * without what was delivered, so no enclosing scope delivers it again.
 */
export function streamResult(
  ctx: InterpreterContext,
  result: ExecResult,
  terminal: TerminalStreams,
): ExecResult {
  const sendStdout = terminal.stdout && result.stdout !== "";
  const sendStderr = terminal.stderr && result.stderr !== "";
  if (!sendStdout && !sendStderr) return result;
  const accounted = ctx.executionScope.accountResult(result, "stream");
  const accounting = accounted.internalOutputAccounting ?? {
    stdout: 0,
    stderr: 0,
  };
  const remaining: ExecResult = { ...accounted };
  if (sendStdout) {
    terminal.listener("stdout", decodedTextFromResult(accounted));
    remaining.stdout = "";
    remaining.stdoutKind = undefined;
    remaining.stdoutEncoding = undefined;
  }
  if (sendStderr) {
    terminal.listener("stderr", accounted.stderr);
    remaining.stderr = "";
  }
  remaining.internalOutputAccounting = {
    stdout: sendStdout ? 0 : accounting.stdout,
    stderr: sendStderr ? 0 : accounting.stderr,
  };
  return remaining;
}

/**
 * Stop refilling stdin on demand while a scope reads another stream: a pipe,
 * a file or a here-document. Returns the function that undoes it.
 */
export function detachStdinReader(ctx: InterpreterContext): () => void {
  const reader = ctx.state.stdinReader;
  if (!reader) return () => {};
  ctx.state.stdinReader = undefined;
  return () => {
    ctx.state.stdinReader = reader;
  };
}
