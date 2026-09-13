// Pulls the KQF roster's FULL-STACK games (5 roster members on one team) from the
// Riot API and writes roster-data.js (window.ROSTER_DATA), bucketed BY GAME MODE
// (Flex vs Ranked 5's vs other), so each mode's history is separate. Only counts
// games where the roster is present and FULL (any 5 of the 6 members — LP Fisherman
// may sub in for a main). The API key (RIOT_KEY env var) is NEVER written to disk.
//
//   RIOT_KEY=RGAPI-xxxx node scripts/refresh-roster.js
//
// Dev keys expire ~24h → manual re-run to update (the static site/daily Action can't
// hold a key). Re-run after games to keep suggestions learning.

const fs = require('fs');
const path = require('path');
const KEY = process.env.RIOT_KEY;
if (!KEY) { console.error('Set RIOT_KEY env var'); process.exit(1); }
const H = { headers: { 'X-Riot-Token': KEY } };
const REGION = 'americas';
const OUT = path.resolve(__dirname, '..', 'roster-data.js');
const ROSTER = [
  { key: 'thedrunkofrivia', name: 'TheDrunkOfRivia', tag: 'NA1' },
  { key: 'teemoboy2011', name: 'Teemoboy2011', tag: 'Smile' },
  { key: 'styiebender', name: 'StyIebender', tag: 'NA1' },
  { key: 'monkeydadam', name: 'MonkeyDAdam', tag: 'NA1' },
  { key: 'yoitssam', name: 'YoitsSam', tag: 'NA1' },
  { key: 'lp fisherman', name: 'LP Fisherman', tag: 'NA1' },
];
// Merge any user-added players (written by the companion's /api/save-roster).
try {
  const extra = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'roster-custom.json'), 'utf8'));
  for (const p of (Array.isArray(extra) ? extra : [])) if (p && p.name && !ROSTER.some(r => r.key === p.name)) ROSTER.push({ key: p.name, name: p.display || p.name, tag: p.opggTag || 'NA1' });
} catch { /* no custom roster file */ }
const FULL_ROSTER = 5;          // a team must have this many roster members to count
const FLEX_QUEUE = 440;         // Ranked Flex
const RANKED5_QUEUE = 710;      // Ranked 5's / scrims (op.gg "Featured", tournament draft). NOTE: 2400 = ARAM Mayhem, not this.
const SOLO_QUEUE = 420;         // Ranked Solo/Duo — for the solo-queue matchup history
const SOLO_KEY = 'monkeydadam'; // the player Solo Queue mode optimizes for (SOLO_PLAYER in the tool)
const MATCH_DEPTH = 300;        // how many recent matches/player to scan for full-roster games (paginated, 100/req)
const ADAM_DEPTH = 60;          // how many of Adam's recent matches (all queues) feed the MonkeyDAdam bucket
const ADAM_SINCE_MS = Date.parse('2026-07-03T12:00:00Z');   // MonkeyDAdam tab starts FRESH — no older games/stats
// Game-mode labels for the MonkeyDAdam bucket — stats are keyed per MODE (not per role).
// Must match QUEUE_LABELS in draft-tool.html so the Stats tab rows line up.
const QUEUE_LABELS = { 420: 'Solo/Duo', 440: 'Flex (partial)', 400: 'Normal', 430: 'Normal', 490: 'Quickplay', 480: 'Swiftplay', 450: 'ARAM', 720: 'ARAM Clash', 100: 'ARAM', 1700: 'Arena', 1710: 'Arena', 1750: 'Arena', 900: 'URF', 1900: 'URF', 2400: 'ARAM Mayhem', 710: "Ranked 5's", 700: 'Clash', 0: 'Custom' };   // 710 here = PARTIAL-stack scrims (full ones are excluded); 1750 = current Arena (CHERRY)
const queueLabel = q => QUEUE_LABELS[q] || (q ? 'Other' : 'Custom');
const POS = { TOP: 'top', JUNGLE: 'jungle', MIDDLE: 'mid', BOTTOM: 'adc', UTILITY: 'support' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const GAP = 800;

let _lastStatus = 0;   // HTTP status of the most recent getJSON call (for diagnostics)
async function getJSON(url) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, H);
    _lastStatus = r.status;
    if (r.status === 200) return r.json();
    if (r.status === 429) { await sleep(2000); continue; }
    return null;
  }
  return null;
}
// Cached match fetch — in-memory for this run, plus a DISK cache (match-cache/, gitignored):
// finished matches are immutable, so repeat refreshes skip the network entirely for known
// games. This is what makes the key-refresh fast after the first deep pull.
const _matchCache = {};
const CACHE_DIR = path.resolve(__dirname, '..', 'match-cache');
try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch {}
async function getMatch(id) {
  if (_matchCache[id] !== undefined) return _matchCache[id];
  const f = path.join(CACHE_DIR, String(id).replace(/[^\w-]/g, '') + '.json');
  try { return (_matchCache[id] = JSON.parse(fs.readFileSync(f, 'utf8'))); } catch {}
  const md = await getJSON(`https://${REGION}.api.riotgames.com/lol/match/v5/matches/${id}`);
  await sleep(GAP);
  if (md && md.info) { try { fs.writeFileSync(f, JSON.stringify(md)); } catch {} }
  return (_matchCache[id] = md);
}
// Clash (700) records in the ranked5 bucket per Adam — but only games from Clash night
// 2026-07-18 onward (the 3 pre-tracking Clash games stay in 'other'; no retroactive backfill).
const CLASH_SINCE_MS = Date.parse('2026-07-18T00:00:00Z');
// Riot sometimes ships a participant with an EMPTY teamPosition (seen on 5635494653's enemy
// support). With four of the five seats known the fifth is forced, so fill it in rather than
// discarding that game's roles + names entirely, which is what the 5-seat check used to do.
const SEATS = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];
function fillSeats(five) {
  if (!five || five.length !== 5) return five || [];
  const known = five.filter(p => SEATS.includes(p.teamPosition));
  const blank = five.filter(p => !SEATS.includes(p.teamPosition));
  if (blank.length === 1 && new Set(known.map(p => p.teamPosition)).size === 4) {
    const used = new Set(known.map(p => p.teamPosition));
    const missing = SEATS.find(x => !used.has(x));
    if (missing) blank[0].teamPosition = missing;
  }
  return five;
}
function modeFor(q, endTs) {
  if (q === FLEX_QUEUE) return 'flex';
  if (q === RANKED5_QUEUE) return 'ranked5';
  if (q === 700 && (endTs || 0) >= CLASH_SINCE_MS) return 'ranked5';
  return 'other';
}

async function main() {
  let puuidToKey = {}, fails = [];
  // A freshly generated dev key can return 401 for a few seconds while it activates on Riot's
  // side. So retry the whole account resolution a few times before declaring the key bad —
  // this self-heals the "paste a fresh key → 401 → works a minute later" case.
  const resolved = new Set();   // p.key of accounts already resolved (so retries only re-try stragglers)
  for (let attempt = 1; attempt <= 8; attempt++) {
    fails = [];
    for (const p of ROSTER.filter(p => !resolved.has(p.key))) {   // only the ones not resolved yet
      const a = await getJSON(`https://${REGION}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(p.name)}/${encodeURIComponent(p.tag)}`);
      if (a && a.puuid) { puuidToKey[a.puuid] = p.key; resolved.add(p.key); console.log('  ✓', `${p.name}#${p.tag}`); }
      else { fails.push({ name: `${p.name}#${p.tag}`, status: _lastStatus }); console.log('  ✗', `${p.name}#${p.tag}`, '→ HTTP', _lastStatus); }
      await sleep(GAP);
    }
    if (fails.length === 0) break;                                // everyone resolved
    const s = (fails[0] && fails[0].status) || 0;
    // A FRESH dev key can take 1-3 MINUTES to activate across Riot's shards (observed: 5/8
    // accounts still 401 twenty seconds after paste). Be patient — bailing early wrote nothing
    // and stranded the refresh popup. Up to ~2.5 min of straggler retries.
    if ((s === 401 || s === 403 || s === 429) && attempt < 8) {
      console.log(`${fails.length} account(s) failed (HTTP ${s}) — fresh keys take a minute or two to activate; retrying (attempt ${attempt}/8)…`);
      await sleep(15000);
      continue;
    }
    break;   // non-transient (e.g. 404 name change) → proceed with whoever resolved
  }
  console.log('resolved', Object.keys(puuidToKey).length, '/', ROSTER.length, 'puuids');
  // A bad/expired key resolves 0 puuids — fail loudly with the ACTUAL reason instead of
  // overwriting good data. Distinguish bad key (401/403) from name change (404) / limit (429).
  if (Object.keys(puuidToKey).length === 0) {
    const s = (fails[0] && fails[0].status) || 0;
    const why = (s === 401 || s === 403)
      ? `HTTP ${s} — your Riot API key is INVALID or EXPIRED. Dev keys expire every 24h: go to https://developer.riotgames.com/, copy the fresh "Development API Key" (whole RGAPI-… string), and paste it again.`
      : s === 404
      ? `HTTP 404 — the Riot IDs weren't found (a name/tag may have changed). Check the names/tags in scripts/refresh-roster.js.`
      : s === 429
      ? `HTTP 429 — rate limited. Wait ~1 minute, then try again.`
      : `No response from Riot (HTTP ${s || 'n/a'}) — check your internet connection.`;
    console.error('No puuids resolved. ' + why + ' Keeping existing roster-data.js.');
    process.exit(1);
  }

  const matchCount = {};
  for (const puuid of Object.keys(puuidToKey)) {
    // Pull deep: last 40 matches often pushes older full-roster games (mixed with solo/aram/normals)
    // out of the window. Paginate the 100-per-request max up to MATCH_DEPTH so we reach all tracked games.
    for (let start = 0; start < MATCH_DEPTH; start += 100) {
      const n = Math.min(100, MATCH_DEPTH - start);
      const ids = await getJSON(`https://${REGION}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?start=${start}&count=${n}`);
      for (const id of (ids || [])) matchCount[id] = (matchCount[id] || 0) + 1;
      await sleep(GAP);
      if (!ids || ids.length < n) break;   // ran out of history for this player
    }
  }
  // A match shared by enough players' lists is a full-stack candidate. Threshold is 3 (not 5)
  // because Ranked 5's/Clash run with up to two rotating randoms — the real per-queue check
  // happens below once the match data is in hand. This widens discovery a lot (any 3 roster
  // members in a lobby), but matches are disk-cached so it's a one-time fetch cost.
  const candidates = Object.keys(matchCount).filter(id => matchCount[id] >= FULL_ROSTER - 2);
  console.log('full-stack candidates:', candidates.length);

  // bucket builder: mode -> { record:{games,wins}, pools:{key:{champId:{games,wins}}} }
  const buckets = {};
  const bucket = m => (buckets[m] = buckets[m] || { record: { games: 0, wins: 0 }, pools: {} });
  const queueTally = {};   // queueId -> # of full-roster games (so a new mode self-identifies)
  // Per-position player stats from REAL match participant data → roster-stats.json (Stats tab).
  const POS2ROLE = { TOP: 'top', JUNGLE: 'jungle', MIDDLE: 'mid', BOTTOM: 'adc', UTILITY: 'support' };
  const statsAgg = {};   // mode -> nameKey -> role -> accumulator
  const adamChampPerf = {};   // acct -> championId -> [per-game KDA] — B4 boom-bust variance
  const acc = (mode, k, role) => {
    const mm = statsAgg[mode] = statsAgg[mode] || {};
    const pp = mm[k] = mm[k] || {};
    return pp[role] = pp[role] || { games: 0, wins: 0, k: 0, d: 0, a: 0, gold: 0, dmg: 0, vis: 0, wards: 0, cs: 0, mins: 0, teamK: 0, teamGold: 0, teamDmg: 0, teamVis: 0 };
  };
  const fullTeamIds = new Set();   // matches counted as full-roster flex/ranked5 (excluded from the adam bucket)
  for (const id of candidates) {
    const md = await getMatch(id);
    if (!md || !md.info) continue;
    const ps = md.info.participants;
    const byTeam = {};
    for (const p of ps) { const k = puuidToKey[p.puuid]; if (k) (byTeam[p.teamId] = byTeam[p.teamId] || []).push(p); }
    // FULL roster on one team. Ranked 5's/Clash (710/700) run with up to TWO rotating randoms,
    // so 3 core accounts count as the team — gated to the fill-player era (same date as the
    // Clash cutover) so no old partial stack retroactively joins the team record.
    const needTs = md.info.gameEndTimestamp || md.info.gameCreation || 0;
    const need = (md.info.queueId === RANKED5_QUEUE || md.info.queueId === 700) && needTs >= CLASH_SINCE_MS
      ? FULL_ROSTER - 2 : FULL_ROSTER;
    const team = Object.values(byTeam).find(arr => arr.length >= need);
    if (!team) continue;
    queueTally[md.info.queueId] = (queueTally[md.info.queueId] || 0) + 1;
    const mode = modeFor(md.info.queueId, md.info.gameEndTimestamp || md.info.gameCreation || 0);
    // Only TEAM modes claim a game away from the adam bucket. A full-roster ARAM Mayhem /
    // Normal / Clash is still "not full flex or ranked5" by Adam's rule, so it counts on the
    // MonkeyDAdam tab (the live capture already buckets those entries mode:'adam').
    if (mode === 'flex' || mode === 'ranked5') fullTeamIds.add(id);
    const b = bucket(mode);
    const won = team[0].win;
    b.record.games++; if (won) b.record.wins++;
    const picks = {};   // nameKey -> championId for THIS game
    for (const p of team) {
      const k = puuidToKey[p.puuid];
      picks[k] = p.championId;
      const pool = b.pools[k] = b.pools[k] || {};
      const c = pool[p.championId] = pool[p.championId] || { championId: p.championId, games: 0, wins: 0 };
      c.games++; if (p.win) c.wins++;
    }
    // Per-position player stats from real participant data (for the Stats tab), by teamPosition.
    if (mode === 'flex' || mode === 'ranked5') {
      const tK = team.reduce((s, p) => s + (p.kills || 0), 0);
      const tG = team.reduce((s, p) => s + (p.goldEarned || 0), 0);
      const tD = team.reduce((s, p) => s + (p.totalDamageDealtToChampions || 0), 0);
      const tV = team.reduce((s, p) => s + (p.visionScore || 0), 0);
      const durMin = (md.info.gameDuration || 0) / 60;   // match-v5 gameDuration is seconds
      for (const p of team) {
        const k = puuidToKey[p.puuid]; if (!k) continue;
        const g = acc(mode, k, POS2ROLE[p.teamPosition] || 'other');
        g.games++; if (p.win) g.wins++;
        g.k += p.kills || 0; g.d += p.deaths || 0; g.a += p.assists || 0;
        g.gold += p.goldEarned || 0; g.dmg += p.totalDamageDealtToChampions || 0;
        g.vis += p.visionScore || 0; g.wards += p.wardsPlaced || 0;
        g.cs += (p.totalMinionsKilled || 0) + (p.neutralMinionsKilled || 0); g.mins += durMin;
        g.teamK += tK; g.teamGold += tG; g.teamDmg += tD; g.teamVis += tV;
      }
    }
    // Bans, ordered by pickTurn (match-v5 has ban order but NOT pick order).
    const ourTeamId = team[0].teamId, theirTeamId = ourTeamId === 100 ? 200 : 100;
    const banOf = tid => { const t = (md.info.teams || []).find(t => t.teamId === tid); return t ? (t.bans || []).slice().sort((a, b) => a.pickTurn - b.pickTurn).map(b => b.championId).filter(x => x > 0) : []; };
    // per-game record (for the match-history list + per-game analysis)
    (b.games = b.games || []).push({ id, win: won, date: md.info.gameEndTimestamp || md.info.gameCreation || 0, picks, bans: { our: banOf(ourTeamId), their: banOf(theirTeamId) } });
  }

  // shape: each mode + an "all" combined bucket
  const shape = b => ({
    record: b.record,
    pools: Object.fromEntries(Object.entries(b.pools).map(([k, m]) =>
      [k, Object.values(m).map(c => ({ ...c, winRate: c.games ? Math.round(c.wins / c.games * 100) : 0 })).sort((a, z) => z.games - a.games)])),
    games: (b.games || []).sort((a, z) => z.date - a.date),
  });
  const all = bucket('_all_'); // build combined
  for (const m of Object.keys(buckets)) {
    if (m === '_all_') continue;
    const b = buckets[m]; all.record.games += b.record.games; all.record.wins += b.record.wins;
    (all.games = all.games || []).push(...(b.games || []));
    for (const k in b.pools) for (const cid in b.pools[k]) {
      const src = b.pools[k][cid];
      const pool = all.pools[k] = all.pools[k] || {};
      const c = pool[cid] = pool[cid] || { championId: src.championId, games: 0, wins: 0 };
      c.games += src.games; c.wins += src.wins;
    }
  }
  // ── SOLO-QUEUE matchup history for SOLO_KEY — "how I do vs specific champs" ──
  // matchups[myChampId][vsChampId] = [games, wins] (lane opponent = same teamPosition,
  // other team); byRole[role][myChampId] = [games, wins].
  let solo = null;
  const soloPuuid = Object.keys(puuidToKey).find(pu => puuidToKey[pu] === SOLO_KEY);
  if (soloPuuid) {
    const ids = await getJSON(`https://${REGION}.api.riotgames.com/lol/match/v5/matches/by-puuid/${soloPuuid}/ids?queue=${SOLO_QUEUE}&count=50`);
    const matchups = {}, byRole = {};
    let games = 0;
    for (const id of (ids || [])) {
      const md = await getMatch(id);
      if (!md || !md.info) continue;
      const me = md.info.participants.find(p => p.puuid === soloPuuid);
      if (!me || !me.teamPosition) continue;
      games++;
      const myC = me.championId, role = POS[me.teamPosition] || null, won = !!me.win;
      if (role) { const r = byRole[role] = byRole[role] || {}; const t = r[myC] = r[myC] || [0, 0]; t[0]++; if (won) t[1]++; }
      const opp = md.info.participants.find(p => p.teamId !== me.teamId && p.teamPosition === me.teamPosition);
      if (opp) { const mm = matchups[myC] = matchups[myC] || {}; const rec = mm[opp.championId] = mm[opp.championId] || [0, 0]; rec[0]++; if (won) rec[1]++; }
    }
    if (games) solo = { player: SOLO_KEY, games, matchups, byRole };
    console.log(`solo (${SOLO_KEY}): ${games} ranked-solo games, ${Object.keys(matchups).length} champs with matchups`);
  }

  // ── ADAM bucket (MonkeyDAdam tab): Adam's recent games across ALL queues that are NOT
  // full-roster Flex or Ranked 5's (solo/duo, partial-stack flex, normals, ARAM, events).
  // Record + pools + per-position stats, tracked for Adam only.
  if (soloPuuid) {
    const bA = bucket('adam');
    let n = 0;
    // Adam's off-accounts count toward the MonkeyDAdam bucket too (tab-only; NOT part of the
    // team roster / full-roster detection). shinytinkaton#0959 verified 2026-07-03.
    const adamSeen = new Map();   // numeric gameId → Riot truth (win, champ, account, queue, date) for healing live-drafts
    const ADAM_ALT_ACCOUNTS = [{ name: 'shinytinkaton', tag: '0959' }, { name: 'auto10deaths', tag: 'NA1' }];
    // [puuid, accountKey] pairs — stats/pools/picks are keyed PER ACCOUNT (never mixed).
    const adamPuuids = [[soloPuuid, 'monkeydadam']];
    for (const alt of ADAM_ALT_ACCOUNTS) {
      const a = await getJSON(`https://${REGION}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(alt.name)}/${encodeURIComponent(alt.tag)}`);
      await sleep(GAP);
      if (a && a.puuid) adamPuuids.push([a.puuid, alt.name.toLowerCase()]); else console.log(`  ✗ adam alt ${alt.name}#${alt.tag} did not resolve`);
    }
    for (const [pu, acct] of adamPuuids)
    for (let start = 0; start < ADAM_DEPTH; start += 100) {
      const cnt = Math.min(100, ADAM_DEPTH - start);
      const ids = await getJSON(`https://${REGION}.api.riotgames.com/lol/match/v5/matches/by-puuid/${pu}/ids?start=${start}&count=${cnt}`);
      await sleep(GAP);
      for (const id of (ids || [])) {
        if (fullTeamIds.has(id)) continue;                 // counted as full-roster flex/ranked5
        const md = await getMatch(id);
        if (!md || !md.info) continue;
        // NOTE: q710 is NOT skipped outright — partial-stack scrims (not in fullTeamIds, e.g.
        // 3 roster + 2 friends) are Adam's games and count here; full scrims are excluded above.
        const end = md.info.gameEndTimestamp || md.info.gameCreation || 0;
        if (end < ADAM_SINCE_MS) continue;                 // fresh start — no old games/stats
        const me = md.info.participants.find(p => p.puuid === pu);
        if (!me) continue;
        n++;
        adamSeen.set(String(id).replace(/^[A-Za-z]+\d+_/, ''), { win: !!me.win, champId: me.championId, champKey: me.championName || '', acctName: me.riotIdGameName || acct, queueId: md.info.queueId, date: end });
        // B4 consistency metric: per-game KDA samples per champ (variance → boom-bust flag).
        ((adamChampPerf[acct] = adamChampPerf[acct] || {})[me.championId] = adamChampPerf[acct][me.championId] || []).push((me.kills + me.assists) / Math.max(1, me.deaths));
        bA.record.games++; if (me.win) bA.record.wins++;
        const pool = bA.pools[acct] = bA.pools[acct] || {};
        const c = pool[me.championId] = pool[me.championId] || { championId: me.championId, games: 0, wins: 0 };
        c.games++; if (me.win) c.wins++;
        ;(bA.games = bA.games || []).push({ id, win: !!me.win, date: end, picks: { [acct]: me.championId }, bans: { our: [], their: [] } });
        // Stats keyed per ACCOUNT + GAME MODE (Solo/Duo, ARAM, Arena …) — the MonkeyDAdam Stats
        // tab shows a row per account × mode, never mixed. Team totals = his 5-man team that game.
        const mates = md.info.participants.filter(p => p.teamId === me.teamId);
        const durMin = (md.info.gameDuration || 0) / 60;
        const g = acc('adam', acct, queueLabel(md.info.queueId));
        g.games++; if (me.win) g.wins++;
        g.k += me.kills || 0; g.d += me.deaths || 0; g.a += me.assists || 0;
        g.gold += me.goldEarned || 0; g.dmg += me.totalDamageDealtToChampions || 0;
        g.vis += me.visionScore || 0; g.wards += me.wardsPlaced || 0;
        g.cs += (me.totalMinionsKilled || 0) + (me.neutralMinionsKilled || 0); g.mins += durMin;
        g.teamK += mates.reduce((s, p) => s + (p.kills || 0), 0);
        g.teamGold += mates.reduce((s, p) => s + (p.goldEarned || 0), 0);
        g.teamDmg += mates.reduce((s, p) => s + (p.totalDamageDealtToChampions || 0), 0);
        g.teamVis += mates.reduce((s, p) => s + (p.visionScore || 0), 0);
      }
      if (!ids || ids.length < cnt) break;
    }
    console.log(`adam (MonkeyDAdam, non-full-team, all queues): ${n} of last ${ADAM_DEPTH} matches`);

    // ── Heal live-drafts.json from Riot truth. Arena/odd-mode results don't parse from the LCU
    // (captures sit at result null → the store skips them → Tracker/Picks stay empty even while
    // the Stats tab shows Riot numbers), and the companion can miss a game entirely. Patch null
    // results + missing picks on existing adam entries, and append minimal entries for missed
    // games — every key refresh re-syncs the tab's store to Riot.
    if (adamSeen.size) try {
      let keyToName = {};   // ddragon numeric key → display name ("MonkeyKing" isn't "Wukong")
      try {
        const vs = await getJSON('https://ddragon.leagueoflegends.com/api/versions.json');
        const cd = await getJSON(`https://ddragon.leagueoflegends.com/cdn/${vs[0]}/data/en_US/champion.json`);
        for (const k in cd.data) keyToName[cd.data[k].key] = cd.data[k].name;
      } catch {}
      const champName = i => keyToName[String(i.champId)] || i.champKey;
      const DRAFTS = path.resolve(__dirname, '..', 'live-drafts.json');
      const drafts = JSON.parse(fs.readFileSync(DRAFTS, 'utf8'));
      const byNum = new Map(drafts.map(d => [String(d.gameId).replace(/^[A-Za-z]+\d+_/, ''), d]));
      let healed = 0, added = 0;
      for (const [num, info] of adamSeen) {
        const e = byNum.get(num);
        if (e) {
          if (e.result !== 'win' && e.result !== 'loss') { e.result = info.win ? 'win' : 'loss'; healed++; }
          const side = e[e.ourSide || 'blue'] = e[e.ourSide || 'blue'] || { picks: [], bans: [], names: [] };
          if (!(side.picks || []).some(Boolean) && champName(info)) { side.picks = [champName(info)]; side.names = [info.acctName]; healed++; }
        } else {
          drafts.unshift({ gameId: Number(num) || num, queueId: info.queueId, date: new Date(info.date).toISOString(),
            mode: 'adam', ourSide: 'blue', result: info.win ? 'win' : 'loss', live: false,
            blue: { picks: [champName(info)].filter(Boolean), bans: [], names: [info.acctName] },
            red: { picks: [], bans: [], names: [] },
            notes: 'Recovered from Riot match-v5 (MonkeyDAdam)' });
          added++;
        }
      }
      if (healed || added) { fs.writeFileSync(DRAFTS, JSON.stringify(drafts, null, 2)); console.log(`adam heal: ${healed} patch(es), ${added} added to live-drafts.json`); }
    } catch (e) { console.log('adam heal skipped:', e.message); }
  }

  // ── TEAM-GAME RECOVERY: a full-roster flex/ranked5 match Riot knows about that never
  // reached live-drafts.json — the companion or PC died before game-complete (Cowork caught
  // exactly this on the 08-15 block's last scrim). Without it the game counts in the Riot
  // record/stats while the tracker and match history never show it, so the two disagree
  // forever. match-v5 is the right source: it carries picks, BANS, real teamPosition roles and
  // both sides' names, so a recovered entry is verified-quality — unlike an op.gg backfill (no
  // bans) or a client heal (no teamPosition).
  if (fullTeamIds.size) try {
    const DRAFTS = path.resolve(__dirname, '..', 'live-drafts.json');
    const drafts = JSON.parse(fs.readFileSync(DRAFTS, 'utf8'));
    const known = new Set(drafts.map(d => String(d.gameId).replace(/^[A-Za-z]+\d+_/, '')));
    const kn = {};
    try {
      const vs = await getJSON('https://ddragon.leagueoflegends.com/api/versions.json');
      const cd = await getJSON('https://ddragon.leagueoflegends.com/cdn/' + vs[0] + '/data/en_US/champion.json');
      for (const k in cd.data) kn[cd.data[k].key] = cd.data[k].name;
    } catch {}
    // GAP-FILL ONLY, never extend the record backwards: recovery is capped at the oldest game
    // each mode already tracks. Without this it reached back to 2025-10-04 and pulled ~54
    // pre-tracking flex games in, reversing Adam's 07-09 'no backfill, going forward only' call.
    const oldest = {};
    for (const d of drafts) {
      const m = d.mode; if (m !== 'flex' && m !== 'ranked5') continue;
      const t = Date.parse(d.date || 0); if (!t) continue;
      const day = t - (t % 86400000);                       // floor to UTC midnight
      if (oldest[m] == null || day < oldest[m]) oldest[m] = day;
    }
    const cname = p => kn[String(p.championId)] || p.championName || null;
    const ORD = { TOP: 0, JUNGLE: 1, MIDDLE: 2, BOTTOM: 3, UTILITY: 4 };
    let recovered = 0;
    for (const id of fullTeamIds) {
      const num = String(id).replace(/^[A-Za-z]+\d+_/, '');
      if (known.has(num)) continue;
      const md = await getMatch(id);
      if (!md || !md.info) continue;
      const ps = md.info.participants || [];
      const ourTeamId = (ps.find(p => puuidToKey[p.puuid]) || {}).teamId;
      if (!ourTeamId) continue;
      const sideOf = teamId => {
        const five = fillSeats(ps.filter(p => p.teamId === teamId)).sort((a, b) => (ORD[a.teamPosition] ?? 9) - (ORD[b.teamPosition] ?? 9));
        if (five.length !== 5 || five.some(p => ORD[p.teamPosition] == null)) return null;   // no reliable seats -> skip
        const bans = ((md.info.teams || []).find(t => t.teamId === teamId) || {}).bans || [];
        return { picks: five.map(cname), roles: ['top', 'jungle', 'mid', 'adc', 'support'],
          names: five.map(p => p.riotIdGameName || p.summonerName || ''),
          bans: bans.slice().sort((a, b) => (a.pickTurn || 0) - (b.pickTurn || 0)).map(b => kn[String(b.championId)]).filter(Boolean) };
      };
      const ours = sideOf(ourTeamId), theirs = sideOf(ourTeamId === 100 ? 200 : 100);
      if (!ours || !theirs || ours.picks.some(x => !x)) continue;
      const mode = modeFor(md.info.queueId, md.info.gameEndTimestamp || md.info.gameCreation || 0);
      if (mode !== 'flex' && mode !== 'ranked5') continue;
      const gts = md.info.gameCreation || 0;
      if (oldest[mode] != null && gts < oldest[mode]) continue;   // predates tracking for this mode
      const ourSide = ourTeamId === 100 ? 'blue' : 'red';
      drafts.unshift({ gameId: Number(num) || num, date: new Date(md.info.gameCreation || Date.now()).toISOString(),
        queueId: md.info.queueId, mode, ourSide, result: ps.find(p => p.teamId === ourTeamId).win ? 'win' : 'loss',
        blue: ourSide === 'blue' ? ours : theirs, red: ourSide === 'blue' ? theirs : ours,
        enemyRolesVerified: true, live: false,
        notes: 'Recovered from Riot match-v5 (live capture missed this game)' });
      known.add(num); recovered++;
      console.log('✓ recovered missed ' + mode + ' game ' + num + ' from match-v5');
    }
    if (recovered) fs.writeFileSync(DRAFTS, JSON.stringify(drafts, null, 2));
    console.log('team recovery: ' + recovered + ' missed team game(s) added to live-drafts.json');
  } catch (e) { console.log('team recovery skipped:', e.message); }

  const payload = {
    generated: new Date().toISOString(),
    flex: shape(bucket('flex')),
    ranked5: shape(bucket('ranked5')),
    adam: shape(bucket('adam')),   // MonkeyDAdam tab — Adam's non-full-team games, all queues
    other: shape(bucket('other')),
    all: shape(all),
    solo,
  };

  // ── NEVER SHRINK: the record counts forever, but Riot's sliding window (MATCH_DEPTH) drops
  // old games as new ones push in — and transient 429s can hide ids for a run (flex silently
  // fell 40→29 games once). Union each mode's games with the PREVIOUS roster-data.js by game
  // id (fresh data wins per game) and rebuild record + pools from the union.
  let prevRD = null;
  try { const t = fs.readFileSync(OUT, 'utf8'); const pm = t.match(/=\s*(\{[\s\S]*\})\s*;?\s*$/); if (pm) prevRD = JSON.parse(pm[1]); } catch {}
  const unionMode = (curB, prevB) => {
    const by = new Map();
    for (const g of ((prevB && prevB.games) || [])) if (g && g.id != null) by.set(String(g.id), g);
    for (const g of ((curB && curB.games) || [])) if (g && g.id != null) by.set(String(g.id), g);
    const games = [...by.values()].sort((a, z) => (z.date || 0) - (a.date || 0));
    const pools = {};
    for (const g of games) for (const k in (g.picks || {})) {
      const cid = g.picks[k];
      const pool = pools[k] = pools[k] || {};
      const c = pool[cid] = pool[cid] || { championId: cid, games: 0, wins: 0 };
      c.games++; if (g.win) c.wins++;
    }
    return { record: { games: games.length, wins: games.filter(g => g.win).length }, games,
      pools: Object.fromEntries(Object.entries(pools).map(([k, m2]) =>
        [k, Object.values(m2).map(c => ({ ...c, winRate: c.games ? Math.round(c.wins / c.games * 100) : 0 })).sort((a, z) => z.games - a.games)])) };
  };
  if (prevRD) {
    for (const m of ['flex', 'ranked5', 'adam', 'other']) payload[m] = unionMode(payload[m], prevRD[m]);
    payload.all = unionMode({ games: [].concat(payload.flex.games, payload.ranked5.games, payload.other.games) }, null);
  }

  // ── Heal NULL results on ANY recorded entry from Riot truth — all modes, not just adam.
  // (E.g. a ranked5 game whose end the companion missed sits at result null and the tracker
  // skips it, even while the stats already scored it.) The union games lists carry a win flag
  // per game id; every key refresh re-syncs the recorded entries to that.
  try {
    const strip = id => String(id).replace(/^[A-Za-z]+\d+_/, '');
    const winById = new Map();
    for (const mo of ['flex', 'ranked5', 'adam', 'other']) for (const g of (payload[mo].games || [])) winById.set(strip(g.id), !!g.win);
    const DRAFTS = path.resolve(__dirname, '..', 'live-drafts.json');
    const drafts = JSON.parse(fs.readFileSync(DRAFTS, 'utf8'));
    let fixed = 0;
    for (const d of drafts) {
      if (d.result === 'win' || d.result === 'loss') continue;
      const w = winById.get(strip(d.gameId));
      if (w != null) { d.result = w ? 'win' : 'loss'; fixed++; console.log(`✓ healed result for ${d.gameId}: ${d.result}`); }
    }
    if (fixed) fs.writeFileSync(DRAFTS, JSON.stringify(drafts, null, 2));
  } catch (e) { console.log('result heal skipped:', e.message); }

  // ── COACH-MODE enrichment for TEAM games (flex/ranked5, real ids): from cached match-v5,
  // (a) fill the enemy names Riot hides in champ select (post-game they're public — enables
  //     scouting repeat opponents), aligned to role order via teamPosition;
  // (b) attach per-game MACRO: duration, first blood/tower (ours?), dragon/baron/tower counts
  //     (us-them), and team gold diff @14 from the match TIMELINE (cached like matches).
  try {
    const strip = id => String(id).replace(/^[A-Za-z]+\d+_/, '');
    const getTimeline = async id => {
      const f = path.join(CACHE_DIR, String(id).replace(/[^\w-]/g, '') + '-tl.json');
      try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
      const tl = await getJSON(`https://${REGION}.api.riotgames.com/lol/match/v5/matches/${id}/timeline`);
      await sleep(GAP);
      if (tl && tl.info) { try { fs.writeFileSync(f, JSON.stringify(tl)); } catch {} }
      return tl;
    };
    const POSORD = { TOP: 0, JUNGLE: 1, MIDDLE: 2, BOTTOM: 3, UTILITY: 4 };
    const DRAFTS = path.resolve(__dirname, '..', 'live-drafts.json');
    const drafts = JSON.parse(fs.readFileSync(DRAFTS, 'utf8'));
    // ddragon key → display name (participants' championName is the INTERNAL name — "MonkeyKing").
    let keyToNameE = {};
    try {
      const vs = await getJSON('https://ddragon.leagueoflegends.com/api/versions.json');
      const cd = await getJSON(`https://ddragon.leagueoflegends.com/cdn/${vs[0]}/data/en_US/champion.json`);
      for (const k in cd.data) keyToNameE[cd.data[k].key] = cd.data[k].name;
    } catch {}
    let enriched = 0;
    for (const d of drafts) {
      if (d.mode !== 'flex' && d.mode !== 'ranked5') continue;
      if (/^opgg/.test(String(d.gameId))) continue;                  // synthetic backfills have no match data
      const mid = /^[A-Za-z]+\d+_/.test(String(d.gameId)) ? String(d.gameId) : 'NA1_' + strip(d.gameId);
      const md = await getMatch(mid);
      // LOUD failure: a team game match-v5 won't serve can never get names/roles/macro, and a
      // silent `continue` hid exactly that for three refreshes (Clash game 5604271653 — the id
      // 404s even though a same-day q400 game with the same players pulls fine). Say so.
      if (!md || !md.info) { console.log(`⚠ enrich: no match data for ${mid} (q${d.queueId || '?'}, ${(d.date || '').slice(0, 10)}) → HTTP ${_lastStatus} — names/roles/macro stay empty`); continue; }
      let dirty = false;
      const ourTeamId = (d.ourSide || 'blue') === 'blue' ? 100 : 200;
      const es = (d.ourSide || 'blue') === 'blue' ? 'red' : 'blue';
      // (a) enemy names, role-ordered (top→jng→mid→adc→sup)
      const eSide = d[es] = d[es] || { picks: [], bans: [], names: [] };
      const foes = fillSeats(md.info.participants.filter(p => p.teamId !== ourTeamId)).filter(p => p.teamPosition)
        .sort((a, b) => (POSORD[a.teamPosition] ?? 9) - (POSORD[b.teamPosition] ?? 9));
      if (!(eSide.names || []).some(Boolean)) {
        if (foes.length === 5) { eSide.names = foes.map(p => (p.riotIdGameName || '') + (p.riotIdTagline ? '#' + p.riotIdTagline : '')); dirty = true; }
      }
      // RE-TAG: names captured live or healed from the client before 09-12 have no Riot tag.
      // Rewrite them from match-v5, matched by CHAMPION so name[i] still describes pick[i].
      if (foes.length === 5 && (eSide.names || []).some(n => n && !String(n).includes('#'))) {
        const byChamp = {};
        for (const p of foes) { const cn = keyToNameE[String(p.championId)] || p.championName; if (cn && p.riotIdGameName && p.riotIdTagline) byChamp[cn] = p.riotIdGameName + '#' + p.riotIdTagline; }
        const next = (eSide.names || []).map((n, i) => (n && !String(n).includes('#') && byChamp[(eSide.picks || [])[i]]) ? byChamp[(eSide.picks || [])[i]] : n);
        if (JSON.stringify(next) !== JSON.stringify(eSide.names)) { eSide.names = next; dirty = true; }
      }
      // (a2) enemy picks role-ordered + VERIFIED from teamPosition (post-game ground truth).
      // Live captures hold enemy picks in pick order with guessed roles — every past role
      // mix-up (Xerath "top", Jhin "bot") needed a manual fix. match-v5 knows the real seats,
      // so auto-verify any entry that hasn't been hand-verified already (rv stays authoritative).
      if (!d.enemyRolesVerified && foes.length === 5) {
        const picks5 = foes.map(p => keyToNameE[String(p.championId)] || p.championName);
        if (picks5.every(Boolean)) {
          eSide.picks = picks5;
          // Names must move WITH the picks. Reordering picks into lane order while leaving names in
          // pick order attached every live-captured name to a different champion.
          eSide.names = foes.map(p => (p.riotIdGameName || '') + (p.riotIdTagline ? '#' + p.riotIdTagline : ''));
          eSide.roles = ['top', 'jungle', 'mid', 'adc', 'support'];
          d.enemyRolesVerified = true; dirty = true;
        }
      }
      // (b) per-game macro — re-derive while ANY macro piece is still missing (gd14/laneGd14/
      // patch got filled by DIFFERENT passes historically, and a guard that only checked two of
      // them left laneGd14 permanently null — Cowork caught it). Timelines are disk-cached, so
      // re-deriving is nearly free.
      if (!d.macro || d.macro.gd14 == null || !d.macro.patch || !d.macro.laneGd14) {
        const ts = md.info.teams || [];
        const ours = ts.find(t => t.teamId === ourTeamId), them = ts.find(t => t.teamId !== ourTeamId);
        const ob = k => [((ours || {}).objectives || {})[k]?.kills ?? 0, ((them || {}).objectives || {})[k]?.kills ?? 0];
        const macro = { dur: Math.round((md.info.gameDuration || 0) / 60),
          patch: String(md.info.gameVersion || '').split('.').slice(0, 2).join('.') || null,   // e.g. "16.13"
          fb: !!(((ours || {}).objectives || {}).champion || {}).first,
          ft: !!(((ours || {}).objectives || {}).tower || {}).first,
          drag: ob('dragon'), baron: ob('baron'), tower: ob('tower') };
        const tl = await getTimeline(mid);
        const fr = tl && tl.info && tl.info.frames && tl.info.frames[14];
        if (fr && fr.participantFrames) {
          let us = 0, en = 0;
          const laneUs = {}, laneThem = {};   // per-lane gold @14 (by teamPosition)
          for (const pid in fr.participantFrames) {
            const part = md.info.participants[+pid - 1]; if (!part) continue;
            const gold = fr.participantFrames[pid].totalGold || 0;
            const role = POS2ROLE[part.teamPosition];
            if (part.teamId === ourTeamId) { us += gold; if (role) laneUs[role] = (laneUs[role] || 0) + gold; }
            else { en += gold; if (role) laneThem[role] = (laneThem[role] || 0) + gold; }
          }
          if (us || en) macro.gd14 = us - en;
          const laneGd = {};
          for (const r of ['top', 'jungle', 'mid', 'adc', 'support']) if (laneUs[r] != null && laneThem[r] != null) laneGd[r] = laneUs[r] - laneThem[r];
          if (Object.keys(laneGd).length) macro.laneGd14 = laneGd;
        }
        if (d.macro && d.macro.gd14 != null && macro.gd14 == null) { macro.gd14 = d.macro.gd14; macro.laneGd14 = d.macro.laneGd14; }   // never lose earlier timeline data
        d.macro = macro; dirty = true;
      }
      if (dirty) enriched++;
    }
    if (enriched) { fs.writeFileSync(DRAFTS, JSON.stringify(drafts, null, 2)); console.log(`coach enrich: ${enriched} team game(s) got enemy names / macro`); }
  } catch (e) { console.log('coach enrich skipped:', e.message); }
  // Don't clobber good data with an empty pull (transient API issue / key trouble).
  if (all.record.games === 0 && !solo && fs.existsSync(OUT)) { console.error('0 full-roster games and no solo data — keeping existing roster-data.js.'); process.exit(1); }
  fs.writeFileSync(OUT, 'window.ROSTER_DATA = ' + JSON.stringify(payload) + ';\n');
  for (const m of ['flex', 'ranked5', 'adam', 'other', 'all'])
    console.log(`${m}: ${payload[m].record.wins}W-${payload[m].record.games - payload[m].record.wins}L of ${payload[m].record.games}`);

  // ── Per-position player stats (Stats tab) from real Riot participant data → roster-stats.json.
  // Merges: replaces each player we computed with their per-position object; leaves other players'
  // existing (op.gg-fallback) data untouched. Shares (dmg/gold/vision %) are player ÷ team total.
  try {
    const STATS_OUT = path.resolve(__dirname, '..', 'roster-stats.json');
    let existing = {}; try { existing = JSON.parse(fs.readFileSync(STATS_OUT, 'utf8')); } catch {}
    let wrote = 0;
    for (const mode of ['flex', 'ranked5', 'adam']) {   // adam = per-GAME-MODE keys, not roles
      existing[mode] = existing[mode] || {};
      const agg = statsAgg[mode] || {};
      for (const k in agg) {
        const byRole = {};
        for (const role in agg[k]) {
          const g = agg[k][role]; if (!g.games) continue;
          byRole[role] = {
            games: g.games, wr: Math.round(g.wins / g.games * 100),
            kda: +((g.k + g.a) / Math.max(1, g.d)).toFixed(2),
            avgK: +(g.k / g.games).toFixed(1), avgD: +(g.d / g.games).toFixed(1), avgA: +(g.a / g.games).toFixed(1),
            kp: g.teamK ? Math.round((g.k + g.a) / g.teamK * 100) : null,
            csm: g.mins ? +(g.cs / g.mins).toFixed(1) : null,
            dmg: g.teamDmg ? Math.round(g.dmg / g.teamDmg * 100) : null,
            goldp: g.teamGold ? Math.round(g.gold / g.teamGold * 100) : null,
            vsp: g.teamVis ? Math.round(g.vis / g.teamVis * 100) : null,
            wards: +(g.wards / g.games).toFixed(1),
          };
        }
        if (Object.keys(byRole).length) { existing[mode][k] = byRole; wrote++; }   // replace flat with per-position
      }
    }
    // B4 boom-bust (spec): champs whose per-game KDA swings wildly in Adam's own data — the
    // tool tags them 🎢 and (Diamond+ bracket) scores them down. Stored as champion IDs.
    for (const acct in adamChampPerf) {
      const bb = [];
      for (const cid in adamChampPerf[acct]) {
        const xs = adamChampPerf[acct][cid]; if (xs.length < 3) continue;
        const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
        const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / xs.length);
        if (mean > 0 && sd / mean >= 0.9) bb.push(+cid);
      }
      if (bb.length) { existing.adam = existing.adam || {}; existing.adam[acct] = existing.adam[acct] || {}; existing.adam[acct]._boombust = bb; wrote++; }
    }
    if (wrote) { existing.updated = new Date().toISOString(); existing.source = 'riot-match-v5';
      fs.writeFileSync(STATS_OUT, JSON.stringify(existing, null, 2));
      console.log(`per-position stats: wrote ${wrote} player(s) to roster-stats.json (from Riot match data)`); }
  } catch (e) { console.error('roster-stats write skipped:', e.message); }
  // Full-roster games by queueId. 440=Flex. A NEW id here = the Ranked 5's mode →
  // set RANKED5_QUEUE to it (top of this file) and re-run to split it from Flex.
  const QNAMES = { 420: 'Solo/Duo', 440: 'Flex', 400: 'Normal Draft', 430: 'Normal Blind', 490: 'Quickplay', 700: 'Clash', 0: 'Custom' };
  console.log('full-roster games by queueId:',
    Object.entries(queueTally).map(([q, n]) => `${q}${QNAMES[q] ? '(' + QNAMES[q] + ')' : ' ⟵ NEW?'}=${n}`).join('  '));
  console.log('wrote', OUT);
}
main().catch(e => { console.error('FATAL', e.message); process.exit(1); });
