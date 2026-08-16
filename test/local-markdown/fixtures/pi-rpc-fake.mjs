/**
 * Fake `pi --mode rpc` daemon for tests. Speaks the JSONL subset the
 * PiRpcClient uses: new_session / set_thinking_level / prompt /
 * get_last_assistant_text / abort. Deliberately framed with LF-only semantics
 * (manual 0x0a buffer split), and the get_last_assistant_text response is
 * written in two chunks so tests exercise the client's buffering.
 *
 * Behaviors (--behavior):
 * - normal:        settle after every prompt; answer from --answer
 * - never-settle:  accept prompts but never emit agent_settled
 * - crash-on-prompt:  exit(1) when a prompt arrives
 * - crash-once:    exit(1) on the first prompt (--crash-marker), settle after
 * --abort-marker:  file written when an abort command is received
 */
import { existsSync, writeFileSync } from "node:fs";

function parseArgv() {
  const args = process.argv.slice(2);
  const get = (name) => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? undefined : args[index + 1];
  };
  return {
    abortMarker: get("abort-marker"),
    answer: get("answer") ?? "",
    behavior: get("behavior") ?? "normal",
    crashMarker: get("crash-marker"),
    promptMarker: get("prompt-marker"),
    thinkingMarker: get("thinking-marker"),
  };
}

const config = parseArgv();

const encoder = new TextEncoder();
function writeLine(object) {
  // U+2028/U+2029 must survive inside the JSON string (JSON.stringify leaves
  // them raw — legal JSON) and the client must not split on them.
  const line = `${JSON.stringify(object)}\n`;
  const bytes = encoder.encode(line);
  const split = Math.floor(bytes.length / 2);
  // Two writes, split mid-line, to stress the client's line buffering.
  process.stdout.write(bytes.subarray(0, split));
  process.stdout.write(bytes.subarray(split));
}

const response = (id, command, data, extra = {}) => {
  if (data === undefined) {
    writeLine({ id, type: "response", command, success: true, ...extra });
  } else {
    writeLine({ id, type: "response", command, success: true, data, ...extra });
  }
};

function handle(command) {
  switch (command.type) {
    case "new_session":
      response(command.id, "new_session", { cancelled: false });
      break;
    case "set_thinking_level":
      if (config.thinkingMarker !== undefined) {
        writeFileSync(config.thinkingMarker, String(command.level));
      }
      response(command.id, "set_thinking_level");
      break;
    case "abort":
      if (config.abortMarker !== undefined) {
        writeFileSync(config.abortMarker, "aborted");
      }
      response(command.id, "abort");
      break;
    case "prompt": {
      if (config.promptMarker !== undefined) {
        writeFileSync(config.promptMarker, String(command.message));
      }
      if (config.behavior === "crash-on-prompt") {
        response(command.id, "prompt");
        process.exit(1);
      }
      if (config.behavior === "crash-once") {
        // Persist the crash across respawns via the marker file: the first
        // process dies, every later process settles normally.
        const alreadyCrashed =
          config.crashMarker !== undefined && existsSync(config.crashMarker);
        if (!alreadyCrashed) {
          if (config.crashMarker !== undefined) {
            writeFileSync(config.crashMarker, "crashed");
          }
          response(command.id, "prompt");
          process.exit(1);
        }
      }
      response(command.id, "prompt");
      if (config.behavior === "normal" || config.behavior === "crash-once") {
        // Real pi streams events asynchronously after accepting the prompt.
        setImmediate(() => writeLine({ type: "agent_settled" }));
      }
      // never-settle: accept but never settle
      break;
    }
    case "get_last_assistant_text":
      response(command.id, "get_last_assistant_text", { text: config.answer });
      break;
    default:
      response(command.id, command.type, undefined, {
        success: false,
        error: `unexpected command: ${command.type}`,
      });
  }
}

// LF-only framing: buffer bytes, split on 0x0a only.
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const lf = buffer.indexOf("\n");
    if (lf === -1) return;
    const line = buffer.slice(0, lf);
    buffer = buffer.slice(lf + 1);
    if (line.trim() === "") continue;
    let command;
    try {
      command = JSON.parse(line);
    } catch {
      continue;
    }
    handle(command);
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdout.on("error", () => {
  // EPIPE once the client kills us
});
// Sanity guard so a misconfigured test cannot hang forever.
const watchdog = setTimeout(() => process.exit(2), 30_000);
watchdog.unref();
