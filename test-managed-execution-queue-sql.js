'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const sql = fs.readFileSync(require('node:path').join(__dirname, 'migration-managed-wallet-execution-queue-v3.sql'), 'utf8');
const foundation = fs.readFileSync(require('node:path').join(__dirname, 'migration-foundation.sql'), 'utf8');
const server = fs.readFileSync(require('node:path').join(__dirname, 'server.js'), 'utf8');
const html = fs.readFileSync(require('node:path').join(__dirname, 'index.html'), 'utf8');
const packageJson = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'package.json'), 'utf8'));


function main() {
  for (const name of [
    'qx_execution_job_enqueue_managed',
    'qx_execution_job_claim',
    'qx_execution_job_prepare',
    'qx_execution_job_mark_broadcast',
    'qx_execution_job_finish',
    'qx_execution_job_list_reconciliation',
    'qx_execution_job_reconcile'
  ]) {
    assert.ok(sql.includes('function public.' + name), 'queue migration defines ' + name);
  }
  assert.ok(/platform_fee_bps integer not null default 50 check \(platform_fee_bps\s*=\s*50\)/.test(sql));
  assert.ok(/updated_at\s*>\s*pg_catalog\.now\(\)\s*-\s*interval '120 minutes'/.test(sql));
  assert.ok(foundation.includes("'expiresAt',v_row.updated_at+interval '120 minutes'"));
  assert.ok(foundation.includes("v_row.updated_at>pg_catalog.now()-interval '120 minutes'"));
  for (const flag of ['QX_MANAGED_EXECUTION_SCHEMA_READY','QX_MANAGED_EXECUTION_WORKER_READY','QX_MANAGED_TRADING_CONTROL_ENABLED','QX_MANAGED_TRADE_ENQUEUE_ENABLED','QX_SOLANA_EXECUTION_ENABLED','SOLANA_QX_FEE_SETTLEMENT_READY','QX_MANAGED_PORTFOLIO_RISK_READY','QX_MANAGED_DAILY_LOSS_READY','QX_MANAGED_STRATEGY_READY']) assert.ok(server.includes(flag), 'managed readiness requires ' + flag);
  assert.ok(server.includes('async function managedSolanaExecutionReadiness()'), 'server computes granular execution readiness');
  assert.ok(server.includes('readiness: readiness.missing'), 'status and enqueue APIs expose missing readiness gates');
  assert.ok(server.includes('if (readiness.checks.databaseSchema)'), 'status avoids querying queue RPCs before the schema is installed');
  assert.ok(html.includes("blockers.join(' · ')"), 'website displays exact reasons START is unavailable');
  const dryRunStart = server.indexOf("app.post('/api/ai/internal-dry-run'");
  const dryRunEnd = server.indexOf("app.get('/api/wallet/solana/:address'", dryRunStart);
  const dryRunRoute = server.slice(dryRunStart, dryRunEnd);
  assert.ok(dryRunRoute.includes('validSolanaAddress(candidate.tokenMint)'));
  assert.ok(dryRunRoute.includes("runInternalAiAnalysis(null, 'solana')"));
  assert.ok(dryRunRoute.includes('maxDailyLossUsd: body.maxDailyLossUsd === undefined ? budgetUsd : body.maxDailyLossUsd'));
  assert.ok(dryRunRoute.includes('p_max_daily_loss_usd: intent.maxDailyLossUsd'));
  assert.ok(html.includes('maxDailyLossUsd:config.maxDailyLossUsd'));
  assert.ok(html.includes('id="managedAiDryRunBtn"'));
  assert.ok(html.includes("apiUrl('/api/ai/internal-dry-run')"));
  assert.ok(html.includes('No signing, broadcast, or funds moved.'));
  assert.ok(!dryRunRoute.includes('candidate.tokenAddress'));
  assert.ok(sql.includes("p_networks text[] default array['solana']::text[]"));
  assert.ok(sql.includes('prepare_metadata jsonb not null'));
  assert.ok(sql.includes('p_prepare_metadata jsonb default'));
  assert.ok(sql.includes("'needs_reconciliation'"));
  assert.ok(sql.includes("'USER_STOPPED_BEFORE_BROADCAST'"));
  assert.ok(sql.includes('qx_managed_wallet_trading_set_state'));
  assert.ok(sql.includes('qx_managed_wallet_trading_get_state'));
  assert.ok(sql.includes('function public.qx_revoke_trading_authorization(text,text)'), 'authorization revoke RPC is defined');
  assert.ok(sql.includes("set state='stopped'"), 'revocation stops managed trading');
  assert.ok(sql.includes("failure_code='AUTHORIZATION_REVOKED_BEFORE_BROADCAST'"), 'revocation cancels jobs not yet broadcast');
  assert.ok(sql.includes("and (status='queued' or (status='processing' and broadcast_started_at is null))"), 'revocation leaves jobs past the broadcast marker for reconciliation');
  assert.ok(sql.includes("and r.status='reserved'"), 'revocation releases only outstanding budget reservations');

  assert.ok(sql.includes('qx_revoke_trading_authorization'));
  assert.ok(sql.includes('AUTHORIZATION_REVOKED_BEFORE_BROADCAST'));
  assert.ok(sql.includes('MANAGED_TRADING_STOPPED'));
  assert.ok(sql.includes("state='running'"));
  assert.ok(sql.includes("broadcast_started_at is not null"));
  assert.ok((sql.match(/MANAGED_TRADE_FEE_OR_NOTIONAL_PROOF_REQUIRED/g) || []).length >= 2);
  assert.ok(sql.includes("v_actual>(v_job.prepare_metadata->>'maxTradeUsd')::numeric"));
  assert.ok(sql.includes("v_actual>(v_job.prepare_metadata->>'budgetUsd')::numeric"));
  assert.ok(sql.includes("'executionMode',j.execution_mode"));
  assert.ok(sql.includes("feeSettlement'->>'feeBps') is distinct from '50'"));
  assert.ok(sql.includes("(p_result->'feeSettlement'->>'feeAmount') is distinct from v_job.prepare_metadata->>'feeAmountLamports'"));
  assert.ok(sql.includes("(p_result->'feeSettlement'->>'feeAccount') is distinct from v_job.prepare_metadata->>'feeWallet'"));
  assert.ok(sql.includes("(p_result->'feeSettlement'->>'feePayer') is distinct from v_job.prepare_metadata->>'feePayer'"));
  assert.ok(sql.includes("(p_result->'feeSettlement'->>'feeMint') is distinct from 'So11111111111111111111111111111111111111112'"));
  assert.ok(sql.includes("v_actual>(v_job.prepare_metadata->>'maxTradeUsd')::numeric"));
  assert.ok(sql.includes("v_actual>(v_job.prepare_metadata->>'budgetUsd')::numeric"));
  assert.ok(sql.includes('qx_execution_budget_reservations'));
  assert.ok(sql.includes('function public.qx_execution_worker_heartbeat(text,text[])'), 'worker heartbeat RPC is defined');
  assert.ok(sql.includes('function public.qx_execution_worker_health()'), 'worker health RPC is defined');
  assert.ok(sql.includes("last_seen_at>pg_catalog.now()-interval '60 seconds'"), 'worker readiness expires without fresh heartbeats');
  assert.ok(server.includes("supabaseRpc('qx_execution_worker_health'"), 'website START requires live worker health');
  assert.equal(packageJson.scripts.worker, 'node worker.js');
  assert.ok(server.includes("parsePositiveMoney(body && body.maxDailyLossUsd, 'maxDailyLossUsd')"), 'daily loss limit is validated as a positive USD amount');
  assert.ok(server.includes('Maximum daily loss USD: \u0024{c.maxDailyLossUsd.toFixed(2)}'), 'daily loss limit is included in the wallet-signed authorization terms');
  assert.ok(server.includes('p_max_daily_loss_usd: c.maxDailyLossUsd'), 'signed daily loss limit is persisted to the authorization record');
  assert.ok(server.includes("process.env.QX_PAPER_AI_FILTER_ENABLED === 'true'"), 'AI paper filtering is opt-in and cannot affect live execution');
  assert.ok(server.includes('selectAiApprovedPaperCandidates(candidates, ai, 75)'), 'automated paper buys require the AI confidence and risk gate');



  assert.ok(sql.includes('qx_execution_positions'));
  assert.ok(sql.includes('MANAGED_EXECUTION_POSITION_BUSY'), 'same-token jobs cannot overlap while a previous job is unresolved');
  assert.ok(sql.includes('MANAGED_EXECUTION_POSITION_BALANCE_INSUFFICIENT'), 'sell orders cannot exceed the tracked managed position');
  assert.equal((sql.match(/MANAGED_TRADE_POSITION_LEDGER_STALE/g) || []).length, 2, 'both direct confirmation and reconciliation reject stale position updates');
  assert.ok((sql.match(/pg_advisory_xact_lock/g) || []).length >= 3, 'enqueue, confirmation, and reconciliation serialize per owner and token');
  assert.equal((sql.match(/v_current_position<>\(p_result->'positionChange'->>'preBalanceRaw'\)::numeric/g) || []).length, 2, 'position updates must extend the ledger balance');

  assert.ok(/primary key\s*\(owner_wallet,token_mint\)/.test(sql), 'managed positions are isolated per owner and mint');
  assert.ok(/amount_raw numeric\(40,0\) not null default 0 check \(amount_raw>=0\)/.test(sql), 'position amounts are non-negative integer base units');
  assert.ok(sql.includes("select count(*) into v_open_count"), 'open-position cap is checked before enqueue');
  assert.ok(sql.includes("union\n      select j.job_data->>'tokenMint'"), 'pending buys count once alongside confirmed positions');
  assert.ok(sql.includes("and v_open_count>=v_auth.max_open_positions"), 'authorization max-open-positions cap is enforced');
  assert.ok(sql.includes("and j.status in ('queued','processing','submitted','needs_reconciliation')"), 'in-flight buys reserve a position slot');
  assert.ok(sql.includes("for update;"), 'authorization row lock serializes per-owner risk checks');
  assert.ok(sql.includes("(p_result->'positionChange'->>'preBalanceRaw')::numeric"), 'position proof checks the pre-balance');
  assert.ok(sql.includes("(p_result->'positionChange'->>'deltaRaw')::numeric"), 'position proof checks the exact token delta');
  assert.ok(sql.includes("-(p_result->'positionChange'->>'deltaRaw')::numeric\n             <> (v_job.job_data->>'amountRaw')::numeric"), 'sell delta must equal the requested raw token amount');
  assert.ok(sql.includes("set amount_raw=excluded.amount_raw"), 'confirmed position ledger stores the verified post-balance');

  assert.equal((sql.match(/MANAGED_TRADE_POSITION_BALANCE_PROOF_REQUIRED/g)||[]).length,2);
  assert.ok(sql.includes('MANAGED_EXECUTION_OPEN_POSITION_LIMIT_REACHED'));
  assert.ok(sql.includes("'tokenMint',j.job_data->>'tokenMint'"));
  assert.ok(sql.includes('authorization_updated_at=v_auth.updated_at'));
  assert.ok(sql.includes('authorization_updated_at timestamptz not null'));
  assert.ok(sql.includes("'authorizationUpdatedAt',v_auth.updated_at"));
  assert.equal((sql.match(/a.updated_at=\(j\.job_data->>'authorizationUpdatedAt'\)::timestamptz/g)||[]).length,5);
  assert.ok(sql.includes('TRADING_AUTHORIZATION_RENEWED_BEFORE_CLAIM'));
  assert.ok(/on private\.qx_execution_budget_reservations\s*\(authorization_id\s*,\s*authorization_updated_at\s*,\s*status\s*\)/.test(sql), 'budget reservation index scopes authorization renewal generations');
  assert.ok(sql.includes('MANAGED_EXECUTION_BUDGET_RESERVED'));
  assert.ok(sql.includes("status='settled'"));
  assert.ok(sql.includes("status='released'"));
  assert.ok(sql.includes('actual_usd=v_actual'));
  assert.ok(sql.includes('v_actual<=reserved_usd'));
  assert.ok(sql.includes('to service_role;'));
  assert.ok(!/grant\s+[^;]*\s+to\s+(public|anon|authenticated)/i.test(sql));
  assert.ok(!/updated_at timestamptz not null default now\(\),\s*\);/.test(sql));
  assert.ok(!sql.includes('get diagnostics v_job = row_count'));
  console.log('Managed execution queue migration checks passed');
}

try { main(); } catch (error) {
  console.error('Managed execution queue migration checks FAILED');
  console.error(error);
  process.exitCode = 1;
}
