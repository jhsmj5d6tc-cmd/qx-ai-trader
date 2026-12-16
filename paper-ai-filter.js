'use strict';

function selectAiApprovedPaperCandidates(candidates, analysis, minConfidence = 75, now = Date.now) {
  const generatedAt = Date.parse(analysis && analysis.generatedAt);
  const ageMs = now() - generatedAt;
  if (!Number.isFinite(generatedAt) || ageMs < -5000 || ageMs > 30000 ||
      !Array.isArray(candidates) || !analysis ||
      analysis.decision !== 'BUY' ||
      !Number.isInteger(analysis.confidence) || analysis.confidence < minConfidence ||
      !['LOW', 'MEDIUM'].includes(analysis.riskLevel) ||
      !analysis.internalCandidate ||
      typeof analysis.internalCandidate.tokenMint !== 'string') return [];
  const selected = candidates.find(candidate =>
    candidate && candidate.tokenAddress === analysis.internalCandidate.tokenMint
  );
  return selected ? [selected] : [];
}

module.exports = { selectAiApprovedPaperCandidates };
