# Cowork ↔ KQF Draft Tool — data bridge

You (Cowork, a Claude with browser access) and Claude Code work as a team. Claude Code built the
tool + the receiving endpoints below; **your job is to read op.gg in the browser** (which the API/
scrape can't reliably give us) **and POST accurate data** to the companion. The tool reads it back
and fills the Stats tab + backfills missing games automatically.

The companion runs at **http://localhost:5500** (must be running — it serves the tool too).

## Team protocol (read first)
- **Don't start or restart the companion.** It's already running the current code (Claude Code keeps it
  up). If you run `node companion.js` you'll get `EADDRINUSE :::5500` — that's expected and means it's
  already up. Just use the endpoints; don't touch the process.
- **Handshake:** `GET http://localhost:5500/api/status` confirms you're connected to the right
  companion and shows the live state (recorded games per mode, how many players have stats, last
  update). If it responds with `ok:true`, you're good to go.
- **Division of labor:** Claude Code owns the tool, companion, endpoints, and live game capture.
  **You own reading op.gg in the browser and POSTing accurate data.** Don't edit files or code.
- **Loop:** capture happens automatically when a game ends → you read op.gg → POST stats/games →
  the user hits "⟳ Sync from Cowork" on the Stats tab (or reopens it) to see your numbers.
- **If something's off** (a field maps wrong, an endpoint rejects your payload), report exactly what
  you sent and what happened back through the user, and Claude Code will fix the mapping.

## The roster (read these op.gg accounts)
| Player | op.gg URL | role |
|---|---|---|
| TheDrunkOfRivia | https://op.gg/summoners/na/TheDrunkOfRivia-NA1 | top |
| Teemoboy2011 | https://op.gg/summoners/na/Teemoboy2011-Smile | jungle |
| StyIebender | https://op.gg/summoners/na/StyIebender-NA1 | mid |
| MonkeyDAdam | https://op.gg/summoners/na/MonkeyDAdam-NA1 | adc |
| YoitsSam | https://op.gg/summoners/na/YoitsSam-NA1 | support |
| LP Fisherman | https://op.gg/summoners/na/LP%20Fisherman-NA1 | sub (adc) |
| Maul Me Maybe | https://op.gg/summoners/na/Maul%20Me%20Maybe-NA1 | sub (mid) |
| IHATETHISGAME | https://op.gg/summoners/na/IHATETHISGAME-3333 | jungle — **Trey's alt** (same human as Teemoboy2011) |

Note the tag on Teemoboy2011 is **Smile**, not NA1. Names with spaces are URL-encoded.
**Trey's alt is IHATETHISGAME#3333** (all caps, plain ascii, tag `3333`). ⚠️ Do NOT confuse it with
"IHateThišGame#NA1" (special š) — that's a STRANGER's account that Riot/op.gg lookups return for the
ascii name. When POSTing the alt's stats, key them as `ihatethisgame`.

## What games count
We only track **Flex** ("ranked flex" on op.gg) and **Ranked 5's** ("featured" on op.gg), and only
**full-roster** games (5 of the players in the table above on the same team). Ignore everything else.

See which games we've already recorded: `GET http://localhost:5500/api/live-drafts` (array of
games with `gameId`, `queueId` **440=Flex / 710=Ranked 5's** (op.gg "Featured", tournament draft),
`result`, and per-side `picks`/`bans`/`names`).

**Queue IDs (Cowork's catch — confirmed):** Flex = **440**, Ranked 5's/scrims = **710** (op.gg
"Featured"). **2400 = ARAM Mayhem — do NOT track it.** When you backfill via `/api/add-game`, send
`queueId: 710` for scrims so they bucket as ranked5.

## Sync workflow — what to do when Adam says "sync"
Do these in order, **incrementally** (only touch what's changed — don't redo work):

1. **Reconcile games.** `GET /api/live-drafts` and `GET /api/status`. For each mode, list the
   roster's full-roster games on op.gg (Flex = "ranked flex", Ranked 5's = "featured"). **Verify the
   op.gg games match what's recorded.** For any op.gg full-roster game **missing** from
   `/api/live-drafts`, `POST /api/add-game` to add it (`queueId` 440/710, role-ordered our picks,
   result). If the store has a game that's NOT on op.gg, flag it to Adam (don't delete).
2. **Update only missing/changed stats.** Compare op.gg to `GET /api/roster-stats`. Only push stats
   that **aren't already present or have changed** because of new games:
   - A player/mode with **no stats yet** → compute and POST.
   - A mode that got **new games since the last sync** → recompute that mode's per-player aggregate
     over our recorded games and POST it.
   - A mode with **no new games** → skip it (leave existing stats as-is; don't re-push).
3. Report what you added (games + which stats) so Adam can hit "⟳ Sync from Cowork" and see it.

Net: every sync makes the recorded games match op.gg and fills in only the stats that are new.

## 1) Per-player Stats → POST /api/set-roster-stats
> **NOTE (2026-07-01): stats are now PRIMARILY computed by Code from Riot's match data** (the key
> refresh runs `refresh-roster.js`, which pulls per-position `kda/avgK/D/A/kp/csm/dmg/goldp/vsp/wards/
> games/wr` straight from match-v5 participant data — real `visionScore`, gold/damage shares, etc.).
> **This section is now a FALLBACK.** Only push stats when the Riot pull can't cover something:
> games missing from Riot's match history (e.g. `opgg-*` backfills), or when Adam says the dev key's
> been down. The `set-roster-stats` endpoint/format is unchanged; the Riot data just takes priority.
>
> **UPDATE (2026-07-02): the deep Riot pull now covers Ranked 5's too.** The q710 scrims DO appear
> in match-v5 (the earlier "0 games" was the shallow 40-match window, not the queue) — the pull now
> scans 300 matches/player and found all 7 scrims with **real** `dmg/goldp/vsp/wards` (true vision
> score). So ranked5 is Riot-authoritative like Flex, and your ranked5 stat push is **fallback-only**
> (games missing from Riot history, or key down) — same rule as Flex. The section below documents
> the fallback computation if you ever need it:
>
> **When falling back for ranked5:** op.gg has no single "damage %" stat, **but you
> can compute the shares by expanding each ranked5 match** and reading the per-player + team numbers:
> - **`dmg`** = our player's *Damage to Champions* ÷ (sum of Damage to Champions for all 5 of our
>   players that game) × 100, averaged over the player's ranked5 games in that position.
> - **`goldp`** = same, using *Gold Earned*.
> - **`vsp`** = same, using *Vision Score* (op.gg's match scoreboard has a Vision column). If a match
>   truly doesn't show Vision Score, compute the share from *Wards Placed* instead and note it.
> - **`wards`** = average *Wards Placed* per game (raw count).
>
> Compute the team total **per game from OUR five players only** (not all 10), then average the shares
> across the player's ranked5 games. Push them in the same per-position sub-objects (mode `ranked5`).
>
> **STATUS: resolved by the deep Riot pull (2026-07-02)** — q710 showed up in match-v5 after all, so
> ranked5 `goldp` + real-vision `vsp` now come from Riot and the wards-based estimate/`*` label only
> applies if the data ever falls back to an op.gg push. Still **don't scrape `/matches/<id>`** — the
> settled rule stands: if you must fall back, push `dmg`, `vsp` (wards-based), `wards`, leave `goldp`
> blank, and the tool will label the estimate.

**Read match-by-match. Full-roster games only. Keep Flex and Ranked 5's separate.**
- Do NOT use op.gg's champions-page whole-queue aggregate — it includes games without our team.
- For each player, go through their match history, keep only games where **5 of our roster were on
  the same team**, and average that player's stats over just those games.
- Compute Flex and Ranked 5's **separately** and POST each as its own call (`"mode":"flex"` and
  `"mode":"ranked5"`). The tool shows them on the matching main tab — never mixed.
- Cross-reference `/api/live-drafts` for the gameIds/dates of games we've recorded.
- Send numbers only (no `%`/units). **Reliable from collapsed cards:** `kda, avgK, avgD, avgA, kp,
  csm`. **From expanding each match:** `dmg, goldp, vsp, wards`. Field meanings:
  - `dmg` = **damage share %** — player's damage to champions ÷ team's total (×100)
  - `goldp` = **gold share %** — player's gold ÷ team's total (×100)
  - `vsp` = **vision share %** — player's vision score ÷ team's total (×100)
  - `wards` = **avg wards placed** per game (raw count, not a %)
  Don't send `gpm` (dropped) or `vspm` (not exposed). Missing fields just show "—".

**Split by position.** Players flex roles, so send each player's stats **broken down by the position
they played** — a sub-object per role (`top`/`jungle`/`mid`/`adc`/`support`), each with its own
`games` + `wr` (win rate %) + the stat fields, computed over our recorded games **in that position**.
The Stats tab gives those players a Pos dropdown to switch between them. If a player only ever played
one position, you can send that single role sub-object (or a flat object — both work).

```
POST http://localhost:5500/api/set-roster-stats
Content-Type: application/json
{
  "mode": "flex",            // or "ranked5"
  "stats": {
    "monkeydadam": {
      "adc": { "games": 9, "wr": 56, "kda": 3.1, "avgK": 6.2, "avgD": 4.1, "avgA": 8.0, "csm": 7.4, "kp": 62, "dmg": 28, "goldp": 24, "vsp": 15, "wards": 12 },
      "mid": { "games": 3, "wr": 33, "kda": 2.4, "avgK": 5.0, "avgD": 5.1, "avgA": 6.2, "csm": 7.9, "kp": 58, "dmg": 26, "goldp": 23, "vsp": 14, "wards": 10 }
    },
    "yoitssam": {
      "support": { "games": 12, "wr": 50, "kda": 2.6, "avgK": 2.4, "avgD": 5.8, "avgA": 12.4, "csm": 1.1, "kp": 64, "dmg": 9, "goldp": 15, "vsp": 30, "wards": 34 }
    }
  }
}
```
Include `games` + `wr` in each position sub-object (the tab shows those per position). Roles must be
`top`/`jungle`/`mid`/`adc`/`support` exactly.
Keys are the **lowercase account name** (left column above, lowercased: `thedrunkofrivia`,
`teemoboy2011`, `styiebender`, `monkeydadam`, `yoitssam`, `lp fisherman`, `maul me maybe`,
`ihatethisgame` — plain ascii `s`, no `š`).
Fields shown in the Stats tab: `kda, avgK, avgD, avgA, csm, kp, dmg, goldp, vsp, wards`. Send what op.gg
shows; missing ones display as "—". POST again anytime to update (it merges by player).

## 2) Backfill a missing game → POST /api/add-game
For Ranked 5's games Riot stripped locally (or any full-roster game missing from the tracker), read
the op.gg match page and send the full draft. `ourSide` = the side our roster was on.

**gameId:** op.gg (Next app-router) doesn't expose the real Riot matchId, so send a **deterministic
synthetic id** like `"gameId": "opgg-2026-06-27-ahri_jinx_ornn_sivir_thresh"` (date + sorted our
champs). The companion dedupes by a **fingerprint** (mode + our sorted champs + day), so your backfill
won't double a live capture of the same game — and if both exist, the live one (real id + bans) wins.
Re-sending the same synthetic id is safe.

**Include both teams' picks + bans** (expand the match for the full draft) — Enemy Champions and Picks
& Bans need the enemy champs + our bans. If a match won't expand, send at least both teams' picks.

**Order picks by role: top, jungle, mid, adc, support** — for BOTH `blue.picks` and `red.picks`. The
Enemy Champions tab now buckets each enemy champ by the role it played, read from its slot in
`red.picks` (index 0 = top … 4 = support). Wrong order → wrong role bucket.

**Per-game enemy roles (2026-07-03):** entries now carry an `enemyRolesVerified` flag. When true,
the tool uses THAT game's slot order for enemy role bucketing (beats the global champ→role map —
handles flexes like Tahm Kench support one game, top the next). Your `/api/add-game` backfills are
role-ordered by this contract, so they're marked verified automatically. Live captures are NOT
verified (Riot hides enemy positions) until Adam/you confirm the roles — flag corrections through
Adam with the gameId + role-ordered enemy list and Code will set them server-side.

**Going forward, you don't need to backfill picks/bans for new games** — the Riot client auto-captures
the full draft (picks + bans + result) live when each game completes. Your job for new games is just
the op.gg **stats** (`/api/set-roster-stats`) + verification. Backfill is only for past/missing games.

```
POST http://localhost:5500/api/add-game
Content-Type: application/json
{
  "gameId": 5589810127, "queueId": 2400, "date": "2026-06-27T01:25:00Z",
  "ourSide": "blue", "result": "loss",
  "blue": { "picks": ["Ornn","Sejuani","Ahri","Sivir","Thresh"], "bans": ["Zed","Lux"],
            "names": ["TheDrunkOfRivia","Teemoboy2011","StyIebender","MonkeyDAdam","YoitsSam"] },
  "red":  { "picks": ["Garen","Lee Sin","Syndra","Caitlyn","Nautilus"], "bans": ["Kassadin","Vi"],
            "names": ["","","","",""] }
}
```
Champion + summoner names are exact display names. `picks`/`bans` are arrays (order = top→support for
picks; ban order for bans). It dedupes by `gameId`, so re-sending is safe. The tracker, Enemy
Champions, and Picks & Bans tabs update automatically.

## 3) Coach notes → POST /api/coach-notes  (round-4 coach asks — YOUR data to supply on request)
Two additive note stores the tool displays; push either section, they merge:
```
POST http://localhost:5500/api/coach-notes
{ "scout": { "<sorted enemy names joined with | exactly as in /api/live-drafts>":
             "pick-order habits, e.g. 'First-picks jungle every game; mid always counterpicks; bans our support twice'" },
  "form":  { "<rosterKey>|<Champion Name>": "note, e.g. 'Blake 7-1 on GP last 2 weeks in solo'" } }
```
- `scout` keys = the enemy TEAM signature: that game's five enemy names (with taglines) sorted
  and joined with `|` — read them from `/api/live-drafts` entries. Shows on the tool's Known
  Opponents cards (📋 line).
- `form` keys = lowercase roster key + `|` + exact champion display name (e.g.
  `styiebender|Gangplank`). Shows inside pick-suggestion reasons (📈 prefix) when that champ is
  suggested for that player. Push fresh ones whenever Adam asks for solo-queue form scouting.
- `GET /api/coach-notes` echoes what's stored.

## Verify
- After POSTing stats: `GET http://localhost:5500/api/roster-stats` → echoes what's stored.
- After adding games: `GET http://localhost:5500/api/live-drafts` → should include the new gameId.
- In the tool, the **Stats** tab shows the numbers; **Tracker / Picks & Bans / Enemy Champs** reflect added games.

Accuracy first — if op.gg shows it, send it; if not, leave it out.
