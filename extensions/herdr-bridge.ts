// herdr-bridge.ts
//
// General pi <-> herdr glue. Lives beside herdr's own herdr-agent-state.ts
// (herdr-managed - do NOT edit that file); this file is user-owned.
//
// 1. Blocked state: while pi waits on a blocking user-facing UI prompt
//    (e.g. the pi-permission-system "Permission Required" dialog), tell
//    herdr the pane is blocked. Uses pi core events only
//    (ui_prompt_start / ui_prompt_end), so it keeps working across
//    permission-extension updates. herdr-agent-state.ts consumes the
//    "herdr:blocked" event with a counter: active:true increments,
//    active:false decrements (floored at 0).
//
// 2. Compacting state: while pi is compacting, show a display-only
//    "compacting" state label in herdr (via pane report-metadata), cleared
//    when compaction ends or fails. The semantic state is NOT touched: the
//    managed herdr:pi integration has exclusive lifecycle authority over pi
//    panes and the server silently ignores report-agent calls from other
//    sources, so metadata is the only sanctioned channel (per herdr docs:
//    "User hooks that run next to a Herdr-managed integration should use
//    metadata instead of report-agent").
//
// 3. Auto-naming + name sync: the pane label is the source of truth.
//    A sync loop (every 10s) reconciles agent name with pane label:
//      - both unnamed  -> derive a short label from the cwd: a 3-letter
//        budget over the directory's words (first word takes the remainder,
//        later words 1 letter each) plus the workspace+pane numbers
//        concatenated (unique server-wide): .dotfiles w1:p1 -> dot11,
//        plejd-app w2:p2 -> pla22, w1:pA -> dot1a; set on both
//      - label changed -> agent name follows (within one tick)
//      - label cleared -> agent name is cleared
//
// 4. Session identity + lifecycle for pi-bolt panes: herdr stores pane.agent_session
//    only from its official (herdr:pi, pi) source/agent pair. pi-bolt ships its own
//    reporter (source/agent "pi-bolt") that sends lifecycle AND a session path, and
//    herdr honours it over any report naming a different agent — measured: our anchored
//    reports with strictly newer seq were refused — so the pane shows pi-bolt and session
//    viewers find no pi session. The bridge therefore speaks for the official pair
//    itself: session on session_start/agent_start, working/idle/blocked from pi's own
//    events, one seq counter of its own. That only takes effect with pi-bolt's built-in
//    reporter switched off in settings ("extensions": ["-builtin:herdr"] in
//    ~/.pi/agent/settings.json; a project .pi/settings.json also needs --approve).
//    herdr keeps a single seq per report source and drops anything not strictly newer
//    (accept_hook_report in src/terminal/state.rs), so when herdr's managed pi integration
//    is loaded (stock pi) the bridge goes quiet on seeing a request under "herdr:pi":
//    a second stream would jump that counter and freeze the pane at idle.
// @ts-nocheck

import { spawn } from "node:child_process";
import { Socket } from "node:net";

const HERDR_BIN = process.env.HERDR_BIN_PATH || "herdr";
const PANE_ID = process.env.HERDR_PANE_ID;

function herdrEnabled() {
  return process.env.HERDR_ENV === "1" && !!PANE_ID;
}

// Fire-and-forget CLI call; never throws, never blocks the session.
function run(args) {
  return new Promise((resolve) => {
    try {
      const p = spawn(HERDR_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => resolve({ code: code ?? -1, out }));
      p.on("error", () => resolve({ code: -1, out: "" }));
      setTimeout(() => {
        try {
          p.kill();
        } catch {
          // already gone
        }
      }, 3000).unref?.();
    } catch {
      resolve({ code: -1, out: "" });
    }
  });
}

// 3-letter budget over the cwd basename's words.
function baseFromCwd(cwd) {
  const name = (cwd || "").split(/[\\/]/).filter(Boolean).pop() || "";
  const words = name.split(/[^a-zA-Z0-9]+/).filter(Boolean).slice(0, 3);
  if (words.length === 0) return "";
  const firstLen = Math.max(1, 3 - (words.length - 1));
  let base = words[0].slice(0, firstLen).toLowerCase();
  for (let i = 1; i < words.length; i++) {
    base += (words[i][0] || "").toLowerCase();
  }
  return base;
}

const NAME_SYNC_INTERVAL_MS = 10_000;
let nameSyncStarted = false;

// 2. Compacting state
const BRIDGE_SOURCE = "user:pi-bridge";
let compactingReported = false;

function compactSetLabel() {
  // Keyed on both idle and working: manual /compact runs while the semantic
  // state is idle; mid-run auto-compact runs while it is working.
  void run([
    "pane",
    "report-metadata",
    PANE_ID,
    "--source",
    BRIDGE_SOURCE,
    "--state-label",
    "idle=compacting",
    "--state-label",
    "working=compacting",
  ]);
}

function doCompactClear() {
  if (!compactingReported) return;
  compactingReported = false;
  void run([
    "pane",
    "report-metadata",
    PANE_ID,
    "--source",
    BRIDGE_SOURCE,
    "--clear-state-labels",
  ]);
}

function compactEnd(_event: unknown, _ctx: any) {
  if (!compactingReported) return;
  doCompactClear();
}

async function nameSyncTick() {
  if (!herdrEnabled()) return;
  const [paneOut, agentOut] = await Promise.all([
    run(["pane", "list"]),
    run(["agent", "list"]),
  ]);
  let panes = [];
  let agents = [];
  try {
    panes = JSON.parse(paneOut.out)?.result?.panes || [];
  } catch {
    // ignore
  }
  try {
    agents = JSON.parse(agentOut.out)?.result?.agents || [];
  } catch {
    // ignore
  }
  const me = panes.find((p) => p.pane_id === PANE_ID);
  if (!me) return; // not registered in herdr yet; next tick will catch it
  const agent = agents.find((a) => a.pane_id === PANE_ID);
  if (!agent) return;

  const label = me.label || "";
  if (!label) {
    if (!agent.name) {
      // Both unnamed: derive and set both.
      const idm = PANE_ID.match(/w([0-9a-z]+):p([0-9a-z]+)$/i);
      const base = baseFromCwd(process.cwd());
      if (!idm || !base) return;
      const name = base + (idm[1] + idm[2]).toLowerCase(); // e.g. dot11, pla22
      await run(["pane", "rename", PANE_ID, name]);
      await run(["agent", "rename", PANE_ID, name]);
    } else {
      // Label was cleared: clear the agent name to match.
      await run(["agent", "rename", PANE_ID, "--clear"]);
    }
    return;
  }

  // Label is the source of truth: sync the agent name to it.
  if (agent.name !== label) {
    await run(["agent", "rename", PANE_ID, label]);
  }
}

// pi writes the terminal title only at startup and on core-initiated renames;
// a programmatic pi.setSessionName() (pi-auto-session-titles) never refreshes it,
// so the OSC title can sit at "<cwd>" forever. Re-assert pi's own format,
// "<name> - <cwd basename>" (no product prefix — we strip that at write time).
function assertNamedTitle(ctx: any) {
  let name: string | undefined;
  try {
    name = ctx?.sessionManager?.getSessionName?.() || undefined;
  } catch {
    return;
  }
  if (!name) return;
  const base = (process.cwd() || "").split(/[\\/]/).filter(Boolean).pop() || "";
  const title = base ? `${name} - ${base}` : name;
  try {
    process.stdout.write(`\x1b]0;${title}\x07`);
  } catch {
    // never let title cosmetics break the session
  }
}

// 4. Session identity + lifecycle (official herdr:pi pair)
// pi-bolt ships its own herdr reporter (source/agent "pi-bolt") which reports both
// lifecycle and session. Whenever it writes, herdr honours it: the pane shows pi-bolt
// and loses the pi session handle, and no report from us can talk over it (measured:
// five anchored reports of ours, higher seq, refused). So the bridge only speaks
// when that reporter is switched off in settings ("extensions": ["-builtin:herdr"]).
// With herdr's managed pi integration instead (stock pi), stay silent and let it own
// the stream: reporting from here would jump its per-source seq counter.
let officialSourceSeen = false;
let lifecycleSeq = Math.floor(Date.now() * 1000);

// Once any socket request under "herdr:pi" is seen in this process, herdr's managed
// pi integration owns the stream: reporting from here would jump its per-source seq
// counter and drop every later report, so the bridge stays out.
function watchOfficialSource() {
  if ((Socket.prototype.write as any).herdrWatch) return;
  const write = Socket.prototype.write as any;
  Socket.prototype.write = function (...args: any[]) {
    const body = args[0];
    if (typeof body === "string" && body.indexOf('"herdr:pi"') !== -1) officialSourceSeen = true;
    return write.apply(this, args);
  };
  (Socket.prototype.write as any).herdrWatch = true;
}

function sessionFileOf(ctx: any) {
  let file: unknown;
  try {
    file = ctx?.sessionManager?.getSessionFile?.();
  } catch {
    return undefined;
  }
  return typeof file === "string" && file.endsWith(".jsonl") ? file : undefined;
}

function reportSession(ctx: any) {
  if (officialSourceSeen || !herdrEnabled()) return;
  const file = sessionFileOf(ctx);
  if (!file) return;
  void run([
    "pane",
    "report-agent-session",
    PANE_ID,
    "--source",
    "herdr:pi",
    "--agent",
    "pi",
    "--seq",
    String(++lifecycleSeq),
    "--session-start-source",
    "startup",
    "--agent-session-path",
    file,
    "--",
    "pi",
    "--session",
    file,
  ]);
}

function reportState(state: string, ctx?: any) {
  if (officialSourceSeen || !herdrEnabled()) return;
  const args = [
    "pane",
    "report-agent",
    PANE_ID,
    "--source",
    "herdr:pi",
    "--agent",
    "pi",
    "--seq",
    String(++lifecycleSeq),
    "--state",
    state,
  ];
  const file = sessionFileOf(ctx);
  if (file) args.push("--agent-session-path", file);
  void run(args);
}

function startNameSync() {
  if (nameSyncStarted || !herdrEnabled()) return;
  nameSyncStarted = true;
  const loop = async () => {
    try {
      await nameSyncTick();
    } catch {
      // best-effort
    }
    setTimeout(loop, NAME_SYNC_INTERVAL_MS).unref?.();
  };
  void loop();
}

export default function (pi) {
  // Speak for herdr's official pi source (session identity + lifecycle) unless
  // herdr's managed pi integration is the one doing it in this process.
  watchOfficialSource();

  // Strip pi's own OSC title prefix so herdr shows just "<task> - <repo>".
  // Pi emits the whole OSC in one stdout write; a prefix split across writes
  // is left as-is (shortcut: no cross-chunk buffering, upgrade if titles flake).
  const TITLE_PREFIX = /(\x1b\][02];)(?:π|pi|Pi-Bolt) - /gi;
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: any, ...rest: any[]) =>
    origWrite(typeof chunk === "string" ? chunk.replace(TITLE_PREFIX, "$1") : chunk, ...rest);

  // 1. Blocked state
  pi.on("ui_prompt_start", (event, ctx) => {
    const title =
      typeof event?.title === "string" && event.title.length > 0
        ? event.title.split("\n")[0].trim()
        : undefined;
    reportState("blocked", ctx);
    try {
      pi.events.emit("herdr:blocked", {
        active: true,
        label: title ? `waiting: ${title}` : "waiting for user input",
      });
    } catch {
      // never let reporting interfere with the prompt itself
    }
  });

  pi.on("ui_prompt_end", (_event, ctx) => {
    reportState(ctx?.isIdle?.() === false ? "working" : "idle", ctx);
    try {
      pi.events.emit("herdr:blocked", { active: false });
    } catch {
      // ignore
    }
  });

  // 2. Compacting state
  pi.on("session_before_compact", (_event, _ctx) => {
    // Display-only label: the semantic state is untouched, so the managed
    // integration keeps lifecycle authority no matter when compaction runs
    // (manual /compact or mid-run auto-compact).
    if (!herdrEnabled()) return;
    compactingReported = true;
    compactSetLabel();
  });
  pi.on("session_compact", compactEnd);
  pi.on("session_compact_failed", compactEnd);

  // 3. Auto-naming + sync (TUI only; fire-and-forget loop)
  // Fires whenever the session name changes (manual rename or setSessionName);
  // pi's own title write on manual rename is identical, so this is idempotent.
  pi.on("session_info_changed", (_event, ctx) => {
    if (ctx?.mode !== "tui") return;
    assertNamedTitle(ctx);
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx?.mode !== "tui") return;
    // Self-heal: clear any stale "compacting" label left by a previous
    // process that died mid-compaction. The label is server-side state and
    // outlives the process; source-scoped, so it only clears our labels.
    void run([
      "pane",
      "report-metadata",
      PANE_ID,
      "--source",
      BRIDGE_SOURCE,
      "--clear-state-labels",
    ]);
    startNameSync();
    // Reload/resume of a named session: re-assert the title immediately.
    assertNamedTitle(ctx);
    // Deferred one beat so that under stock pi herdr's own integration has already
    // reported (tripping the watchdog) before this bridge could fork that stream.
    setTimeout(() => {
      reportSession(ctx);
      reportState("idle", ctx);
    }, 1000);
  });

  // pi-bolt's own reporter claims lifecycle under the pi-bolt source; once the bridge
  // holds (herdr:pi, pi) authority these events are the only state source left, so
  // mirror pi's activity here. (shortcut: session identity is re-reported on start
  // and agent_start only; upgrade if a mid-run session switch needs a re-report.)
  pi.on("agent_start", (_event, ctx) => {
    setTimeout(() => {
      reportSession(ctx);
      reportState("working", ctx);
    }, 1000);
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (ctx?.isIdle?.() !== true) return;
    reportState("idle", ctx);
  });
}
