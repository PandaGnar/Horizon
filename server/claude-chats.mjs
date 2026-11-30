// Starting a Claude chat for an action. The server runs Claude Code in the background with Remote Control on the
// computer it runs on (`claude --bg --remote-control <name> <prompt>`), then reads the session's claude.ai link from
// its output (`claude logs <id>`). Off unless the server is told which account may use it (CLAUDE_CHATS_FOR): the
// chat runs as this computer's user, with that user's Claude Code settings.
import { spawn } from "node:child_process";

const LINK = /https:\/\/claude\.ai\/code\/session_[A-Za-z0-9_-]+/;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const TITLE_MAX = 500;
const NOTE_MAX = 4000;

/** Runs the claude command with `args`; resolves with its exit code and output (stdout and stderr together). */
function run(command, args, cwd, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], [...command.slice(1), ...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const add = chunk => { if (out.length < 200_000) out += chunk; };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", e => { clearTimeout(timer); reject(e); });
    child.on("close", code => { clearTimeout(timer); resolve({ code, out: out.replace(ANSI, "") }); });
  });
}

const clean = (s, max) => s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").trim().slice(0, max);
const oneLine = s => s.replace(/\s+/g, " ").trim();

/** The prompt: fixed wording first, so nothing from the action can be read as a command-line option. */
export function chatPrompt({ title, note, project, goal }) {
  return [
    "I'd like your help with an action from my task list (Horizon). Get it done if you can, or as far along as you",
    "can, then tell me what you did and what's left for me to do.",
    "",
    `Action: ${oneLine(title)}`,
    project ? `Project: ${oneLine(project)}` : "",
    goal ? `Goal: ${oneLine(goal)}` : "",
    note ? `Notes:\n${note}` : "",
  ].filter((line, i) => line || i === 2).join("\n");
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function claudeChats(options) {
  const { email, command = ["claude"], cwd, pollMs = 2_000, waitMs = 60_000 } = options ?? {};
  let busy = false;

  const allowed = user => !!email && !user.app && user.email.toLowerCase() === email.toLowerCase();

  async function start(user, body) {
    if (!email) return [403, { error: "Claude chats are off on this server. Set CLAUDE_CHATS_FOR to your account's email to turn them on." }];
    if (!allowed(user)) return [403, { error: "Claude chats are only for the account this server is set up for." }];
    const raw = body && typeof body === "object" ? body : {};
    const str = (v, max) => (typeof v === "string" ? clean(v, max) : "");
    const title = str(raw.title, TITLE_MAX);
    if (!title) return [400, { error: "The action needs a title." }];
    const action = { title, note: str(raw.note, NOTE_MAX), project: str(raw.project, TITLE_MAX), goal: str(raw.goal, TITLE_MAX) };
    if (busy) return [429, { error: "Another Claude chat is starting. Try again in a moment." }];
    busy = true;
    try {
      // The session's name, as claude.ai lists it. Never starts with "-", so it can't be read as an option.
      const short = oneLine(title).slice(0, 80);
      const name = short.startsWith("-") ? `Horizon: ${short}` : short;
      let started;
      try {
        started = await run(command, ["--bg", "--remote-control", name, chatPrompt(action)], cwd, 60_000);
      } catch (e) {
        if (e.code === "ENOENT") return [502, { error: `Couldn't run Claude Code (${command[0]}). Install it on the computer Horizon's server runs on, or set CLAUDE_BIN to where it is.` }];
        throw e;
      }
      const id = started.code === 0 && started.out.match(/backgrounded\W+([0-9a-z]+)/i)?.[1];
      if (!id) {
        const why = started.out.split("\n").map(l => l.trim()).find(Boolean) ?? `it exited with code ${started.code}`;
        return [502, { error: `Claude Code didn't start the chat: ${why.slice(0, 300)}` }];
      }
      const until = Date.now() + waitMs;
      for (;;) {
        const url = (await run(command, ["logs", id], cwd, 30_000)).out.match(LINK)?.[0];
        if (url) return [200, { url, session: id }];
        if (Date.now() >= until) break;
        await sleep(pollMs);
      }
      return [504, { error: `The chat started (session ${id}), but its link didn't show up in time. \`claude agents\` on the server's computer lists it.` }];
    } finally {
      busy = false;
    }
  }

  return { allowed, start };
}
