const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY');
  process.exit(1);
}

const sbHeaders = {
  apikey: SUPABASE_SERVICE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
  'Content-Type': 'application/json'
};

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
  const url = `${SUPABASE_URL}/rest/v1/events?status=neq.finished&select=id,title,status,start_time,outcomes`;
  const res = await fetch(url, { headers: sbHeaders });
  if (!res.ok) throw new Error(`Failed to load events: ${res.status}`);
  return res.json();
}

async function checkPolymarketEvent(ev) {
  const marketId = String(ev.id).replace(/^pm_/, '');
  const res = await fetch(`https://gamma-api.polymarket.com/markets?id=${encodeURIComponent(marketId)}`);
  if (!res.ok) return null;
  const rows = await res.json();
  const m = Array.isArray(rows) ? rows[0] : null;
  if (!m || !m.closed) return null;

  let prices = [];
  try {
    prices = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : (m.outcomePrices || []);
  } catch {
    prices = [];
  }

  const winIdx = prices.findIndex(p => Number(p) >= 0.98);
  return winIdx >= 0 ? winIdx : -1;
}

async function syncFreshPolymarketMarkets() {
  const res = await fetch('https://gamma-api.polymarket.com/markets?closed=false&limit=30');
  if (!res.ok) return;
  const markets = await res.json();
  if (!Array.isArray(markets) || markets.length === 0) return;

  const payload = markets
    .filter(m => m.question && m.endDate)
    .slice(0, 15)
    .map((m, i) => {
      let outcomesRaw = ['Yes', 'No'];
      let pricesRaw = ['0.5', '0.5'];
      try {
        outcomesRaw = typeof m.outcomes === 'string' ? JSON.parse(m.outcomes) : (m.outcomes || outcomesRaw);
        pricesRaw = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : (m.outcomePrices || pricesRaw);
      } catch {}

      const outcomes = outcomesRaw.slice(0, 2).map((name, idx) => {
        const prob = Math.max(0.05, Math.min(0.95, Number(pricesRaw[idx] || 0.5)));
        return {
          name: String(name || `Исход ${idx + 1}`),
          odd: Number((1 / prob).toFixed(2))
        };
      });

      const startMs = Date.now() + (i + 1) * 20 * 60000;
      return {
        id: `pm_${m.id}`,
        title: String(m.question).slice(0, 110),
        category: 'CS2',
        tournament: 'Polymarket Live Feed',
        format: 'BO3',
        start_time: new Date(startMs).toISOString(),
        outcomes,
        extra_markets: []
      };
    });

  if (payload.length > 0) {
    const upserted = await sbRpc('admin_upsert_events', { p_events: payload });
    console.log('Synced fresh Polymarket markets:', payload.length, upserted);
  }
}

async function main() {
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
            p_score: 'polymarket_closed'
          });
          console.log(`Settled ${ev.id} (${ev.title}) -> winner ${winnerIndex}:`, result);
        }
      } catch (err) {
        console.error(`Error checking ${ev.id}:`, err.message);
      }
    }
  }

  await syncFreshPolymarketMarkets();

  const staleClosed = await sbRpc('close_stale_events_24h');
  console.log('Stale >24h events closed:', staleClosed);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
