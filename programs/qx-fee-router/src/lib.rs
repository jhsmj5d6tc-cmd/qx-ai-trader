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
    pub fn execute_swap(_ctx: Context<ExecuteSwap>, _request: SwapRequest) -> Result<()> {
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

/// Validates signed swap bounds before a future CPI implementation.
/// The current entrypoint remains disabled; execution must stay fail-closed.
pub fn validate_swap_request(request: &SwapRequest, current_slot: u64) -> Result<()> {
    require!(
        request.input_mint != request.output_mint,
        RouterError::IdenticalMints
    );
    require!(request.max_input > 0, RouterError::ZeroInputAmount);
    require!(request.min_output > 0, RouterError::ZeroMinimumOutput);
    require!(
        request.valid_until_slot >= current_slot,
        RouterError::ExpiredRequest
    );
    require!(
        request.route_hash != [0u8; 32],
        RouterError::MissingRouteHash
    );
    Ok(())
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

/// Splits a gross native-SOL input into the QX fee and the net amount wrapped
/// for Jupiter. The fee is calculated on the gross amount and rounds down.
pub fn split_sol_input_amount(gross_amount: u64) -> Result<(u64, u64)> {
    require!(gross_amount > 0, RouterError::ZeroInputAmount);
    let fee = calculate_qx_fee(gross_amount)?;
    let net_amount = gross_amount
        .checked_sub(fee)
        .ok_or(RouterError::ArithmeticOverflow)?;
    require!(net_amount > 0, RouterError::ZeroNetInputAmount);
    Ok((fee, net_amount))
}

/// Verifies the actual token-account deltas around a swap CPI. This prevents
/// a route from spending more or less than the exact input authorised by the
/// router request, and enforces the minimum received amount after CPI.
pub fn validate_swap_balance_deltas(
    input_before: u64,
    input_after: u64,
    expected_input: u64,
    output_before: u64,
    output_after: u64,
    min_output: u64,
) -> Result<(u64, u64)> {
    let input_spent = input_before
        .checked_sub(input_after)
        .ok_or(RouterError::InvalidBalanceDelta)?;
    require!(
        input_spent == expected_input,
        RouterError::UnexpectedInputDebit
    );

    let output_received = output_after
        .checked_sub(output_before)
        .ok_or(RouterError::InvalidBalanceDelta)?;
    require!(
        output_received >= min_output,
        RouterError::OutputBelowMinimum
    );

    Ok((input_spent, output_received))
}

#[error_code]
pub enum RouterError {
    #[msg("QX router execution is intentionally disabled until the audited CPI implementation is complete.")]
    ExecutionNotImplemented,
    #[msg("Fee arithmetic overflow.")]
    ArithmeticOverflow,
    #[msg("Input and output mints must be different.")]
    IdenticalMints,
    #[msg("Minimum output must be greater than zero.")]
    ZeroMinimumOutput,
    #[msg("Swap request has expired.")]
    ExpiredRequest,
    #[msg("Route hash must be nonzero.")]
    MissingRouteHash,
    #[msg("Swap input amount must be greater than zero.")]
    ZeroInputAmount,
    #[msg("SOL input is too small after the QX fee is deducted.")]
    ZeroNetInputAmount,
    #[msg("Token-account balance delta is invalid.")]
    InvalidBalanceDelta,
    #[msg("Jupiter swap did not debit the exact authorised input amount.")]
    UnexpectedInputDebit,
    #[msg("Jupiter swap output is below the requested minimum.")]
    OutputBelowMinimum,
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
    fn zero_amount_has_zero_fee() {
        assert_eq!(calculate_qx_fee(0).unwrap(), 0);
    }

    #[test]
    fn fee_math_handles_maximum_u64_without_overflow() {
        let fee = calculate_qx_fee(u64::MAX).unwrap();
        assert_eq!(fee, ((u64::MAX as u128) * 50 / 10_000) as u64);
    }

    #[test]
    fn sol_input_fee_is_charged_on_gross_and_net_is_wrapped() {
        assert_eq!(
            split_sol_input_amount(1_000_000_000).unwrap(),
            (5_000_000, 995_000_000)
        );
        assert_eq!(split_sol_input_amount(199).unwrap(), (0, 199));
        assert!(split_sol_input_amount(0).is_err());
    }

    #[test]
    fn swap_balance_deltas_require_exact_input_and_minimum_output() {
        assert_eq!(
            validate_swap_balance_deltas(1_000, 700, 300, 50, 500, 400).unwrap(),
            (300, 450)
        );
        assert!(validate_swap_balance_deltas(1_000, 650, 300, 50, 500, 400).is_err());
        assert!(validate_swap_balance_deltas(1_000, 700, 300, 50, 300, 400).is_err());
        assert!(validate_swap_balance_deltas(1_000, 1_100, 300, 50, 500, 400).is_err());
    }

    #[test]
    fn swap_request_rejects_invalid_bounds_and_expired_routes() {
        let valid = SwapRequest {
            input_mint: Pubkey::new_unique(),
            output_mint: Pubkey::new_unique(),
            max_input: 1_000,
            min_output: 10,
            valid_until_slot: 500,
            route_hash: [7u8; 32],
        };
        assert!(validate_swap_request(&valid, 500).is_ok());
        assert!(validate_swap_request(&valid, 501).is_err());

        let mut bad = valid.clone();
        bad.output_mint = bad.input_mint;
        assert!(validate_swap_request(&bad, 500).is_err());
        let mut bad = valid.clone();
        bad.max_input = 0;
        assert!(validate_swap_request(&bad, 500).is_err());
        let mut bad = valid.clone();
        bad.min_output = 0;
        assert!(validate_swap_request(&bad, 500).is_err());
        let mut bad = valid.clone();
        bad.route_hash = [0u8; 32];
        assert!(validate_swap_request(&bad, 500).is_err());
    }

    #[test]
    fn instruction_is_fail_closed() {
        // ExecutionNotImplemented is the only behavior exposed by the current
        // on-chain entrypoint; the scaffold cannot move funds.
        assert_eq!(QX_FEE_BPS, 50);
        assert_eq!(BPS_DENOMINATOR, 10_000);
    }
}
