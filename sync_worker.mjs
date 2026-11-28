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

async function sbRpc(fnName, params = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    headers: sbHeaders,
    body: JSON.stringify(params)
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function getOpenEvents() {
  const url = `${SUPABASE_URL}/rest/v1/events?status=neq.finished&select=id,title,category,tournament,status,start_time,outcomes`;
  const res = await fetch(url, { headers: sbHeaders });
  if (!res.ok) throw new Error(`Failed to load events: ${res.status}`);
  return res.json();
}

// Возвращает индекс победителя (0 или 1) ТОЛЬКО когда Polymarket реально завершил резолюцию.
// Если торги закрыты, но победитель ещё не утверждён UMA — возвращает null (ждём следующего запуска).
function parseMarketWinner(market) {
  if (!market || !market.closed) return null;

  let prices = [];
  try {
    prices = typeof market.outcomePrices === 'string'
      ? JSON.parse(market.outcomePrices)
      : (market.outcomePrices || []);
  } catch {
    prices = [];
  }

  const winIdx = prices.findIndex(p => Number(p) >= 0.98);
  if (winIdx >= 0) return winIdx;

  // Возврат ставим ТОЛЬКО если рынок официально отменён/ничья (50/50 после закрытия)
  if (prices.length >= 2 && Math.abs(Number(prices[0]) - 0.5) < 0.02 && Math.abs(Number(prices[1]) - 0.5) < 0.02) {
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

  // 1. Проверяем родительское событие /events?id=...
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

  // 2. Проверяем прямой рынок /markets?id=...
  const mRes = await fetch(`https://gamma-api.polymarket.com/markets?id=${encodeURIComponent(baseId)}`);
  if (mRes.ok) {
    const mRows = await mRes.json();
    const mObj = Array.isArray(mRows) ? mRows[0] : null;
    const resIdx = parseMarketWinner(mObj);
    if (resIdx !== null) return resIdx;
  }

  return null;
}

async function checkSharpApiEvents(sharpEvents) {
  if (!SHARP_API_KEY || sharpEvents.length === 0) return;

  for (const ev of sharpEvents) {
    try {
      // Извлекаем ID матча из формата ext_sport_league_matchId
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
      console.error(`SharpAPI check error ${ev.id}:`, err.message);
    }
  }
}

async function main() {
  const openEvents = await getOpenEvents();
  console.log(`Open events in DB: ${openEvents.length}`);

  const pmEvents = openEvents.filter(e => String(e.id).startsWith('pm_'));
  const extEvents = openEvents.filter(e => String(e.id).startsWith('ext_'));

  for (const ev of pmEvents) {
    try {
      const winnerIndex = await checkPolymarketEvent(ev);
      if (winnerIndex !== null) {
        const result = await sbRpc('settle_match_result', {
          p_event_id: ev.id,
          p_winner_index: winnerIndex,
          p_score: 'polymarket_resolved'
        });
        console.log(`Settled Polymarket ${ev.id} (${ev.title}) -> winner ${winnerIndex}:`, result);
      }
    } catch (err) {
      console.error(`Error checking ${ev.id}:`, err.message);
    }
  }

  await checkSharpApiEvents(extEvents);

  // Закрываем как возврат ТОЛЬКО совсем мёртвые матчи старше 36 часов
  const staleClosed = await sbRpc('close_stale_events_24h');
  console.log('Stale >36h events closed:', staleClosed);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
