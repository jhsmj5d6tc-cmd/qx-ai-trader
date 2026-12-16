'use strict';
const assert = require('node:assert/strict');
const { selectAiApprovedPaperCandidates } = require('./paper-ai-filter');

const candidates = [
  { tokenAddress: 'MintA', score: 100 },
  { tokenAddress: 'MintB', score: 90 }
];
const base = {
  decision: 'BUY', confidence: 80, riskLevel: 'MEDIUM', generatedAt: new Date(100000).toISOString(),
  internalCandidate: { tokenMint: 'MintB' }
};
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, base), [candidates[1]]);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, { ...base, decision: 'HOLD' }), []);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, { ...base, confidence: 74 }), []);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, { ...base, riskLevel: 'HIGH' }), []);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, { ...base, internalCandidate: null }), []);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, { ...base, internalCandidate: { tokenMint: 'MintC' } }), []);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, base, 90), []);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, base, 75, () => 130001), []);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, base, 75, () => 94999), []);
assert.deepEqual(selectAiApprovedPaperCandidates(candidates, base, 75, () => 120000), [candidates[1]]);

assert.deepEqual(selectAiApprovedPaperCandidates(candidates, {
  ...base, internalCandidate: { tokenMint: 'MintA' }
}), [candidates[0]]);
console.log('QX AI paper filter tests: 11 passed');
