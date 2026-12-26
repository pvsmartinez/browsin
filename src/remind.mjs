import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAlive, listSessions } from './gc.mjs';
import { AWAKE_MIN, BASE, OWNER, SESSION, TTL_MIN } from './paths.mjs';

/**
 * A browser nobody closes is almost always one its agent forgot. So browsin
 * speaks up: it tells the agent that opened a browser that it is still up, for
 * how long it has been idle, and how to close it. The agent decides.
 *
 * Two mouths, one text:
 *  - every browsin command adds a line about the *other* browsers of the same
 *    conversation (stderr), in any harness;
 *  - `browsin remind --hook`, called by the harness after a tool or when an
 *    agent finishes, reaches an agent that stopped using browsin altogether.
 *
 * Quiet by design: each agent hears about one browser once per REPEAT_MIN, only
 * after it sat idle, and an agent about to finish is only held back for a
 * --keep-awake browser, the one that never rests by itself.
 *
 * What was said lives in `.reminders/`, not in state.json: another session's
 * state may only be written under its lock.
 */
const numEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return process.env[name] && Number.isFinite(n) && n >= 0 ? n : fallback;
};
const IDLE_MIN = numEnv('BROWSIN_REMIND_MIN', 5); // 0 turns the reminders off
const REPEAT_MIN = 10;
const DIR = join(BASE, '.reminders');

const busy = (s) => {
  try { return isAlive(Number(readFileSync(join(s.dir, '.lock'), 'utf8'))); } catch { return false; }
};

/** Marks and tells whether `agent` is due a word about this browser. */
const due = (s, agent) => {
  const file = join(DIR, `${s.name}.json`);
  let said = {};
  try { said = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first time */ }
  if (said.startedAt !== s.state.startedAt) said = { startedAt: s.state.startedAt, to: {} };
  if (Date.now() - (said.to[agent] || 0) < REPEAT_MIN * 60000) return false;
  said.to[agent] = Date.now();
  try { mkdirSync(DIR, { recursive: true }); writeFileSync(file, JSON.stringify(said)); } catch { return false; }
  return true;
};

/** Pool browsers are left out: `lease` closes and reuses them itself. */
const forgotten = ({ owner, agent, idleMin, only = () => true }) => (!IDLE_MIN || !owner ? [] : listSessions()
  .filter((s) => s.alive && s.state?.owner === owner && !s.name.startsWith('pool-') && s.idleMin >= idleMin && only(s) && !busy(s))
  .filter((s) => due(s, agent)));

const line = (s) => {
  const cost = s.state.keepAwake ? `--keep-awake, still drawing, using CPU, until \`down\` or ${AWAKE_MIN || TTL_MIN} min idle` : 'holding memory';
  return `browsin: browser "${s.name}" is still open, idle ${Math.round(s.idleMin)} min (${cost}). If you opened it and are done: BROWSIN_SESSION=${s.name} browsin down`;
};

/** After a command: the other idle browsers of this conversation. */
export const remindOthers = () => forgotten({ owner: OWNER, agent: 'cli', idleMin: IDLE_MIN, only: (s) => s.name !== SESSION }).map(line);

/**
 * Claude Code hook: JSON on stdin, JSON on stdout, nothing when there is nothing
 * to say. Never an error: a reminder must not break the agent's turn.
 */
export const cmdRemind = (args) => {
  if (!args.hook) {
    const mine = listSessions().filter((s) => s.alive && s.state?.owner === OWNER && OWNER);
    return mine.length ? mine.map(line).join('\n') : 'browsin: no open browser of this conversation';
  }
  try {
    const ev = JSON.parse(readFileSync(0, 'utf8'));
    const owner = ev.session_id;
    const agent = ev.agent_id || 'main';
    if (ev.hook_event_name === 'Stop' || ev.hook_event_name === 'SubagentStop') {
      if (ev.stop_hook_active) return ''; // already held back once
      const left = forgotten({ owner, agent, idleMin: 0, only: (s) => s.state.keepAwake });
      if (!left.length) return '';
      return JSON.stringify({ decision: 'block',
        reason: `${left.map(line).join('\n')}\nBefore finishing: close the ones you opened and no longer need. Leave any that you or another agent still uses, and finish.` });
    }
    const left = forgotten({ owner, agent, idleMin: IDLE_MIN });
    if (!left.length) return '';
    return JSON.stringify({ hookSpecificOutput: { hookEventName: ev.hook_event_name || 'PostToolUse',
      additionalContext: `${left.map(line).join('\n')}\nClose only what you opened; leave it if it is still in use.` } });
  } catch { return ''; }
};
