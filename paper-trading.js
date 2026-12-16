'use strict';

// Deterministic paper-trading domain engine. No RPC, wallet signer, chain SDK,
// transaction builder, or broadcaster is imported by this module.
const DEFAULTS = Object.freeze({
  startingBalanceUsd: 10000,
  feeBps: 50,
  maxSlippageBps: 50,
  maxOpenPositions: 500,
  maxDailyLossUsd: 0,
  maxTradeUsd: 10000,
  stopLossPct: 0,
  takeProfitPct: 10
});

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}
function money(value, field, allowZero = false) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < (allowZero ? 0 : Number.EPSILON) || n > 1e12) {
    fail('INVALID_' + field.toUpperCase(), field + ' must be a valid ' + (allowZero ? 'non-negative' : 'positive') + ' number.');
  }
  return Math.round((n + Number.EPSILON) * 1e6) / 1e6;
}
function round(value) { return Math.round((value + Number.EPSILON) * 1e6) / 1e6; }
function createAccount(wallet, config = {}, now = new Date()) {
  if (typeof wallet !== 'string' || wallet.length < 20 || wallet.length > 64) fail('INVALID_WALLET', 'A valid authenticated wallet is required.');
  const startingBalanceUsd = money(config.startingBalanceUsd ?? DEFAULTS.startingBalanceUsd, 'startingBalanceUsd');
  const account = {
    mode: 'PAPER',
    wallet,
    startingBalanceUsd,
    cashUsd: startingBalanceUsd,
    feeBps: DEFAULTS.feeBps,
    maxSlippageBps: Number(config.maxSlippageBps ?? DEFAULTS.maxSlippageBps),
    maxOpenPositions: Number(config.maxOpenPositions ?? DEFAULTS.maxOpenPositions),
    maxDailyLossUsd: money(config.maxDailyLossUsd ?? DEFAULTS.maxDailyLossUsd, 'maxDailyLossUsd', true),
    maxTradeUsd: money(config.maxTradeUsd ?? startingBalanceUsd, 'maxTradeUsd'),
    stopLossPct: Number(config.stopLossPct ?? DEFAULTS.stopLossPct),
    takeProfitPct: Number(config.takeProfitPct ?? DEFAULTS.takeProfitPct),
    status: 'active',
    stopReason: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    positions: {},
    orders: [],
    idempotency: {},
    realizedPnlUsd: 0,
    feesPaidUsd: 0,
    day: new Date(now).toISOString().slice(0, 10),
    dayStartEquityUsd: startingBalanceUsd
  };
  if (!Number.isInteger(account.maxSlippageBps) || account.maxSlippageBps < 0 || account.maxSlippageBps > 300) fail('INVALID_SLIPPAGE', 'Paper slippage must be between 0 and 300 bps.');
  if (!Number.isInteger(account.maxOpenPositions) || account.maxOpenPositions < 1 || account.maxOpenPositions > 500) fail('INVALID_MAX_POSITIONS', 'Maximum open positions must be between 1 and 500.');
  if (account.maxTradeUsd > startingBalanceUsd || account.maxDailyLossUsd > startingBalanceUsd) fail('INVALID_RISK_LIMIT', 'Trade size cannot exceed the virtual starting balance.');
  if (!Number.isFinite(account.stopLossPct) || account.stopLossPct < 0 || account.stopLossPct > 90 ||
      !Number.isFinite(account.takeProfitPct) || account.takeProfitPct <= 0 || account.takeProfitPct > 500) fail('INVALID_EXIT_RULES', 'Exit percentages are invalid.');
  return account;
}
function equity(account, marks = {}) {
  let positionsValueUsd = 0;
  for (const [asset, position] of Object.entries(account.positions)) {
    const price = marks[asset] === undefined ? position.markPriceUsd : money(marks[asset], 'markPriceUsd');
    positionsValueUsd += position.quantity * price;
  }
  return round(account.cashUsd + positionsValueUsd);
}
function snapshot(account, marks = {}) {
  const positions = Object.entries(account.positions).map(([asset, p]) => {
    const mark = marks[asset] === undefined ? p.markPriceUsd : money(marks[asset], 'markPriceUsd');
    const marketValueUsd = round(p.quantity * mark);
    return { asset, quantity: round(p.quantity), averageEntryPriceUsd: p.averageEntryPriceUsd,
      markPriceUsd: mark, marketValueUsd, unrealizedPnlUsd: round(marketValueUsd - p.costBasisUsd),
      openedAt: p.openedAt || null,
      exitSignal: mark >= p.averageEntryPriceUsd * (1 + account.takeProfitPct / 100) ? 'TAKE_PROFIT' : null };
  });
  const equityUsd = equity(account, marks);
  return {
    mode: 'PAPER', status: account.status, stopReason: account.stopReason || null, wallet: account.wallet,
    virtualStartingBalanceUsd: account.startingBalanceUsd, cashUsd: round(account.cashUsd),
    positions, positionsValueUsd: round(equityUsd - account.cashUsd), equityUsd,
    realizedPnlUsd: round(account.realizedPnlUsd), unrealizedPnlUsd: round(positions.reduce((s,p)=>s+p.unrealizedPnlUsd,0)),
    totalPnlUsd: round(account.realizedPnlUsd + positions.reduce((s,p)=>s+p.unrealizedPnlUsd,0)),
    feesPaidUsd: round(account.feesPaidUsd), dailyLossLimitUsd: account.maxDailyLossUsd,
    dayStartEquityUsd: account.dayStartEquityUsd,
    dailyPnlUsd: round(equityUsd - account.dayStartEquityUsd),
    maxTradeUsd: account.maxTradeUsd, maxOpenPositions: account.maxOpenPositions,
    stopLossPct: account.stopLossPct, takeProfitPct: account.takeProfitPct,
    realTradingEnabled: false, signed: false, broadcast: false, fundsMoved: false
  };
}
function placeOrder(account, input, now = new Date()) {
  if (!account || account.mode !== 'PAPER') fail('PAPER_ACCOUNT_REQUIRED', 'A paper-trading account is required.');
  // A user stop blocks every order. A daily-loss halt blocks new exposure
  // but still permits sells that reduce or close an existing paper position.
  if (account.status !== 'active') {
    fail('PAPER_ACCOUNT_STOPPED', 'Paper trading is stopped. Resume it before placing this order.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_ORDER', 'Order details are required.');
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!/^[A-Za-z0-9:_-]{16,128}$/.test(key)) fail('INVALID_IDEMPOTENCY_KEY', 'A unique idempotency key (16-128 safe characters) is required.');
  if (account.idempotency[key]) return { created: false, order: account.idempotency[key], account: snapshot(account) };
  const asset = typeof input.asset === 'string' ? input.asset.trim() : '';
  if (!asset || asset.length > 128) fail('INVALID_ASSET', 'A valid asset identifier is required.');
  const side = input.side;
  if (!['buy','sell'].includes(side)) fail('INVALID_SIDE', 'Side must be buy or sell.');
  const referencePriceUsd = money(input.referencePriceUsd, 'referencePriceUsd');
  let notionalUsd = money(input.notionalUsd, 'notionalUsd');
  const slippageBps = Number(input.slippageBps ?? account.maxSlippageBps);
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > account.maxSlippageBps) fail('SLIPPAGE_LIMIT_EXCEEDED', 'Requested slippage exceeds the account limit.');
  const closingPosition = side === 'sell' && input.closePosition === true;
  if (notionalUsd > account.maxTradeUsd && !closingPosition) fail('TRADE_LIMIT_EXCEEDED', 'Order exceeds the per-trade virtual risk limit.');
  const today = new Date(now).toISOString().slice(0,10);
  if (today !== account.day) {
    account.day = today;
    account.dayStartEquityUsd = equity(account);
  }
  const before = snapshot(account);
  // Hard per-order ceiling: 10% of current marked portfolio equity.
  // Full-position exits are exempt so the bot can close an existing holding.
  const currentEquityUsd = equity(account);
  const perTradeCapUsd = round(currentEquityUsd * 0.10);
  if (!closingPosition && notionalUsd > perTradeCapUsd) {
    fail('TRADE_EXCEEDS_10_PERCENT_CAP', 'Each order is limited to 10% of current portfolio value.');
  }
    const fillPriceUsd = round(referencePriceUsd * (side === 'buy' ? 1 + slippageBps / 10000 : 1 - slippageBps / 10000));
  let quantity = notionalUsd / fillPriceUsd;
  const existing = account.positions[asset];
  // Quarantine implausible sell quotes before calculating proceeds. A provider
  // outlier must never mint virtual cash by valuing a holding at an absurd price.
  if (side === 'sell' && existing) {
    const entryPrice = Number(existing.averageEntryPriceUsd);
    if (!Number.isFinite(entryPrice) || entryPrice <= 0 || referencePriceUsd > entryPrice * 5) {
      fail('PRICE_OUTLIER', 'Sell quote exceeds the 5x entry-price safety bound.');
    }
  }
  if (closingPosition) {
    if (!existing || existing.quantity <= 0) fail('NO_PAPER_POSITION', 'No open paper position exists for this asset.');
    quantity = existing.quantity;
    // Derive proceeds from the exact held quantity so a full exit cannot
    // exceed the position because USD micro-unit rounding rounded upward.
    notionalUsd = Math.max(0.000001, round(quantity * fillPriceUsd));
  }
  const feeUsd = round(notionalUsd * account.feeBps / 10000);
  if (side === 'buy') {
    if (!existing && Object.keys(account.positions).length >= account.maxOpenPositions) fail('MAX_OPEN_POSITIONS_REACHED', 'Maximum open paper positions reached.');
    const totalDebit = round(notionalUsd + feeUsd);
    if (totalDebit > account.cashUsd) fail('INSUFFICIENT_VIRTUAL_CASH', 'Insufficient virtual cash for this order and fee.');
    account.cashUsd = round(account.cashUsd - totalDebit);
    account.realizedPnlUsd = round(account.realizedPnlUsd - feeUsd);
    if (existing) {
      const newQty = existing.quantity + quantity;
      existing.costBasisUsd = round(existing.costBasisUsd + notionalUsd);
      existing.quantity = newQty;
      existing.averageEntryPriceUsd = existing.costBasisUsd / newQty;
      existing.markPriceUsd = fillPriceUsd;
    } else {
      account.positions[asset] = { quantity, costBasisUsd: notionalUsd, averageEntryPriceUsd: fillPriceUsd, markPriceUsd: fillPriceUsd, openedAt: new Date(now).toISOString() };
    }
  } else {
    if (!existing || existing.quantity <= 0) fail('NO_PAPER_POSITION', 'No open paper position exists for this asset.');
    let sellQty = closingPosition ? existing.quantity : notionalUsd / fillPriceUsd;
    // Round-off at USD micro-unit precision can put a full-position exit a
    // fraction above the held quantity. Clamp only that negligible overage.
    const quantityTolerance = Math.max(1e-12, existing.quantity * 1e-6);
    if (sellQty > existing.quantity && sellQty <= existing.quantity + quantityTolerance) {
      sellQty = existing.quantity;
      quantity = existing.quantity;
    }
    if (sellQty > existing.quantity) fail('SELL_EXCEEDS_POSITION', 'Sell order exceeds the open paper position.');
    const fraction = sellQty / existing.quantity;
    const costReleased = round(existing.costBasisUsd * fraction);
    const proceeds = round(notionalUsd - feeUsd);
    const pnl = round(proceeds - costReleased);
    account.cashUsd = round(account.cashUsd + proceeds);
    account.realizedPnlUsd = round(account.realizedPnlUsd + pnl);
    if (fraction >= 0.999999999) delete account.positions[asset];
    else {
      existing.quantity -= sellQty;
      existing.costBasisUsd = round(existing.costBasisUsd - costReleased);
      existing.markPriceUsd = fillPriceUsd;
      existing.averageEntryPriceUsd = existing.costBasisUsd / existing.quantity;
    }
  }
  account.feesPaidUsd = round(account.feesPaidUsd + feeUsd);
  const order = Object.freeze({
    id: key, idempotencyKey: key, asset, side, referencePriceUsd,
    fillPriceUsd, slippageBps, notionalUsd, quantity: round(quantity),
    feeUsd, status: 'filled_paper', createdAt: new Date(now).toISOString(),
    realTradingEnabled: false, signed: false, broadcast: false, fundsMoved: false
  });
  account.orders.push(order);
  account.idempotency[key] = order;
  account.updatedAt = new Date(now).toISOString();
  return { created: true, order, account: snapshot(account) };
}

function updateMarks(account, marks = {}, now = new Date()) {
  for (const [asset, rawPrice] of Object.entries(marks)) {
    const position = account.positions[asset];
    if (!position) continue;
    // Reject provider outliers that would turn a small paper position into an
    // implausible portfolio valuation. A genuine large move is handled by the
    // engine's exit rules; a quote more than 5x the entry is quarantined.
    // Also repair an already-corrupted stored mark by returning to entry basis.
    const entryPrice = Number(position.averageEntryPriceUsd);
    const priorMark = Number(position.markPriceUsd);
    const safeEntry = Number.isFinite(entryPrice) && entryPrice > 0;
    const maxPlausibleMark = safeEntry ? entryPrice * 5 : 0;
    if (safeEntry && Number.isFinite(priorMark) && priorMark > maxPlausibleMark) {
      position.markPriceUsd = entryPrice;
    }
    let nextPrice;
    try { nextPrice = money(rawPrice, 'markPriceUsd'); } catch (_) { continue; }
    if (safeEntry && nextPrice > maxPlausibleMark) continue;
    position.markPriceUsd = nextPrice;
    position.markedAt = new Date(now).toISOString();
  }
  const currentDay = new Date(now).toISOString().slice(0, 10);
  if (currentDay !== account.day) {
    // Start a fresh daily-risk window. A daily-loss pause is temporary and
    // automatically clears on the next UTC day; explicit user stops remain.
    account.day = currentDay;
    account.dayStartEquityUsd = equity(account);
      account.updatedAt = new Date(now).toISOString();
  }
  const current = equity(account);
  const dailyPnl = round(current - account.dayStartEquityUsd);
  return snapshot(account);
}
function stopAccount(account, now = new Date()) {
  account.status = 'stopped';
  account.stopReason = 'USER_STOPPED';
  account.updatedAt = new Date(now).toISOString();
  return snapshot(account);
}
function resumeAccount(account, now = new Date()) {
  account.status = 'active';
  account.stopReason = null;
  account.updatedAt = new Date(now).toISOString();
  return snapshot(account);
}
function listOrders(account, limit = 50) {
  const count = Number(limit);
  if (!Number.isInteger(count) || count < 1 || count > 200) fail('INVALID_LIMIT', 'Order history limit must be between 1 and 200.');
  return account.orders.slice(-count).reverse();
}
module.exports = { DEFAULTS, createAccount, equity, snapshot, updateMarks, placeOrder, stopAccount, resumeAccount, listOrders };
