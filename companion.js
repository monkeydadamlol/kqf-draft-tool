// KQF Draft Tool — LIVE COMPANION (run on your PC during games).
//   node companion.js      → open http://localhost:5500
//
// Serves the draft tool AND reads your live champ select from the League client
// (LCU API) so picks/bans auto-fill and suggestions update as the draft happens.
// The public website can't do this (browsers can't read your client) — this local
// app can, because it runs on your machine. Node only; no installs.

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';   // LCU uses a self-signed cert (local only)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const PORT = process.env.PORT || 5500;
const ROOT = path.resolve(__dirname);
const COMPANION_BUILD = '2026-06-27.cowork';   // bumped on companion changes — shown by /api/status
const LOCKFILES = [
  'C:\\Riot Games\\League of Legends\\lockfile',
  process.env.LOCALAPPDATA + '\\Riot Games\\League of Legends\\lockfile',
];
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const POS2ROLE = { top: 'top', jungle: 'jungle', middle: 'mid', bottom: 'adc', utility: 'support' };
const SCOUT_UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36' };

// Parse a summoner's ranked champion pool (games/wins/WR per champ) off their op.gg
// page — used to SCOUT enemy summoners and target-ban their comfort champs.
function parsePool(html) {
  const u = html.replace(/\\"/g, '"');
  const out = [], seen = new Set();
  const re = /"match_up_stats":/g; let m;
  while ((m = re.exec(u))) {
    const head = u.slice(Math.max(0, m.index - 800), m.index);
    const hm = [...head.matchAll(/\{"id":(\d+),"play":(\d+),"win":(\d+),"lose":(\d+),"win_rate":([\d.]+)/g)];
    if (!hm.length) continue;
    const x = hm[hm.length - 1], id = +x[1];
    if (id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push({ championId: id, games: +x[2], wins: +x[3], winRate: Math.round(+x[5]) });
  }
  return out.sort((a, b) => b.games - a.games);
}
// Aggregate a player's OP.GG champion pool into overall stats. Only fields OP.GG actually exposes
// for the player are computed (games, win rate, KDA, avg K/D/A) — CS/min, GPM, DMG%, vision etc.
// live in OP.GG's global meta data, NOT the player's pool, so they're intentionally omitted.
function parsePlayerStats(html) {
  const u = html.replace(/\\"/g, '"');
  const re = /"match_up_stats":/g; let m; const seen = new Set();
  let games = 0, wins = 0, K = 0, D = 0, A = 0;
  while ((m = re.exec(u))) {
    const head = u.slice(Math.max(0, m.index - 1400), m.index);
    const hm = [...head.matchAll(/\{"id":(\d+),"play":(\d+),"win":(\d+),"lose":(\d+),"win_rate":([\d.]+)/g)];
    if (!hm.length) continue;
    const x = hm[hm.length - 1], id = +x[1]; if (id <= 0 || seen.has(id)) continue; seen.add(id);
    const tail = head.slice(head.lastIndexOf('{"id":' + id));
    const km = tail.match(/"kda":\{"kda":[\d.]+,"kill":(\d+),"death":(\d+),"assist":(\d+)/);
    games += +x[2]; wins += +x[3];
    if (km) { K += +km[1]; D += +km[2]; A += +km[3]; }
  }
  if (!games) return null;
  return { games, wins, wr: Math.round(wins / games * 100), kda: +((K + A) / Math.max(1, D)).toFixed(2),
    avgK: +(K / games).toFixed(1), avgD: +(D / games).toFixed(1), avgA: +(A / games).toFixed(1) };
}
const _statsCache = {};   // "name#tag" -> { t, stats }
async function playerStats(name, tag) {
  const key = (name + '#' + tag).toLowerCase();
  const c = _statsCache[key];
  if (c && Date.now() - c.t < 30 * 60 * 1000) return c.stats;
  const url = `https://op.gg/summoners/na/${encodeURIComponent(name)}-${encodeURIComponent(tag || 'NA1')}/champions`;
  // op.gg occasionally returns a page without the embedded data — retry a couple times before giving up.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers: SCOUT_UA });
      if (r.ok) {
        const stats = parsePlayerStats(await r.text());
        if (stats) { _statsCache[key] = { t: Date.now(), stats }; return stats; }   // only cache SUCCESS
      }
    } catch { /* network hiccup — retry */ }
    await new Promise(r => setTimeout(r, 1200));
  }
  return null;   // not cached, so it retries next time
}
// Champion MASTERY (lifetime points + level) from the op.gg mastery page. The champions page
// only knows THIS SEASON's games, so 'their biggest champ' needs both: someone can have 3M
// lifetime points on a champ they've barely touched this split, or the reverse.
function parseMastery(html) {
  const u = html.replace(/\\"/g, '"');
  const out = [], seen = new Set();
  const re = /"champion_id":(\d+),"champion_name":"[^"]*"[^{}]{0,700}?"level":(\d+),"points":(\d+)/g;
  let m;
  while ((m = re.exec(u))) {
    const id = +m[1]; if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ championId: id, level: +m[2], points: +m[3] });
  }
  return out.sort((a, b) => b.points - a.points);
}
const _masteryCache = {};   // "name#tag" -> { t, list }
async function scoutMastery(name, tag) {
  const key = (name + '#' + tag).toLowerCase();
  const c = _masteryCache[key];
  if (c && Date.now() - c.t < 30 * 60 * 1000) return c.list;
  const url = `https://op.gg/summoners/na/${encodeURIComponent(name)}-${encodeURIComponent(tag || 'NA1')}/mastery`;
  const r = await fetch(url, { headers: SCOUT_UA });
  if (!r.ok) return null;
  const list = parseMastery(await r.text());
  if (list.length) _masteryCache[key] = { t: Date.now(), list };   // only cache success
  return list;
}
const _scoutCache = {};   // "name#tag" -> { t, pool }
async function scoutSummoner(name, tag) {
  const key = (name + '#' + tag).toLowerCase();
  const c = _scoutCache[key];
  if (c && Date.now() - c.t < 30 * 60 * 1000) return c.pool;   // 30-min cache
  const url = `https://op.gg/summoners/na/${encodeURIComponent(name)}-${encodeURIComponent(tag || 'NA1')}/champions`;
  const r = await fetch(url, { headers: SCOUT_UA });
  if (!r.ok) return null;
  const pool = parsePool(await r.text());
  if (pool.length) _scoutCache[key] = { t: Date.now(), pool };   // only cache success
  return pool;
}

function lcuAuth() {
  for (const f of LOCKFILES) {
    try {
      const parts = fs.readFileSync(f, 'utf8').split(':');   // name:pid:port:password:protocol
      if (parts.length >= 5) return { port: parts[2], auth: 'Basic ' + Buffer.from('riot:' + parts[3]).toString('base64') };
    } catch { /* try next */ }
  }
  return null;
}
async function lcuGet(a, p) {
  const r = await fetch(`https://127.0.0.1:${a.port}${p}`, { headers: { Authorization: a.auth } });
  return r.ok ? r.json() : (r.status === 404 ? '404' : null);
}
// Parse a champ-select session into the tool's draft shape.
// Which side are WE on? Prefer the player's team field (100/1 = blue, 200/2 = red), then our
// own cell id (blue 0-4, red 5-9), then the team's cell range. Robust across draft types.
function detectBlue(s) {
  const myTeam = s.myTeam || [];
  const me = myTeam.find(c => c.cellId === s.localPlayerCellId) || myTeam[0];
  const tm = me && me.team;
  if (tm === 1 || tm === 100) return true;
  if (tm === 2 || tm === 200) return false;
  if (s.localPlayerCellId != null) return s.localPlayerCellId < 5;
  const cells = myTeam.map(c => c.cellId);
  return cells.length ? cells.every(c => c < 5) : true;
}
// Bans read from the champ-select ACTION log — the reliable live source. session.bans.*
// is flaky (often empty during tournament-draft ban phases), so we key off the ban actions
// (championId set = hovered or locked) and split them by the actor's cell into our/their.
function bansFromActions(s, myCells) {
  const mine = new Set(myCells), our = [], their = [];
  for (const phase of (s.actions || [])) for (const act of (phase || [])) {
    if (act.type !== 'ban' || !act.championId) continue;
    (mine.has(act.actorCellId) ? our : their).push(act.championId);
  }
  return { our, their };
}
const mergeBans = (a, b) => [...new Set([...(a || []), ...(b || [])].filter(Boolean))];
function parseSession(s) {
  const myCells = (s.myTeam || []).map(c => c.cellId);
  const weAreBlue = detectBlue(s);
  const ourSide = weAreBlue ? 'blue' : 'red', theirSide = weAreBlue ? 'red' : 'blue';
  const teamPicks = (team) => (team || []).map(c => ({
    championId: c.championId || 0,
    role: POS2ROLE[c.assignedPosition] || null,
    name: c.gameName || c.summonerName || '',     // enemy names are usually hidden (empty) in ranked
    tag: c.tagLine || '',                          // tagline for op.gg scouting (when visible)
  })).filter(p => p.championId || p.role || p.name);   // keep name-only entries — the tool reads WHO is in the lobby before picks
  const ab = bansFromActions(s, myCells);
  const teams = {};
  teams[ourSide] = { picks: teamPicks(s.myTeam), bans: mergeBans(s.bans && s.bans.myTeamBans, ab.our) };
  teams[theirSide] = { picks: teamPicks(s.theirTeam), bans: mergeBans(s.bans && s.bans.theirTeamBans, ab.their) };
  const me = (s.myTeam || []).find(c => c.cellId === s.localPlayerCellId);
  const queueId = s.queueId || null;
  // Full-roster check (same as the capture path): 5 of our accounts on our team → flex/ranked5
  // buckets; anything else is Adam's solo/partial/other-mode game → the MonkeyDAdam tab.
  // Ranked 5's queues (710 + 700 Clash) run 4 core + ONE rotating random per Adam — 4-of-5
  // still counts as the team (the tool records the stranger under its 'random' fill slot).
  const alliesLive = (s.myTeam || []).map(c => foldName(c.gameName || c.summonerName || '')).filter(Boolean);
  const liveFull = (s.myTeam || []).length >= 5 && alliesLive.filter(n => ROSTER_NAMES.has(n)).length >= rosterNeed(queueId);
  // WHO IS PICKING RIGHT NOW on our team (per Adam 12/21: in full 5-stacks the tool follows
  // each pick through the draft). From the action in progress; role is the client's assigned
  // position when exposed, else just the name (the tool maps it to the roster role).
  let onClock = null;
  for (const phase of (s.actions || [])) for (const act of phase) {
    if (!act.isInProgress || act.completed || act.type !== 'pick') continue;
    const c = (s.myTeam || []).find(x => x.cellId === act.actorCellId);
    if (c) onClock = { role: POS2ROLE[c.assignedPosition] || null, name: c.gameName || c.summonerName || '', me: c.cellId === s.localPlayerCellId };
  }
  return { active: true, ourSide, onClock, myRole: me ? (POS2ROLE[me.assignedPosition] || null) : null, teams,
    queueId, mode: bucketMode(queueId, liveFull), fullRoster: liveFull,   // 'flex' | 'ranked5' | 'adam'
    phase: (s.timer && s.timer.phase) || '',
    // Diagnostics for verifying side/ban detection on a live draft (visible via /api/lcu).
    _debug: { ourSide, localCell: s.localPlayerCellId, myCells, theirCells: (s.theirTeam || []).map(c => c.cellId),
      teamField: me && me.team, banActions: (ab.our.length + ab.their.length), sessionBans: ((s.bans && s.bans.myTeamBans) || []).filter(Boolean).length } };
}
// Which account is logged into the client right now (Adam switches between his main and
// off-accounts). Cached for 30s — cheap to keep fresh, and the tool auto-highlights the
// active account's card on the MonkeyDAdam tab.
let _meCache = { t: 0, name: '' };
async function currentAccountName(a) {
  if (Date.now() - _meCache.t < 30000 && _meCache.name) return _meCache.name;
  try {
    const me = await lcuGet(a, '/lol-summoner/v1/current-summoner');
    if (me && me !== '404') _meCache = { t: Date.now(), name: me.gameName || me.displayName || '' };
  } catch {}
  return _meCache.name;
}
async function champSelect() {
  const a = lcuAuth();
  if (!a) return { active: false, reason: 'League client not running' };
  try {
    const meName = await currentAccountName(a);
    let gamePhase = '';
    try { const gf = await lcuGet(a, '/lol-gameflow/v1/phase'); if (gf && gf !== '404') gamePhase = String(gf); } catch {}
    const s = await lcuGet(a, '/lol-champ-select/v1/session');
    if (s === '404' || !s) return { active: false, reason: gamePhase ? ('phase: ' + gamePhase) : 'not in champ select', gamePhase, me: meName };
    // The champ-select session doesn't reliably carry queueId — pull it from the gameflow
    // session (same source watchTick uses) so rosterNeed/bucketMode see the real queue
    // (matters for the 4-core+random Ranked 5's/Clash check).
    if (!s.queueId) try {
      const gs = await lcuGet(a, '/lol-gameflow/v1/session');
      const q = gs && gs !== '404' && gs.gameData && gs.gameData.queue && gs.gameData.queue.id;
      if (q) s.queueId = q;
    } catch {}
    const parsed = parseSession(s); parsed.gamePhase = gamePhase || 'ChampSelect'; parsed.me = meName;
    return parsed;
  } catch (e) { return { active: false, reason: String(e.message || e) }; }
}

// ── Live draft auto-capture ─────────────────────────────────────────────────
// Watches the League client across champ select → game → result, and saves each
// completed draft (full pick/ban ORDER, both teams, mode, W/L) to live-drafts.json
// — which the tool merges into its learning history. Pick order is only available
// live (Riot's post-game API omits it), so this is the only way to capture it.
const DRAFTS_FILE = path.join(ROOT, 'live-drafts.json');
// We ONLY track two modes: Flex (queueId 440) and Ranked 5's / scrims (queueId 710, shown as
// "Featured" on op.gg — tournament draft). Every other queue is null and NOT captured/synced.
// NOTE: queueId 2400 is "ARAM: Mayhem" (an event mode), NOT Ranked 5's — do not track it.
// 700 = Clash: per Adam it RECORDS in the ranked5 bucket (same team, tournament draft) and the
// tool labels it "Clash" in the history via queueId. Clash lobbies expose enemy names → live
// scouting works during its champ select.
const QUEUE_MODE = { 440: 'flex', 710: 'ranked5', 700: 'ranked5' };
function resolveMode(queueId) { return QUEUE_MODE[queueId] || null; }
// Which tab/bucket a game belongs to: Ranked 5's (710) and FULL-roster Flex keep their modes;
// EVERYTHING else on this client (solo/duo, partial-stack flex, normals, ARAM, events, customs)
// is 'adam' — the MonkeyDAdam tab tracks Adam across all non-full-team games.
// How many CORE roster accounts make a team game in this queue: Ranked 5's (710) and Clash
// (700) run with up to TWO rotating randoms (per Adam 7/18, second fill 7/31), so 3 core
// accounts still count as the team; flex needs the full 5.
function rosterNeed(queueId) { return (queueId === 710 || queueId === 700) ? 3 : 5; }
function bucketMode(queueId, fullRoster) {
  const m = resolveMode(queueId);
  // Partial-stack scrims (q710 without 5 roster accounts — e.g. 3 roster + 2 friends) are
  // Adam's games, not the team's. Live capture sees the lobby, so fullRoster is reliable here.
  if (m === 'ranked5') return fullRoster ? 'ranked5' : 'adam';
  if (m === 'flex' && fullRoster) return 'flex';
  return 'adam';
}
// The MonkeyDAdam tab starts FRESH from feature launch (per Adam: no old games/stats pulled) —
// the match-history safety net only records adam-bucket games newer than this.
const ADAM_SINCE = '2026-07-03T12:00:00Z';
// Roster account names (folded) — used to detect a FULL-roster game. Live drafting
// always runs off MonkeyDAdam's client; teammates' names are visible in champ select.
// foldName strips diacritics BEFORE lowercasing so accounts like "IHateThišGame" match the
// plain-ascii "ihatethisgame" the roster stores (š survives toLowerCase, so lowercase alone fails).
const foldName = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const ROSTER_NAMES = new Set(['thedrunkofrivia', 'teemoboy2011', 'styiebender', 'monkeydadam', 'yoitssam', 'lp fisherman']);
// Include any custom-added players (e.g. Kyle / "maul me maybe") so full-roster detection
// and per-player learning count them too.
// Riot TAGS for our own accounts. Lookups that arrive without a tag used to default to NA1,
// which silently resolves nothing for Teemoboy2011#Smile or IHATETHISGAME#3333 — Trey was
// unscoutable on both accounts and nothing flagged it, because an empty pool looks like data.
const ROSTER_TAGS = { thedrunkofrivia: 'NA1', teemoboy2011: 'Smile', styiebender: 'NA1', monkeydadam: 'NA1',
  yoitssam: 'NA1', 'lp fisherman': 'NA1', 'maul me maybe': 'NA1', ihatethisgame: '3333', shinytinkaton: '0959', auto10deaths: 'NA1' };
try {
  const _ex = JSON.parse(fs.readFileSync(path.join(ROOT, 'roster-custom.json'), 'utf8'));
  for (const p of (Array.isArray(_ex) ? _ex : [])) if (p && p.name) {
    ROSTER_NAMES.add(foldName(p.name));
    if (p.opggTag) ROSTER_TAGS[foldName(p.name)] = p.opggTag;
  }
} catch { /* no custom players */ }
// The tag to use: what the caller sent, unless they sent none — then our roster's known tag.
const tagFor = (name, sent) => (sent && sent.trim()) || ROSTER_TAGS[foldName(name)] || 'NA1';
const POS_ROLE = { top: 0, jungle: 1, mid: 2, adc: 3, support: 4 };
let CHAMP_NAME = {};       // championId -> name (from Data Dragon, loaded at startup)
let myPuuid = null;
const watch = { pending: null, savedIds: new Set(), tries: 0 };
// Periodic passes actually scheduled at startup — printed to the log and exposed on
// /api/status so "is it running?" is answerable directly instead of inferred from missing output.
const SCHEDULED = [];
// Whether the LCU actually ANSWERED on the last heal tick. A lockfile outlives a crashed or
// restarting client, so lockfile-presence alone reported clientUp:true while every LCU call
// failed — which reads as 'the client was up, so the heal had its chance' when it never did.
let _lcuOk = false;
// Daily op.gg meta refresh for the LOCAL champ-data.js (see the 'meta-data' pass).
let _metaRefreshing = false;
function refreshMetaIfStale() {
  if (_metaRefreshing) return;
  const file = path.join(ROOT, 'champ-data.js');
  let ageH = Infinity;
  try { ageH = (Date.now() - fs.statSync(file).mtimeMs) / 3600000; } catch {}
  if (ageH < 20) return;
  _metaRefreshing = true;
  console.log(`↻ champ-data.js is ${isFinite(ageH) ? Math.round(ageH) + 'h' : 'missing'} old — re-pulling op.gg meta…`);
  const logFd = fs.openSync(path.join(ROOT, 'refresh-opgg.log'), 'w');
  const child = spawn(process.execPath, ['scripts/refresh-opgg.js'], { cwd: ROOT, stdio: ['ignore', logFd, logFd], windowsHide: true });
  child.on('exit', (code) => {
    _metaRefreshing = false;
    try { fs.closeSync(logFd); } catch {}
    console.log(code === 0 ? '✓ op.gg meta refreshed (reload the tool to use it)' : `✗ op.gg meta refresh failed (code ${code}) — see refresh-opgg.log; kept the old data`);
  });
}

function loadDrafts() { try { return JSON.parse(fs.readFileSync(DRAFTS_FILE, 'utf8')) || []; } catch { return []; } }
// Fingerprint a game so the SAME match dedupes across sources — a live capture (real Riot gameId)
// and a Cowork op.gg backfill (synthetic gameId) of the same game must collapse to one row.
function fingerprintOf(e) {
  const our = e[e.ourSide] || {};
  const champs = (our.picks || []).filter(Boolean).map(c => String(c).toLowerCase()).sort().join(',');
  return (resolveMode(e.queueId) || e.mode || '?') + '|' + champs + '|' + (e.date || '').slice(0, 10);
}
const isRealId = id => /^\d+$/.test(String(id == null ? '' : id));   // real Riot id vs synthetic "opgg-…"
function entryRichness(e) {
  const bans = (((e.blue && e.blue.bans) || []).filter(Boolean).length) + (((e.red && e.red.bans) || []).filter(Boolean).length);
  const enemy = (((e[e.ourSide === 'blue' ? 'red' : 'blue'] || {}).picks) || []).filter(Boolean).length;
  return (isRealId(e.gameId) ? 4 : 0) + (bans > 0 ? 2 : 0) + (enemy > 0 ? 1 : 0) + (e.result ? 1 : 0);
}
// ── §6 VERDICT INSTRUMENTATION ─────────────────────────────────────────────────────────────
// The draft engine's end-of-draft call, held here until the game it belongs to is saved. It used
// to live only in the page and was attached by one attempt ten seconds after the game ended —
// before the save had usually landed — so 0 of 39 ranked5 games ever carried one. The companion
// is alive for the whole game, so it holds the call, writes it to disk (a restart mid-game can't
// lose it), and pins it on save. Matched by our side's five champion names.
const VERDICT_FILE = path.join(ROOT, 'pending-verdict.json');
let _pendingVerdict = (() => { try { return JSON.parse(fs.readFileSync(VERDICT_FILE, 'utf8')); } catch { return null; } })();
const champFp = side => ((side && side.picks) || []).filter(Boolean).map(n => String(n).toLowerCase()).sort().join(',');
function attachVerdict(entry) {
  const v = _pendingVerdict;
  if (!v || !entry || entry.verdict) return false;
  if (Date.now() - v.at > 4 * 3600e3) return false;                         // a draft from hours ago
  if (champFp(entry[entry.ourSide || 'blue']) !== v.fp) return false;       // must be THIS draft
  entry.verdict = v.verdict;
  _pendingVerdict = null; try { fs.unlinkSync(VERDICT_FILE); } catch {}
  console.log(`✓ verdict pinned to game ${entry.gameId}: ${entry.verdict.call}`);
  return true;
}
// Keep EVERY Flex / Ranked 5's game forever (they're the team record + calibration data) and cap
// only the rest (MonkeyDAdam solo/normals/ARAM). The old flat 200 cap let solo games push team
// games out: 18 team games were lost that way by Dec 2026 (restored from a backup).
const OTHER_CAP = 3000;   // 2026-12-27: raised so last season's Norms/Solo games are kept after the season switch
function trimDrafts(arr) {
  let other = 0;
  for (let i = 0; i < arr.length; i++) {
    const m = arr[i] && arr[i].mode;
    if (m === 'flex' || m === 'ranked5') continue;
    if (++other > OTHER_CAP) { arr.splice(i, 1); i--; }
  }
  return arr;
}
function saveDraftEntry(entry) {
  attachVerdict(entry);   // pin the end-of-draft call before the game is written
  const all = loadDrafts();
  if (entry.gameId != null && all.some(d => d.gameId === entry.gameId)) return;   // exact gameId already saved
  // Same match from a different source? Keep the richer one (real id / bans / enemy / result).
  const fp = fingerprintOf(entry);
  const i = all.findIndex(d => fingerprintOf(d) === fp && fp.split('|')[1]);   // require non-empty champ list
  if (i >= 0) {
    if (entryRichness(entry) > entryRichness(all[i])) {
      all[i] = entry; fs.writeFileSync(DRAFTS_FILE, JSON.stringify(all, null, 2));
      console.log(`↻ enriched draft (${entry.mode}, ${entry.gameId}) — replaced a thinner duplicate`);
    }
    return;   // don't add a duplicate row
  }
  all.unshift(entry);
  trimDrafts(all);
  fs.writeFileSync(DRAFTS_FILE, JSON.stringify(all, null, 2));
  console.log(`✓ captured draft (game ${entry.gameId}, ${entry.mode}${entry.result ? ', ' + entry.result : ''})`);
}
async function loadChampNames() {
  try {
    const ver = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0];
    const data = (await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${ver}/data/en_US/champion.json`)).json()).data;
    for (const c of Object.values(data)) CHAMP_NAME[+c.key] = c.name;
  } catch { /* names fill best-effort; ids still saved */ }
}
const nm = id => CHAMP_NAME[id] || null;

// Build the saved-draft-shaped snapshot (names) from a champ-select session.
function snapshotDraft(s) {
  const myCells = (s.myTeam || []).map(c => c.cellId);
  const weBlue = detectBlue(s);
  const ourSide = weBlue ? 'blue' : 'red';
  const side = { blue: { picks: [null,null,null,null,null], bans: [null,null,null,null,null], names: ['','','','',''], roles: ['top','jungle','mid','adc','support'] },
                 red:  { picks: [null,null,null,null,null], bans: [null,null,null,null,null], names: ['','','','',''], roles: ['top','jungle','mid','adc','support'] } };
  const teamSideOf = cell => (cell < 5) === weBlue ? ourSide : (ourSide === 'blue' ? 'red' : 'blue');
  const fill = (cells, isOurTeam) => (cells || []).forEach(c => {
    const sd = isOurTeam ? ourSide : (ourSide === 'blue' ? 'red' : 'blue');
    const slot = POS_ROLE[POS2ROLE[c.assignedPosition]] ?? side[sd].picks.indexOf(null);
    if (slot >= 0 && c.championId) {
      side[sd].picks[slot] = nm(c.championId);
      side[sd].roles[slot] = POS2ROLE[c.assignedPosition] || side[sd].roles[slot];
      // Record WHO played it (summoner gameName) — our team always (per-player learning), and
      // the ENEMY side too whenever the client exposes names (Clash/customs do; ranked hides
      // them → stays ''). Was our-team-only, which shipped Clash game 5604271653 with empty
      // enemy names despite them being visible in champ select (Cowork bug flag 7/19).
      // Enemy names keep their Riot TAG as Name#TAG — the form match-v5 enrichment already writes —
      // so an opponent can be looked up on op.gg later. Dropping it left 25 of 39 scrims with names
      // no one could resolve. Our side stays bare: the roster matches on the plain name.
      const _nm = c.gameName || c.summonerName || '';
      side[sd].names[slot] = (!isOurTeam && _nm && c.tagLine) ? _nm + '#' + c.tagLine : _nm;
    }
  });
  fill(s.myTeam, true); fill(s.theirTeam, false);
  // FULL-ROSTER check: enough of our team are roster accounts? (LP Fisherman subbing in still
  // counts; Ranked 5's/Clash accept 4 core + one rotating random per rosterNeed.)
  const allies = (s.myTeam || []).map(c => foldName(c.gameName || c.summonerName || '')).filter(Boolean);
  const fullRoster = (s.myTeam || []).length >= 5 && allies.filter(n => ROSTER_NAMES.has(n)).length >= rosterNeed(s.queueId || null);
  // Bans from the action log (reliable) merged with session.bans.* — mapped to champ names.
  const ab = bansFromActions(s, (s.myTeam || []).map(c => c.cellId));
  const banList = (arr) => mergeBans(arr, []).map(nm).filter(Boolean);
  side[ourSide].bans = banList(mergeBans(s.bans && s.bans.myTeamBans, ab.our));
  side[ourSide === 'blue' ? 'red' : 'blue'].bans = banList(mergeBans(s.bans && s.bans.theirTeamBans, ab.their));
  // Pick/ban order from the action log.
  const sequence = [];
  for (const phase of (s.actions || [])) for (const act of phase) {
    if (!act.completed || !act.championId) continue;
    sequence.push({ team: teamSideOf(act.actorCellId), type: act.type === 'ban' ? 'ban' : 'pick', champ: nm(act.championId) });
  }
  return { ourSide, sequence, blue: side.blue, red: side.red, fullRoster };
}
// Role for a post-game participant: teamPosition if present, else lane+role heuristic.
function lcuRoleOf(p) {
  const tp = (p.teamPosition || '').toLowerCase();
  if (POS2ROLE[tp]) return POS2ROLE[tp];
  const lane = ((p.timeline && p.timeline.lane) || p.lane || '').toUpperCase();
  const role = ((p.timeline && p.timeline.role) || p.role || '').toUpperCase();
  if (lane === 'TOP') return 'top';
  if (lane === 'JUNGLE') return 'jungle';
  if (lane === 'MIDDLE' || lane === 'MID') return 'mid';
  if (lane === 'BOTTOM' || lane === 'BOT') return role.includes('SUPPORT') ? 'support' : 'adc';
  return null;
}
// Pull a finished game from LCU match history (recent window). gameId optional → latest.
async function fetchGame(a, gameId) {
  const mh = await lcuGet(a, '/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=19');
  const games = (mh && mh.games && mh.games.games) || [];
  return gameId ? games.find(x => x.gameId === gameId) : games[0];
}
// Rebuild a saved-draft-shaped object from POST-GAME match data — has picks, result, AND bans
// reliably (the live champ-select doesn't always expose bans, e.g. Ranked 5's). No pick ORDER.
function parseGame(g) {
  if (!g) return null;
  const idents = {};
  for (const pi of (g.participantIdentities || [])) idents[pi.participantId] = pi.player || {};
  const parts = (g.participants || []).map(p => {
    const pl = idents[p.participantId] || {};
    return { championId: p.championId, teamId: p.teamId, role: lcuRoleOf(p),
      name: pl.gameName || pl.summonerName || '', tag: pl.tagLine || '', puuid: pl.puuid || '', win: !!(p.stats && p.stats.win) };
  });
  const meP = parts.find(p => p.puuid === myPuuid) || parts[0];
  if (!meP) return null;
  const ourTeamId = meP.teamId, ourSide = ourTeamId === 100 ? 'blue' : 'red';
  const ourCount = parts.filter(p => p.teamId === ourTeamId && ROSTER_NAMES.has(foldName(p.name))).length;
  const bansByTeam = {};
  for (const t of (g.teams || [])) bansByTeam[t.teamId] = (t.bans || []).slice()
    .sort((x, y) => (x.pickTurn || 0) - (y.pickTurn || 0)).map(b => b.championId).filter(c => c > 0);
  // Names for BOTH sides: post-game the client exposes every summoner, so the enemy side can
  // be filled here even when champ select hid them (ranked) — this is what heals entries whose
  // match-v5 fetch fails (Clash ids Riot won't serve).
  // The roles array stays the CANONICAL top→jungle→mid→adc→support order and is never
  // overwritten by a claimed role: post-game LCU data has no teamPosition (verified
  // 2026-07-31 — only the legacy lane/role fields, which report TWO junglers per team), so a
  // displaced pick used to stamp its wrong claim onto whatever slot it landed in, producing
  // vectors like [jungle, jungle, mid, adc, support]. `exact` records whether all five mapped
  // to distinct canonical slots — only then are these roles trustworthy enough to verify.
  const buildSide = (teamId, withNames) => {
    const sd = { picks: [null,null,null,null,null], bans: [], names: ['','','','',''], roles: ['top','jungle','mid','adc','support'], exact: true };
    for (const p of parts.filter(x => x.teamId === teamId)) {
      let slot = POS_ROLE[p.role];
      if (slot == null || sd.picks[slot]) { slot = sd.picks.indexOf(null); sd.exact = false; }
      if (slot >= 0 && slot < 5) { sd.picks[slot] = nm(p.championId); sd.names[slot] = (!withNames && p.name && p.tag) ? p.name + '#' + p.tag : p.name; }
    }
    sd.bans = (bansByTeam[teamId] || []).map(nm).filter(Boolean);
    return sd;
  };
  return { ourSide, fullRoster: ourCount >= rosterNeed(g.queueId), result: meP.win ? 'win' : 'loss',
    queueId: g.queueId, date: new Date(g.gameCreation || Date.now()).toISOString(),
    blue: buildSide(100, ourSide === 'blue'), red: buildSide(200, ourSide === 'red') };
}
// Safety net: auto-save any completed full-roster game that the live watcher missed (e.g. the
// companion restarted mid-game) — reconstructed entirely from match history, bans included.
// healOnlyAll: never ADD games from client history — only fill gaps in entries we already have
// (enemy names, verified roles, bans, results). That's the mode we schedule, because "what gets
// recorded" is deliberately owned by the live captures; this pass only completes those records.
async function reconcileMatchHistory(a, healOnlyAll = false) {
  try {
    if (!myPuuid) { const me = await lcuGet(a, '/lol-summoner/v1/current-summoner'); if (me && me !== '404') myPuuid = me.puuid; }
    if (!myPuuid) return 0;
    // Page 1 (last 20) does everything. Deeper pages are HEAL-ONLY: they fill gaps in games we
    // already have (enemy names, bans, results) without re-adding old games that were
    // deliberately cleaned server-side. Needed because a game can sit unhealed for days when
    // match-v5 won't serve it — the client's own history is then the only source.
    const PAGES = [[0, 19, healOnlyAll], [20, 59, true]];
    const games = [];
    for (const [beg, end, healOnly] of PAGES) {
      const mh = await lcuGet(a, `/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=${beg}&endIndex=${end}`);
      const gs = (mh && mh !== '404' && mh.games && mh.games.games) || [];
      for (const g of gs) games.push({ g, healOnly });
      if (gs.length < (end - beg + 1)) break;   // client history exhausted
    }
    const drafts = loadDrafts();
    const byId = new Map(drafts.map(d => [d.gameId, d]));
    let changed = 0, dirty = false;
    // Riot STRIPS the match-history LIST payload for Clash and Ranked 5's — those games come
    // back with a single participant (us), so parseGame sees no teammates or enemies and every
    // heal silently no-ops. The per-game endpoint is NOT stripped: /games/<id> returns all ten
    // players. Verified 2026-07-31 on Clash 5604271653 (list: 1 participant; direct: 10 names).
    // Only fetched when the list copy is short, so it costs one extra call per stripped game.
    const fullGame = async (g) => {
      if ((g.participants || []).length >= 10 || !g.gameId) return g;
      const one = await lcuGet(a, `/lol-match-history/v1/games/${g.gameId}`);
      return (one && one !== '404' && (one.participants || []).length >= 10) ? one : g;
    };
    for (const { g, healOnly } of games) {
      const gid = g.gameId; if (!gid) continue;
      const existing = byId.get(gid);
      if (existing) {
        // Already saved — backfill anything the live capture missed: bans (Ranked 5's hides
        // them), the RESULT (companion/PC closed before game end → result stuck at null), and
        // ENEMY NAMES + verified roles. That last one is the client's job whenever match-v5
        // can't serve the match at all (observed on Clash game 5604271653: the id 404s in
        // match-v5 forever, so the Riot enrichment can never heal it — the client can).
        const es = (existing.ourSide || 'blue') === 'blue' ? 'red' : 'blue';
        const eSide = existing[es];
        const noBans = !((existing.blue && existing.blue.bans || []).length) && !((existing.red && existing.red.bans || []).length);
        const noResult = existing.result !== 'win' && existing.result !== 'loss';
        const noEnemyNames = !!eSide && !(eSide.names || []).some(Boolean);
        if ((noBans && existing.blue && existing.red) || noResult || noEnemyNames) {
          const pg = parseGame(await fullGame(g));
          if (pg && noBans && existing.blue && existing.red && ((pg.blue.bans || []).length || (pg.red.bans || []).length)) {
            existing.blue.bans = pg.blue.bans; existing.red.bans = pg.red.bans; dirty = true; changed++;
            console.log(`✓ backfilled bans for game ${gid} from match history`);
          }
          if (pg && noResult && (pg.result === 'win' || pg.result === 'loss')) {
            existing.result = pg.result; dirty = true; changed++;
            console.log(`✓ backfilled result for game ${gid}: ${pg.result}`);
          }
          if (pg && noEnemyNames && (pg[es].names || []).some(Boolean)) {
            // Align names to the picks ALREADY stored (live-capture pick order) by champion,
            // rather than pasting the client's slot order over them — otherwise name[i] would
            // describe a different player than pick[i].
            const byChamp = {};
            (pg[es].picks || []).forEach((cn, i) => { if (cn) byChamp[cn] = pg[es].names[i] || ''; });
            const cur = (eSide.picks || []).filter(Boolean);
            eSide.names = cur.length === 5 ? cur.map(cn => byChamp[cn] || '') : pg[es].names;
            // Reorder picks to match the names only when every player mapped to a distinct
            // seat (pg.exact). The client has no teamPosition, so this is nearly always false
            // — names heal, roles stay UNVERIFIED for match-v5 (or Adam/Cowork) to settle.
            // Claiming rv here would hand the tool a wrong role vector as ground truth.
            let verified = false;
            if (!existing.enemyRolesVerified && pg[es].exact && (pg[es].picks || []).every(Boolean)) {
              eSide.picks = pg[es].picks; eSide.roles = pg[es].roles; existing.enemyRolesVerified = true; verified = true;
            }
            dirty = true; changed++;
            console.log(`✓ backfilled enemy names${verified ? ' + verified roles' : ' (roles left unverified — client has no teamPosition)'} for game ${gid}`);
          }
        }
        watch.savedIds.add(gid); continue;
      }
      if (watch.savedIds.has(gid)) continue;
      if (watch.pending && watch.pending.gameId === gid) continue;   // let the live capture (with pick order) win
      const pg = parseGame(await fullGame(g));
      if (!pg) continue;
      // Riot strips q710 match history to only our own player (no teammates/bans) → parseGame
      // can never see a full roster there, so for RECONCILE we trust the queue and keep q710 as
      // ranked5. Clash (700) history is NOT stripped, so it uses the real full-roster check like
      // everything else. The LIVE capture (which sees the whole lobby) is the authority for
      // partial-stack scrims and buckets those 'adam' itself — existing entries never re-mode.
      const rMode = pg.queueId === 710 ? 'ranked5' : bucketMode(pg.queueId, pg.fullRoster);
      // A heal-only pass may still RECOVER a missing TEAM game. Those are exactly what a dead
      // companion loses — the client went down before game-complete on the 08-15 block’s last
      // scrim, so the game exists on op.gg and in client history but in no bucket — and they are
      // unambiguous (real q710/700/full-440 ids, with the complete per-game payload incl. bans).
      // Adam-bucket adds stay blocked: live captures keep sole ownership there, which is what
      // the never-add rule was actually protecting.
      if (healOnly && rMode === 'adam') continue;
      // Adam-bucket = fresh start: never backfill his old games from match history.
      if (rMode === 'adam' && (!pg.date || pg.date < ADAM_SINCE)) { watch.savedIds.add(gid); continue; }
      const isR5 = rMode === 'ranked5';
      const partial = isR5 && !pg.fullRoster;
      const entry = { gameId: gid, date: pg.date, queueId: pg.queueId, mode: rMode,
        ourSide: pg.ourSide, blue: pg.blue, red: pg.red, result: pg.result, partial,
        notes: partial ? 'Recovered from match history (Riot strips Ranked 5s draft — result only)' : 'Auto-saved from match history', live: false };
      attachVerdict(entry);
      drafts.unshift(entry); byId.set(gid, entry); watch.savedIds.add(gid); dirty = true; changed++;
      console.log(`✓ auto-saved completed game ${gid} (${entry.mode}, ${entry.result}) from match history`);
    }
    if (dirty) { trimDrafts(drafts); fs.writeFileSync(DRAFTS_FILE, JSON.stringify(drafts, null, 2)); }
    return changed;
  } catch { return 0; }   // match history unavailable — try again next pass
}
async function watchTick() {
  const a = lcuAuth(); if (!a) return;
  try {
    if (!myPuuid) { const me = await lcuGet(a, '/lol-summoner/v1/current-summoner'); if (me && me !== '404') myPuuid = me.puuid; }
    const sess = await lcuGet(a, '/lol-gameflow/v1/session');
    const phase = (sess && sess !== '404' && sess.phase) || 'None';
    if (phase === 'ChampSelect') {
      const cs = await lcuGet(a, '/lol-champ-select/v1/session');
      if (cs && cs !== '404') {
        const queueId = (sess.gameData && sess.gameData.queue && sess.gameData.queue.id) || null;
        cs.queueId = cs.queueId || queueId;   // snapshotDraft's rosterNeed check needs the queue
        watch.pending = { gameId: null, queueId, date: new Date().toISOString(), ...snapshotDraft(cs) };
        // Diagnostic dump (local only, gitignored): the raw ban/action structure of the live
        // session, so we can pin where Ranked 5's stores bans. Keeps the latest tick per queue.
        try { fs.writeFileSync(path.join(ROOT, 'champ-select-dump.json'),
          JSON.stringify({ queueId, topKeys: Object.keys(cs), bans: cs.bans, actions: cs.actions, timer: cs.timer,
            myTeam: (cs.myTeam || []).map(c => ({ cellId: c.cellId, championId: c.championId, championPickIntentId: c.championPickIntentId, banIntentId: c.banIntentId, team: c.team, assignedPosition: c.assignedPosition })) }, null, 2)); } catch {}
      }
    } else if ((phase === 'GameStart' || phase === 'InProgress') && watch.pending) {
      if (!watch.pending.gameId && sess.gameData && sess.gameData.gameId) watch.pending.gameId = sess.gameData.gameId;
      watch.pending.inGame = true;
    } else if (watch.pending && watch.pending.inGame && !['GameStart', 'InProgress', 'ChampSelect'].includes(phase)) {
      // Game ended.
      const gid = watch.pending.gameId;
      if (gid && watch.savedIds.has(gid)) { watch.pending = null; watch.tries = 0; return; }
      // Bucket the game: Ranked 5's / full-roster Flex keep their modes; EVERYTHING else
      // (solo/duo, partial-stack flex, normals, ARAM, events) saves as 'adam' — the
      // MonkeyDAdam tab tracks Adam across all non-full-team games.
      const wMode = bucketMode(watch.pending.queueId, watch.pending.fullRoster);
      // Pull the finished game from match history (retry a few ticks until it lands) — gives
      // W/L AND bans, which the live champ-select may not have exposed (e.g. Ranked 5's).
      const g = await fetchGame(a, gid);
      const pg = g ? parseGame(g) : null;
      const result = pg ? pg.result : undefined;
      watch.tries++;
      if (result !== undefined || watch.tries > 12) {
        const p = watch.pending;
        // Backfill bans from post-game data if the live snapshot didn't capture any.
        if (pg) {
          if (!(p.blue.bans || []).length) p.blue.bans = pg.blue.bans;
          if (!(p.red.bans || []).length) p.red.bans = pg.red.bans;
        }
        const entry = { gameId: gid || Date.now(), date: p.date, queueId: p.queueId, mode: wMode,
          ourSide: p.ourSide, sequence: p.sequence, blue: p.blue, red: p.red, result: result || null, notes: 'Auto-captured live', live: true };
        saveDraftEntry(entry); if (gid) watch.savedIds.add(gid);
        console.log(`   queueId=${p.queueId} → mode=${entry.mode}`);
        watch.pending = null; watch.tries = 0;
      }
    }
  } catch { /* transient LCU error — try next tick */ }
}

const J = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/api/lcu') {
    const data = await champSelect();
    return J(res, 200, data);
  }
  // Scout an enemy summoner's op.gg ranked pool (for target-ban suggestions).
  if (url === '/api/scout') {
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const name = (q.get('name') || '').trim(); let tag = tagFor(name, q.get('tag'));
    if (!name) return J(res, 400, { ok: false, error: 'name required' });
    try {
      // Season pool and lifetime mastery in parallel — one call gives the Enemy Team page both.
      let [pool, mastery] = await Promise.all([scoutSummoner(name, tag), scoutMastery(name, tag).catch(() => null)]);
      // An explicit-but-wrong tag for one of OUR accounts (e.g. a caller assuming NA1) gets one
      // retry with the tag we know is right.
      const known = ROSTER_TAGS[foldName(name)];
      if ((!pool || !pool.length) && (!mastery || !mastery.length) && known && known.toLowerCase() !== tag.toLowerCase()) {
        tag = known;
        [pool, mastery] = await Promise.all([scoutSummoner(name, tag), scoutMastery(name, tag).catch(() => null)]);
      }
      return J(res, 200, { ok: !!pool, name, tag, pool: pool || [], mastery: mastery || [] });
    }
    catch (e) { return J(res, 200, { ok: false, error: String(e.message || e), pool: [] }); }
  }
  // Per-player OP.GG stats (games, win rate, KDA, avg K/D/A) for the Stats tab.
  if (url === '/api/player-stats') {
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const name = (q.get('name') || '').trim(), tag = tagFor(name, q.get('tag'));   // our accounts' real tags, not a blind NA1
    if (!name) return J(res, 400, { ok: false, error: 'name required' });
    try { const stats = await playerStats(name, tag); return J(res, 200, { ok: !!stats, name, tag, stats: stats || null }); }
    catch (e) { return J(res, 200, { ok: false, error: String(e.message || e), stats: null }); }
  }
  // Paste a fresh Riot key → run the roster re-pull live (key only as an env var to
  // the child process; never written to disk; roster-data.js output is pure stats).
  if (req.method === 'POST' && url === '/api/refresh-roster') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4000) req.destroy(); });
    req.on('end', () => {
      let key = ''; try { key = (JSON.parse(body).key || '').trim(); } catch {}
      if (!/^RGAPI-[0-9a-f-]+$/i.test(key)) return J(res, 400, { ok: false, error: 'That is not a valid RGAPI- key.' });
      // Only ONE refresh at a time — concurrent runs hammer Riot with the same dev key and
      // rate-limit each other into spurious failures. Timestamp-based so a stuck flag can't
      // block forever (and a companion restart clears it anyway).
      if (global._refreshRunning && Date.now() - global._refreshRunning < 420000)
        return J(res, 409, { ok: false, error: 'A refresh is already running — give it a moment.' });
      global._refreshRunning = Date.now();
      // FIRE-AND-FORGET: respond IMMEDIATELY and run the pull DETACHED — holding this HTTP
      // response open for the whole 2-4 min pull stranded the popup whenever the response was
      // slow/lost or the companion restarted mid-run. Detached means even a companion restart
      // can't kill the pull; the tool watches /api/roster-age for completion (data timestamp),
      // which is the only signal that can't lie. Child output → refresh-roster.log (gitignored).
      try {
        const logFd = fs.openSync(path.join(ROOT, 'refresh-roster.log'), 'w');
        const child = spawn(process.execPath, ['scripts/refresh-roster.js'],
          // Riot's API has valid certs → keep TLS verification ON for the child (only the
          // LCU needs it relaxed). Key passed as env only; never written to disk.
          { cwd: ROOT, env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '1', RIOT_KEY: key },
            detached: true, stdio: ['ignore', logFd, logFd] });
        global._refreshExit = null;   // null = running; set to the exit code when the child ends
        child.on('exit', c => { global._refreshRunning = 0; global._refreshExit = (c == null ? 1 : c); });
        child.unref();
        J(res, 200, { ok: true, started: true, note: 'refresh running — watch /api/refresh-status + /api/roster-age' });
      } catch (e) {
        global._refreshRunning = 0;
        J(res, 500, { ok: false, error: 'could not start the refresh: ' + String(e.message || e) });
      }
    });
    return;
  }
  // Persist the user's custom roster players to a file the refresh scripts read,
  // so added players' op.gg pools + Riot games get pulled on the next refresh.
  if (req.method === 'POST' && url === '/api/save-roster') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', () => {
      try {
        const arr = JSON.parse(body);
        if (!Array.isArray(arr)) throw 0;
        fs.writeFileSync(path.join(ROOT, 'roster-custom.json'), JSON.stringify(arr, null, 2));
        J(res, 200, { ok: true });
      } catch { J(res, 400, { ok: false, error: 'bad payload' }); }
    });
    return;
  }
  // ── COWORK bridge ──────────────────────────────────────────────────────────
  // A Claude-in-browser agent reads op.gg (which the API/scrape can't reliably give us) and
  // POSTs accurate data here; the tool reads it back. roster-stats.json holds per-player stats.
  const STATS_FILE = path.join(ROOT, 'roster-stats.json');
  const loadStats = () => { try { return JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')) || {}; } catch { return {}; } };
  if (url === '/api/roster-stats') return J(res, 200, loadStats());
  // Team handshake — Cowork hits this to confirm it's talking to the right (current) companion and
  // to see the same live state Claude Code sees. If this responds, the companion is up-to-date.
  if (url === '/api/status') {
    const drafts = loadDrafts(), st = loadStats();
    // The entry's mode tag is the authority (a partial-stack q710/q440 game is 'adam', not the
    // team's) — queueId is only a fallback for entries predating the tag.
    const byMode = drafts.reduce((a, d) => { const m = d.mode || resolveMode(d.queueId) || '?'; a[m] = (a[m] || 0) + 1; return a; }, {});
    return J(res, 200, { ok: true, companion: COMPANION_BUILD, contract: '/COWORK.md',
      recordedGames: drafts.length, gamesByMode: byMode,
      scheduledPasses: SCHEDULED,   // which periodic passes are actually running (see SCHEDULED)
      pendingVerdict: !!_pendingVerdict,   // §6: a draft call is waiting for its game to be saved
      clientUp: _lcuOk,             // LCU ANSWERED on the last heal tick (not merely: a lockfile exists)
      lockfile: !!lcuAuth(),        // client files present — can be stale after a crash
      statsPlayers: { flex: Object.keys(st.flex || {}).length, ranked5: Object.keys(st.ranked5 || {}).length }, statsUpdated: st.updated || null,
      endpoints: ['GET /api/live-drafts', 'POST /api/add-game', 'GET /api/roster-stats', 'POST /api/set-roster-stats'] });
  }
  // Tag a recorded game with a LOSS CAUSE (coach mode): the tool prompts after a captured loss
  // (draft / early / macro / throw) and the tag lives on the entry for later review.
  if (req.method === 'POST' && url === '/api/game-note') {
    let body = ''; req.on('data', c => { body += c; if (body.length > 4000) req.destroy(); });
    req.on('end', () => {
      try {
        const p = JSON.parse(body);
        const cause = String(p.cause || '').slice(0, 40);
        const verdict = p.verdict && typeof p.verdict === 'object' ? { call: String(p.verdict.call || '').slice(0, 16), q: +p.verdict.q || 0, style: +p.verdict.style || 0 } : null;
        if (!p.gameId || (!cause && !verdict)) throw 0;
        const strip = id => String(id).replace(/^[A-Za-z]+\d+_/, '');
        const drafts = loadDrafts();
        const e = drafts.find(d => strip(d.gameId) === strip(p.gameId));
        if (!e) return J(res, 404, { ok: false, error: 'game not found' });
        if (cause) e.lossCause = cause;
        if (verdict) e.verdict = verdict;   // end-of-draft call, stored for calibration vs the result
        fs.writeFileSync(DRAFTS_FILE, JSON.stringify(drafts, null, 2));
        J(res, 200, { ok: true, gameId: e.gameId, lossCause: e.lossCause || null, verdict: e.verdict || null });
      } catch { J(res, 400, { ok: false, error: 'bad payload' }); }
    });
    return;
  }
  // COACH NOTES (Cowork-supplied): opponent draft-habit summaries per team signature, and
  // per player|champ solo-queue FORM notes. GET returns all; POST merges either section.
  // Stored in coach-notes.json (gitignored). Shapes:
  //   { "scout": { "<sorted enemy names joined |>": "habit text" },
  //     "form":  { "<rosterKey>|<Champ Name>": { "note": "...", "ts": "ISO" } } }
  const NOTES_FILE = path.join(ROOT, 'coach-notes.json');
  if (url === '/api/coach-notes' && req.method === 'GET') {
    let n = { scout: {}, form: {} }; try { n = JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8')); } catch {}
    return J(res, 200, n);
  }
  if (url === '/api/coach-notes' && req.method === 'POST') {
    let body = ''; req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
    req.on('end', () => {
      try {
        const p = JSON.parse(body);
        let n = { scout: {}, form: {} }; try { n = JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8')); } catch {}
        n.scout = n.scout || {}; n.form = n.form || {};
        if (p.scout && typeof p.scout === 'object') for (const k in p.scout) n.scout[k] = String(p.scout[k]).slice(0, 600);
        if (p.form && typeof p.form === 'object') for (const k in p.form) n.form[k.toLowerCase()] = { note: String((p.form[k] || {}).note || p.form[k]).slice(0, 200), ts: new Date().toISOString() };
        n.updated = new Date().toISOString();
        fs.writeFileSync(NOTES_FILE, JSON.stringify(n, null, 2));
        J(res, 200, { ok: true, scout: Object.keys(n.scout).length, form: Object.keys(n.form).length });
      } catch { J(res, 400, { ok: false, error: 'bad payload' }); }
    });
    return;
  }
  // PER-TIER WINRATES (Cowork-supplied from op.gg tier pages, which are JS-rendered so the
  // refresh script can't scrape them). Stored in tier-stats.json (gitignored), ROLE-KEYED
  // (Cowork contract 7/18 — dual-role champs like Shen hold per-seat WRs). Shape:
  //   { "tier": "emerald", "updated": ISO,
  //     "champs": { "<Champ Name>": { "<role>": { "wr": 51.2, "pr": 2.3 } } } }
  // pr = pick-rate% (op.gg has no games column; pr is the volume proxy). Legacy flat entries
  // ({wr, role}) — including the already-stored first push — auto-normalize to one role key.
  const TIER_FILE = path.join(ROOT, 'tier-stats.json');
  const TIER_ROLE = r => ({ bot: 'adc', bottom: 'adc', sup: 'support', supp: 'support', jng: 'jungle', jg: 'jungle' })[r] || r;
  const normTier = t => {
    const out = { tier: t.tier || null, patch: t.patch || null, updated: t.updated || null, champs: {} };
    for (const k in (t.champs || {})) {
      const e = t.champs[k] || {};
      if (isFinite(Number(e.wr))) {   // legacy flat single-role entry
        out.champs[k] = { [TIER_ROLE(String(e.role || 'any').toLowerCase())]: { wr: Number(e.wr), pr: e.pr == null ? null : isFinite(Number(e.pr)) ? Number(e.pr) : null, patch: e.patch || null } };
      } else {
        const roles = {};
        for (const r in e) { const v = e[r] || {}; const wr = Number(v.wr); if (isFinite(wr)) roles[TIER_ROLE(String(r).toLowerCase())] = { wr, pr: v.pr == null ? null : isFinite(Number(v.pr)) ? Number(v.pr) : null, patch: v.patch || null }; }
        if (Object.keys(roles).length) out.champs[k] = roles;
      }
    }
    return out;
  };
  if (url === '/api/tier-stats' && req.method === 'GET') {
    let t = { tier: null, champs: {} }; try { t = JSON.parse(fs.readFileSync(TIER_FILE, 'utf8')); } catch {}
    return J(res, 200, normTier(t));
  }
  if (url === '/api/tier-stats' && req.method === 'POST') {
    let body = ''; req.on('data', c => { body += c; if (body.length > 1000000) req.destroy(); });
    req.on('end', () => {
      try {
        const p = JSON.parse(body);
        let t = { tier: null, champs: {} }; try { t = JSON.parse(fs.readFileSync(TIER_FILE, 'utf8')); } catch {}
        t = normTier(t);
        if (p.tier) t.tier = String(p.tier).toLowerCase().slice(0, 20);
        // The PATCH this data describes. Every role row is stamped with it, because a plain
        // merge cannot tell fresh numbers from numbers that merely survived: a champ|role that
        // drops out of op.gg's top-N is never overwritten, so it sits there forever looking
        // current (19 rows of 26.12 data were still blending into 26.18 that way).
        const pat = p.patch ? String(p.patch).slice(0, 12) : null;
        if (pat) t.patch = pat;
        // replace:true makes a full push AUTHORITATIVE for the roles it covers — anything absent
        // is dropped rather than lingering. Use it for a complete 5-role refresh.
        if (p.replace === true) t.champs = {};
        const inc = normTier({ champs: p.champs });
        for (const k in inc.champs) {
          const clean = {};
          for (const r in inc.champs[k]) {
            const v = inc.champs[k][r];
            if (v.wr >= 30 && v.wr <= 70) clean[r] = { wr: v.wr, pr: v.pr, patch: v.patch || pat || null };   // sanity band
          }
          if (Object.keys(clean).length) t.champs[k] = Object.assign(t.champs[k] || {}, clean);   // merge per role
        }
        t.updated = new Date().toISOString();
        fs.writeFileSync(TIER_FILE, JSON.stringify(t, null, 2));
        let rows = 0, stale = 0;
        for (const c in t.champs) for (const r in t.champs[c]) { rows++; if (pat && t.champs[c][r].patch !== pat) stale++; }
        J(res, 200, { ok: true, tier: t.tier, patch: t.patch || null, replaced: p.replace === true,
          champs: Object.keys(t.champs).length, roleRows: rows, rowsFromOtherPatches: stale });
      } catch { J(res, 400, { ok: false, error: 'bad payload' }); }
    });
    return;
  }
  // §6: the tool hands over the end-of-draft verdict as soon as all ten picks are locked.
  if (url === '/api/pending-verdict' && req.method === 'POST') {
    let body = ''; req.on('data', c => { body += c; if (body.length > 100000) req.destroy(); });
    req.on('end', () => {
      try {
        const p = JSON.parse(body);
        if (!p || typeof p.fp !== 'string' || !p.fp || !p.verdict || !p.verdict.call) return J(res, 400, { ok: false, error: 'fp and verdict.call required' });
        _pendingVerdict = { fp: p.fp.toLowerCase(), verdict: p.verdict, at: Date.now() };
        try { fs.writeFileSync(VERDICT_FILE, JSON.stringify(_pendingVerdict)); } catch {}
        // If this game was somehow saved first, pin it now rather than waiting for a save that already happened.
        const drafts = loadDrafts();
        const e = drafts.find(d => !d.verdict && champFp(d[d.ourSide || 'blue']) === _pendingVerdict.fp && Date.now() - Date.parse(d.date || 0) < 4 * 3600e3);
        const pinned = !!(e && attachVerdict(e));
        if (pinned) fs.writeFileSync(DRAFTS_FILE, JSON.stringify(drafts, null, 2));
        J(res, 200, { ok: true, pinned, call: p.verdict.call });
      } catch { J(res, 400, { ok: false, error: 'bad payload' }); }
    });
    return;
  }
  if (url === '/api/pending-verdict' && req.method === 'GET') return J(res, 200, _pendingVerdict || { pending: false });
  // Live refresh progress — the popup shows the pull's latest log line while it runs and can
  // report a FAILURE instantly (e.g. key not activated yet) instead of spinning blind.
  if (url === '/api/refresh-status') {
    let lines = [];
    try { lines = fs.readFileSync(path.join(ROOT, 'refresh-roster.log'), 'utf8').trim().split('\n').filter(l => l.trim()); } catch {}
    const running = !!(global._refreshRunning && global._refreshExit == null && Date.now() - global._refreshRunning < 900000);
    return J(res, 200, { running, exit: global._refreshExit == null ? null : global._refreshExit,
      startedAt: global._refreshRunning || null, last: lines.slice(-3) });
  }
  // Roster-data freshness — the tool checks this after a key refresh to auto-dismiss the popup even
  // if the refresh HTTP response was slow/lost (the pull can succeed server-side either way).
  if (url === '/api/roster-age') {
    try {
      const m = fs.readFileSync(path.join(ROOT, 'roster-data.js'), 'utf8').match(/"generated":\s*"([^"]+)"/);
      const generated = m ? m[1] : null;
      return J(res, 200, { generated, ageHours: generated ? (Date.now() - new Date(generated).getTime()) / 36e5 : null });
    } catch { return J(res, 200, { generated: null, ageHours: null }); }
  }
  if (req.method === 'POST' && url === '/api/set-roster-stats') {
    let body = ''; req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
    req.on('end', () => {
      try {
        const p = JSON.parse(body);
        const mode = p.mode === 'ranked5' ? 'ranked5' : 'flex';
        if (!p.stats || typeof p.stats !== 'object') throw 0;
        const all = loadStats(); all[mode] = all[mode] || {};
        for (const k in p.stats) all[mode][k.toLowerCase()] = p.stats[k];   // merge per player
        all.updated = new Date().toISOString();
        fs.writeFileSync(STATS_FILE, JSON.stringify(all, null, 2));
        J(res, 200, { ok: true, mode, players: Object.keys(p.stats).length });
      } catch { J(res, 400, { ok: false, error: 'bad payload' }); }
    });
    return;
  }
  // Cowork backfills a full game (e.g. a Ranked 5's match Riot stripped locally) into the captures.
  if (req.method === 'POST' && url === '/api/add-game') {
    let body = ''; req.on('data', c => { body += c; if (body.length > 100000) req.destroy(); });
    req.on('end', () => {
      try {
        const g = JSON.parse(body);
        if (!g.gameId || !g.blue || !g.red) throw 0;
        const entry = { gameId: g.gameId, date: g.date || new Date().toISOString(), queueId: g.queueId,
          mode: resolveMode(g.queueId) || (g.mode === 'ranked5' ? 'ranked5' : 'flex'),
          ourSide: g.ourSide || 'blue', blue: g.blue, red: g.red, result: g.result || null,
          // Cowork's contract role-orders both teams' picks (top→jng→mid→adc→sup), so backfilled
          // games carry VERIFIED per-game enemy roles unless the payload says otherwise.
          enemyRolesVerified: g.enemyRolesVerified !== false,
          notes: 'Backfilled via Cowork (op.gg)', live: false };
        const before = loadDrafts().length;
        saveDraftEntry(entry);   // dedupes by gameId
        J(res, 200, { ok: true, added: loadDrafts().length > before, mode: entry.mode });
      } catch { J(res, 400, { ok: false, error: 'bad payload' }); }
    });
    return;
  }
  // Auto-captured live drafts (full pick/ban order + result) for the tool to merge.
  if (url === '/api/live-drafts') return J(res, 200, loadDrafts());
  let file = path.join(ROOT, url === '/' ? '/draft-tool.html' : url);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    // Never cache — always serve the latest file so the bookmarked page updates on refresh.
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store, must-revalidate' });
    res.end(buf);
  });
}).listen(PORT, async () => {
  console.log(`KQF Draft Tool (LIVE) → http://localhost:${PORT}`);
  console.log(lcuAuth() ? 'League client detected ✓' : 'League client not detected yet (start it & enter champ select).');
  for (const d of loadDrafts()) if (d.gameId) watch.savedIds.add(d.gameId);   // don't re-save known games
  await loadChampNames();
  // Every periodic pass registers here, and the registry is what actually schedules it AND what
  // gets printed at startup + served by /api/status. An unscheduled pass and a silently-failing
  // one produce identical logs (no output) — that cost us three sync cycles on Clash 5604271653,
  // where the heal code existed but nothing ever called it. Now "is it running" is readable, not
  // inferred: if a pass isn't in this list, it isn't running.
  const PASSES = [
    { name: 'live-capture', every: 3000, fn: watchTick,
      does: 'champ select → game → result, auto-saves each draft' },
    // WHICH games get recorded stays owned by the live captures (client history never ADDS
    // games — the long-standing rule). This pass only COMPLETES those records.
    { name: 'client-heal', every: 60000, does: 'fills missing enemy names / verified roles / bans / results from client history, 60 games deep (heal-only, never adds)',
      fn: async () => {
        const a = lcuAuth();
        if (!a) { _lcuOk = false; return; }
        try { const me = await lcuGet(a, '/lol-summoner/v1/current-summoner'); _lcuOk = !!(me && me !== '404'); }
        catch { _lcuOk = false; }
        if (_lcuOk) await reconcileMatchHistory(a, true);
      } },
    // The GitHub Action refreshes champ-data.js on GitHub, but this local copy is what the tool
    // actually reads — and nothing pulled it, so it sat on Sep 12 data for three months. Re-pull
    // op.gg here whenever the file is over a day old. Output → refresh-opgg.log (gitignored).
    { name: 'meta-data', every: 3600000, does: 're-pulls op.gg meta / counters / synergies into champ-data.js when it is over 20h old',
      fn: refreshMetaIfStale },
  ];
  SCHEDULED.length = 0;
  for (const p of PASSES) { setInterval(p.fn, p.every); SCHEDULED.push({ name: p.name, everyMs: p.every, does: p.does }); }
  await PASSES[1].fn();   // heal immediately too, don't wait a minute
  refreshMetaIfStale();   // and check the meta data at startup (runs in the background)
  console.log('scheduled passes: ' + SCHEDULED.map(p => `${p.name} (every ${p.everyMs / 1000}s)`).join(' · '));
});
