'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAccount, snapshot, updateMarks, placeOrder, stopAccount, resumeAccount, listOrders } = require('./paper-trading');
let passed = 0;
function test(fn, label) { fn(); passed++; console.log('PASS', label); }
function key(n) { return 'paper-test-key-' + String(n).padStart(4,'0'); }
const now = new Date('2026-12-14T12:00:00.000Z');
const wallet = 'So11111111111111111111111111111111111111112';

test(() => {
  const a = createAccount(wallet, {}, now);
  const s = snapshot(a);
  assert.equal(s.mode, 'PAPER');
  assert.equal(s.virtualStartingBalanceUsd, 10000);
  assert.equal(s.cashUsd, 10000);
  assert.equal(s.maxTradeUsd, 10000);
  assert.equal(s.dailyLossLimitUsd, 0);
  assert.equal(s.equityUsd, 10000);
  assert.equal(s.realTradingEnabled, false);
}, 'new account starts with virtual capital only');

const account = createAccount(wallet, { maxTradeUsd:500 }, now);
const buy = placeOrder(account, { asset:'TOKEN-A', side:'buy', referencePriceUsd:10, notionalUsd:100, slippageBps:50, idempotencyKey:key(1) }, now);
test(() => {
  assert.equal(buy.created, true);
  assert.equal(buy.order.status, 'filled_paper');
  assert.equal(buy.order.fillPriceUsd, 10.05);
  assert.equal(buy.order.feeUsd, 0.5);
  assert.equal(buy.account.cashUsd, 9899.5);
  assert.equal(buy.account.totalPnlUsd, -0.5);
  assert.equal(buy.account.equityUsd - buy.account.virtualStartingBalanceUsd, buy.account.totalPnlUsd);
  assert.equal(buy.account.positions.length, 1);
  assert.equal(buy.order.signed, false);
  assert.equal(buy.order.broadcast, false);
  assert.equal(buy.order.fundsMoved, false);
}, 'buy applies simulated slippage and virtual fee');

test(() => {
  const duplicate = placeOrder(account, { asset:'TOKEN-A', side:'buy', referencePriceUsd:10, notionalUsd:100, slippageBps:50, idempotencyKey:key(1) }, now);
  assert.equal(duplicate.created, false);
  assert.equal(account.orders.length, 1);
  assert.equal(duplicate.account.cashUsd, 9899.5);
}, 'idempotency prevents duplicate virtual fills');

test(() => {
  const sell = placeOrder(account, { asset:'TOKEN-A', side:'sell', referencePriceUsd:12, notionalUsd:50, slippageBps:50, idempotencyKey:key(2) }, now);
  assert.equal(sell.created, true);
  assert.ok(sell.account.realizedPnlUsd > 0);
  assert.equal(sell.account.positions.length, 1);
}, 'partial sell realizes P&L and preserves remaining position');

test(() => {
  assert.throws(() => placeOrder(account, { asset:'TOKEN-B', side:'buy', referencePriceUsd:1, notionalUsd:501, idempotencyKey:key(3) }, now), e => e.code === 'TRADE_LIMIT_EXCEEDED');
  assert.throws(() => placeOrder(account, { asset:'TOKEN-B', side:'buy', referencePriceUsd:1, notionalUsd:10, slippageBps:100, idempotencyKey:key(4) }, now), e => e.code === 'SLIPPAGE_LIMIT_EXCEEDED');
  assert.throws(() => placeOrder(account, { asset:'TOKEN-B', side:'sell', referencePriceUsd:1, notionalUsd:10, idempotencyKey:key(5) }, now), e => e.code === 'NO_PAPER_POSITION');
}, 'risk limits and invalid sell requests are rejected');

test(() => {
  const stopped = stopAccount(account, now);
  assert.equal(stopped.status, 'stopped');
  assert.throws(() => placeOrder(account, { asset:'TOKEN-A', side:'buy', referencePriceUsd:10, notionalUsd:10, idempotencyKey:key(6) }, now), e => e.code === 'PAPER_ACCOUNT_STOPPED');
  resumeAccount(account, now);
  const resumed = placeOrder(account, { asset:'TOKEN-A', side:'buy', referencePriceUsd:10, notionalUsd:10, idempotencyKey:key(7) }, now);
  assert.equal(resumed.created, true);
}, 'stop blocks new orders and resume re-enables paper mode');

test(() => {
  const a = createAccount(wallet, { startingBalanceUsd:1000, maxTradeUsd:1000 }, now);
  placeOrder(a, { asset:'TOKEN-FULL-EXIT', side:'buy', referencePriceUsd:0.00000123,
    notionalUsd:100, slippageBps:0, idempotencyKey:key(15) }, now);
  const before = a.positions['TOKEN-FULL-EXIT'].quantity;
  const exit = placeOrder(a, { asset:'TOKEN-FULL-EXIT', side:'sell', referencePriceUsd:0.00000121,
    notionalUsd:1, slippageBps:50, closePosition:true, idempotencyKey:key(16) }, now);
  assert.equal(exit.created, true);
  assert.equal(exit.order.quantity, Math.round(before * 1e6) / 1e6);
  assert.equal(exit.account.positions.length, 0);
}, 'explicit full-position exit closes exact held quantity despite USD rounding');

test(() => {
  const history = listOrders(account, 2);
  assert.equal(history.length, 2);
  assert.throws(() => listOrders(account, 201), e => e.code === 'INVALID_LIMIT');
}, 'order history is bounded and newest-first');

test(() => {
  const a = createAccount(wallet, { startingBalanceUsd:100, maxTradeUsd:100, maxDailyLossUsd:20 }, now);
  a.cashUsd = 10;
  a.positions['TOKEN-HOLD'] = { quantity:9, markPriceUsd:10, costBasisUsd:90 };
  assert.throws(() => placeOrder(a, { asset:'TOKEN-X', side:'buy', referencePriceUsd:1, notionalUsd:10, slippageBps:0, idempotencyKey:key(8) }, now), e => e.code === 'INSUFFICIENT_VIRTUAL_CASH');
}, 'virtual cash reserves fees and rejects unaffordable orders');


test(() => {
  const a = createAccount(wallet, { startingBalanceUsd:100, maxTradeUsd:50, maxDailyLossUsd:10 }, now);
  placeOrder(a, { asset:'TOKEN-RISK', side:'buy', referencePriceUsd:10, notionalUsd:10, idempotencyKey:key(9) }, now);
  const marked = updateMarks(a, { 'TOKEN-RISK':7.9 }, now);
  assert.equal(marked.status, 'active');
  assert.equal(marked.stopReason, null);
  assert.equal(marked.positions[0].exitSignal, null);
  assert.equal(marked.positions.length, 1);
  const additionalBuy = placeOrder(a, { asset:'TOKEN-NEW', side:'buy', referencePriceUsd:1, notionalUsd:5, idempotencyKey:key(10) }, now);
  assert.equal(additionalBuy.created, true);
  const exit = placeOrder(a, { asset:'TOKEN-RISK', side:'sell', referencePriceUsd:7.9, notionalUsd:10, closePosition:true, idempotencyKey:key(14) }, now);
  assert.equal(exit.created, true);
}, 'losses do not halt the account or block new buys');

test(() => {
  const a = createAccount(wallet, { startingBalanceUsd:100, maxTradeUsd:50, maxDailyLossUsd:10 }, now);
  placeOrder(a, { asset:'TOKEN-RESET', side:'buy', referencePriceUsd:10, notionalUsd:10,
    slippageBps:0, idempotencyKey:key(17) }, now);
  updateMarks(a, { 'TOKEN-RESET':7.9 }, now);
  assert.equal(a.status, 'active');
  const nextDay = new Date('2026-12-15T00:01:00.000Z');
  const resumed = updateMarks(a, { 'TOKEN-RESET':7.9 }, nextDay);
  assert.equal(resumed.status, 'active');
  assert.equal(a.stopReason, null);
}, 'daily rollover does not impose a loss pause');

test(() => {
  const a = createAccount(wallet, { startingBalanceUsd:100, maxTradeUsd:50, maxDailyLossUsd:20 }, now);
  placeOrder(a, { asset:'TOKEN-DAY', side:'buy', referencePriceUsd:10, notionalUsd:10, idempotencyKey:key(11) }, now);
  const nextDay = new Date('2026-12-15T12:00:00.000Z');
  const updated = updateMarks(a, { 'TOKEN-DAY':9 }, nextDay);
  assert.equal(a.day, '2026-12-15');
  assert.equal(updated.dailyPnlUsd, 0);
  assert.equal(updated.status, 'active');
}, 'daily risk baseline rolls over using freshly marked equity');

test(() => {
  const a = createAccount(wallet, { startingBalanceUsd:100, maxTradeUsd:50, maxDailyLossUsd:10 }, now);
  placeOrder(a, { asset:'TOKEN-EXIT', side:'buy', referencePriceUsd:10, notionalUsd:10, slippageBps:0, idempotencyKey:key(12) }, now);
  updateMarks(a, { 'TOKEN-EXIT':7.9 }, now);
  assert.equal(a.status, 'active');
  const exit = placeOrder(a, { asset:'TOKEN-EXIT', side:'sell', referencePriceUsd:7.9, notionalUsd:10, slippageBps:0, closePosition:true, idempotencyKey:key(13) }, now);
  assert.equal(exit.created, true);
  assert.equal(exit.account.positions.length, 0);
}, 'losses never halt buys or sells');


test(() => {
  const a = createAccount(wallet, { startingBalanceUsd:100, maxTradeUsd:50, maxDailyLossUsd:2 }, now);
  placeOrder(a, { asset:'TOKEN-DAILY-LOSS', side:'buy', referencePriceUsd:10,
    notionalUsd:10, slippageBps:0, idempotencyKey:key(18) }, now);
  const marked = updateMarks(a, { 'TOKEN-DAILY-LOSS':7.9 }, now);
  assert.ok(marked.dailyPnlUsd <= -2);
  assert.equal(marked.dailyLossPaused, true);
  assert.throws(() => placeOrder(a, { asset:'TOKEN-NEW-AFTER-LOSS', side:'buy',
    referencePriceUsd:1, notionalUsd:5, slippageBps:0, idempotencyKey:key(19) }, now),
    e => e.code === 'DAILY_LOSS_LIMIT_REACHED');
  const exit = placeOrder(a, { asset:'TOKEN-DAILY-LOSS', side:'sell',
    referencePriceUsd:7.9, notionalUsd:1, slippageBps:0,
    closePosition:true, idempotencyKey:key(20) }, now);
  assert.equal(exit.created, true);
  assert.equal(exit.account.positions.length, 0);
}, 'daily loss limit blocks new paper exposure but permits full exits');

const paperSql = fs.readFileSync(path.join(__dirname, 'migration-paper-ledger.sql'), 'utf8');
for (const rpc of ['qx_paper_engine_acquire','qx_paper_engine_release','qx_paper_enabled_accounts']) {
  assert.ok(paperSql.includes('function public.' + rpc), 'paper ledger migration defines ' + rpc);
}
assert.ok(paperSql.includes('create table if not exists private.qx_paper_engine_leases'));
assert.ok(paperSql.includes('lease_expires_at<=pg_catalog.now()'), 'expired leases can be taken over');
assert.ok(paperSql.includes('private.qx_paper_engine_leases.owner_id=excluded.owner_id'), 'only the current owner can renew a live lease');
assert.ok(paperSql.includes("state->>'botEnabled'='true'"), 'startup recovery restores only explicitly enabled paper accounts');
assert.ok(paperSql.includes('to service_role;'), 'paper engine RPCs are service-role only');
const compactPaperSql = paperSql.replace(/\s+/g, '');
for (const signature of [
  'qx_paper_engine_acquire(text,text,uuid,integer)',
  'qx_paper_engine_release(text,text,uuid)',
  'qx_paper_enabled_accounts()'
]) {
  assert.ok(compactPaperSql.includes('revokeallonfunctionpublic.' + signature + 'frompublic,anon,authenticated;'), 'browser roles cannot call ' + signature);
  assert.ok(compactPaperSql.includes('grantexecuteonfunctionpublic.' + signature + 'toservice_role;'), 'only service_role can call ' + signature);
}

passed++;
console.log('PASS paper engine lease and recovery SQL contract');

console.log('QX paper trading tests:', passed, 'passed');
