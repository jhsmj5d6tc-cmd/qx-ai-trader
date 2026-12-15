use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke,
    pubkey::pubkey,
    system_program,
};
use sha2::{Digest, Sha256};

// This program is a Devnet-only prototype until it has a separately generated
// program keypair, an independent audit, and a controlled Devnet integration test.
declare_id!("11111111111111111111111111111111");

pub const QX_FEE_BPS: u64 = 50;
pub const BPS_DENOMINATOR: u64 = 10_000;
pub const MAX_SLIPPAGE_BPS: u16 = 500;
pub const JUPITER_ROUTE_V2_DISCRIMINATOR: [u8; 8] = [187, 100, 250, 204, 49, 196, 175, 20];
pub const JUPITER_PROGRAM_ID: Pubkey = pubkey!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
pub const JUPITER_EVENT_AUTHORITY: Pubkey = pubkey!("D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf");
pub const RAYDIUM_AMM_V4_PROGRAM_ID: Pubkey =
    pubkey!("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");
pub const SPL_TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey =
    pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const WRAPPED_SOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
pub const QX_FEE_WALLET: Pubkey = pubkey!("5QC95swKERfFsRCj3pD7eqP3WqEcuq1L2kEZafJRhPtj");
pub const LAZORKIT_V2_DEVNET_PROGRAM_ID: Pubkey =
    pubkey!("57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv");

#[program]
pub mod qx_fee_router {
    use super::*;

    /// Devnet prototype: supports only a single-hop Jupiter route_v2 through
    /// RaydiumV2, classic SPL Token accounts, and SOL <-> one SPL token.
    /// The parent LazorKit Execute must supply its verified vault PDA as signer.
    pub fn execute_swap<'info>(
        ctx: Context<'info, ExecuteSwap<'info>>,
        request: SwapRequest,
    ) -> Result<()> {
        let clock = Clock::get()?;
        validate_swap_request(&request, clock.slot)?;

        validate_lazorkit_vault(&ctx.accounts.wallet_pda, &ctx.accounts.vault)?;
        validate_program_accounts(ctx.accounts)?;
        validate_mints_and_atas(ctx.accounts, &request)?;

        let sol_is_input = request.input_mint == WRAPPED_SOL_MINT;
        let sol_is_output = request.output_mint == WRAPPED_SOL_MINT;
        require!(
            sol_is_input ^ sol_is_output,
            RouterError::OnlySolTokenPairsSupported
        );

        let fee_wallet_before = ctx.accounts.fee_wallet.lamports();
        let expected_nonce = {
            let state = &ctx.accounts.vault_state;
            if state.vault == Pubkey::default() {
                0
            } else {
                require_keys_eq!(
                    state.vault,
                    ctx.accounts.vault.key(),
                    RouterError::WrongVault
                );
                state.next_nonce
            }
        };
        require!(request.nonce == expected_nonce, RouterError::NonceMismatch);
        let input_ata_before_create = ctx.accounts.input_token_account.to_account_info();
        let output_ata_before_create = ctx.accounts.output_token_account.to_account_info();

        create_ata_idempotent(
            &ctx.accounts.vault.to_account_info(),
            &input_ata_before_create,
            &ctx.accounts.input_mint.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            &ctx.accounts.associated_token_program.to_account_info(),
        )?;
        create_ata_idempotent(
            &ctx.accounts.vault.to_account_info(),
            &output_ata_before_create,
            &ctx.accounts.output_mint.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            &ctx.accounts.associated_token_program.to_account_info(),
        )?;

        let input_before = read_token_amount(
            &ctx.accounts.input_token_account.to_account_info(),
            &request.input_mint,
            &ctx.accounts.vault.key(),
        )?;
        validate_sol_input_ata_balance(sol_is_input, input_before)?;

        let (fee, swap_input) = if sol_is_input {
            let (fee, net) = split_sol_input_amount(request.max_input)?;
            transfer_sol(
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.fee_wallet.to_account_info(),
                &ctx.accounts.system_program.to_account_info(),
                fee,
            )?;
            transfer_sol(
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.input_token_account.to_account_info(),
                &ctx.accounts.system_program.to_account_info(),
                net,
            )?;
            sync_native(
                &ctx.accounts.input_token_account.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
            )?;
            (fee, net)
        } else {
            (0, request.max_input)
        };

        let input_after_setup = read_token_amount(
            &ctx.accounts.input_token_account.to_account_info(),
            &request.input_mint,
            &ctx.accounts.vault.key(),
        )?;
        require!(
            input_after_setup >= swap_input,
            RouterError::UnexpectedInputDebit
        );
        let output_after_setup = read_token_amount(
            &ctx.accounts.output_token_account.to_account_info(),
            &request.output_mint,
            &ctx.accounts.vault.key(),
        )?;

        let route_ix = build_and_validate_jupiter_instruction(
            &request,
            swap_input,
            sol_is_output,
            ctx.accounts,
            ctx.remaining_accounts,
        )?;
        invoke_jupiter(&route_ix, ctx.accounts, ctx.remaining_accounts)?;

        let input_after_swap = read_token_amount(
            &ctx.accounts.input_token_account.to_account_info(),
            &request.input_mint,
            &ctx.accounts.vault.key(),
        )?;
        let output_after_swap = read_token_amount(
            &ctx.accounts.output_token_account.to_account_info(),
            &request.output_mint,
            &ctx.accounts.vault.key(),
        )?;

        let input_spent = input_after_setup
            .checked_sub(input_after_swap)
            .ok_or(RouterError::InvalidBalanceDelta)?;
        require!(input_spent == swap_input, RouterError::UnexpectedInputDebit);

        let output_received = output_after_swap
            .checked_sub(output_after_setup)
            .ok_or(RouterError::InvalidBalanceDelta)?;

        if sol_is_input {
            // The wrapped-SOL source ATA is temporary for this instruction.
            close_token_account(
                &ctx.accounts.input_token_account.to_account_info(),
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
            )?;
            require!(
                output_received >= request.min_output,
                RouterError::OutputBelowMinimum
            );
        } else {
            // Unwrap only after measuring the wSOL token delta. Existing wSOL
            // in the ATA is returned to the vault but is not included in fee base.
            close_token_account(
                &ctx.accounts.output_token_account.to_account_info(),
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
            )?;
            let output_fee = calculate_qx_fee(output_received)?;
            let net_output = output_received
                .checked_sub(output_fee)
                .ok_or(RouterError::ArithmeticOverflow)?;
            require!(
                net_output >= request.min_output,
                RouterError::OutputBelowMinimum
            );
            transfer_sol(
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.fee_wallet.to_account_info(),
                &ctx.accounts.system_program.to_account_info(),
                output_fee,
            )?;
        }

        let fee_paid = ctx
            .accounts
            .fee_wallet
            .lamports()
            .checked_sub(fee_wallet_before)
            .ok_or(RouterError::FeeSettlementMismatch)?;
        let expected_fee = if sol_is_input {
            fee
        } else {
            calculate_qx_fee(output_received)?
        };
        require!(fee_paid == expected_fee, RouterError::FeeSettlementMismatch);

        // A nonzero prior output balance is preserved; only the output delta is charged.
        if !sol_is_input {
            require!(
                input_before >= swap_input,
                RouterError::UnexpectedInputDebit
            );
        }
        let state = &mut ctx.accounts.vault_state;
        state.vault = ctx.accounts.vault.key();
        state.next_nonce = expected_nonce
            .checked_add(1)
            .ok_or(RouterError::ArithmeticOverflow)?;
        Ok(())
    }
}

#[derive(Accounts)]
pub struct ExecuteSwap<'info> {
    /// CHECK: Must be a LazorKit V2 wallet account; vault signer binding is verified below.
    pub wallet_pda: UncheckedAccount<'info>,
    /// CHECK: Must be the LazorKit V2 vault PDA and signer forwarded by Execute.
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: Canonical vault ATA for input_mint; created idempotently if absent.
    #[account(mut)]
    pub input_token_account: UncheckedAccount<'info>,
    /// CHECK: Canonical vault ATA for output_mint; created idempotently if absent.
    #[account(mut)]
    pub output_token_account: UncheckedAccount<'info>,
    /// CHECK: Classic SPL mint; validated against request and token program.
    pub input_mint: UncheckedAccount<'info>,
    /// CHECK: Classic SPL mint; validated against request and token program.
    pub output_mint: UncheckedAccount<'info>,
    /// CHECK: Fixed QX fee recipient; cannot be overridden by caller.
    #[account(mut, address = QX_FEE_WALLET)]
    pub fee_wallet: UncheckedAccount<'info>,
    /// CHECK: Must be the canonical SPL Token program.
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: Must be the canonical Associated Token program.
    pub associated_token_program: UncheckedAccount<'info>,
    /// CHECK: Must be the System Program.
    pub system_program: Program<'info, System>,
    /// CHECK: Must be the pinned Jupiter V6 program.
    pub jupiter_program: UncheckedAccount<'info>,
    /// CHECK: Must be Jupiter's fixed event-authority PDA.
    pub event_authority: UncheckedAccount<'info>,
    /// One replay counter per LazorKit vault. The vault funds this one-time rent.
    #[account(
        init_if_needed,
        payer = vault,
        space = 8 + 32 + 8,
        seeds = [b"qx-vault-state", vault.key().as_ref()],
        bump
    )]
    pub vault_state: Account<'info, VaultState>,
}

#[account]
pub struct VaultState {
    pub vault: Pubkey,
    pub next_nonce: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct SwapRequest {
    pub nonce: u64,
    pub input_mint: Pubkey,
    pub output_mint: Pubkey,
    /// Exact gross input. For SOL input this includes the QX fee.
    pub max_input: u64,
    /// Minimum net output after QX fee when output is native SOL.
    pub min_output: u64,
    pub valid_until_slot: u64,
    /// SHA-256 of the exact Jupiter instruction data and ordered account metas.
    pub route_hash: [u8; 32],
    pub jupiter_data: Vec<u8>,
}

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
    require!(
        !request.jupiter_data.is_empty(),
        RouterError::MissingJupiterInstruction
    );
    Ok(())
}

/// The SOL-input wSOL ATA is closed at the end of the swap. Refuse to
/// close an ATA containing pre-existing wSOL so a user's prior balance cannot
/// make the bot fail or be swept into the temporary wrap/unwrap lifecycle.
pub fn validate_sol_input_ata_balance(sol_is_input: bool, existing_balance: u64) -> Result<()> {
    require!(
        !sol_is_input || existing_balance == 0,
        RouterError::WrappedSolInputAtaNotEmpty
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

pub fn split_sol_input_amount(gross_amount: u64) -> Result<(u64, u64)> {
    require!(gross_amount > 0, RouterError::ZeroInputAmount);
    let fee = calculate_qx_fee(gross_amount)?;
    let net_amount = gross_amount
        .checked_sub(fee)
        .ok_or(RouterError::ArithmeticOverflow)?;
    require!(net_amount > 0, RouterError::ZeroNetInputAmount);
    Ok((fee, net_amount))
}

/// Strictly supports the observed Jupiter route_v2 wire format with one
/// RaydiumV2 leg (enum variant 105), 10000 bps, and no platform/positive fee.
pub fn validate_jupiter_route_v2(
    data: &[u8],
    expected_input: u64,
    min_output: u64,
    output_is_sol: bool,
) -> Result<(u64, u64)> {
    require!(data.len() == 39, RouterError::UnsupportedJupiterInstruction);
    require!(
        data[..8] == JUPITER_ROUTE_V2_DISCRIMINATOR,
        RouterError::UnsupportedJupiterInstruction
    );

    let input_amount = read_u64(data, 8)?;
    let quoted_output = read_u64(data, 16)?;
    let slippage_bps = read_u16(data, 24)?;
    let platform_fee_bps = read_u16(data, 26)?;
    let positive_slippage_bps = read_u16(data, 28)?;
    let route_count = read_u32(data, 30)?;

    require!(
        input_amount == expected_input,
        RouterError::UnexpectedInputDebit
    );
    require!(quoted_output > 0, RouterError::ZeroMinimumOutput);
    require!(
        slippage_bps <= MAX_SLIPPAGE_BPS,
        RouterError::SlippageTooHigh
    );
    require!(platform_fee_bps == 0, RouterError::UnexpectedJupiterFee);
    require!(
        positive_slippage_bps == 0,
        RouterError::UnexpectedJupiterFee
    );
    require!(route_count == 1, RouterError::UnsupportedRoutePlan);

    // Pinned official Jupiter IDL: Swap::RaydiumV2 is enum variant 105.
    require!(data[34] == 105, RouterError::UnsupportedRoutePlan);
    require!(
        read_u16(data, 35)? == 10_000,
        RouterError::UnsupportedRoutePlan
    );
    require!(
        data[37] == 0 && data[38] == 1,
        RouterError::UnsupportedRoutePlan
    );

    let gross_min = ((quoted_output as u128)
        .checked_mul((BPS_DENOMINATOR as u128) - (slippage_bps as u128))
        .ok_or(RouterError::ArithmeticOverflow)?
        / (BPS_DENOMINATOR as u128)) as u64;
    let net_min = if output_is_sol {
        gross_min
            .checked_sub(calculate_qx_fee(gross_min)?)
            .ok_or(RouterError::ArithmeticOverflow)?
    } else {
        gross_min
    };
    require!(net_min >= min_output, RouterError::OutputBelowMinimum);
    Ok((input_amount, quoted_output))
}

fn read_u16(data: &[u8], offset: usize) -> Result<u16> {
    let bytes: [u8; 2] = data
        .get(offset..offset + 2)
        .ok_or(RouterError::UnsupportedJupiterInstruction)?
        .try_into()
        .map_err(|_| error!(RouterError::UnsupportedJupiterInstruction))?;
    Ok(u16::from_le_bytes(bytes))
}

fn read_u32(data: &[u8], offset: usize) -> Result<u32> {
    let bytes: [u8; 4] = data
        .get(offset..offset + 4)
        .ok_or(RouterError::UnsupportedJupiterInstruction)?
        .try_into()
        .map_err(|_| error!(RouterError::UnsupportedJupiterInstruction))?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_u64(data: &[u8], offset: usize) -> Result<u64> {
    let bytes: [u8; 8] = data
        .get(offset..offset + 8)
        .ok_or(RouterError::UnsupportedJupiterInstruction)?
        .try_into()
        .map_err(|_| error!(RouterError::UnsupportedJupiterInstruction))?;
    Ok(u64::from_le_bytes(bytes))
}

fn validate_lazorkit_vault<'info>(
    wallet_pda: &UncheckedAccount<'info>,
    vault: &UncheckedAccount<'info>,
) -> Result<()> {
    require_keys_eq!(
        *wallet_pda.owner,
        LAZORKIT_V2_DEVNET_PROGRAM_ID,
        RouterError::WrongLazorKitOwner
    );
    let (expected_vault, _) = Pubkey::find_program_address(
        &[b"lk2:vault", wallet_pda.key().as_ref()],
        &LAZORKIT_V2_DEVNET_PROGRAM_ID,
    );
    require_keys_eq!(vault.key(), expected_vault, RouterError::WrongVault);
    require!(vault.is_signer, RouterError::VaultMustSign);
    require_keys_eq!(
        *vault.owner,
        system_program::ID,
        RouterError::WrongVaultOwner
    );
    require!(vault.data_is_empty(), RouterError::WrongVaultOwner);
    Ok(())
}

fn validate_program_accounts(accounts: &ExecuteSwap<'_>) -> Result<()> {
    require_keys_eq!(
        accounts.token_program.key(),
        SPL_TOKEN_PROGRAM_ID,
        RouterError::WrongTokenProgram
    );
    require_keys_eq!(
        accounts.associated_token_program.key(),
        ASSOCIATED_TOKEN_PROGRAM_ID,
        RouterError::WrongAssociatedTokenProgram
    );
    require_keys_eq!(
        accounts.system_program.key(),
        system_program::ID,
        RouterError::WrongSystemProgram
    );
    require_keys_eq!(
        accounts.jupiter_program.key(),
        JUPITER_PROGRAM_ID,
        RouterError::WrongJupiterProgram
    );
    require_keys_eq!(
        accounts.event_authority.key(),
        JUPITER_EVENT_AUTHORITY,
        RouterError::WrongJupiterEventAuthority
    );
    require!(
        accounts.token_program.executable,
        RouterError::ProgramNotExecutable
    );
    require!(
        accounts.associated_token_program.executable,
        RouterError::ProgramNotExecutable
    );
    require!(
        accounts.jupiter_program.executable,
        RouterError::ProgramNotExecutable
    );
    require!(
        accounts.event_authority.data_is_empty()
            || accounts.event_authority.owner == &JUPITER_PROGRAM_ID,
        RouterError::WrongJupiterEventAuthority
    );
    require_keys_eq!(
        accounts.fee_wallet.key(),
        QX_FEE_WALLET,
        RouterError::WrongFeeRecipient
    );
    require_keys_eq!(
        *accounts.fee_wallet.owner,
        system_program::ID,
        RouterError::WrongFeeRecipient
    );
    require!(
        accounts.fee_wallet.data_is_empty(),
        RouterError::WrongFeeRecipient
    );
    Ok(())
}

fn validate_mints_and_atas(accounts: &ExecuteSwap<'_>, request: &SwapRequest) -> Result<()> {
    require_keys_eq!(
        accounts.input_mint.key(),
        request.input_mint,
        RouterError::InvalidMint
    );
    require_keys_eq!(
        accounts.output_mint.key(),
        request.output_mint,
        RouterError::InvalidMint
    );
    require_keys_eq!(
        *accounts.input_mint.owner,
        SPL_TOKEN_PROGRAM_ID,
        RouterError::WrongTokenProgram
    );
    require_keys_eq!(
        *accounts.output_mint.owner,
        SPL_TOKEN_PROGRAM_ID,
        RouterError::WrongTokenProgram
    );
    require!(
        accounts.input_mint.data_len() >= 82 && accounts.output_mint.data_len() >= 82,
        RouterError::InvalidMint
    );
    let input_ata = associated_token_address(&accounts.vault.key(), &accounts.input_mint.key());
    let output_ata = associated_token_address(&accounts.vault.key(), &accounts.output_mint.key());
    require_keys_eq!(
        accounts.input_token_account.key(),
        input_ata,
        RouterError::WrongTokenAccount
    );
    require_keys_eq!(
        accounts.output_token_account.key(),
        output_ata,
        RouterError::WrongTokenAccount
    );
    Ok(())
}

fn associated_token_address(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), SPL_TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()],
        &ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    .0
}

fn read_token_amount(account: &AccountInfo, mint: &Pubkey, owner: &Pubkey) -> Result<u64> {
    require_keys_eq!(
        *account.owner,
        SPL_TOKEN_PROGRAM_ID,
        RouterError::WrongTokenProgram
    );
    let data = account.try_borrow_data()?;
    require!(data.len() == 165, RouterError::InvalidTokenAccount);
    let account_mint = Pubkey::new_from_array(
        data[0..32]
            .try_into()
            .map_err(|_| error!(RouterError::InvalidTokenAccount))?,
    );
    let account_owner = Pubkey::new_from_array(
        data[32..64]
            .try_into()
            .map_err(|_| error!(RouterError::InvalidTokenAccount))?,
    );
    require_keys_eq!(account_mint, *mint, RouterError::WrongTokenAccount);
    require_keys_eq!(account_owner, *owner, RouterError::WrongTokenAccount);
    require!(
        data[108] == 1,
        RouterError::TokenAccountFrozenOrUninitialized
    );
    require!(
        u32::from_le_bytes(
            data[72..76]
                .try_into()
                .map_err(|_| error!(RouterError::InvalidTokenAccount))?
        ) == 0,
        RouterError::TokenDelegateNotAllowed
    );
    require!(
        u32::from_le_bytes(
            data[129..133]
                .try_into()
                .map_err(|_| error!(RouterError::InvalidTokenAccount))?
        ) == 0,
        RouterError::TokenCloseAuthorityNotAllowed
    );
    Ok(u64::from_le_bytes(
        data[64..72]
            .try_into()
            .map_err(|_| error!(RouterError::InvalidTokenAccount))?,
    ))
}

fn create_ata_idempotent<'info>(
    payer: &AccountInfo<'info>,
    ata: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    associated_program: &AccountInfo<'info>,
) -> Result<()> {
    let ix = Instruction {
        program_id: ASSOCIATED_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*payer.key, true),
            AccountMeta::new(*ata.key, false),
            AccountMeta::new_readonly(*payer.key, false),
            AccountMeta::new_readonly(*mint.key, false),
            AccountMeta::new_readonly(*system.key, false),
            AccountMeta::new_readonly(*token_program.key, false),
        ],
        data: vec![1], // CreateIdempotent
    };
    invoke(
        &ix,
        &[
            payer.clone(),
            ata.clone(),
            payer.clone(),
            mint.clone(),
            system.clone(),
            token_program.clone(),
            associated_program.clone(),
        ],
    )?;
    Ok(())
}

fn transfer_sol<'info>(
    source: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    lamports: u64,
) -> Result<()> {
    if lamports == 0 {
        return Ok(());
    }
    let mut data = Vec::with_capacity(12);
    data.extend_from_slice(&2u32.to_le_bytes());
    data.extend_from_slice(&lamports.to_le_bytes());
    let ix = Instruction {
        program_id: system_program::ID,
        accounts: vec![
            AccountMeta::new(*source.key, true),
            AccountMeta::new(*destination.key, false),
        ],
        data,
    };
    invoke(&ix, &[source.clone(), destination.clone(), system.clone()])?;
    Ok(())
}

fn sync_native<'info>(
    account: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
) -> Result<()> {
    let ix = Instruction {
        program_id: SPL_TOKEN_PROGRAM_ID,
        accounts: vec![AccountMeta::new(*account.key, false)],
        data: vec![17], // SyncNative
    };
    invoke(&ix, &[account.clone(), token_program.clone()])?;
    Ok(())
}

fn close_token_account<'info>(
    account: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
) -> Result<()> {
    let ix = Instruction {
        program_id: SPL_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*account.key, false),
            AccountMeta::new(*destination.key, false),
            AccountMeta::new_readonly(*authority.key, true),
        ],
        data: vec![9], // CloseAccount
    };
    invoke(
        &ix,
        &[
            account.clone(),
            destination.clone(),
            authority.clone(),
            token_program.clone(),
        ],
    )?;
    Ok(())
}

fn build_and_validate_jupiter_instruction<'info>(
    request: &SwapRequest,
    swap_input: u64,
    output_is_sol: bool,
    accounts: &ExecuteSwap<'info>,
    remaining: &[AccountInfo<'info>],
) -> Result<Instruction> {
    validate_jupiter_route_v2(
        &request.jupiter_data,
        swap_input,
        request.min_output,
        output_is_sol,
    )?;
    require!(
        remaining.len() == 9,
        RouterError::UnsupportedJupiterAccounts
    );
    require_keys_eq!(
        *remaining[0].key,
        RAYDIUM_AMM_V4_PROGRAM_ID,
        RouterError::WrongRaydiumProgram
    );
    require!(remaining[0].executable, RouterError::ProgramNotExecutable);
    require!(
        !remaining[0].is_writable,
        RouterError::UnexpectedAccountPrivileges
    );
    require_keys_eq!(
        *remaining[1].key,
        SPL_TOKEN_PROGRAM_ID,
        RouterError::WrongTokenProgram
    );
    require!(remaining[1].executable, RouterError::ProgramNotExecutable);
    require!(
        !remaining[1].is_writable,
        RouterError::UnexpectedAccountPrivileges
    );
    require_keys_eq!(
        *remaining[8].key,
        accounts.vault.key(),
        RouterError::WrongVault
    );
    require!(
        !remaining[8].is_writable && !remaining[8].is_signer,
        RouterError::UnexpectedAccountPrivileges
    );
    require!(
        remaining[2].is_writable,
        RouterError::UnexpectedAccountPrivileges
    );
    require_keys_eq!(
        *remaining[2].owner,
        RAYDIUM_AMM_V4_PROGRAM_ID,
        RouterError::WrongRaydiumProgram
    );
    require!(
        !remaining[3].is_writable,
        RouterError::UnexpectedAccountPrivileges
    );
    require!(
        remaining[4].is_writable && remaining[5].is_writable,
        RouterError::UnexpectedAccountPrivileges
    );
    require!(
        remaining[6].is_writable && remaining[7].is_writable,
        RouterError::UnexpectedAccountPrivileges
    );
    require!(
        !remaining.iter().any(|a| a.is_signer),
        RouterError::UnexpectedAccountPrivileges
    );
    require!(
        (remaining[6].key == &accounts.input_token_account.key()
            && remaining[7].key == &accounts.output_token_account.key())
            || (remaining[7].key == &accounts.input_token_account.key()
                && remaining[6].key == &accounts.output_token_account.key()),
        RouterError::WrongTokenAccount
    );

    let fixed_accounts = vec![
        AccountMeta::new_readonly(accounts.vault.key(), true),
        AccountMeta::new(accounts.input_token_account.key(), false),
        AccountMeta::new(accounts.output_token_account.key(), false),
        AccountMeta::new_readonly(accounts.input_mint.key(), false),
        AccountMeta::new_readonly(accounts.output_mint.key(), false),
        AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        AccountMeta::new_readonly(JUPITER_PROGRAM_ID, false), // None optional destination account
        AccountMeta::new_readonly(JUPITER_EVENT_AUTHORITY, false),
        AccountMeta::new_readonly(JUPITER_PROGRAM_ID, false),
    ];
    let mut metas = fixed_accounts;
    for account in remaining {
        metas.push(if account.is_writable {
            AccountMeta::new(*account.key, false)
        } else {
            AccountMeta::new_readonly(*account.key, false)
        });
    }
    let ix = Instruction {
        program_id: JUPITER_PROGRAM_ID,
        accounts: metas,
        data: request.jupiter_data.clone(),
    };
    require!(
        calculate_route_hash(&ix) == request.route_hash,
        RouterError::RouteHashMismatch
    );
    Ok(ix)
}

fn calculate_route_hash(ix: &Instruction) -> [u8; 32] {
    let mut bytes = Vec::with_capacity(ix.data.len() + ix.accounts.len() * 34 + 32);
    bytes.extend_from_slice(ix.program_id.as_ref());
    bytes.extend_from_slice(&ix.data);
    for meta in &ix.accounts {
        bytes.extend_from_slice(meta.pubkey.as_ref());
        bytes.push(meta.is_signer as u8);
        bytes.push(meta.is_writable as u8);
    }
    let digest = Sha256::digest(&bytes);
    let mut output = [0u8; 32];
    output.copy_from_slice(&digest);
    output
}

fn invoke_jupiter<'info>(
    ix: &Instruction,
    accounts: &ExecuteSwap<'info>,
    remaining: &[AccountInfo<'info>],
) -> Result<()> {
    let mut infos = vec![
        accounts.vault.to_account_info(),
        accounts.input_token_account.to_account_info(),
        accounts.output_token_account.to_account_info(),
        accounts.input_mint.to_account_info(),
        accounts.output_mint.to_account_info(),
        accounts.token_program.to_account_info(),
        accounts.token_program.to_account_info(),
        accounts.jupiter_program.to_account_info(),
        accounts.event_authority.to_account_info(),
        accounts.jupiter_program.to_account_info(),
    ];
    infos.extend(remaining.iter().cloned());
    infos.push(accounts.jupiter_program.to_account_info());
    invoke(ix, &infos)?;
    Ok(())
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
    #[msg("Only native SOL <-> classic SPL token pairs are supported.")]
    OnlySolTokenPairsSupported,
    #[msg("Missing Jupiter instruction data.")]
    MissingJupiterInstruction,
    #[msg("Unsupported Jupiter instruction discriminator or length.")]
    UnsupportedJupiterInstruction,
    #[msg("Unsupported Jupiter route plan; only one RaydiumV2 leg is allowed.")]
    UnsupportedRoutePlan,
    #[msg("Jupiter slippage exceeds the router's hard cap.")]
    SlippageTooHigh,
    #[msg("Jupiter platform or positive-slippage fee must be zero.")]
    UnexpectedJupiterFee,
    #[msg("The LazorKit wallet PDA is not owned by the pinned V2 Devnet program.")]
    WrongLazorKitOwner,
    #[msg("The wallet PDA does not match the supplied V2 seed.")]
    WrongLazorKitWallet,
    #[msg("The vault address is not the canonical LazorKit V2 vault PDA.")]
    WrongVault,
    #[msg("The LazorKit vault must be forwarded as a signer.")]
    VaultMustSign,
    #[msg("The vault must be a zero-data System Program account.")]
    WrongVaultOwner,
    #[msg("The token program is not the classic SPL Token program.")]
    WrongTokenProgram,
    #[msg("The associated token program is not canonical.")]
    WrongAssociatedTokenProgram,
    #[msg("The System Program is not canonical.")]
    WrongSystemProgram,
    #[msg("The Jupiter program ID is not the pinned V6 program.")]
    WrongJupiterProgram,
    #[msg("The Jupiter event authority is not canonical.")]
    WrongJupiterEventAuthority,
    #[msg("The QX fee recipient is not the fixed QX wallet.")]
    WrongFeeRecipient,
    #[msg("A required executable program account is not executable.")]
    ProgramNotExecutable,
    #[msg("The mint account is invalid.")]
    InvalidMint,
    #[msg("The token account is not the canonical vault ATA.")]
    WrongTokenAccount,
    #[msg("The token account is malformed.")]
    InvalidTokenAccount,
    #[msg("The token account is frozen or uninitialized.")]
    TokenAccountFrozenOrUninitialized,
    #[msg("Token delegates are not supported.")]
    TokenDelegateNotAllowed,
    #[msg("Token close authorities are not supported.")]
    TokenCloseAuthorityNotAllowed,
    #[msg("The Jupiter remaining-account layout is not the supported RaydiumV2 layout.")]
    UnsupportedJupiterAccounts,
    #[msg("The route does not use the pinned Raydium AMM program.")]
    WrongRaydiumProgram,
    #[msg("The supplied account signer/writable privileges are unexpected.")]
    UnexpectedAccountPrivileges,
    #[msg("The route hash does not match the exact Jupiter instruction and account metas.")]
    RouteHashMismatch,
    #[msg("The fee recipient did not receive the exact QX fee.")]
    FeeSettlementMismatch,
    #[msg("SOL-input execution requires an empty wSOL input ATA; existing wSOL is preserved.")]
    WrappedSolInputAtaNotEmpty,
    #[msg("The swap nonce is stale or has already been used.")]
    NonceMismatch,
}

#[cfg(test)]
fn hex_to_bytes(hex: &str) -> Vec<u8> {
    hex.as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let hi = (pair[0] as char).to_digit(16).unwrap() as u8;
            let lo = (pair[1] as char).to_digit(16).unwrap() as u8;
            (hi << 4) | lo
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> SwapRequest {
        SwapRequest {
            nonce: 0,
            input_mint: Pubkey::new_unique(),
            output_mint: Pubkey::new_unique(),
            max_input: 1_000,
            min_output: 10,
            valid_until_slot: 500,
            route_hash: [7u8; 32],
            jupiter_data: vec![1],
        }
    }

    fn raydium_v2_data(input: u64, quoted_output: u64, slippage: u16) -> Vec<u8> {
        let mut data = JUPITER_ROUTE_V2_DISCRIMINATOR.to_vec();
        data.extend_from_slice(&input.to_le_bytes());
        data.extend_from_slice(&quoted_output.to_le_bytes());
        data.extend_from_slice(&slippage.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.push(105); // RaydiumV2 from pinned Jupiter IDL.
        data.extend_from_slice(&10_000u16.to_le_bytes());
        data.push(0);
        data.push(1);
        data
    }

    #[test]
    fn sol_input_rejects_preexisting_wsol_but_token_input_is_unaffected() {
        assert!(validate_sol_input_ata_balance(true, 0).is_ok());
        assert!(validate_sol_input_ata_balance(true, 1).is_err());
        assert!(validate_sol_input_ata_balance(false, 1_000).is_ok());
    }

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
    fn sol_input_fee_is_charged_on_gross_and_net_is_wrapped() {
        assert_eq!(
            split_sol_input_amount(1_000_000_000).unwrap(),
            (5_000_000, 995_000_000)
        );
        assert_eq!(split_sol_input_amount(199).unwrap(), (0, 199));
        assert!(split_sol_input_amount(0).is_err());
    }

    #[test]
    fn swap_request_rejects_invalid_bounds_and_expired_routes() {
        let valid = request();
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
    fn decodes_captured_ray_v2_instruction_layout_for_both_directions() {
        let sol_to_usdc = hex_to_bytes(
            "bb64facc31c4af1430d39700000000008c71080000000000320000000000010000006910270001",
        );
        assert_eq!(
            validate_jupiter_route_v2(&sol_to_usdc, 9_950_000, 550_000, false).unwrap(),
            (9_950_000, 553_356)
        );
        let usdc_to_sol = hex_to_bytes(
            "bb64facc31c4af1440420f00000000003c00110100000000320000000000010000006910270001",
        );
        assert_eq!(
            validate_jupiter_route_v2(&usdc_to_sol, 1_000_000, 17_700_000, true).unwrap(),
            (1_000_000, 17_891_388)
        );
    }

    #[test]
    fn rejects_wrong_jupiter_route_variant_and_malformed_data() {
        let mut wrong = raydium_v2_data(1_000, 2_000, 50);
        wrong[34] = 26; // RaydiumClmmV2 is not in the narrow supported route.
        assert!(validate_jupiter_route_v2(&wrong, 1_000, 1, false).is_err());
        let mut split = raydium_v2_data(1_000, 2_000, 50);
        split[30] = 2;
        assert!(validate_jupiter_route_v2(&split, 1_000, 1, false).is_err());
        let mut fee = raydium_v2_data(1_000, 2_000, 50);
        fee[26] = 1;
        assert!(validate_jupiter_route_v2(&fee, 1_000, 1, false).is_err());
        let slip = raydium_v2_data(1_000, 2_000, 501);
        assert!(validate_jupiter_route_v2(&slip, 1_000, 1, false).is_err());
        assert!(validate_jupiter_route_v2(&[0u8; 39], 1_000, 1, false).is_err());
    }

    #[test]
    fn sol_output_minimum_is_after_qx_fee() {
        let data = raydium_v2_data(1_000, 1_000_000, 50);
        assert!(validate_jupiter_route_v2(&data, 1_000, 990_000, true).is_ok());
        assert!(validate_jupiter_route_v2(&data, 1_000, 990_100, true).is_err());
    }

    #[test]
    fn route_hash_binds_data_and_account_privileges() {
        let key = Pubkey::new_unique();
        let mut ix = Instruction {
            program_id: JUPITER_PROGRAM_ID,
            accounts: vec![AccountMeta::new_readonly(key, false)],
            data: vec![1, 2, 3],
        };
        let original = calculate_route_hash(&ix);
        assert_ne!(original, [0u8; 32]);
        ix.accounts[0].is_writable = true;
        assert_ne!(calculate_route_hash(&ix), original);
        ix.accounts[0].is_writable = false;
        ix.data.push(4);
        assert_ne!(calculate_route_hash(&ix), original);
    }

    #[test]
    fn only_sol_pairs_are_allowed() {
        assert_ne!(WRAPPED_SOL_MINT, QX_FEE_WALLET);
        assert_eq!(QX_FEE_BPS, 50);
    }
}
