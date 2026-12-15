# Solana release-gate revalidation — 2026-12-16

Status: BLOCKED. This document records a documentation/version mismatch that must be resolved before selecting a LazorKit V2 program ID or integrating its SDK. It does not authorize deployment or fund movement.

## LazorKit version evidence

The official documentation pages currently return mixed version signals:

- The official Networks and versions page describes Protocol v1 packages and lists V1 program addresses:
  - Mainnet: `LazorjRFNavitUaBu5m3WaNPjU1maipvSW2rZfAFAKi`
  - Devnet: `4h3XoNReAgEcHVxcZ8sw2aufi9MTr7BbvYYjzjWDyDxS`
- The official Smart Wallet page explicitly says it describes the Protocol v1 wallet.
- The official Protocol overview and landing-page search metadata still describe Protocol v2 as Devnet-only and V2 Mainnet as not deployed.
- A separate public `lazor-kit/program-v2` repository identifies a V2 codebase and lists:
  - Devnet: `FLb7fyAtkfA4TSa2uYcAT8QKHd2pkoMHgmqfnXFXo7ao`
  - Mainnet: `LazorjRFNavitUaBu5m3WaNPjU1maipvSW2rZfAFAKi`
  It says the V2 mainnet slot is shared with the commercial `lazorkit-protocol` build.
- Earlier QX research recorded a different commercial V2 Devnet program ID (`57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv`) and V2 Mainnet ID (`LazorFroiVuAjcwwQ2me83vTr5nc5NRxSaTg3pmEXC8`). Those values must not be treated as current deployment targets until independently reconciled against the exact SDK release, official deployment record, and on-chain program account.

This is a real integration blocker: do not pick an address by choosing whichever README looks newest. The team must establish the exact commercial SDK package/version, its corresponding protocol source commit, cluster-specific program ID, and deployed executable hash from the vendor's release/deployment records and Solana RPC. Verify the expected program account is executable and its ProgramData/deployed binary matches the audited source. If these cannot be established, stop.

Official references reviewed:
- https://docs.lazorkit.com/networks
- https://docs.lazorkit.com/concepts/smart-wallet
- https://docs.lazorkit.com/protocol
- https://github.com/lazor-kit/program-v2
- https://github.com/lazor-kit/lazorkit-protocol

## Jupiter V2 API confirmation

Jupiter's current Swap API docs describe two distinct flows:
- Meta-Aggregator: `/order` + `/execute`; returned transaction is managed and not the composable path required by QX.
- Router: `/build` + `/submit` or own RPC; returns raw instructions and is the intended path for custom instructions/CPI. Router path uses Metis on-chain routing only; it does not include JupiterZ, Dflow, or OKX RFQ/routers.

QX must use the exact Router path and must not attempt to pass an `/order` transaction into the QX CPI program. The current official overview is:
- https://github.com/jup-ag/docs/blob/main/swap/index.mdx

The Jupiter on-chain CPI interface remains a separate compatibility question. The fact that /build returns raw instructions does not prove every returned instruction variant, account layout, or route can be CPI-invoked safely. QX must capture actual build responses for its limited supported pairs and pin the corresponding Jupiter program ID, discriminator, account schema, and deployed program revision before implementing the CPI.

## QX status and next required proof

- QX Rust `execute_swap` still returns `ExecutionNotImplemented`.
- No Jupiter CPI, ATA creation, wSOL wrap/sync/unwrap, or fee settlement is implemented.
- No LazorKit V2 wallet/session has been created or funded by QX.
- No Devnet swap or fee-receipt transaction has been performed.
- All live trading gates remain false.

Before any router code is enabled:
1. Resolve the exact LazorKit SDK/protocol/deployment identity mismatch above.
2. Pin and verify the exact Jupiter on-chain program and the CPI-compatible instruction schema returned by /build.
3. Implement only a constrained SOL↔classic-SPL path with canonical vault ATAs, explicit rent payer, isolated wSOL lifecycle, exact measured balance deltas, and a fixed QX fee recipient.
4. Prove the complete LazorKit Execute → QX router → Jupiter CPI chain on Devnet, including revoke/expiry and owner withdrawal.
5. Complete adversarial tests and independent review.

No user funds are to be moved while any of these gates remain open. No daily-loss limit is introduced.
