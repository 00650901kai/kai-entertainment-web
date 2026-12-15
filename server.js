// 凱的娛樂空間 — 多人即時對戰伺服器（虛擬籌碼，不涉真錢）
// 九款真多人：21點、10點半、大老二、德州撲克、排7、十三支、妞妞、四支刀、梭哈
// 伺服器權威：發牌、輪次、合法動作、結算都在伺服器驗證；手牌對他人隱藏（梭哈明牌除外）。
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const rooms = new Map();
let nextId = 1;

const GAME_LIMITS = { // [最少人數, 最多人數]
  blackjack: [1, 6], tenhalf: [1, 6], big2: [2, 4], texas: [2, 6],
  seven: [2, 4], thirteen: [2, 4], niuniu: [2, 6], sic: [2, 6], showhand: [2, 6],
};
const GAME_NAMES = {
  blackjack: '21點', tenhalf: '10點半', big2: '大老二', texas: '德州撲克',
  seven: '排7', thirteen: '十三支', niuniu: '妞妞', sic: '四支刀', showhand: '梭哈',
};

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
  } else if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
  } else { res.writeHead(404); res.end('Not Found'); }
});

const wss = new WebSocketServer({ server });

// ---------- cards ----------
function deck() {
  const d = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) d.push({ s, r, id: s + '-' + r });
  for (let i = d.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
const cardName = c => ['♦', '♣', '♥', '♠'][c.s] + ({ 11: 'J', 12: 'Q', 13: 'K', 14: 'A' }[c.r] || c.r);

// ---------- rooms ----------
function makeCode() {
  let code;
  do { code = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms.has(code));
  return code;
}
function publicState(room, meId) {
  const g = room.game;
  return {
    code: room.code, hostId: room.hostId, gameType: room.gameType,
    players: room.players.map(p => ({ id: p.id, name: p.name, chips: p.chips, connected: p.connected })),
    game: g ? sanitize(room, meId) : null,
    log: room.log.slice(-10),
  };
}
function broadcast(room) {
  for (const p of room.players) {
    if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify({ type: 'state', state: publicState(room, p.id) }));
  }
}
function log(room, msg) { room.log.push(msg); }

function sanitize(room, meId) {
  const g = room.game;
  const done = g.phase === 'done';
  const base = {
    type: g.type, phase: g.phase, turn: g.turn || null, message: g.message || '', pot: g.pot || 0,
    community: g.community || [], currentBet: g.currentBet || 0, lastPlay: g.lastPlay || null,
    dealer: g.dealer ? (done ? g.dealer : g.dealer.slice(0, 1).concat([{ hidden: true }])) : null,
    hands: {}, bets: g.bets || {}, folded: g.folded || {}, results: g.results || null, counts: {},
    board: g.board || null, covered: g.covered || {}, ready: g.ready || {},
    bankerId: g.bankerId || null, street: g.street || 0, arrangements: {}, playable: [],
  };
  for (const p of room.players) {
    const hand = (g.hands && g.hands[p.id]) || [];
    base.counts[p.id] = hand.length;
    if (p.id === meId || done) base.hands[p.id] = hand;
    else if (g.type === 'showhand') base.hands[p.id] = hand.map((c, i) => (i === 0 ? { hidden: true } : c)); // 梭哈：首張暗牌，其餘明牌
    else base.hands[p.id] = hand.map(() => ({ hidden: true }));
    if (g.arrangements && g.arrangements[p.id] && (p.id === meId || done)) base.arrangements[p.id] = g.arrangements[p.id];
  }
  if (g.type === 'seven' && g.phase === 'playing' && g.hands[meId]) {
    base.playable = sevenPlayable(g, g.hands[meId]).map(c => c.id);
  }
  return base;
}

// ---------- 共用工具 ----------
function ensureChips(p, min) { if (p.chips < min) p.chips = 1000; } // 籌碼不足自動補滿，避免卡局
function transfer(payer, payee, amt) { // 零和移轉，不讓籌碼變負數
  const actual = Math.min(Math.max(0, Math.floor(amt)), Math.max(0, payer.chips));
  payer.chips -= actual; payee.chips += actual;
  return actual;
}
function nextPlayer(room, fromId) {
  const idx = room.players.findIndex(p => p.id === fromId);
  return room.players[(idx + 1) % room.players.length];
}
function combinations(arr, k) {
  const out = [];
  (function rec(start, cur) {
    if (cur.length === k) { out.push(cur.slice()); return; }
    for (let i = start; i <= arr.length - (k - cur.length); i++) { cur.push(arr[i]); rec(i + 1, cur); cur.pop(); }
  })(0, []);
  return out;
}
function compareScore(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
}

// 五張牌型判定（德州/十三支中後墩/梭哈共用）
function eval5(cards) {
  const vals = cards.map(c => c.r).sort((a, b) => b - a);
  const flush = cards.every(c => c.s === cards[0].s);
  const uniq = [...new Set(vals)];
  let straightHigh = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) straightHigh = uniq[0];
    if (uniq.join() === '14,5,4,3,2') straightHigh = 5;
  }
  const counts = {};
  vals.forEach(v => counts[v] = (counts[v] || 0) + 1);
  const groups = Object.entries(counts).map(([v, c]) => ({ v: +v, c })).sort((a, b) => b.c - a.c || b.v - a.v);
  const tie = groups.map(x => x.v);
  let cat = 0;
  if (straightHigh && flush) cat = 8;
  else if (groups[0].c === 4) cat = 7;
  else if (groups[0].c === 3 && groups[1].c === 2) cat = 6;
  else if (flush) cat = 5;
  else if (straightHigh) cat = 4;
  else if (groups[0].c === 3) cat = 3;
  else if (groups[0].c === 2 && groups[1].c === 2) cat = 2;
  else if (groups[0].c === 2) cat = 1;
  return [cat, straightHigh || 0, ...tie, ...vals];
}
function eval7(cards) {
  let best = null;
  for (let i = 0; i < 7; i++) for (let j = i + 1; j < 7; j++) {
    const five = cards.filter((_, k) => k !== i && k !== j);
    const s = eval5(five);
    if (!best || compareScore(s, best) > 0) best = s;
  }
  return best;
}
const catNames = ['高牌', '一對', '兩對', '三條', '順子', '同花', '葫蘆', '四條', '同花順'];

// ---------- 各遊戲判定 ----------
// 大老二
const big2Val = c => (c.r === 2 ? 15 : c.r);
function combo(cards) {
  const n = cards.length;
  const vals = cards.map(big2Val).sort((a, b) => a - b);
  const flush = cards.every(c => c.s === cards[0].s);
  const counts = {};
  vals.forEach(v => counts[v] = (counts[v] || 0) + 1);
  const groups = Object.entries(counts).map(([v, c]) => ({ v: +v, c })).sort((a, b) => b.c - a.c || b.v - a.v);
  const topSuit = Math.max(...cards.filter(c => big2Val(c) === vals[n - 1]).map(c => c.s));
  if (n === 1) return { n, type: 0, key: vals[0] * 10 + cards[0].s };
  if (n === 2 && groups[0].c === 2) return { n, type: 0, key: vals[0] * 10 + topSuit };
  if (n === 3 && groups[0].c === 3) return { n, type: 0, key: vals[0] * 10 + topSuit };
  if (n === 5) {
    const straight = groups.length === 5 && vals[4] - vals[0] === 4;
    if (straight && flush) return { n, type: 5, key: vals[4] * 10 + topSuit };
    if (groups[0].c === 4) return { n, type: 4, key: groups[0].v * 10 };
    if (groups[0].c === 3 && groups[1].c === 2) return { n, type: 3, key: groups[0].v * 10 };
    if (flush) return { n, type: 2, key: vals[4] * 10 + topSuit };
    if (straight) return { n, type: 1, key: vals[4] * 10 + topSuit };
  }
  return null;
}
function bjValue(hand) {
  let v = 0, aces = 0;
  for (const c of hand) { if (c.r === 14) { aces++; v += 11; } else v += Math.min(c.r, 10); }
  while (v > 21 && aces) { v -= 10; aces--; }
  return v;
}
function thValue(hand) { return hand.reduce((sum, c) => sum + (c.r >= 11 ? 0.5 : c.r), 0); }

// 排7：board[s] = {low, high}（1=A低端，14=A高端），未開為 null
function sevenPlayable(g, hand) {
  if (g.firstSeven) return hand.filter(c => c.s === 3 && c.r === 7); // 首出 ♠7
  return hand.filter(c => {
    if (c.r === 7) return true;
    const b = g.board[c.s];
    if (!b) return false;
    if (c.r === 14) return b.low === 2 || b.high === 13;
    return c.r === b.low - 1 || c.r === b.high + 1;
  });
}
function sevenApply(g, card) {
  if (card.r === 7) { g.board[card.s] = { low: 7, high: 7 }; return; }
  const b = g.board[card.s];
  if (card.r === 14) { if (b.low === 2 && b.high < 13) b.low = 1; else b.high = 14; }
  else if (card.r < 7) b.low = card.r;
  else b.high = card.r;
}

// 十三支：前墩3張強度映射到與五張相同的牌型等級（三條=3、一對=1、高牌=0）
function eval3(cards) {
  const vals = cards.map(c => c.r).sort((a, b) => b - a);
  const counts = {};
  vals.forEach(v => counts[v] = (counts[v] || 0) + 1);
  const groups = Object.entries(counts).map(([v, c]) => ({ v: +v, c })).sort((a, b) => b.c - a.c || b.v - a.v);
  if (groups[0].c === 3) return { cat: 3, label: '三條', score: [3, 0, groups[0].v] };
  if (groups[0].c === 2) return { cat: 1, label: '一對', score: [1, 0, groups[0].v, groups[1].v] };
  return { cat: 0, label: '高牌', score: [0, 0, ...vals] };
}
function thirteenFoul(front, middle, back) { // 倒水：前>中 或 中>後
  return compareScore(eval3(front).score, eval5(middle)) > 0 || compareScore(eval5(middle), eval5(back)) > 0;
}
function normScore(score) { // 把強度陣列壓成單一數字供自動理牌加權
  let n = score[0] * 1000;
  for (let i = 1; i < score.length; i++) n += (score[i] || 0) * Math.pow(15, -(i - 1)) * 10;
  return n;
}
function autoThirteen(hand) {
  const idx = hand.map((_, i) => i);
  const evalCache = new Map();
  const ev5 = cards => {
    const key = cards.map(c => c.id).sort().join(',');
    if (!evalCache.has(key)) evalCache.set(key, eval5(cards));
    return evalCache.get(key);
  };
  let best = null, bestScore = -Infinity;
  for (const backIdx of combinations(idx, 5)) {
    const rest1 = idx.filter(i => !backIdx.includes(i));
    const back = backIdx.map(i => hand[i]);
    const backScore = ev5(back);
    for (const midIdx of combinations(rest1, 5)) {
      const front = rest1.filter(i => !midIdx.includes(i)).map(i => hand[i]);
      const middle = midIdx.map(i => hand[i]);
      const midScore = ev5(middle);
      const frontScore = eval3(front).score;
      if (compareScore(frontScore, midScore) > 0 || compareScore(midScore, backScore) > 0) continue; // 避開倒水
      const total = normScore(backScore) * 3 + normScore(midScore) * 2 + normScore(frontScore) * 1.5;
      if (total > bestScore) { bestScore = total; best = [front, middle, back]; }
    }
  }
  const sortDesc = arr => arr.slice().sort((a, b) => b.r - a.r || b.s - a.s);
  return best.map(sortDesc);
}

// 妞妞：A=1，10/J/Q/K=10；找三張湊10的倍數，另兩張點數為妞
function niuEval(hand) {
  const maxCard = hand.slice().sort((a, b) => ((b.r === 14 ? 1 : b.r) - (a.r === 14 ? 1 : a.r)) || b.s - a.s)[0];
  const tie = [maxCard.r === 14 ? 1 : maxCard.r, maxCard.s];
  if (hand.every(c => c.r >= 11)) return { rank: 15, label: '五花牛', mult: 5, key: [15, ...tie] };
  const counts = {};
  hand.forEach(c => counts[c.r] = (counts[c.r] || 0) + 1);
  if (Object.values(counts).some(n => n === 4)) return { rank: 14, label: '炸彈牛', mult: 5, key: [14, ...tie] };
  const val = c => (c.r === 14 ? 1 : Math.min(c.r, 10));
  for (const triple of combinations(hand, 3)) {
    if (triple.reduce((s, c) => s + val(c), 0) % 10 === 0) {
      const rest = hand.filter(c => !triple.includes(c));
      const niu = rest.reduce((s, c) => s + val(c), 0) % 10;
      if (niu === 0) return { rank: 10, label: '妞妞', mult: 3, key: [10, ...tie] };
      return { rank: niu, label: '妞' + niu, mult: niu >= 7 ? 2 : 1, key: [niu, ...tie] };
    }
  }
  return { rank: 0, label: '無妞', mult: 1, key: [0, ...tie] };
}

// 四支刀：前後墩各2張；對子大於點數（對A最大）；點數 A=1、2–9照面、10=0、J/Q/K=0.5（最大9點半）
function sicPoints(cards) {
  return cards.reduce((s, c) => s + (c.r === 14 ? 1 : c.r === 10 ? 0 : c.r >= 11 ? 0.5 : c.r), 0);
}
function sicStrength(cards) {
  if (cards[0].r === cards[1].r) return [2, cards[0].r, Math.max(cards[0].s, cards[1].s)];
  const maxRank = Math.max(...cards.map(c => (c.r === 14 ? 1 : c.r)));
  return [1, sicPoints(cards), maxRank];
}
function sicLabel(cards) {
  if (cards[0].r === cards[1].r) return '對' + ({ 11: 'J', 12: 'Q', 13: 'K', 14: 'A' }[cards[0].r] || cards[0].r);
  const p = sicPoints(cards);
  return (Number.isInteger(p) ? p : Math.floor(p) + '點半') + (Number.isInteger(p) ? '點' : '');
}
function autoSic(hand) {
  let best = null, bestScore = -Infinity;
  for (const front of combinations(hand, 2)) {
    const back = hand.filter(c => !front.includes(c));
    if (compareScore(sicStrength(front), sicStrength(back)) > 0) continue; // 前墩不得大於後墩
    const total = normScore(sicStrength(back)) * 2 + normScore(sicStrength(front));
    if (total > bestScore) { bestScore = total; best = [front, back]; }
  }
  const sortDesc = arr => arr.slice().sort((a, b) => b.r - a.r || b.s - a.s);
  return best.map(sortDesc);
}

// ---------- 開局 ----------
function startGame(room) {
  const type = room.gameType;
  const players = room.players;
  const d = deck();
  const g = { type, phase: 'playing', hands: {}, bets: {}, folded: {}, pot: 0, community: [], message: '', turn: null };
  room.game = g;
  if (type === 'blackjack' || type === 'tenhalf') {
    for (const p of players) {
      ensureChips(p, 100);
      p.chips -= 100; g.pot += 100; g.bets[p.id] = 100;
      g.hands[p.id] = type === 'blackjack' ? [d.pop(), d.pop()] : [d.pop()];
    }
    g.dealer = type === 'blackjack' ? [d.pop(), d.pop()] : [d.pop()];
    g.deck = d; g.turn = players[0].id;
    g.message = type === 'blackjack' ? '21點：輪流要牌或停牌，接近21點贏莊家' : '10點半：輪流要牌或停牌，接近10.5點贏莊家';
  } else if (type === 'big2') {
    for (const p of players) g.hands[p.id] = [];
    for (let i = 0; i < 13 * players.length; i++) g.hands[players[i % players.length].id].push(d.pop());
    for (const p of players) g.hands[p.id].sort((a, b) => big2Val(a) - big2Val(b) || a.s - b.s);
    const starter = players.find(p => g.hands[p.id].some(c => c.s === 0 && c.r === 3));
    g.turn = (starter || players[0]).id; g.lastPlay = null; g.lastPlayer = null; g.passes = 0;
    g.firstPlay = !!starter; // 2–3人時 ♦3 可能未發出，此時不強制
    g.message = '大老二：' + (starter || players[0]).name + ' 先出' + (starter ? '（首出須含 ♦3）' : '');
  } else if (type === 'texas') {
    for (const p of players) { ensureChips(p, 100); g.hands[p.id] = [d.pop(), d.pop()]; g.bets[p.id] = 0; g.folded[p.id] = false; }
    g.deck = d; g.street = 0; g.currentBet = 20;
    const sb = players[0], bb = players[1 % players.length];
    sb.chips -= 10; g.bets[sb.id] += 10; g.pot += 10;
    bb.chips -= 20; g.bets[bb.id] += 20; g.pot += 20;
    g.turn = players[2 % players.length].id; g.acted = {};
    g.message = '德州撲克：小盲10、大盲20，翻牌前下注';
  } else if (type === 'seven') {
    for (const p of players) { ensureChips(p, 300); g.hands[p.id] = []; }
    let i = 0;
    while (d.length) { g.hands[players[i % players.length].id].push(d.pop()); i++; } // 整副發完（3人時一人多1張）
    for (const p of players) g.hands[p.id].sort((a, b) => a.s - b.s || (a.r === 14 ? 1 : a.r) - (b.r === 14 ? 1 : b.r));
    g.board = [null, null, null, null]; g.covered = {}; g.finishOrder = [];
    players.forEach(p => g.covered[p.id] = 0);
    const starter = players.find(p => g.hands[p.id].some(c => c.s === 3 && c.r === 7)) || players[0];
    g.turn = starter.id; g.firstSeven = true;
    g.message = '排7：' + starter.name + ' 先出 ♠7，依序接龍；無牌可出時蓋一張';
  } else if (type === 'thirteen') {
    g.phase = 'arranging'; g.arrangements = {}; g.ready = {};
    for (const p of players) {
      ensureChips(p, 200);
      g.hands[p.id] = Array.from({ length: 13 }, () => d.pop());
      g.arrangements[p.id] = autoThirteen(g.hands[p.id]);
      g.ready[p.id] = false;
    }
    g.message = '十三支：已自動理牌，可點兩張牌互換調整，確認後開牌比前3／中5／後5墩';
  } else if (type === 'niuniu') {
    g.ready = {}; g.bankerId = players[0].id;
    for (const p of players) { ensureChips(p, 300); g.hands[p.id] = Array.from({ length: 5 }, () => d.pop()); g.ready[p.id] = false; }
    g.message = '妞妞：' + players[0].name + ' 坐莊，底注50；看完牌按開牌，依妞數倍數結算';
  } else if (type === 'sic') {
    g.phase = 'arranging'; g.arrangements = {}; g.ready = {};
    for (const p of players) {
      ensureChips(p, 300);
      g.hands[p.id] = Array.from({ length: 4 }, () => d.pop());
      g.arrangements[p.id] = autoSic(g.hands[p.id]);
      g.ready[p.id] = false;
    }
    g.message = '四支刀：已自動分前2／後2墩，可點兩張牌互換，確認後開牌比墩';
  } else if (type === 'showhand') {
    g.deck = d; g.street = 0; g.currentBet = 0; g.acted = {};
    for (const p of players) {
      ensureChips(p, 100);
      p.chips -= 20; g.pot += 20; g.bets[p.id] = 0; g.folded[p.id] = false;
      g.hands[p.id] = [d.pop(), d.pop()]; // 第1張暗牌、第2張明牌
    }
    g.turn = players[0].id;
    g.message = '梭哈：底注20，1暗1明，先下注一輪再逐張發明牌';
  }
  log(room, '開始遊戲：' + GAME_NAMES[type]);
}

// ---------- 結算 ----------
function finishDealerGame(room) {
  const g = room.game;
  const isBj = g.type === 'blackjack';
  const val = isBj ? bjValue : thValue;
  const limit = isBj ? 21 : 10.5;
  const dealerStop = isBj ? 17 : 7;
  while (val(g.dealer) < dealerStop) g.dealer.push(g.deck.pop());
  const dv = val(g.dealer);
  g.results = {};
  for (const p of room.players) {
    const v = val(g.hands[p.id]);
    let win = 0;
    if (v <= limit && (dv > limit || v > dv)) win = g.bets[p.id] * 2;
    else if (v === dv && v <= limit) win = g.bets[p.id];
    p.chips += win;
    g.results[p.id] = { value: v, payout: win - g.bets[p.id] };
  }
  g.phase = 'done'; g.turn = null;
  g.message = '莊家 ' + dv + ' 點，結算完成';
}

function finishSeven(room, winner) {
  const g = room.game;
  g.results = {};
  let total = 0;
  for (const p of room.players) {
    if (p.id === winner.id) continue;
    const penalty = 100 + (g.hands[p.id].length + g.covered[p.id]) * 20; // 輸家基本100＋剩牌/蓋牌每張20
    const paid = transfer(p, winner, penalty);
    total += paid;
    g.results[p.id] = { label: '剩' + g.hands[p.id].length + '張・蓋' + g.covered[p.id] + '張', payout: -paid };
  }
  g.results[winner.id] = { label: '蓋' + g.covered[winner.id] + '張', payout: total };
  g.phase = 'done'; g.turn = null;
  g.message = winner.name + ' 獲勝，贏得 ' + total + ' 籌碼';
}

// 逐墩比牌的共同結算（十三支／四支刀）：兩兩比較每墩，通殺有額外分
function settleByRows(room, rowStrength, rowLabel, sweepBonus, pointValue) {
  const g = room.game;
  g.results = {};
  for (const p of room.players) {
    g.results[p.id] = { label: g.arrangements[p.id].map(rowLabel).join('／'), points: 0, payout: 0 };
  }
  const players = room.players;
  for (let i = 0; i < players.length; i++) for (let j = i + 1; j < players.length; j++) {
    const a = players[i], b = players[j];
    let net = 0, aWins = 0, bWins = 0;
    for (let r = 0; r < g.arrangements[a.id].length; r++) {
      const cmp = compareScore(rowStrength(g.arrangements[a.id][r], r), rowStrength(g.arrangements[b.id][r], r));
      if (cmp > 0) { net++; aWins++; } else if (cmp < 0) { net--; bWins++; }
    }
    if (aWins === g.arrangements[a.id].length) net += sweepBonus; // 打槍／通殺
    if (bWins === g.arrangements[b.id].length) net -= sweepBonus;
    g.results[a.id].points += net;
    g.results[b.id].points -= net;
    if (net > 0) { const paid = transfer(b, a, net * pointValue); g.results[a.id].payout += paid; g.results[b.id].payout -= paid; }
    else if (net < 0) { const paid = transfer(a, b, -net * pointValue); g.results[b.id].payout += paid; g.results[a.id].payout -= paid; }
  }
  g.phase = 'done'; g.turn = null;
  const best = players.slice().sort((x, y) => g.results[y.id].points - g.results[x.id].points)[0];
  g.message = '開牌結算完成，' + best.name + ' 得分最高（' + g.results[best.id].points + '分）';
}
function finishThirteen(room) {
  settleByRows(room,
    (row, r) => (r === 0 ? eval3(row).score : eval5(row)),
    (row, r) => (r === 0 ? eval3(row).label : catNames[eval5(row)[0]]),
    3, 10); // 每墩1分、打槍額外3分、每分10籌碼
}
function finishSic(room) {
  settleByRows(room, row => sicStrength(row), row => sicLabel(row), 1, 20); // 每墩1分、通殺額外1分、每分20
}
function finishNiuniu(room) {
  const g = room.game;
  const banker = room.players.find(p => p.id === g.bankerId);
  const bankerEval = niuEval(g.hands[banker.id]);
  g.results = { [banker.id]: { label: bankerEval.label + ' ×' + bankerEval.mult, payout: 0 } };
  for (const p of room.players) {
    if (p.id === banker.id) continue;
    const ev = niuEval(g.hands[p.id]);
    g.results[p.id] = { label: ev.label + ' ×' + ev.mult, payout: 0 };
    const cmp = compareScore(ev.key, bankerEval.key);
    if (cmp > 0) { const paid = transfer(banker, p, 50 * ev.mult); g.results[p.id].payout += paid; g.results[banker.id].payout -= paid; }
    else if (cmp < 0) { const paid = transfer(p, banker, 50 * bankerEval.mult); g.results[p.id].payout -= paid; g.results[banker.id].payout += paid; }
  }
  g.phase = 'done'; g.turn = null;
  g.message = '妞妞開牌結算完成（莊家 ' + banker.name + '：' + bankerEval.label + '）';
}

// ---------- 下注推進（德州／梭哈） ----------
function texasAdvance(room) {
  const g = room.game;
  const active = room.players.filter(p => !g.folded[p.id]);
  if (active.length === 1) {
    active[0].chips += g.pot;
    g.phase = 'done'; g.turn = null; g.message = active[0].name + ' 贏得底池 ' + g.pot;
    g.results = { [active[0].id]: { payout: g.pot } };
    return;
  }
  const allMatched = active.every(p => g.bets[p.id] === g.currentBet || p.chips === 0);
  const allActed = active.every(p => g.acted[p.id] || p.chips === 0);
  if (!(allMatched && allActed)) {
    let cur = g.turn;
    for (let i = 0; i < room.players.length; i++) {
      cur = nextPlayer(room, cur).id;
      const p = room.players.find(x => x.id === cur);
      if (!g.folded[cur] && p.chips > 0 && (!g.acted[cur] || g.bets[cur] < g.currentBet)) { g.turn = cur; return; }
    }
    // 無人需要行動（例如全員梭哈）→ 直接進下一街
  }
  g.street++;
  for (const p of room.players) g.bets[p.id] = 0;
  g.currentBet = 0; g.acted = {};
  if (g.street === 1) { g.community = [g.deck.pop(), g.deck.pop(), g.deck.pop()]; g.message = '翻牌圈下注'; }
  else if (g.street === 2) { g.community.push(g.deck.pop()); g.message = '轉牌圈下注'; }
  else if (g.street === 3) { g.community.push(g.deck.pop()); g.message = '河牌圈下注'; }
  else {
    let best = null, winners = [];
    g.results = {};
    for (const p of active) {
      const score = eval7([...g.hands[p.id], ...g.community]);
      g.results[p.id] = { label: catNames[score[0]], payout: 0 };
      if (!best || compareScore(score, best) > 0) { best = score; winners = [p]; }
      else if (compareScore(score, best) === 0) winners.push(p);
    }
    const share = Math.floor(g.pot / winners.length);
    winners.forEach(w => { w.chips += share; g.results[w.id].payout = share; });
    g.phase = 'done'; g.turn = null;
    g.message = winners.map(w => w.name).join('、') + ' 以' + catNames[best[0]] + '贏得 ' + g.pot;
    return;
  }
  g.turn = active.find(p => p.chips > 0)?.id || active[0].id;
  // 全員已梭哈時自動推進到攤牌，避免卡局
  if (active.every(p => p.chips === 0)) texasAdvance(room);
}

function showhandShowdown(room) {
  const g = room.game;
  const active = room.players.filter(p => !g.folded[p.id]);
  let best = null, winners = [];
  g.results = {};
  for (const p of active) {
    const score = eval5(g.hands[p.id]);
    g.results[p.id] = { label: catNames[score[0]], payout: 0 };
    if (!best || compareScore(score, best) > 0) { best = score; winners = [p]; }
    else if (compareScore(score, best) === 0) winners.push(p);
  }
  const share = Math.floor(g.pot / winners.length);
  winners.forEach(w => { w.chips += share; g.results[w.id].payout = share; });
  g.phase = 'done'; g.turn = null;
  g.message = winners.map(w => w.name).join('、') + ' 以' + catNames[best[0]] + '贏得底池 ' + g.pot;
}
function showhandAdvance(room) {
  const g = room.game;
  const active = room.players.filter(p => !g.folded[p.id]);
  if (active.length === 1) {
    active[0].chips += g.pot;
    g.phase = 'done'; g.turn = null; g.message = active[0].name + ' 贏得底池 ' + g.pot;
    g.results = { [active[0].id]: { payout: g.pot } };
    return;
  }
  const actionable = active.filter(p => p.chips > 0);
  const roundDone = actionable.every(p => g.acted[p.id] && g.bets[p.id] === g.currentBet);
  if (!roundDone) {
    let cur = g.turn;
    for (let i = 0; i < room.players.length; i++) {
      cur = nextPlayer(room, cur).id;
      const p = room.players.find(x => x.id === cur);
      if (!g.folded[cur] && p.chips > 0 && (!g.acted[cur] || g.bets[cur] < g.currentBet)) { g.turn = cur; return; }
    }
  }
  // 本輪結束：發下一張明牌，或攤牌（共4輪下注：2、3、4、5張時）
  if (g.street >= 3) { showhandShowdown(room); return; }
  g.street++;
  for (const p of active) g.hands[p.id].push(g.deck.pop());
  for (const p of room.players) g.bets[p.id] = 0;
  g.currentBet = 0; g.acted = {};
  g.message = '梭哈：第 ' + (g.street + 2) + ' 張牌已發，下注一輪';
  const nextActionable = active.filter(p => p.chips > 0);
  if (nextActionable.length <= 1) {
    // 幾乎全員梭哈：直接發完剩下的牌攤牌（簡化：不做邊池）
    while (g.street < 3) { g.street++; for (const p of active) g.hands[p.id].push(g.deck.pop()); }
    showhandShowdown(room);
    return;
  }
  g.turn = nextActionable[0].id;
}

// ---------- 動作處理 ----------
function handleAction(room, player, msg) {
  const g = room.game;
  if (msg.action === 'start') {
    if (player.id !== room.hostId) return '只有房主可以開始';
    const [min, max] = GAME_LIMITS[room.gameType] || [2, 6];
    if (room.players.length < min) return GAME_NAMES[room.gameType] + '至少 ' + min + ' 人';
    if (room.players.length > max) return GAME_NAMES[room.gameType] + '最多 ' + max + ' 人，請房主換一款或請多餘玩家離開';
    startGame(room); return null;
  }
  if (!g || g.phase === 'done') return '遊戲尚未開始或已結束';

  // 理牌／開牌確認類（不看輪次）
  if (g.type === 'thirteen' || g.type === 'sic') {
    if (g.phase !== 'arranging') return '目前不能理牌';
    if (g.ready[player.id]) return '你已確認，等待其他玩家';
    const rows = g.arrangements[player.id];
    if (msg.action === 'autoArrange') {
      g.arrangements[player.id] = g.type === 'thirteen' ? autoThirteen(g.hands[player.id]) : autoSic(g.hands[player.id]);
      return null;
    }
    if (msg.action === 'swap') {
      const [idA, idB] = msg.cardIds || [];
      let posA = null, posB = null;
      rows.forEach((row, r) => row.forEach((c, i) => {
        if (c.id === idA) posA = [r, i];
        if (c.id === idB) posB = [r, i];
      }));
      if (!posA || !posB) return '選牌錯誤';
      const tmp = rows[posA[0]][posA[1]];
      rows[posA[0]][posA[1]] = rows[posB[0]][posB[1]];
      rows[posB[0]][posB[1]] = tmp;
      return null;
    }
    if (msg.action === 'confirm') {
      if (g.type === 'thirteen' && thirteenFoul(rows[0], rows[1], rows[2])) return '倒水了：前墩不能大於中墩、中墩不能大於後墩，請調整或按自動理牌';
      if (g.type === 'sic' && compareScore(sicStrength(rows[0]), sicStrength(rows[1])) > 0) return '前墩不能大於後墩，請調整或按自動理牌';
      g.ready[player.id] = true;
      log(room, player.name + ' 已確認理牌');
      if (room.players.every(p => g.ready[p.id])) (g.type === 'thirteen' ? finishThirteen : finishSic)(room);
      return null;
    }
    return '無效動作';
  }
  if (g.type === 'niuniu') {
    if (msg.action !== 'confirm') return '無效動作';
    if (g.ready[player.id]) return '你已開牌，等待其他玩家';
    g.ready[player.id] = true;
    log(room, player.name + ' 已開牌');
    if (room.players.every(p => g.ready[p.id])) finishNiuniu(room);
    return null;
  }

  if (g.turn !== player.id) return '還沒輪到你';

  if (g.type === 'blackjack' || g.type === 'tenhalf') {
    const val = g.type === 'blackjack' ? bjValue : thValue;
    const limit = g.type === 'blackjack' ? 21 : 10.5;
    if (msg.action === 'hit') {
      g.hands[player.id].push(g.deck.pop());
      if (val(g.hands[player.id]) >= limit) return advanceDealerTurn(room, player);
    } else if (msg.action === 'stand') return advanceDealerTurn(room, player);
    else return '無效動作';
    return null;
  }

  if (g.type === 'big2') {
    if (msg.action === 'pass') {
      if (!g.lastPlay) return '領出時不能 Pass';
      g.passes++;
      log(room, player.name + ' Pass');
      if (g.passes >= room.players.length - 1) {
        g.turn = g.lastPlayer; g.lastPlay = null; g.passes = 0;
        g.message = room.players.find(p => p.id === g.turn).name + ' 重新領出';
      } else g.turn = nextPlayer(room, player.id).id;
      return null;
    }
    if (msg.action === 'play') {
      const ids = msg.cardIds || [];
      const hand = g.hands[player.id];
      const cards = ids.map(id => hand.find(c => c.id === id)).filter(Boolean);
      if (cards.length !== ids.length || !cards.length) return '選牌錯誤';
      const c = combo(cards);
      if (!c) return '牌型不合法（單張/對子/三條/五張牌型）';
      if (g.firstPlay && !cards.some(x => x.s === 0 && x.r === 3)) return '首出必須包含 ♦3';
      if (g.lastPlay) {
        const last = combo(g.lastPlay);
        if (c.n !== last.n) return '必須出相同張數';
        if (c.n === 5 && c.type < last.type) return '牌型比上家小';
        if (c.n === 5 && c.type === last.type && c.key <= last.key) return '牌比上家小';
        if (c.n !== 5 && c.key <= last.key) return '牌比上家小';
      }
      g.hands[player.id] = hand.filter(x => !ids.includes(x.id));
      g.lastPlay = cards; g.lastPlayer = player.id; g.passes = 0; g.firstPlay = false;
      log(room, player.name + ' 出 ' + cards.map(cardName).join(' '));
      if (g.hands[player.id].length === 0) {
        g.phase = 'done'; g.turn = null; g.message = player.name + ' 出完所有牌，獲勝！';
        g.results = {};
        let total = 0;
        for (const p of room.players) {
          if (p.id === player.id) continue;
          const paid = transfer(p, player, Math.max(100, g.hands[p.id].length * 20));
          total += paid;
          g.results[p.id] = { label: '剩' + g.hands[p.id].length + '張', payout: -paid };
        }
        g.results[player.id] = { payout: total };
        return null;
      }
      g.turn = nextPlayer(room, player.id).id;
      return null;
    }
    return '無效動作';
  }

  if (g.type === 'seven') {
    const hand = g.hands[player.id];
    const id = (msg.cardIds || [])[0] || msg.cardId;
    const card = hand.find(c => c.id === id);
    if (!card) return '請先選一張牌';
    const playable = sevenPlayable(g, hand);
    if (msg.action === 'play') {
      if (!playable.some(c => c.id === id)) return g.firstSeven ? '首出必須是 ♠7' : '這張牌現在接不上（要出7開新花色，或接在序列兩端）';
      sevenApply(g, card);
      g.firstSeven = false;
      g.hands[player.id] = hand.filter(c => c.id !== id);
      log(room, player.name + ' 出 ' + cardName(card));
      if (g.hands[player.id].length === 0) { finishSeven(room, player); return null; } // 打完手牌獲勝
    } else if (msg.action === 'cover') {
      if (playable.length) return '你有牌可出（' + playable.map(cardName).join(' ') + '），不能蓋牌';
      g.hands[player.id] = hand.filter(c => c.id !== id);
      g.covered[player.id]++;
      log(room, player.name + ' 無牌可出，蓋一張（共蓋' + g.covered[player.id] + '張）');
      if (g.hands[player.id].length === 0) g.finishOrder.push(player.id);
    } else return '無效動作';
    // 換下一位還有手牌的玩家；全員手牌都出完/蓋完時，蓋牌最少者勝
    if (room.players.every(p => g.hands[p.id].length === 0)) {
      const winner = room.players.slice().sort((a, b) =>
        g.covered[a.id] - g.covered[b.id] || g.finishOrder.indexOf(a.id) - g.finishOrder.indexOf(b.id))[0];
      finishSeven(room, winner);
      return null;
    }
    let cur = player;
    do { cur = nextPlayer(room, cur.id); } while (g.hands[cur.id].length === 0);
    g.turn = cur.id;
    return null;
  }

  if (g.type === 'texas' || g.type === 'showhand') {
    const toCall = g.currentBet - g.bets[player.id];
    if (msg.action === 'fold') { g.folded[player.id] = true; g.acted[player.id] = true; log(room, player.name + ' 棄牌'); }
    else if (msg.action === 'check') {
      if (toCall > 0) return '需要跟注 ' + toCall + '，不能過牌';
      g.acted[player.id] = true; log(room, player.name + ' 過牌');
    } else if (msg.action === 'call') {
      const amt = Math.min(Math.max(toCall, 0), player.chips);
      player.chips -= amt; g.bets[player.id] += amt; g.pot += amt; g.acted[player.id] = true;
      log(room, player.name + ' 跟注 ' + amt);
    } else if (msg.action === 'raise' || msg.action === 'allin') {
      const raiseTo = msg.action === 'allin' ? g.bets[player.id] + player.chips : g.currentBet + Math.max(20, Math.floor(msg.amount || 100));
      const amt = Math.min(raiseTo - g.bets[player.id], player.chips);
      if (amt <= 0) return '籌碼不足';
      if (amt <= toCall && player.chips > toCall) return '加注金額不足';
      player.chips -= amt; g.bets[player.id] += amt; g.pot += amt;
      if (g.bets[player.id] > g.currentBet) { g.currentBet = g.bets[player.id]; g.acted = { [player.id]: true }; }
      else g.acted[player.id] = true;
      log(room, player.name + (msg.action === 'allin' ? ' 梭哈 ' : ' 加注到 ') + g.bets[player.id]);
    } else return '無效動作';
    (g.type === 'texas' ? texasAdvance : showhandAdvance)(room);
    return null;
  }
  return '無效動作';
}
function advanceDealerTurn(room, player) {
  const g = room.game;
  const idx = room.players.findIndex(p => p.id === player.id);
  if (idx + 1 < room.players.length) g.turn = room.players[idx + 1].id;
  else finishDealerGame(room);
  return null;
}

// 斷線不卡局：輪到離線玩家時自動以保守動作跳過；理牌類自動確認
function autoAct(room) {
  const g = room.game;
  if (!g || g.phase === 'done') return;
  if ((g.type === 'thirteen' || g.type === 'sic' || g.type === 'niuniu') && g.ready) {
    for (const p of room.players) {
      if (!p.connected && !g.ready[p.id]) handleAction(room, p, { action: 'confirm' });
      if (room.game.phase === 'done') return;
    }
    return;
  }
  for (let guard = 0; guard < 200; guard++) {
    if (!g || g.phase !== 'playing' || !g.turn) return;
    const cur = room.players.find(p => p.id === g.turn);
    if (!cur || cur.connected) return;
    let msg;
    if (g.type === 'blackjack' || g.type === 'tenhalf') msg = { action: 'stand' };
    else if (g.type === 'texas' || g.type === 'showhand') msg = { action: 'fold' };
    else if (g.type === 'big2') {
      if (g.lastPlay) msg = { action: 'pass' };
      else {
        const hand = g.hands[cur.id];
        const card = g.firstPlay ? hand.find(c => c.s === 0 && c.r === 3) : hand[0];
        msg = { action: 'play', cardIds: [card.id] };
      }
    } else if (g.type === 'seven') {
      const playable = sevenPlayable(g, g.hands[cur.id]);
      msg = playable.length
        ? { action: 'play', cardIds: [playable[0].id] }
        : { action: 'cover', cardIds: [g.hands[cur.id][0].id] };
    } else return;
    if (handleAction(room, cur, msg)) return; // 自動動作失敗就停，避免無限迴圈
  }
}

// ---------- websocket ----------
wss.on('connection', ws => {
  let me = null, myRoom = null;
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const send = obj => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
    if (msg.type === 'create') {
      const code = makeCode();
      me = { id: nextId++, name: String(msg.name || '玩家').slice(0, 12), chips: 1000, ws, connected: true };
      const gameType = GAME_LIMITS[msg.gameType] ? msg.gameType : 'blackjack';
      myRoom = { code, hostId: me.id, gameType, players: [me], game: null, log: ['房間建立，房號 ' + code] };
      rooms.set(code, myRoom);
      send({ type: 'joined', playerId: me.id });
      broadcast(myRoom);
    } else if (msg.type === 'join') {
      const room = rooms.get(String(msg.code || '').trim());
      if (!room) return send({ type: 'error', message: '找不到房間，請確認房號' });
      if (room.players.length >= 6) return send({ type: 'error', message: '房間已滿（最多6人）' });
      if (room.game && room.game.phase !== 'done') return send({ type: 'error', message: '牌局進行中，請等本局結束再加入' });
      me = { id: nextId++, name: String(msg.name || '玩家').slice(0, 12), chips: 1000, ws, connected: true };
      myRoom = room;
      room.players.push(me);
      log(room, me.name + ' 加入房間');
      send({ type: 'joined', playerId: me.id });
      broadcast(room);
    } else if (msg.type === 'setGame') {
      if (!myRoom || !me || me.id !== myRoom.hostId) return send({ type: 'error', message: '只有房主可以選遊戲' });
      if (!GAME_LIMITS[msg.gameType]) return send({ type: 'error', message: '未知遊戲' });
      myRoom.gameType = msg.gameType; myRoom.game = null;
      log(myRoom, '房主選擇遊戲：' + GAME_NAMES[msg.gameType]);
      broadcast(myRoom);
    } else if (msg.type === 'action') {
      if (!myRoom || !me) return;
      const err = handleAction(myRoom, me, msg);
      if (err) send({ type: 'error', message: err });
      else autoAct(myRoom);
      broadcast(myRoom);
    }
  });
  ws.on('close', () => {
    if (me && myRoom) {
      me.connected = false;
      log(myRoom, me.name + ' 離線');
      if (myRoom.hostId === me.id) {
        const next = myRoom.players.find(p => p.connected);
        if (next) { myRoom.hostId = next.id; log(myRoom, next.name + ' 成為新房主'); }
      }
      autoAct(myRoom); // 離線者若輪到他，自動跳過/棄牌/確認，不卡局
      broadcast(myRoom);
      if (myRoom.players.every(p => !p.connected)) rooms.delete(myRoom.code);
    }
  });
});

server.listen(PORT, () => console.log('凱的娛樂空間 listening on ' + PORT));
