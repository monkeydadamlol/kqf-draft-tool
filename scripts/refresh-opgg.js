// Pulls counter + synergy + role-stat data for EVERY LoL champion from op.gg and
// writes champ-data.js (window.OPGG_DATA) that draft-tool.html consumes. This is
// the script the daily refresh routine runs to keep the site accurate.
//
//   node scripts/refresh-opgg.js [limit]
//
// Data shapes:
//   counters[champName][oppName] = opp's win rate (%) vs champName  (opp counters it if >50)
//   (op.gg reports champName's own rate; parseCounters flips it — see the 2026-12-21 fix)
//   synergy[champName][partnerName] = duo win rate (%)
//   stats[champName] = { wr, games, roles: { role: [wr, pickRate] } }   (per-role from tier pages)

const fs = require('fs');
const path = require('path');
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
const OUT = path.resolve(__dirname, '..', 'champ-data.js');
const LIMIT = parseInt(process.argv[2] || '0', 10);
// Rank bracket for ALL op.gg pulls (role meta, counters, synergies). Diamond+ matches the
// level the roster plays Flex / Ranked 5's at (Diamond-Master) and lines up with itero's
// DIAMOND+ table. op.gg's default (no tier) is Emerald+.
const TIER = 'diamond_plus';

const COUNTER_RE = /\{"play":(\d+),"win":(\d+),"win_rate":([\d.]+),"champion":\{"image_url":"[^"]*","name":"([^"]*)","key":"([^"]*)"(?:,"id":\d+)?\}\}/g;   // Jan 2027: op.gg added an optional champion id
const SYN_RE = /"play":(\d+),"synergy_position":"([^"]*)","win_rate":([\d.]+),"pick_rate":[\d.]+,"synergy_champion_name":"([^"]*)"/g;

const slugFor = (id) => ({ MonkeyKing: 'monkeyking', Nunu: 'nunu' }[id] || id.toLowerCase());

async function getText(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (r.ok) return await r.text();
    } catch (e) { /* retry */ }
    await new Promise(res => setTimeout(res, 400));
  }
  return null;
}

// KQF roster — used to pull each player's champion pool from ranked match history.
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
// Parse a player's champion pool (ranked match history) off their op.gg page. Each
// pool champion object is followed by "match_up_stats"; take the {id,play,win,..}
// that opens it. {championId, games, wins, winRate}, sorted by games.
function parsePool(html) {
  const u = html.replace(/\\"/g, '"');
  const out = [], seen = new Set();
  const re = /"match_up_stats":/g; let m;
  while ((m = re.exec(u))) {
    const head = u.slice(Math.max(0, m.index - 1500), m.index);
    // Old layout: {"id":N,"play":N,"win":N,"lose":N,"win_rate":X ...; Dec 2026 layout: {"win":N,"lose":N,"win_rate":X,... "id":N,"play":N, ...
    const old = [...head.matchAll(/\{"id":(\d+),"play":(\d+),"win":(\d+),"lose":(\d+),"win_rate":([\d.]+)/g)].pop();
    let id, games, wins, wr;
    if (old) { id = +old[1]; games = +old[2]; wins = +old[3]; wr = +old[5] }
    else {
      const wl = [...head.matchAll(/\{"win":(\d+),"lose":(\d+),"win_rate":([\d.]+)/g)].pop()
      const ip = [...head.matchAll(/"id":(\d+),"play":(\d+)/g)].pop()
      if (!wl || !ip || ip.index < wl.index) continue
      id = +ip[1]; games = +ip[2]; wins = +wl[1]; wr = +wl[3]
    }
    if (id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push({ championId: id, games, wins, winRate: Math.round(wr) });
  }
  return out.sort((a, b) => b.games - a.games);
}

// Unescape RSC chunk JSON: decode \uXXXX (e.g. & -> &) AND \" -> ", so champ
// names like "Nunu & Willump" come through correctly.
const unescapeJson = (s) => s
  .replace(/\\+u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/\\"/g, '"');

function parseCounters(html) {
  const u = unescapeJson(html);
  const wr = {}, games = {}; let m; COUNTER_RE.lastIndex = 0;
  // opp name -> opp wr vs this champ (%), plus the matchup's game count. The count was captured
  // by the regex all along and thrown away, which left no way to tell a real counter from a
  // 12-game fluke at 65%.
  // FIX 2026-12-21: op.gg's win_rate here is THIS champ's win rate vs the opponent (win/play on
  // MF's page vs Jhin = 1278/2609 = 48.98% = MF's wins; op.gg shows "MF 48.98% · Jhin 51.02%").
  // Everything downstream expects the OPPONENT's win rate, so store 100 - win_rate. Before this
  // fix every lane matchup in the tool was flipped (checked against op.gg and u.gg).
  while ((m = COUNTER_RE.exec(u))) { wr[m[4]] = +(100 - +m[3]).toFixed(2); games[m[4]] = +m[1]; }
  return { wr, games };
}
// Returns { wr: {partner: %}, pos: {POSITION: {partner: [wr %, games]}} }. op.gg lists the
// top ~10 partners per position; keeping the POSITION matters because "Jinx + Ahri" on that
// page is Jinx with a MID Ahri, not an Ahri support — the old flat map mixed the two up.
function parseSynergy(html) {
  const u = unescapeJson(html);
  const out = {}, pos = {}; let m; SYN_RE.lastIndex = 0;
  while ((m = SYN_RE.exec(u))) {
    let wr = +m[3]; if (wr <= 1) wr = +(wr * 100).toFixed(2);   // fractions -> %
    out[m[4]] = wr;
    (pos[m[2]] = pos[m[2]] || {})[m[4]] = [wr, +m[1]];
  }
  return { wr: out, pos };
}

async function mapLimit(items, n, fn) {
  const out = []; let i = 0;
  const workers = Array.from({ length: n }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  });
  await Promise.all(workers);
  return out;
}

async function main() {
  const ver = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0];
  const champRaw = (await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${ver}/data/en_US/champion.json`)).json()).data;
  let champs = Object.values(champRaw).map(c => ({ id: c.id, name: c.name, slug: slugFor(c.id) }));
  if (LIMIT) champs = champs.slice(0, LIMIT);
  console.log(`Pulling ${champs.length} champions from op.gg ...`);

  const counters = {}, counterGames = {}, synergy = {}, synergyPos = {};
  let okC = 0, okS = 0, fail = [];
  await mapLimit(champs, 6, async (c) => {
    const [hc, hs] = await Promise.all([
      getText(`https://op.gg/lol/champions/${c.slug}/counters?tier=${TIER}`),
      getText(`https://op.gg/lol/champions/${c.slug}/synergies?tier=${TIER}`),
    ]);
    if (hc) { const d = parseCounters(hc); if (Object.keys(d.wr).length) { counters[c.name] = d.wr; counterGames[c.name] = d.games; okC++; } }
    if (hs) { const d = parseSynergy(hs); if (Object.keys(d.wr).length) { synergy[c.name] = d.wr; synergyPos[c.name] = d.pos; okS++; } }
    if (!hc && !hs) fail.push(c.slug);
  });

  // Per-role stats from the tier pages. Each main record carries the champ's real
  // win rate, pick rate, ROLE rate (share of its games in that role → tells us its
  // true roles), tier and RANK in the role. stats[name][role] = {wr,pr,roleRate,tier,rank}.
  const stats = {};
  const ROLES = ['top', 'jungle', 'mid', 'adc', 'support'];
  // Dec 2026: op.gg dropped positionRoleRate (now optional); roleRate is rebuilt below from the per-role pick rates.
  const STAT_RE = /"name":"([^"]+)","image_url":"[^"]*","positionName":"[^"]+","positionWinRate":([\d.]+),"positionPickRate":([\d.]+),"positionBanRate":[\d.]+,(?:"positionRoleRate":([\d.]+),)?"positionTierData":\{[^}]*\},"positionTier":(\d+),"positionRank":(\d+)/g;
  for (const role of ROLES) {
    const h = await getText(`https://op.gg/lol/champions?position=${role}&tier=${TIER}`);
    if (!h) continue;
    const u = unescapeJson(h); let m; STAT_RE.lastIndex = 0;
    while ((m = STAT_RE.exec(u))) {
      const name = m[1];
      (stats[name] = stats[name] || {})[role] = {
        wr: +m[2], pr: +m[3], roleRate: m[4] != null ? +(+m[4]).toFixed(3) : null, tier: +m[5], rank: +m[6],
      };
    }
  }
  // Role rate = share of the champ's games in each role. Each role page has about the same number of
  // games, so a role's pick rate is proportional to games played there.
  for (const name in stats) {
    const rs = stats[name], tot = Object.values(rs).reduce((a, r) => a + (r.pr || 0), 0)
    for (const r in rs) if (rs[r].roleRate == null) rs[r].roleRate = tot ? +(rs[r].pr / tot).toFixed(3) : 0
  }

  // ── itero.gg champ_table (DIAMOND+): phase strength, damage profile, tankiness,
  // gold@14. itero[champName][role] = {gold14, early, mid, late, ad, ap, dmg, tank}.
  const itero = {};
  const LANE_MAP = { TOP: 'top', JUNGLE: 'jungle', MID: 'mid', BOTTOM: 'adc', UTILITY: 'support', SUPPORT: 'support' };
  const ICOLS = {
    gold14: 'pre14_lane_gold_diff',
    early: 'all_early_wr_adj', mid: 'all_mid_wr_adj', late: 'all_late_wr_adj',
    ad: 'all_physicalDamageDoneToChampions', ap: 'all_magicDamageDoneToChampions',
    dmg: 'all_totalDamageDoneToChampions', tank: 'all_totalDamageTaken',
  };
  try {
    const ir = await fetch('https://api.itero.gg/champ_table', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA['User-Agent'], Origin: 'https://www.itero.gg' },
      body: JSON.stringify({ rank_class: 'DIAMOND', req_cols: Object.values(ICOLS) }),
    });
    const ij = await ir.json();
    const val = (cell) => (cell && typeof cell === 'object' ? cell.stats : cell);
    if (ij && ij.status_code === 200 && Array.isArray(ij.data)) {
      for (const row of ij.data) {
        const role = LANE_MAP[row.lane]; if (!role) continue;
        const rec = {};
        for (const k in ICOLS) { const v = val(row[ICOLS[k]]); if (v != null) rec[k] = +(+v).toFixed(2); }
        if (Object.keys(rec).length) (itero[row.champion] = itero[row.champion] || {})[role] = rec;
      }
    }
    console.log(`itero (DIAMOND): ${Object.keys(itero).length} champs`);
  } catch (e) { console.log('itero pull failed:', e.message); }

  // ── Per-player champion pools from ranked MATCH HISTORY (op.gg summoner pages) ─
  const pools = {};
  for (const p of ROSTER) {
    const url = `https://op.gg/summoners/na/${encodeURIComponent(p.name)}-${encodeURIComponent(p.tag)}/champions`;
    const h = await getText(url);
    if (h) { const pool = parsePool(h); if (pool.length) pools[p.key] = pool; }
    // Say WHO failed instead of silently skipping — a wrong tag or non-canonical name (op.gg
    // 404s ascii forms of diacritic names like IHateThišGame) otherwise hides for weeks.
    if (!pools[p.key]) console.log(`  ✗ no pool for ${p.key} (${url})`);
  }
  console.log(`roster pools: ${Object.keys(pools).map(k => k + ':' + pools[k].length).join(', ')}`);

  // ── Per-MODE champion win rates (Arena / ARAM) — the MonkeyDAdam tab ranks its ARAM/Arena
  // suggestions by these instead of SR meta. Parsed from op.gg's statistics pages.
  const modes = {};
  for (const mode of ['arena', 'aram']) {
    const h = await getText(`https://op.gg/statistics/champions?mode=${mode}`);
    if (!h) { console.log(`  ✗ no ${mode} stats page`); continue; }
    const u = h.replace(/\\"/g, '"');
    const out = {};
    const re = /"champion":\{"image_url":"[^"]*","name":"([^"]+)","key":"[^"]+"\},"play":\d+,[^}]*?"win_rate":([\d.]+)/g;
    let mm; while ((mm = re.exec(u))) out[mm[1]] = +(+mm[2]).toFixed(1);
    if (Object.keys(out).length) { modes[mode] = out; console.log(`  ${mode} win rates: ${Object.keys(out).length} champs`); }
    else console.log(`  ✗ ${mode} stats parse found nothing (page layout change?)`);
  }

  // ── Patch notes: which champions Riot changed THIS patch (buff / nerf / changed). Win-rate
  // stats take days to catch up after a patch, so the tool flags these in the meantime.
  // ddragon 16.N = patch 26.N. firstSeen = when this pull first saw the patch (≈ patch day).
  let patchNotes = null;
  try {
    const patch = (+ver.split('.')[0] + 10) + '.' + ver.split('.')[1];   // ddragon 16.N = 26.N, 17.N = 27.N (Jan 2027)
    let prev = null;
    try {
      const old = fs.readFileSync(OUT, 'utf8');
      prev = JSON.parse(old.slice(old.indexOf('{'), old.lastIndexOf('}') + 1)).patchNotes || null;
    } catch {}
    // Riot uses both URL styles (26.1: patch-26-1-notes, 26.24: league-of-legends-patch-26-24-notes)
    const slug = patch.replace('.', '-');
    let h = null;
    for (const u of [`league-of-legends-patch-${slug}-notes`, `patch-${slug}-notes`]) {
      try { h = await getText(`https://www.leagueoflegends.com/en-us/news/game-updates/${u}/`); } catch { h = null; }
      if (h && /<h2/i.test(h)) break; h = null;
    }
    if (h) {
      // Summoner's Rift changes only: stop at the ARAM / Arena section headings.
      const cut = h.search(/<h2[^>]*>\s*(ARAM|Arena)/);
      const sr = cut > 0 ? h.slice(0, cut) : h;
      const names = new Set(champs.map(c => c.name));
      const changes = {};
      const re = /<h3[^>]*class="[^"]*change-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/g; let mm;
      while ((mm = re.exec(sr))) {
        const name = mm[1].replace(/<[^>]+>/g, '').replace(/&#x27;|&#39;/g, "'").trim();
        if (!names.has(name)) continue;
        // Riot's designer blurb (before the first ability line) says the intent in plain words.
        let blurb = sr.slice(re.lastIndex, re.lastIndex + 900).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase();
        const stop = blurb.search(/\b(passive|q|w|e|r) - |base stats/);
        if (stop > 40) blurb = blurb.slice(0, stop);
        // Down-tuning phrases win: blurbs for nerfs often mention old buffs ("as the buffs settled").
        const nerf = /too (high|strong|dominant|available|oppressive|much)|still (a bit )?(too )?strong|less oppressive|tamp(ing)? down|tapping \w+ down|ton(e|ing) down|tuning down|more costly|overperform|bring \w+ down|reining/.test(blurb);
        const buff = /underperform|\bweak|not nearly as performant|falls off|more strength|more fire|more love|boost|helping hand|struggl|could use|giving \w+ (a few |some |a little )?(more|buffs?)|help (him|her|them) (succeed|out)/.test(blurb);
        changes[name] = nerf ? 'nerf' : buff ? 'buff' : 'changed';
      }
      if (Object.keys(changes).length) {
        // Patch goes live ~1 day after Riot publishes the notes; else fall back to first sighting.
        const pub = (h.match(/"datePublished":"([^"]+)"/) || [])[1];
        const firstSeen = pub ? new Date(new Date(pub).getTime() + 86400000).toISOString()
          : prev && prev.patch === patch && prev.firstSeen ? prev.firstSeen : new Date().toISOString();
        patchNotes = { patch, firstSeen, changes };
        console.log(`  patch ${patch} notes: ${Object.entries(changes).map(([k, v]) => k + ' ' + v).join(', ')}`);
      }
    } else console.log(`  (no patch notes page yet for ${patch})`);
  } catch (e) { console.log('patch notes pull failed:', e.message); }

  // Never overwrite good data with a broken pull (op.gg down / page layout changed): the tool
  // would silently lose its counters + meta. Keep yesterday's file and fail loudly instead.
  if (Object.keys(counters).length < 100 || Object.keys(stats).length < 100) {
    console.log(`✗ pull looks broken (counters:${Object.keys(counters).length} stats:${Object.keys(stats).length}) — keeping the existing champ-data.js`);
    process.exit(1);
  }
  // ── Young-patch blend ────────────────────────────────────────────────────────────────
  // For the first days of a patch op.gg's Diamond+ sample is tiny (26.24 day 2: 40k matchup games,
  // 63 champs with no matchups at all, vs ~10M on a mature patch). Raw, that turns every win rate
  // into noise. So: keep the last FULL pull in data/opgg-last-full.json, and while the new patch is
  // thin, blend it in. Matchups blend by game count (old games discounted); champion win rates and
  // synergies blend by days since the patch. Champions Riot changed lean harder on new data.
  let blend = null;
  try {
    const LAST_FULL = path.join(__dirname, '..', 'data', 'opgg-last-full.json');
    const totalGames = Object.values(counterGames).reduce((a, o) => a + Object.values(o).reduce((x, y) => x + y, 0), 0);
    const curPatch = patchNotes ? patchNotes.patch : (+ver.split('.')[0] + 10) + '.' + ver.split('.')[1];
    const FULL = 2000000;
    if (totalGames >= FULL) {
      fs.mkdirSync(path.dirname(LAST_FULL), { recursive: true });
      fs.writeFileSync(LAST_FULL, JSON.stringify({ patch: curPatch, counterSemantics: 'opp-wr', source: 'op.gg ' + TIER + ' pulled ' + new Date().toISOString().slice(0, 10), counters, counterGames, synergy, synergyPos, stats }));
      console.log(`  full sample (${totalGames} matchup games) → saved as blend baseline for the next patch`);
    } else if (fs.existsSync(LAST_FULL)) {
      const old = JSON.parse(fs.readFileSync(LAST_FULL, 'utf8'));
      // baselines saved before the 2026-12-21 parser fix hold the champ's OWN win rate: flip them
      if (old.counterSemantics !== 'opp-wr') for (const c in (old.counters || {})) for (const o in old.counters[c]) old.counters[c][o] = +(100 - old.counters[c][o]).toFixed(2);
      const changed = (patchNotes && patchNotes.changes) || {};
      const days = patchNotes && patchNotes.firstSeen ? Math.max(0, (Date.now() - Date.parse(patchNotes.firstSeen)) / 86400000) : 7;
      const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
      // Sample guard (season 2027 starts everyone in Iron IV, so Diamond+ stays thin for weeks):
      // new-data weight never exceeds the share of a full sample actually collected.
      const sampleW = clamp(totalGames / FULL, 0.15, 1);
      const wNew = name => changed[name] ? Math.min(clamp(days / 4, 0.5, 1), Math.max(sampleW * 2, 0.4)) : Math.min(clamp(days / 7, 0.3, 1), Math.max(sampleW, 0.2));
      const r2 = x => Math.round(x * 100) / 100;
      // Matchups: old games count at 30% (10% if either champ was changed this patch).
      for (const c of Object.keys(old.counters || {})) {
        const oc = old.counters[c] || {}, og = (old.counterGames || {})[c] || {};
        const nc = counters[c] || (counters[c] = {}), ng = counterGames[c] || (counterGames[c] = {});
        for (const o of new Set([...Object.keys(oc), ...Object.keys(nc)])) {
          const d = (changed[c] || changed[o]) ? 0.1 : 0.3;
          const n1 = ng[o] || 0, n0 = (og[o] || 0) * d;
          if (oc[o] == null) continue;
          if (nc[o] == null || !n1) { nc[o] = oc[o]; ng[o] = Math.round(n0); continue; }
          nc[o] = r2((nc[o] * n1 + oc[o] * n0) / (n1 + n0)); ng[o] = Math.round(n1 + n0);
        }
      }
      // Champion role win/pick rates and synergies: weighted by patch age.
      for (const c of Object.keys(old.stats || {})) {
        const w = wNew(c), os = old.stats[c], ns = stats[c];
        if (!ns) { stats[c] = os; continue; }
        for (const role of Object.keys(ns)) {
          const o = os[role]; if (!o) continue;
          const n = ns[role];
          n.wrRaw = n.wr; n.wr = r2(n.wr * w + o.wr * (1 - w)); n.pr = r2(n.pr * w + o.pr * (1 - w));
          if (w < 0.5) { n.tier = o.tier; n.rank = o.rank; }
        }
      }
      for (const c of Object.keys(old.synergy || {})) {
        const w = wNew(c), os = old.synergy[c], ns = synergy[c] || (synergy[c] = {});
        for (const o of Object.keys(os)) ns[o] = ns[o] == null ? os[o] : r2(ns[o] * w + os[o] * (1 - w));
        if (!synergyPos[c] && old.synergyPos && old.synergyPos[c]) synergyPos[c] = old.synergyPos[c];
      }
      blend = { from: old.patch, days: r2(days), newWeight: r2(wNew('__none__')), newWeightChanged: r2(Math.min(clamp(days / 4, 0.5, 1), Math.max(sampleW * 2, 0.4))), sampleShare: r2(totalGames / FULL), rawMatchupGames: totalGames };
      console.log(`  young patch (${totalGames} matchup games): blended with ${old.patch} — new-data weight ${blend.newWeight} (changed champs ${blend.newWeightChanged}), day ${blend.days}`);
    }
  } catch (e) { console.log('blend step failed (using raw pull):', e.message); }
  // DIRECTION GUARD (2026-12-22). counters[c][o] must be the OPPONENT's win rate vs c. Check: a
  // champ's own average matchup win rate (100 - stored, games-weighted) must track its overall
  // win rate across all champs. Correct data gives ~+0.96, flipped data ~-0.96. If op.gg ever
  // changes its page format, refuse to write rather than silently invert every matchup again.
  {
    const xs = [], ys = [];
    for (const c in counters) {
      const st = stats[c]; if (!st) continue;
      const r = Object.values(st).sort((a, b) => (b.pr || 0) - (a.pr || 0))[0]; if (!r || r.wr == null) continue;
      const g = counterGames[c] || {}; let sum = 0, n = 0;
      for (const o in counters[c]) { const w = g[o] || 1; sum += (100 - counters[c][o]) * w; n += w; }
      if (n) { xs.push(r.wr); ys.push(sum / n); }
    }
    const N = xs.length, mx = xs.reduce((a, b) => a + b, 0) / N, my = ys.reduce((a, b) => a + b, 0) / N;
    let sxy = 0, sx = 0, sy = 0; for (let i = 0; i < N; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sx += (xs[i] - mx) ** 2; sy += (ys[i] - my) ** 2; }
    const corr = sxy / Math.sqrt(sx * sy);
    console.log(`  matchup direction check: corr ${corr.toFixed(2)} over ${N} champs (expect ~+0.9)`);
    if (N >= 30 && !(corr > 0.5)) { console.error('FATAL matchup data looks FLIPPED or broken (corr ' + corr.toFixed(2) + ') — kept the old champ-data.js'); process.exit(2); }
  }
  const payload = { v: ver, tier: TIER, generated: new Date().toISOString(), counterSemantics: 'opp-wr', counters, counterGames, synergy, synergyPos, patchNotes, blend, stats, itero, pools, modes };
  fs.writeFileSync(OUT, 'window.OPGG_DATA = ' + JSON.stringify(payload) + ';\n');
  console.log(`Done. counters:${okC} synergy:${okS} stats:${Object.keys(stats).length} champs. Failed slugs: ${fail.join(', ') || 'none'}`);
  console.log(`Wrote ${OUT} (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB)`);
}
main().catch(e => { console.error('FATAL', e); process.exit(1); });
