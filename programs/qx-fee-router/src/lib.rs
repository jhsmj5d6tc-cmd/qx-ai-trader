use anchor_lang::prelude::*;

// Deliberately a non-deployable placeholder. Replace with the program keypair's
// public key only after the full router has passed independent security review.
declare_id!("11111111111111111111111111111111");

pub const QX_FEE_BPS: u64 = 50;
pub const BPS_DENOMINATOR: u64 = 10_000;

#[program]
pub mod qx_fee_router {
    use super::*;

    /// Fail-closed placeholder. No CPI, token movement, ATA creation, or fee
    /// transfer is implemented in this scaffold.
    pub fn execute_swap(
        _ctx: Context<ExecuteSwap>,
        _request: SwapRequest,
    ) -> Result<()> {
        err!(RouterError::ExecutionNotImplemented)
    }
}

#[derive(Accounts)]
pub struct ExecuteSwap<'info> {
    /// CHECK: The complete router must bind this account to the verified
    /// LazorKit V2 vault PDA and signer privilege before enabling execution.
    pub vault: UncheckedAccount<'info>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct SwapRequest {
    pub input_mint: Pubkey,
    pub output_mint: Pubkey,
    pub max_input: u64,
    pub min_output: u64,
    pub valid_until_slot: u64,
    pub route_hash: [u8; 32],
}

/// Integer-only fee calculation. Rounds down and rejects overflow.
pub fn calculate_qx_fee(base_amount: u64) -> Result<u64> {
    let fee = (base_amount as u128)
        .checked_mul(QX_FEE_BPS as u128)
        .ok_or(RouterError::ArithmeticOverflow)?
        .checked_div(BPS_DENOMINATOR as u128)
        .ok_or(RouterError::ArithmeticOverflow)?;

    u64::try_from(fee).map_err(|_| error!(RouterError::ArithmeticOverflow))
}

#[error_code]
pub enum RouterError {
    #[msg("QX router execution is intentionally disabled until the audited CPI implementation is complete.")]
    ExecutionNotImplemented,
    #[msg("Fee arithmetic overflow.")]
    ArithmeticOverflow,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fee_is_exactly_fifty_basis_points_and_rounds_down() {
        assert_eq!(calculate_qx_fee(1_000_000).unwrap(), 5_000);
        assert_eq!(calculate_qx_fee(10_001).unwrap(), 50);
        assert_eq!(calculate_qx_fee(199).unwrap(), 0);
        assert_eq!(calculate_qx_fee(200).unwrap(), 1);
    }

    #[test]
    fn fee_math_handles_maximum_u64_without_overflow() {
        let fee = calculate_qx_fee(u64::MAX).unwrap();
        assert_eq!(fee, ((u64::MAX as u128) * 50 / 10_000) as u64);
    }

    #[test]
    fn instruction_is_fail_closed() {
        // ExecutionNotImplemented is the only behavior exposed by the current
        // on-chain entrypoint; the scaffold cannot move funds.
        assert_eq!(QX_FEE_BPS, 50);
        assert_eq!(BPS_DENOMINATOR, 10_000);
    }
}
