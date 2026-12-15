use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer};

// A real program keypair and audited deployment are required before any cluster deployment.
declare_id!("11111111111111111111111111111111");

pub const MAX_SESSION_LIFETIME_SLOTS: u64 = 216_000; // approximately 24 hours at 400ms/slot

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
        vault.session_active = false;
        Ok(())
    }

    pub fn deposit_sol(ctx: Context<OwnerVault>, lamports: u64) -> Result<()> {
        require!(lamports > 0, VaultError::ZeroAmount);
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            lamports,
        )?;
        Ok(())
    }

    pub fn withdraw_sol(ctx: Context<OwnerVault>, lamports: u64) -> Result<()> {
        require!(lamports > 0, VaultError::ZeroAmount);
        let vault_info = ctx.accounts.vault.to_account_info();
        let rent_floor = Rent::get()?.minimum_balance(vault_info.data_len());
        let available = vault_info
            .lamports()
            .checked_sub(rent_floor)
            .ok_or(VaultError::InsufficientAvailableBalance)?;
        require!(lamports <= available, VaultError::InsufficientAvailableBalance);

        **vault_info.try_borrow_mut_lamports()? = vault_info
            .lamports()
            .checked_sub(lamports)
            .ok_or(VaultError::ArithmeticOverflow)?;
        **ctx.accounts.owner.to_account_info().try_borrow_mut_lamports()? = ctx
            .accounts
            .owner
            .lamports()
            .checked_add(lamports)
            .ok_or(VaultError::ArithmeticOverflow)?;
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
        require!(session_key != Pubkey::default(), VaultError::InvalidSessionKey);
        require!(expiry_slot > now, VaultError::InvalidSessionExpiry);
        require!(
            expiry_slot <= now.saturating_add(MAX_SESSION_LIFETIME_SLOTS),
            VaultError::SessionLifetimeTooLong
        );
        require!(max_per_trade > 0, VaultError::InvalidSpendLimit);
        require!(max_total_spend >= max_per_trade, VaultError::InvalidSpendLimit);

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
    pub system_program: Program<'info, System>,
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
    pub system_program: Program<'info, System>,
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
    pub session_active: bool,
}

#[error_code]
pub enum VaultError {
    #[msg("Amount must be greater than zero.")]
    ZeroAmount,
    #[msg("The vault has insufficient withdrawable SOL after preserving its rent reserve.")]
    InsufficientAvailableBalance,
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
}
