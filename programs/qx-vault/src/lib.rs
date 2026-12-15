use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer};

// A real program keypair and audited deployment are required before any cluster deployment.
declare_id!("11111111111111111111111111111111");

pub const MAX_SESSION_LIFETIME_SLOTS: u64 = 216_000; // approximately 24 hours at 400ms/slot
pub const MAX_RECOVERY_SLIPPAGE_BPS: u16 = 500;

#[program]
pub mod qx_vault {
    use super::*;

    pub fn initialize_vault(ctx: Context<InitializeVault>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.owner = ctx.accounts.owner.key();
        vault.session_key = Pubkey::default();
        vault.session_expiry_slot = 0;
        vault.max_per_trade = 0;
        vault.max_total_spend = 0;
        vault.total_spent = 0;
        vault.next_nonce = 0;
        vault.bump = ctx.bumps.vault;
        vault.authority_bump = ctx.bumps.vault_authority;
        vault.session_active = false;
        vault.recovery_key = Pubkey::default();
        vault.recovery_expiry_slot = 0;
        vault.recovery_max_slippage_bps = 0;
        vault.recovery_active = false;
        Ok(())
    }

    pub fn deposit_sol(ctx: Context<OwnerVault>, lamports: u64) -> Result<()> {
        require!(lamports > 0, VaultError::ZeroAmount);
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.vault_authority.to_account_info(),
                },
            ),
            lamports,
        )?;
        Ok(())
    }

    pub fn withdraw_sol(ctx: Context<OwnerVault>, lamports: u64) -> Result<()> {
        require!(lamports > 0, VaultError::ZeroAmount);
        let rent_floor = Rent::get()?.minimum_balance(0);
        let available = ctx
            .accounts
            .vault_authority
            .lamports()
            .checked_sub(rent_floor)
            .ok_or(VaultError::InsufficientAvailableBalance)?;
        require!(
            lamports <= available,
            VaultError::InsufficientAvailableBalance
        );

        let bump = [ctx.accounts.vault.authority_bump];
        let owner_key = ctx.accounts.owner.key();
        let signer_seeds: &[&[u8]] = &[b"qx-vault-authority", owner_key.as_ref(), &bump];
        system_program::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.vault_authority.to_account_info(),
                    to: ctx.accounts.owner.to_account_info(),
                },
                &[signer_seeds],
            ),
            lamports,
        )?;
        Ok(())
    }

    pub fn create_session(
        ctx: Context<OwnerVault>,
        session_key: Pubkey,
        expiry_slot: u64,
        max_per_trade: u64,
        max_total_spend: u64,
    ) -> Result<()> {
        let now = Clock::get()?.slot;
        require!(
            session_key != Pubkey::default(),
            VaultError::InvalidSessionKey
        );
        require!(expiry_slot > now, VaultError::InvalidSessionExpiry);
        require!(
            expiry_slot <= now.saturating_add(MAX_SESSION_LIFETIME_SLOTS),
            VaultError::SessionLifetimeTooLong
        );
        require!(max_per_trade > 0, VaultError::InvalidSpendLimit);
        require!(
            max_total_spend >= max_per_trade,
            VaultError::InvalidSpendLimit
        );

        let vault = &mut ctx.accounts.vault;
        vault.session_key = session_key;
        vault.session_expiry_slot = expiry_slot;
        vault.max_per_trade = max_per_trade;
        vault.max_total_spend = max_total_spend;
        vault.total_spent = 0;
        vault.next_nonce = 0;
        vault.session_active = true;
        Ok(())
    }

    pub fn revoke_session(ctx: Context<OwnerVault>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.session_active = false;
        vault.session_key = Pubkey::default();
        vault.session_expiry_slot = 0;
        vault.max_per_trade = 0;
        vault.max_total_spend = 0;
        vault.total_spent = 0;
        Ok(())
    }

    // Separate owner-approved recovery authority. It can only be used by a
    // future sell-only executor; it is not a trading or withdrawal session.
    pub fn configure_recovery(
        ctx: Context<OwnerVault>,
        recovery_key: Pubkey,
        expiry_slot: u64,
        max_slippage_bps: u16,
    ) -> Result<()> {
        let now = Clock::get()?.slot;
        require!(
            recovery_key != Pubkey::default(),
            VaultError::InvalidRecoveryKey
        );
        require!(expiry_slot > now, VaultError::InvalidRecoveryExpiry);
        require!(
            expiry_slot <= now.saturating_add(MAX_SESSION_LIFETIME_SLOTS),
            VaultError::RecoveryLifetimeTooLong
        );
        require!(
            max_slippage_bps > 0 && max_slippage_bps <= MAX_RECOVERY_SLIPPAGE_BPS,
            VaultError::InvalidRecoverySlippage
        );
        let vault = &mut ctx.accounts.vault;
        vault.recovery_key = recovery_key;
        vault.recovery_expiry_slot = expiry_slot;
        vault.recovery_max_slippage_bps = max_slippage_bps;
        vault.recovery_active = true;
        Ok(())
    }

    pub fn revoke_recovery(ctx: Context<OwnerVault>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.recovery_active = false;
        vault.recovery_key = Pubkey::default();
        vault.recovery_expiry_slot = 0;
        vault.recovery_max_slippage_bps = 0;
        Ok(())
    }

    pub fn allow_recovery_mint(ctx: Context<AllowRecoveryMint>) -> Result<()> {
        let entry = &mut ctx.accounts.recovery_mint;
        entry.owner = ctx.accounts.owner.key();
        entry.mint = ctx.accounts.mint.key();
        entry.bump = ctx.bumps.recovery_mint;
        Ok(())
    }

    pub fn revoke_recovery_mint(_ctx: Context<RevokeRecoveryMint>) -> Result<()> {
        Ok(())
    }
}

#[derive(Accounts)]
pub struct InitializeVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + VaultState::INIT_SPACE,
        seeds = [b"qx-vault", owner.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, VaultState>,
    /// CHECK: Created as a zero-data System Program-owned PDA; holds this owner's SOL.
    #[account(
        init,
        payer = owner,
        space = 0,
        owner = system_program::ID,
        seeds = [b"qx-vault-authority", owner.key().as_ref()],
        bump
    )]
    pub vault_authority: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AllowRecoveryMint<'info> {
    #[account(mut, address = vault.owner @ VaultError::UnauthorizedOwner)]
    pub owner: Signer<'info>,
    #[account(
        seeds = [b"qx-vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner @ VaultError::UnauthorizedOwner
    )]
    pub vault: Account<'info, VaultState>,
    /// CHECK: The mint address is recorded in the owner's allowlist PDA.
    pub mint: UncheckedAccount<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + RecoveryMintAllowlist::INIT_SPACE,
        seeds = [b"qx-recovery-mint", owner.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub recovery_mint: Account<'info, RecoveryMintAllowlist>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RevokeRecoveryMint<'info> {
    #[account(mut, address = vault.owner @ VaultError::UnauthorizedOwner)]
    pub owner: Signer<'info>,
    #[account(
        seeds = [b"qx-vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner @ VaultError::UnauthorizedOwner
    )]
    pub vault: Account<'info, VaultState>,
    /// CHECK: The mint address is checked against the allowlist PDA seeds.
    pub mint: UncheckedAccount<'info>,
    #[account(
        mut,
        close = owner,
        seeds = [b"qx-recovery-mint", owner.key().as_ref(), mint.key().as_ref()],
        bump = recovery_mint.bump,
        has_one = owner @ VaultError::UnauthorizedOwner,
        constraint = recovery_mint.mint == mint.key() @ VaultError::RecoveryMintNotAllowed
    )]
    pub recovery_mint: Account<'info, RecoveryMintAllowlist>,
}

#[derive(Accounts)]
pub struct OwnerVault<'info> {
    #[account(mut, address = vault.owner @ VaultError::UnauthorizedOwner)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"qx-vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner @ VaultError::UnauthorizedOwner
    )]
    pub vault: Account<'info, VaultState>,
    /// CHECK: PDA is checked against the canonical seeds and stored bump.
    #[account(
        mut,
        seeds = [b"qx-vault-authority", owner.key().as_ref()],
        bump = vault.authority_bump,
        constraint = vault_authority.owner == &system_program::ID @ VaultError::InvalidVaultAuthority
    )]
    pub vault_authority: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct RecoveryMintAllowlist {
    pub owner: Pubkey,
    pub mint: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct VaultState {
    pub owner: Pubkey,
    pub session_key: Pubkey,
    pub session_expiry_slot: u64,
    pub max_per_trade: u64,
    pub max_total_spend: u64,
    pub total_spent: u64,
    pub next_nonce: u64,
    pub bump: u8,
    pub authority_bump: u8,
    pub session_active: bool,
    pub recovery_key: Pubkey,
    pub recovery_expiry_slot: u64,
    pub recovery_max_slippage_bps: u16,
    pub recovery_active: bool,
}

pub fn validate_recovery_sell(
    vault: &VaultState,
    signer: Pubkey,
    mint: Pubkey,
    amount: u64,
    slippage_bps: u16,
    allowlist: &RecoveryMintAllowlist,
    current_slot: u64,
) -> Result<()> {
    require!(vault.recovery_active, VaultError::RecoveryRevoked);
    require_keys_eq!(
        signer,
        vault.recovery_key,
        VaultError::InvalidRecoverySigner
    );
    require!(
        current_slot <= vault.recovery_expiry_slot,
        VaultError::RecoveryExpired
    );
    require!(
        allowlist.owner == vault.owner && allowlist.mint == mint,
        VaultError::RecoveryMintNotAllowed
    );
    require!(amount > 0, VaultError::ZeroAmount);
    require!(
        slippage_bps > 0
            && slippage_bps <= vault.recovery_max_slippage_bps
            && slippage_bps <= MAX_RECOVERY_SLIPPAGE_BPS,
        VaultError::InvalidRecoverySlippage
    );
    Ok(())
}

pub fn validate_session_spend(
    vault: &VaultState,
    signer: Pubkey,
    amount: u64,
    nonce: u64,
    current_slot: u64,
) -> Result<()> {
    require!(vault.session_active, VaultError::SessionRevoked);
    require_keys_eq!(signer, vault.session_key, VaultError::InvalidSessionSigner);
    require!(
        current_slot <= vault.session_expiry_slot,
        VaultError::SessionExpired
    );
    require!(nonce == vault.next_nonce, VaultError::NonceMismatch);
    require!(
        amount > 0 && amount <= vault.max_per_trade,
        VaultError::PerTradeLimitExceeded
    );
    let new_total = vault
        .total_spent
        .checked_add(amount)
        .ok_or(VaultError::ArithmeticOverflow)?;
    require!(
        new_total <= vault.max_total_spend,
        VaultError::AggregateLimitExceeded
    );
    Ok(())
}


/// Validates and consumes one session authorization atomically. The eventual
/// swap instruction must call this before invoking the approved swap CPI;
/// keeping validation and state mutation together prevents nonce replay and
/// aggregate-budget reuse within that instruction.
pub fn consume_session_spend(
    vault: &mut VaultState,
    signer: Pubkey,
    amount: u64,
    nonce: u64,
    current_slot: u64,
) -> Result<()> {
    validate_session_spend(vault, signer, amount, nonce, current_slot)?;
    let next_total = vault
        .total_spent
        .checked_add(amount)
        .ok_or(VaultError::ArithmeticOverflow)?;
    let next_nonce = vault
        .next_nonce
        .checked_add(1)
        .ok_or(VaultError::ArithmeticOverflow)?;
    vault.total_spent = next_total;
    vault.next_nonce = next_nonce;
    Ok(())
}

#[error_code]
pub enum VaultError {
    #[msg("Amount must be greater than zero.")]
    ZeroAmount,
    #[msg("The vault has insufficient withdrawable SOL after preserving its rent reserve.")]
    InsufficientAvailableBalance,
    #[msg("The SOL custody authority account is invalid.")]
    InvalidVaultAuthority,
    #[msg("Arithmetic overflow.")]
    ArithmeticOverflow,
    #[msg("Only the recorded owner wallet may perform this action.")]
    UnauthorizedOwner,
    #[msg("Session public key is invalid.")]
    InvalidSessionKey,
    #[msg("Session expiry must be in the future.")]
    InvalidSessionExpiry,
    #[msg("Session expiry exceeds the maximum lifetime.")]
    SessionLifetimeTooLong,
    #[msg("Per-trade and aggregate spend limits are invalid.")]
    InvalidSpendLimit,
    #[msg("Trading session has been revoked.")]
    SessionRevoked,
    #[msg("Recovery permission has been revoked.")]
    RecoveryRevoked,
    #[msg("Recovery signer is not authorized.")]
    InvalidRecoverySigner,
    #[msg("Recovery permission has expired.")]
    RecoveryExpired,
    #[msg("Recovery key is invalid.")]
    InvalidRecoveryKey,
    #[msg("Recovery expiry must be in the future.")]
    InvalidRecoveryExpiry,
    #[msg("Recovery permission lifetime exceeds the maximum.")]
    RecoveryLifetimeTooLong,
    #[msg("Recovery slippage exceeds the configured safety ceiling.")]
    InvalidRecoverySlippage,
    #[msg("Mint is not on the owner's recovery allowlist.")]
    RecoveryMintNotAllowed,
    #[msg("Transaction signer is not the registered session key.")]
    InvalidSessionSigner,
    #[msg("Trading session has expired.")]
    SessionExpired,
    #[msg("Execution nonce is stale or has already been used.")]
    NonceMismatch,
    #[msg("Trade exceeds the per-transaction spend ceiling.")]
    PerTradeLimitExceeded,
    #[msg("Trade exceeds the aggregate authorized-spend ceiling.")]
    AggregateLimitExceeded,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn active_vault() -> VaultState {
        VaultState {
            owner: Pubkey::new_unique(),
            session_key: Pubkey::new_unique(),
            session_expiry_slot: 500,
            max_per_trade: 1_000,
            max_total_spend: 1_500,
            total_spent: 1_000,
            next_nonce: 7,
            bump: 254,
            authority_bump: 253,
            session_active: true,
            recovery_key: Pubkey::new_unique(),
            recovery_expiry_slot: 600,
            recovery_max_slippage_bps: 300,
            recovery_active: true,
        }
    }

    #[test]
    fn recovery_permission_is_sell_only_bounded_by_key_expiry_mint_and_slippage() {
        let vault = active_vault();
        let mint = Pubkey::new_unique();
        let allowed = RecoveryMintAllowlist {
            owner: vault.owner,
            mint,
            bump: 1,
        };
        let wrong_mint = RecoveryMintAllowlist {
            owner: vault.owner,
            mint: Pubkey::new_unique(),
            bump: 1,
        };
        assert!(
            validate_recovery_sell(&vault, vault.recovery_key, mint, 1, 300, &allowed, 600).is_ok()
        );
        assert!(
            validate_recovery_sell(&vault, vault.recovery_key, mint, 1, 301, &allowed, 600)
                .is_err()
        );
        assert!(
            validate_recovery_sell(&vault, vault.recovery_key, mint, 1, 100, &wrong_mint, 600)
                .is_err()
        );
        assert!(
            validate_recovery_sell(&vault, Pubkey::new_unique(), mint, 1, 100, &allowed, 600)
                .is_err()
        );
        assert!(
            validate_recovery_sell(&vault, vault.recovery_key, mint, 1, 100, &allowed, 601)
                .is_err()
        );
    }

    #[test]
    fn stopping_trading_does_not_revoke_independent_recovery_permission() {
        let mut vault = active_vault();
        let mint = Pubkey::new_unique();
        let allowed = RecoveryMintAllowlist {
            owner: vault.owner,
            mint,
            bump: 1,
        };

        // STOP revokes the normal trading session only.
        vault.session_active = false;
        vault.session_key = Pubkey::default();
        assert!(validate_session_spend(&vault, Pubkey::new_unique(), 1, 7, 500).is_err());

        // The separately approved sell-only recovery permission remains usable.
        assert!(
            validate_recovery_sell(&vault, vault.recovery_key, mint, 1, 100, &allowed, 500).is_ok()
        );

        // Owner revocation or expiry independently disables recovery.
        vault.recovery_active = false;
        assert!(
            validate_recovery_sell(&vault, vault.recovery_key, mint, 1, 100, &allowed, 500)
                .is_err()
        );
    }

    #[test]
    fn session_accepts_only_bounded_valid_spend() {
        let vault = active_vault();
        assert!(validate_session_spend(&vault, vault.session_key, 500, 7, 500).is_ok());
        assert!(validate_session_spend(&vault, vault.session_key, 1_001, 7, 500).is_err());
        assert!(validate_session_spend(&vault, vault.session_key, 500, 6, 500).is_err());
        assert!(validate_session_spend(&vault, vault.session_key, 500, 7, 501).is_err());
        assert!(validate_session_spend(&vault, Pubkey::new_unique(), 1, 7, 500).is_err());
    }


    #[test]
    fn consuming_session_spend_advances_nonce_and_cumulative_budget() {
        let mut vault = active_vault();
        let session_key = vault.session_key;
        assert!(consume_session_spend(&mut vault, session_key, 400, 7, 500).is_ok());
        assert_eq!(vault.total_spent, 1_400);
        assert_eq!(vault.next_nonce, 8);

        // Replaying the same authorization must fail without mutating state.
        assert!(consume_session_spend(&mut vault, session_key, 1, 7, 500).is_err());
        assert_eq!(vault.total_spent, 1_400);
        assert_eq!(vault.next_nonce, 8);

        // A valid nonce cannot push the aggregate spend above its cap.
        assert!(consume_session_spend(&mut vault, session_key, 101, 8, 500).is_err());
        assert_eq!(vault.total_spent, 1_400);
        assert_eq!(vault.next_nonce, 8);
    }

    #[test]
    fn session_rejects_aggregate_overrun_and_revocation() {
        let mut vault = active_vault();
        // 600 is below the per-trade cap (1,000) but would raise the
        // cumulative spend from 1,000 to 1,600, above the 1,500 ceiling.
        assert!(validate_session_spend(&vault, vault.session_key, 600, 7, 500).is_err());
        vault.session_active = false;
        assert!(validate_session_spend(&vault, vault.session_key, 1, 7, 500).is_err());
    }
}
