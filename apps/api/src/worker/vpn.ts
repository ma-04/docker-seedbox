/** VPN reconcile: apply vpn.mode, (re)connect when down or stale, rotate per vpn.rotation. */
import type { Logger } from 'pino';
import type { Config } from '../lib/config.js';
import type { Db } from '../lib/db.js';
import { getSetting, setSetting } from '../lib/settings.js';
import { acquireVpnLock, connectVpn, isVpnConflict, releaseVpnLock, type VpnClient } from '../lib/vpn.js';
import { now, type VpnConfigRow } from '../lib/types.js';

export const HANDSHAKE_STALE_SEC = 180;

/**
 * Stall switching across reconcile passes (owned by the worker, in memory).
 * - `lastActivityAt`: unix s the worker last saw peer traffic (any download with speed, progress, metadata or completion;
 *   see Worker.syncDownloading). Not `torrents.progress_at`: that per-torrent UI clock restarts whenever a torrent is
 *   queued/paused/checking or the engine blips, which says nothing about the tunnel. Starts at worker boot, so a restart
 *   gives the tunnel a full window.
 * - `tried`: configs already given a full window (or that failed to connect) since the last activity. When no untried
 *   enabled config is left the worker stops switching (`gaveUp`) until activity is seen again, so a dead swarm cannot make
 *   it cycle through the configs forever.
 */
export interface StallSwitchState { lastActivityAt: number; lastSwitchAt: number; tried: Set<number>; gaveUp: boolean }
export const newStallSwitchState = (nowSec = now()): StallSwitchState => ({ lastActivityAt: nowSec, lastSwitchAt: 0, tried: new Set(), gaveUp: false });

export interface VpnReconcileDeps {
  db: Db; config: Config; vpn: VpnClient; log: Logger;
  stall?: StallSwitchState;
  /** Best effort after a stall switch: make the engine announce again so peers are found through the new tunnel. */
  afterStallSwitch?: () => Promise<void>;
}

/**
 * Connect (or rotate) without racing the admin. The reconcile decided from a status snapshot taken earlier; by now the
 * admin may have switched `vpn.mode` to `off` or be rotating by hand. So: take the DB lock (skip the pass when the admin
 * holds it), re-read the mode under it, and treat the sidecar's 409 ("mode is off") as nothing to do.
 */
async function guardedConnect(d: VpnReconcileDeps, id?: number, expectActive?: number | null): Promise<boolean> {
  const { db, config, vpn } = d;
  if (getSetting(db, 'vpn.mode') === 'off') { d.log.info('vpn: mode is off; not connecting'); return false; }
  const token = acquireVpnLock(db);
  if (!token) { d.log.info('vpn: another VPN change is in progress; skipping this pass'); return false; }
  try {
    if (getSetting(db, 'vpn.mode') === 'off') { d.log.info('vpn: mode is off; not connecting'); return false; }
    // The decision was based on the config active before the lock: if the admin rotated meanwhile, do not undo that.
    if (expectActive !== undefined && getSetting(db, 'vpn.activeConfigId') !== expectActive) {
      d.log.info('vpn: the active config changed meanwhile; skipping this pass');
      return false;
    }
    try {
      await connectVpn(db, config, vpn, id);
    } catch (err) {
      if (isVpnConflict(err)) { d.log.info('vpn: the sidecar refused /connect (mode is off); nothing to do'); return false; }
      throw err;
    }
    // The admin may have switched to off while /connect was in flight: converge on their choice.
    if (getSetting(db, 'vpn.mode') === 'off') { await vpn.setMode('off'); return false; }
    return true;
  } finally { releaseVpnLock(db, token); }
}

/** Stages in which a download is trying to fetch data from peers (the engine is not queued/paused/checking it). */
const FETCHING_STAGES = ['metadata', 'downloading', 'stalled'] as const;

/**
 * Should the worker move to another VPN config because downloads stalled? Only when the tunnel itself looks to be the
 * cause: some VPN servers pass web traffic (trackers answer) but block or intercept peer connections, so every
 * download sits at 0 B/s although the swarm has seeds. Yes when all of these hold:
 * - `vpn.stallSwitchMinutes` > 0 and another enabled config exists;
 * - the current tunnel has been up at least that long (a new tunnel gets the whole window);
 * - the worker saw no peer traffic at all (`lastActivityAt`) within the window;
 * - a download is fetching (metadata/downloading/stalled), has seeds in its swarm (else it is a dead torrent, not a VPN
 *   problem) and has itself been fetching for the whole window (a torrent added a minute ago proves nothing yet).
 * Exported for tests.
 */
export function stallSwitchDue(db: Db, nowSec: number, lastActivityAt: number): boolean {
  const minutes = getSetting(db, 'vpn.stallSwitchMinutes');
  if (!(minutes > 0)) return false;
  const windowStart = nowSec - minutes * 60;
  if (lastActivityAt > windowStart) return false;
  const enabled = (db.prepare('SELECT COUNT(*) AS n FROM vpn_configs WHERE enabled = 1').get() as { n: number }).n;
  if (enabled < 2) return false;
  const activeId = getSetting(db, 'vpn.activeConfigId');
  const active = activeId !== null
    ? (db.prepare('SELECT last_used_at FROM vpn_configs WHERE id = ?').get(activeId) as { last_used_at: number | null } | undefined)
    : undefined;
  if (!active || active.last_used_at === null || active.last_used_at > windowStart) return false;
  const stages = FETCHING_STAGES.map(() => '?').join(',');
  // progress_at restarts whenever a torrent enters a fetching stage, so `<= windowStart` = fetching for the whole window.
  return !!db.prepare(
    `SELECT 1 FROM torrents WHERE state = 'downloading' AND stage IN (${stages})
       AND seeds_total > 0 AND dl_speed = 0 AND progress_at IS NOT NULL AND progress_at <= ? LIMIT 1`,
  ).get(...FETCHING_STAGES, windowStart);
}

/** The stall-switch step of a reconcile pass, with the tunnel up. Returns true when it acted (switched or tried to). */
async function stallSwitch(d: VpnReconcileDeps, st: StallSwitchState, activeId: number | null): Promise<boolean> {
  const { db } = d;
  const t = now();
  // Peer traffic since the last switch: the current tunnel works; start afresh for a later stall.
  if (st.lastActivityAt > st.lastSwitchAt && (st.tried.size > 0 || st.gaveUp)) { st.tried.clear(); st.gaveUp = false; }
  if (!stallSwitchDue(db, t, st.lastActivityAt)) return false;
  if (activeId !== null) st.tried.add(activeId);
  const next = (db.prepare('SELECT id FROM vpn_configs WHERE enabled = 1 ORDER BY COALESCE(last_used_at, 0) ASC, id ASC').all() as { id: number }[])
    .find((r) => !st.tried.has(r.id) && r.id !== activeId);
  if (!next) {
    if (!st.gaveUp) {
      st.gaveUp = true;
      d.log.warn({ tried: [...st.tried] }, 'vpn: downloads still stalled after trying every enabled config; not switching again until a download moves');
    }
    return false;
  }
  d.log.warn({ from: activeId, to: next.id, minutes: getSetting(db, 'vpn.stallSwitchMinutes') },
    'vpn: no download moved on this tunnel although their swarms have seeds; switching to another config');
  let switched: boolean;
  try {
    switched = await guardedConnect(d, next.id, activeId);
  } catch (err) {
    // The config failed to connect (the sidecar rolled back to the old tunnel): count it as tried, so the next pass
    // moves on instead of retrying it every 15 s.
    st.tried.add(next.id);
    st.lastSwitchAt = t;
    throw err;
  }
  // A skipped pass (lock held, admin rotated, mode off) is not an attempt.
  if (switched) { st.tried.add(next.id); st.lastSwitchAt = t; }
  if (switched && d.afterStallSwitch) {
    await d.afterStallSwitch().catch((err: unknown) => d.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'vpn: reannounce after the switch failed'));
  }
  return true;
}

/**
 * One reconcile pass. `trafficExpected` = torrents are downloading/pending; an idle WireGuard tunnel
 * legitimately has an old handshake, so staleness is only a failure signal when traffic is expected.
 * Throws on sidecar errors; the caller rate-limits logging.
 */
export async function reconcileVpn(d: VpnReconcileDeps, trafficExpected: boolean): Promise<void> {
  const { db, config, vpn } = d;
  const mode = getSetting(db, 'vpn.mode');
  let status = await vpn.status();
  // Only touch the sidecar when its mode differs: `/mode off` tears a live tunnel down, so re-asserting it blindly is harmful.
  if (status.mode !== mode) {
    await vpn.setMode(mode);
    status = { ...status, mode };
  }
  if (mode !== 'required') {
    if (d.stall) { d.stall.tried.clear(); d.stall.gaveUp = false; }
    return;
  }
  const enabled = (db.prepare('SELECT COUNT(*) AS n FROM vpn_configs WHERE enabled = 1').get() as { n: number }).n;

  // The active config was deleted/disabled but its tunnel is still up (the API's disconnect call may have failed):
  // drop it. Required mode stays fail-closed on the sidecar; then fall through to connect another config if any.
  const activeNow = getSetting(db, 'vpn.activeConfigId');
  if (activeNow !== null && status.name !== null && !db.prepare('SELECT 1 FROM vpn_configs WHERE id = ? AND enabled = 1').get(activeNow)) {
    d.log.warn('vpn: the active config is gone or disabled; disconnecting its tunnel');
    await vpn.disconnect();
    status = { ...status, connected: false, name: null, publicIp: null, lastHandshakeSec: null };
    setSetting(db, 'vpn.activeConfigId', null);
  }
  if (enabled === 0) return;

  const rotation = getSetting(db, 'vpn.rotation');
  const activeId = getSetting(db, 'vpn.activeConfigId');
  const stale = trafficExpected && status.connected && status.lastHandshakeSec !== null && status.lastHandshakeSec > HANDSHAKE_STALE_SEC;

  if (!status.connected || stale) {
    d.log.info({ connected: status.connected, stale }, 'vpn: reconnecting');
    // 'manual' keeps the admin's choice (reconnect the active config); other modes move on to the next one.
    const active = activeId !== null
      ? (db.prepare('SELECT * FROM vpn_configs WHERE id = ? AND enabled = 1').get(activeId) as VpnConfigRow | undefined)
      : undefined;
    await guardedConnect(d, rotation === 'manual' ? active?.id : undefined);
    return;
  }

  if (d.stall && (await stallSwitch(d, d.stall, activeId))) return;

  if (rotation === 'interval' && activeId !== null) {
    const active = db.prepare('SELECT * FROM vpn_configs WHERE id = ?').get(activeId) as VpnConfigRow | undefined;
    const minutes = getSetting(db, 'vpn.rotationMinutes');
    if (active && now() - (active.last_used_at ?? 0) > minutes * 60) {
      d.log.info('vpn: rotating (interval)');
      await guardedConnect(d);
    }
  }
}
