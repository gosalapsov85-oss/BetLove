const SUPABASE_URL = process.env.SUPABASE_URL || 'https://gwluwyobukouxylviskn.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;
const SHARP_API_KEY = process.env.SHARPAPI_KEY || process.env.SHARP_API_KEY || '';

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('❌ Не заданы SUPABASE_URL или SUPABASE_SERVICE_KEY');
  process.exit(1);
}

/* Встроенный клиент Supabase REST/RPC на чистом fetch (без внешних npm-пакетов) */
async function sbRpc(fnName, params = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(params)
  });
  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`RPC ${fnName} (${res.status}): ${errTxt}`);
  }
  return res.json().catch(() => ({}));
}

async function sbSelect(table, query = '') {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query ? '?' + query : ''}`, {
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`
    }
  });
  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`SELECT ${table} (${res.status}): ${errTxt}`);
  }
  return res.json();
}

async function sbUpsertEvents(rows) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/events?on_conflict=id`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify(rows)
  });
  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`UPSERT events (${res.status}): ${errTxt}`);
  }
}

/* Конвертация вероятности (0..1) в кэф с маржой 5% */
function probToOdd(prob) {
  const p = Number(prob);
  if (!Number.isFinite(p) || p <= 0.02) return 18.0;
  if (p >= 0.97) return 1.02;
  const raw = 0.95 / p;
  return Number(Math.min(25, Math.max(1.02, raw)).toFixed(2));
}

function detectEsportCategory(text) {
  const t = String(text || '').toLowerCase();
  if (t.includes('cs2') || t.includes('counter-strike') || t.includes('blast') || t.includes('iem') || t.includes('pgl') || t.includes('esl')) return 'CS2';
  if (t.includes('dota')) return 'Dota 2';
  if (t.includes('valorant') || t.includes('vct')) return 'Valorant';
  if (t.includes('league of legends') || t.includes('lol') || t.includes('lck') || t.includes('lpl') || t.includes('lec')) return 'LoL';
  return null;
}

function detectFormat(text) {
  const t = String(text || '').toLowerCase();
  if (t.includes('bo5') || t.includes('best of 5')) return 'BO5';
  if (t.includes('bo1') || t.includes('best of 1')) return 'BO1';
  return 'BO3';
}

function isTrashMarket(question) {
  const q = String(question || '').toLowerCase();
  const banned = ['trump', 'biden', 'election', 'bitcoin', 'crypto', 'eth', 'sol', 'weather', 'temperature', 'oscar', 'grammy', 'mvp', 'top ', 'winner of tournament', 'champion', 'qualify'];
  return banned.some(w => q.includes(w));
}

function buildExtraMarkets(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length < 2) return [];
  const o1 = Number(outcomes[0].odd || 1.85);
  const o2 = Number(outcomes[1].odd || 1.85);
  const fav1 = o1 <= o2;
  return [
    {
      id: 'mkt_total_maps',
      name: 'Тотал карт / раундов (2.5)',
      outcomes: [
        { name: 'Тотал Больше 2.5', odd: Number((1.72 + Math.abs(o1 - o2) * 0.12).toFixed(2)) },
        { name: 'Тотал Меньше 2.5', odd: Number((1.98 - Math.min(0.25, Math.abs(o1 - o2) * 0.08)).toFixed(2)) }
      ]
    },
    {
      id: 'mkt_handicap',
      name: 'Фора по картам (-1.5 / +1.5)',
      outcomes: [
        { name: `${outcomes[0].name} (${fav1 ? '-1.5' : '+1.5'})`, odd: Number((fav1 ? o1 * 1.65 : o1 * 0.72).toFixed(2)) },
        { name: `${outcomes[1].name} (${fav1 ? '+1.5' : '-1.5'})`, odd: Number((fav1 ? o2 * 0.72 : o2 * 1.65).toFixed(2)) }
      ]
    }
  ];
}

/* =========================================================
   1. СИНХРОНИЗАЦИЯ НОВЫХ МАТЧЕЙ POLYMARKET (КИБЕРСПОРТ)
   ========================================================= */
async function fetchPolymarketEvents() {
  const out = [];
  try {
    const url = 'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=120&order=startDate&ascending=true';
    const res = await fetch(url);
    if (!res.ok) return out;
    const events = await res.json();

    for (const ev of events) {
      const title = String(ev.title || '').trim();
      if (!title || isTrashMarket(title)) continue;
      if (!/\bvs\.?\b/i.test(title)) continue;

      const cat = detectEsportCategory(`${title} ${ev.description || ''} ${(ev.tags || []).map(t => t.label).join(' ')}`);
      if (!cat) continue;

      const markets = Array.isArray(ev.markets) ? ev.markets : [];
      const mainMkt = markets.find(m => !m.closed && m.outcomes && m.outcomePrices) || markets[0];
      if (!mainMkt) continue;

      let names = [];
      let prices = [];
      try {
        names = typeof mainMkt.outcomes === 'string' ? JSON.parse(mainMkt.outcomes) : mainMkt.outcomes;
        prices = typeof mainMkt.outcomePrices === 'string' ? JSON.parse(mainMkt.outcomePrices) : mainMkt.outcomePrices;
      } catch (e) { continue; }

      if (!Array.isArray(names) || names.length < 2 || !Array.isArray(prices)) continue;
      const p1 = Number(prices[0]);
      const p2 = Number(prices[1]);
      if (p1 >= 0.98 || p2 >= 0.98) continue;

      const outcomes = [
        { name: String(names[0]).trim(), odd: probToOdd(p1) },
        { name: String(names[1]).trim(), odd: probToOdd(p2) }
      ];

      const startIso = ev.startDate || ev.endDate || new Date(Date.now() + 3600000).toISOString();
      const marketId = String(mainMkt.id || ev.id);

      out.push({
        id: `pm_${marketId}`,
        title,
        category: cat,
        tournament: String(ev.seriesSlug || ev.ticker || `${cat} Pro League`).replace(/-/g, ' ').toUpperCase(),
        format: detectFormat(title),
        start_time: new Date(startIso).toISOString(),
        outcomes,
        extra_markets: buildExtraMarkets(outcomes)
      });
    }
  } catch (e) {
    console.error('Ошибка загрузки Polymarket:', e.message);
  }
  return out;
}

/* =========================================================
   2. СИНХРОНИЗАЦИЯ НОВЫХ МАТЧЕЙ SHARPAPI (СПОРТ)
   ========================================================= */
async function fetchSharpApiEvents() {
  const out = [];
  if (!SHARP_API_KEY) return out;

  const sportMap = [
    { key: 'soccer', cat: 'Футбол', fmt: 'Матч' },
    { key: 'icehockey', cat: 'Хоккей', fmt: 'Матч' },
    { key: 'basketball', cat: 'Баскетбол', fmt: 'Матч' },
    { key: 'tennis', cat: 'Теннис', fmt: 'Матч' },
    { key: 'mma', cat: 'MMA / Бокс', fmt: 'Матч' }
  ];

  for (const sp of sportMap) {
    try {
      const url = `https://api.the-odds-api.com/v4/sports/${sp.key}/odds/?apiKey=${SHARP_API_KEY}&regions=eu&markets=h2h&oddsFormat=decimal`;
      const res = await fetch(url);
      if (!res.ok) continue;
      const list = await res.json();
      if (!Array.isArray(list)) continue;

      for (const item of list.slice(0, 25)) {
        const bookmaker = (item.bookmakers || [])[0];
        const h2h = (bookmaker?.markets || []).find(m => m.key === 'h2h');
        if (!h2h || !Array.isArray(h2h.outcomes) || h2h.outcomes.length < 2) continue;

        const home = item.home_team;
        const away = item.away_team;
        const homeOut = h2h.outcomes.find(o => o.name === home) || h2h.outcomes[0];
        const awayOut = h2h.outcomes.find(o => o.name === away) || h2h.outcomes[1];
        const drawOut = h2h.outcomes.find(o => o.name.toLowerCase() === 'draw');

        const outcomes = [
          { name: home, odd: Number(Number(homeOut.price || 1.9).toFixed(2)) },
          { name: away, odd: Number(Number(awayOut.price || 1.9).toFixed(2)) }
        ];
        if (drawOut) {
          outcomes.splice(1, 0, { name: 'Ничья', odd: Number(Number(drawOut.price || 3.2).toFixed(2)) });
        }

        out.push({
          id: `ext_${item.id}`,
          title: `${home} vs ${away}`,
          category: sp.cat,
          tournament: String(item.sport_title || sp.cat),
          format: sp.fmt,
          start_time: new Date(item.commence_time).toISOString(),
          outcomes,
          extra_markets: []
        });
      }
    } catch (e) {
      console.error(`Ошибка SharpAPI (${sp.key}):`, e.message);
    }
  }
  return out;
}

/* =========================================================
   3. АВТОМАТИЧЕСКОЕ ЗАКРЫТИЕ И РАСЧЁТ ЗАВЕРШЁННЫХ МАТЧЕЙ
   ========================================================= */
async function settlePolymarketEvent(ev) {
  const rawMarketId = String(ev.id).replace(/^pm_/, '');
  try {
    const res = await fetch(`https://gamma-api.polymarket.com/markets/${rawMarketId}`);
    if (!res.ok) return false;
    const mkt = await res.json();

    let prices = [];
    try {
      prices = typeof mkt.outcomePrices === 'string' ? JSON.parse(mkt.outcomePrices) : mkt.outcomePrices;
    } catch (e) { return false; }

    if (!Array.isArray(prices) || prices.length < 2) return false;
    const p0 = Number(prices[0]);
    const p1 = Number(prices[1]);

    if (mkt.closed === true || p0 >= 0.97 || p1 >= 0.97) {
      let winnerIdx = -1;
      if (p0 >= 0.95 && p1 < 0.2) winnerIdx = 0;
      else if (p1 >= 0.95 && p0 < 0.2) winnerIdx = 1;
      else if (!mkt.closed) return false;

      console.log(`✅ Polymarket закрыл ${ev.title} -> winner_index = ${winnerIdx}`);
      await sbRpc('admin_settle_event', {
        p_event_id: ev.id,
        p_winner_index: winnerIdx,
        p_score: ''
      });
      return true;
    }
  } catch (e) {
    console.error(`Ошибка проверки резолва ${ev.id}:`, e.message);
  }
  return false;
}

async function settleSharpApiEvents(pendingExtEvents) {
  if (!SHARP_API_KEY || pendingExtEvents.length === 0) return;
  const sportKeys = ['soccer', 'icehockey', 'basketball', 'tennis', 'mma'];
  const scoresMap = new Map();

  for (const key of sportKeys) {
    try {
      const res = await fetch(`https://api.the-odds-api.com/v4/sports/${key}/scores/?daysFrom=3&apiKey=${SHARP_API_KEY}`);
      if (!res.ok) continue;
      const list = await res.json();
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item.completed) scoresMap.set(`ext_${item.id}`, item);
      }
    } catch (e) {}
  }

  for (const ev of pendingExtEvents) {
    const completedItem = scoresMap.get(ev.id);
    if (!completedItem || !Array.isArray(completedItem.scores) || completedItem.scores.length < 2) continue;

    const homeScoreObj = completedItem.scores.find(s => s.name === completedItem.home_team) || completedItem.scores[0];
    const awayScoreObj = completedItem.scores.find(s => s.name === completedItem.away_team) || completedItem.scores[1];
    const hScore = Number(homeScoreObj?.score);
    const aScore = Number(awayScoreObj?.score);
    if (!Number.isFinite(hScore) || !Number.isFinite(aScore)) continue;

    const outs = Array.isArray(ev.outcomes) ? ev.outcomes : [];
    const hasDraw = outs.length === 3;
    let winnerIdx = -1;

    if (hScore > aScore) {
      winnerIdx = 0;
    } else if (aScore > hScore) {
      winnerIdx = hasDraw ? 2 : 1;
    } else {
      winnerIdx = hasDraw ? 1 : -1;
    }

    console.log(`✅ SharpAPI закрыл ${ev.title} (${hScore}:${aScore}) -> winner_index = ${winnerIdx}`);
    await sbRpc('admin_settle_event', {
      p_event_id: ev.id,
      p_winner_index: winnerIdx,
      p_score: `${hScore}:${aScore}`
    });
  }
}

async function processPendingEvents() {
  const activeEvents = await sbSelect('events', 'status=neq.finished');
  if (!Array.isArray(activeEvents)) return;

  const now = Date.now();
  const startedEvents = activeEvents.filter(ev => new Date(ev.start_time).getTime() <= now);
  console.log(`🔍 Проверка начавшихся матчей: ${startedEvents.length} шт.`);

  const pmStarted = startedEvents.filter(e => String(e.id).startsWith('pm_'));
  const extStarted = startedEvents.filter(e => String(e.id).startsWith('ext_'));

  for (const ev of pmStarted) {
    const settled = await settlePolymarketEvent(ev);
    if (!settled) {
      const elapsedHrs = (now - new Date(ev.start_time).getTime()) / 3600000;
      if (elapsedHrs >= 14) {
        console.log(`⏱ Таймаут 14ч для ${ev.title} -> возврат`);
        await sbRpc('admin_settle_event', { p_event_id: ev.id, p_winner_index: -1, p_score: '' });
      }
    }
  }

  await settleSharpApiEvents(extStarted);

  for (const ev of startedEvents.filter(e => !String(e.id).startsWith('pm_'))) {
    const elapsedHrs = (now - new Date(ev.start_time).getTime()) / 3600000;
    if (elapsedHrs >= 14) {
      console.log(`⏱ Таймаут 14ч для ${ev.title} -> возврат`);
      await sbRpc('admin_settle_event', { p_event_id: ev.id, p_winner_index: -1, p_score: '' });
    }
  }
}

/* =========================================================
   ГЛАВНЫЙ ЗАПУСК ВОРКЕРА
   ========================================================= */
async function main() {
  console.log('🚀 Запуск sync_worker.mjs (Zero-Dependency Mode)...');

  await processPendingEvents();

  const [pmEvents, extEvents] = await Promise.all([
    fetchPolymarketEvents(),
    fetchSharpApiEvents()
  ]);

  const incoming = [...pmEvents, ...extEvents];
  console.log(`📥 Получено из API: Polymarket=${pmEvents.length}, SharpAPI=${extEvents.length}`);

  if (incoming.length > 0) {
    const existing = await sbSelect('events', 'select=id,status');
    const finishedIds = new Set((existing || []).filter(e => e.status === 'finished').map(e => e.id));
    const toUpsert = incoming.filter(e => !finishedIds.has(e.id));

    if (toUpsert.length > 0) {
      await sbUpsertEvents(toUpsert);
      console.log(`✅ Обновлено/добавлено матчей в линию: ${toUpsert.length}`);
    }
  }

  console.log('🏁 Синхронизация завершена.');
}

main().catch(err => {
  console.error('❌ Фатальная ошибка воркера:', err);
  process.exit(1);
});
