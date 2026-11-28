const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const SHARP_API_KEY = process.env.SHARP_API_KEY || '';

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY');
  process.exit(1);
}

const sbHeaders = {
  apikey: SUPABASE_SERVICE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
  'Content-Type': 'application/json'
};

const BLOCKED_KEYWORDS = [
  'president', 'election', 'senate', 'governor', 'trump', 'biden', 'harris',
  'democrat', 'republican', 'nomination', 'prime minister', 'parliament',
  'bitcoin', 'ethereum', 'solana', 'fed ', 'interest rate', 'inflation',
  'oscar', 'grammy', 'gta ', 'elon musk', 'spacex', 'weather', 'temperature'
];

function isBlockedMarket(text) {
  const low = String(text || '').toLowerCase();
  return BLOCKED_KEYWORDS.some(k => low.includes(k));
}

function detectCategory(text) {
  const low = String(text || '').toLowerCase();
  if (/(counter-strike|cs2|cs:go|blast|iem |esl |pgl |major|faceit|navi|spirit|vitality|g2 |faze|mongolz|mouz|astralis|virtus\.pro|liquid|eternal fire|fur[ia])/i.test(low)) return 'CS2';
  if (/(dota|the international|riyadh masters|dreamleague|betboom|tundra|team falcons|og |entity|gladiators)/i.test(low)) return 'Dota 2';
  if (/(valorant|vct|champions tour|sentinels|fnatic|paper rex|loud|drx|edg|gen\.g|heretics)/i.test(low)) return 'Valorant';
  if (/(league of legends|\blol\b|lck|lpl|lec|lcs|t1 |faker|gen\.g|geng|hanwha|blg)/i.test(low)) return 'LoL';
  if (/(ufc|mma|boxing|fight night|bellator|pfl|heavyweight|lightweight|welterweight)/i.test(low)) return 'MMA / Бокс';
  if (/(nba|basketball|euroleague|lakers|celtics|warriors|nuggets|bucks)/i.test(low)) return 'Баскетбол';
  if (/(nhl|hockey|khl|stanley cup|maple leafs|oilers|rangers|bruins)/i.test(low)) return 'Хоккей';
  if (/(atp|wta|tennis|wimbledon|roland garros|us open|australian open|djokovic|alcaraz|sinner)/i.test(low)) return 'Теннис';
  if (/(premier league|champions league|la liga|serie a|bundesliga|ligue 1|fifa|uefa|soccer|football|real madrid|barcelona|arsenal|liverpool|manchester|psg|inter|milan|bayern)/i.test(low)) return 'Футбол';
  return null;
}

function detectFormat(text) {
  const low = String(text || '').toLowerCase();
  if (/\bbo5\b|best of 5/.test(low)) return 'BO5';
  if (/\bbo1\b|best of 1/.test(low)) return 'BO1';
  if (/\bbo3\b|best of 3/.test(low)) return 'BO3';
  return 'Матч';
}

async function sbRpc(fnName, params = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    headers: sbHeaders,
    body: JSON.stringify(params)
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

async function getOpenEvents() {
  const url = `${SUPABASE_URL}/rest/v1/events?status=neq.finished&select=id,title,category,tournament,status,start_time,outcomes`;
  const res = await fetch(url, { headers: sbHeaders });
  if (!res.ok) throw new Error(`Failed to load events: ${res.status}`);
  return res.json();
}

function parseJsonArray(val, fallback = []) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function parseMarketWinner(market) {
  if (!market) return null;
  const prices = parseJsonArray(market.outcomePrices, []);
  const isResolved = market.umaResolutionStatus === 'resolved' || market.resolved === true;

  if (!market.closed && !isResolved) return null;

  const winIdx = prices.findIndex(p => Number(p) >= 0.985);
  if (winIdx >= 0) return winIdx;

  // Возврат только при официальной отмене/ничьей 50/50
  if (isResolved && prices.length >= 2 && Math.abs(Number(prices[0]) - 0.5) < 0.02 && Math.abs(Number(prices[1]) - 0.5) < 0.02) {
    return -1;
  }

  return null;
}

async function checkPolymarketEvent(ev) {
  const raw = String(ev.id).replace(/^pm_/, '');
  const parts = raw.split('_');
  const baseId = parts[0];
  const marketIdx = parts.length > 1 ? Number(parts[1]) : 0;

  if (!baseId) return null;

  // 1. Проверка через /events?id=...
  const evRes = await fetch(`https://gamma-api.polymarket.com/events?id=${encodeURIComponent(baseId)}`);
  if (evRes.ok) {
    const evRows = await evRes.json();
    const eventObj = Array.isArray(evRows) ? evRows[0] : null;
    if (eventObj && Array.isArray(eventObj.markets) && eventObj.markets.length > 0) {
      const targetMarket = eventObj.markets[marketIdx] || eventObj.markets[0];
      const resIdx = parseMarketWinner(targetMarket);
      if (resIdx !== null) return resIdx;
    }
  }

  // 2. Проверка напрямую через /markets?id=...
  const mRes = await fetch(`https://gamma-api.polymarket.com/markets?id=${encodeURIComponent(baseId)}`);
  if (mRes.ok) {
    const mRows = await mRes.json();
    const mObj = Array.isArray(mRows) ? mRows[0] : null;
    const resIdx = parseMarketWinner(mObj);
    if (resIdx !== null) return resIdx;
  }

  return null;
}

async function syncFreshSportsEvents() {
  const queries = [
    'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=60&tag_slug=esports',
    'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=60&tag_slug=sports'
  ];

  const collected = new Map();

  for (const url of queries) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const events = await res.json();
      if (!Array.isArray(events)) continue;

      for (const ev of events) {
        if (!ev || !ev.id || !ev.title) continue;
        const fullText = `${ev.title} ${ev.description || ''} ${(ev.tags || []).map(t => t.label || t.slug).join(' ')}`;
        if (isBlockedMarket(fullText)) continue;

        const category = detectCategory(fullText);
        if (!category) continue;

        const markets = Array.isArray(ev.markets) ? ev.markets.filter(m => !m.closed) : [];
        if (markets.length === 0) continue;

        const mainMkt = markets[0];
        const namesRaw = parseJsonArray(mainMkt.outcomes, []);
        const pricesRaw = parseJsonArray(mainMkt.outcomePrices, []);
        if (namesRaw.length < 2 || pricesRaw.length < 2) continue;

        // Отбрасываем совсем мёртвые кэфы 1.01 vs 50.0
        const p0 = Number(pricesRaw[0] || 0.5);
        const p1 = Number(pricesRaw[1] || 0.5);
        if (p0 < 0.04 || p0 > 0.96 || p1 < 0.04 || p1 > 0.96) continue;

        const outcomes = namesRaw.slice(0, 3).map((name, idx) => {
          const prob = Math.max(0.04, Math.min(0.96, Number(pricesRaw[idx] || 0.5)));
          return {
            name: String(name || `П${idx + 1}`),
            odd: Number((1 / prob).toFixed(2))
          };
        });

        // Доп. рынки (тоталы, форы, карты)
        const extra_markets = markets.slice(1, 6).map((em, idx) => {
          const eNames = parseJsonArray(em.outcomes, []);
          const ePrices = parseJsonArray(em.outcomePrices, []);
          if (eNames.length < 2) return null;
          return {
            id: `mkt_${em.id || idx}`,
            name: String(em.groupItemTitle || em.question || `Рынок #${idx + 2}`).slice(0, 60),
            outcomes: eNames.slice(0, 3).map((n, oIdx) => {
              const ep = Math.max(0.05, Math.min(0.95, Number(ePrices[oIdx] || 0.5)));
              return { name: String(n), odd: Number((1 / ep).toFixed(2)) };
            })
          };
        }).filter(Boolean);

        const rawStart = ev.startDate || mainMkt.endDate || new Date(Date.now() + 3600000).toISOString();
        const startTimeMs = new Date(rawStart).getTime();
        // Берём только будущие или недавно стартовавшие матчи
        if (!Number.isFinite(startTimeMs) || startTimeMs < Date.now() - 2 * 3600000) continue;

        const tourneyName = (ev.series && ev.series[0]?.title)
          || (ev.tags || []).map(t => t.label).find(l => l && !['Esports', 'Sports', 'Games'].includes(l))
          || `${category} • Polymarket`;

        collected.set(`pm_${ev.id}_0`, {
          id: `pm_${ev.id}_0`,
          title: String(ev.title).slice(0, 110),
          category,
          tournament: String(tourneyName).slice(0, 70),
          format: detectFormat(fullText),
          start_time: new Date(Math.max(startTimeMs, Date.now() + 10 * 60000)).toISOString(),
          outcomes,
          extra_markets
        });
      }
    } catch (err) {
      console.error('Feed fetch error:', err.message);
    }
  }

  const payload = Array.from(collected.values()).slice(0, 35);
  if (payload.length > 0) {
    const upserted = await sbRpc('admin_upsert_events', { p_events: payload });
    console.log(`Synced ${payload.length} clean sports/esports events:`, upserted);
  } else {
    console.log('No new clean sports/esports events found right now.');
  }
}

async function checkSharpApiEvents(sharpEvents) {
  if (!SHARP_API_KEY || sharpEvents.length === 0) return;

  for (const ev of sharpEvents) {
    try {
      const parts = String(ev.id).split('_');
      const rawMatchId = parts.slice(3).join('_') || parts[parts.length - 1];
      if (!rawMatchId) continue;

      const res = await fetch(`https://api.sharpapi.io/api/v1/events/${encodeURIComponent(rawMatchId)}`, {
        headers: { Authorization: `Bearer ${SHARP_API_KEY}`, Accept: 'application/json' }
      });
      if (!res.ok) continue;

      const json = await res.json();
      const data = json?.data || json;
      const status = String(data?.status || '').toLowerCase();

      if (['finished', 'ended', 'complete', 'completed', 'final'].includes(status)) {
        const homeScore = Number(data?.scores?.home ?? data?.home_score);
        const awayScore = Number(data?.scores?.away ?? data?.away_score);

        let winnerIndex = null;
        if (Number.isFinite(homeScore) && Number.isFinite(awayScore)) {
          if (homeScore > awayScore) winnerIndex = 0;
          else if (awayScore > homeScore) {
            winnerIndex = (Array.isArray(ev.outcomes) && ev.outcomes.length === 3) ? 2 : 1;
          } else {
            winnerIndex = (Array.isArray(ev.outcomes) && ev.outcomes.length === 3) ? 1 : -1;
          }
        }

        if (winnerIndex !== null) {
          const result = await sbRpc('settle_match_result', {
            p_event_id: ev.id,
            p_winner_index: winnerIndex,
            p_score: `${homeScore}:${awayScore}`
          });
          console.log(`Settled SharpAPI ${ev.id} (${ev.title}) ${homeScore}:${awayScore} -> winner ${winnerIndex}:`, result);
        }
      }
    } catch (err) {
      console.error(`SharpAPI error ${ev.id}:`, err.message);
    }
  }
}

async function cleanupPoliticalTrash() {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/events?tournament=eq.Polymarket%20Feed`,
    { method: 'DELETE', headers: sbHeaders }
  );
  if (res.ok) console.log('Cleaned old political Polymarket Feed items.');
}

async function main() {
  await cleanupPoliticalTrash();

  const openEvents = await getOpenEvents();
  console.log(`Open events in DB: ${openEvents.length}`);

  for (const ev of openEvents) {
    if (String(ev.id).startsWith('pm_')) {
      try {
        const winnerIndex = await checkPolymarketEvent(ev);
        if (winnerIndex !== null) {
          const result = await sbRpc('settle_match_result', {
            p_event_id: ev.id,
            p_winner_index: winnerIndex,
            p_score: 'polymarket_resolved'
          });
          console.log(`Settled ${ev.id} (${ev.title}) -> winner ${winnerIndex}:`, result);
        }
      } catch (err) {
        console.error(`Error checking ${ev.id}:`, err.message);
      }
    }
  }

  await checkSharpApiEvents(openEvents.filter(e => String(e.id).startsWith('ext_')));
  await syncFreshSportsEvents();

  const staleClosed = await sbRpc('close_stale_events_24h');
  console.log('Stale >36h events closed:', staleClosed);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
