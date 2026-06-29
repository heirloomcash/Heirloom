use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::{get_return_data, invoke, invoke_signed},
    system_instruction,
};
use anchor_spl::{
    associated_token::{self, get_associated_token_address_with_program_id},
    token::spl_token::instruction::transfer as transfer_unchecked_instruction,
    token_2022,
    token_2022::spl_token_2022::{
        self,
        extension::{
            metadata_pointer, transfer_hook, BaseStateWithExtensions, ExtensionType,
            StateWithExtensions,
        },
        instruction::{approve_checked, revoke, transfer_checked, AuthorityType},
        state::{Account as Token2022AccountState, Mint as Token2022MintState},
    },
    token_2022_extensions::{
        metadata_pointer_initialize, spl_pod::optional_keys::OptionalNonZeroPubkey,
        spl_token_metadata_interface::state::TokenMetadata as SplTokenMetadata,
        token_metadata_initialize, token_metadata_update_authority, transfer_hook_initialize,
        MetadataPointerInitialize, TokenMetadataInitialize, TokenMetadataUpdateAuthority,
        TransferHookInitialize,
    },
    token_interface::{Mint, TokenAccount, TokenInterface},
};
use spl_tlv_account_resolution::{seeds::Seed, state::ExtraAccountMetaList};
use spl_transfer_hook_interface::instruction::ExecuteInstruction;
use spl_type_length_value::state::TlvStateBorrowed;

declare_id!("CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom");

const BUY_FEE_BPS: u64 = 200;
const BUY_PROTOCOL_FEE_BPS: u64 = 50;
const NFT_SALE_FEE_BPS: u64 = 500;
const NFT_SALE_MIN_PRICE_BPS: u64 = 8_000;
const BPS_DENOMINATOR: u64 = 10_000;
const INITIAL_BASE_RESERVE: u64 = 100_000_000_000_000;
const LAUNCH_CURVE_PRICE_SCALE: u128 = 1_000_000_000_000_000_000;
const LAUNCH_CURVE_START_PRICE_SCALED: u128 = 2_000_000_000_000_000;
const LAUNCH_CURVE_MID_PRICE_SCALED: u128 = 10_444_000_000_000_000;
const LAUNCH_CURVE_END_PRICE_SCALED: u128 = 10_444_000_000_000_000;
const LAUNCH_CURVE_TARGET_SOLD_UNITS: u64 = 50_000_000_000_000;
const LAUNCH_CURVE_SEGMENT_ONE_UNITS: u64 = LAUNCH_CURVE_TARGET_SOLD_UNITS;
const NFT_MINT_THRESHOLD_UNITS: u64 = 100_000_000_000;
const SELL_TAX_FLOOR_BPS: u64 = 200;
const SELL_TAX_DECAY_MAX_BPS: u64 = 500;
const SELL_TAX_DEPTH_MAX_BPS: u64 = 500;
const SELL_TAX_MAX_BPS: u64 = 1_000;
const SELL_TAX_DECAY_SLOTS: u64 = 9_000;
const SELL_TAX_DEPTH_FULL_IMPACT_BPS: u64 = 1_000;
const HOOK_ACCOUNTS_LEN: usize = 8;
const RECEIPT_HOOK_ACCOUNTS_LEN: usize = 4;
const AUTO_RECEIPT_ACCOUNTS_LEN: usize = 7;
const SELL_RECEIPT_ACCOUNTS_LEN: usize = 4;
const VP_SHARE_AMOUNT_OFF: usize = 106;
const VP_NFT_MODE_OFF: usize = 114;
const NFT_POSITION_CORE_LEN: usize = 115;
const TRANSFER_HOOK_ID: Pubkey = pubkey!("De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r");
const NATIVE_MINT_ID: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
const PROTOCOL_FEE_OWNER: Pubkey = pubkey!("KVsMMVETsSthJsq7cZ7Q5SmySeho2feomkF2VYm9A1T");
const AUTHORIZE_TRANSFER_INTENT_DISCRIMINATOR: [u8; 8] = [233, 252, 176, 139, 124, 10, 94, 0];
const SETTLE_REWARD_DISCRIMINATOR: [u8; 8] = [199, 79, 145, 49, 213, 101, 70, 251];
const INITIALIZE_NFT_HOST_DISCRIMINATOR: [u8; 8] = [101, 35, 225, 91, 110, 27, 60, 110];
const INITIALIZE_EXTRA_ACCOUNT_META_LIST_DISCRIMINATOR: [u8; 8] =
    [43, 34, 13, 49, 167, 88, 235, 235];
const INSTRUCTIONS_SYSVAR_ID: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");
const REWARD_STATE_SEED: &[u8] = b"reward";
const REWARD_STATE_DISCRIMINATOR: [u8; 8] = [86, 245, 149, 170, 90, 108, 31, 251];
const REWARD_VERSION: u8 = 1;
const REWARD_VERSION_OFF: usize = 8;
const REWARD_PHASE_OFF: usize = 9;
const REWARD_MINT_OFF: usize = 16;
const MIGRATION_PHASE_ACTIVE: u8 = 2;
const VINTAGE_SEED: &[u8] = b"vintage";
const EXTRA_ACCOUNT_META_SEED: &[u8] = b"extra-account-metas";
const TRANSFER_INTENT_SEED: &[u8] = b"transfer-intent";
const RECEIPT_COUNTER_SEED: &[u8] = b"receipt-counter";
const RECEIPT_MINT_SEED: &[u8] = b"receipt-mint";
const RECEIPT_SEED: &[u8] = b"receipt";
const RECEIPT_OWNER_SEED: &[u8] = b"receipt-owner";
const TRADE_STATE_SEED: &[u8] = b"trade-state";
const RECEIPT_METADATA_SYMBOL: &str = "HEIRLOOM";
const RECEIPT_METADATA_URI: &str =
    "ipfs://bafkreif5l5rs7cjd66ms3v3ol4a35di2tf3xqjdbhkdixd4xkmu2lohxbe";
const TOKEN_2022_TLV_HEADER_LEN: usize = 4;
const SPL_TOKEN_METADATA_TLV_HEADER_LEN: usize = 12;

#[program]
pub mod closed_loop_amm {
    use super::*;

    pub fn initialize_pool(ctx: Context<InitializePool>) -> Result<()> {
        validate_base_mint_hook(&ctx.accounts.base_mint.to_account_info())?;
        validate_quote_mint(&ctx.accounts.quote_mint.to_account_info())?;
        validate_reward_state(
            &ctx.accounts.reward_state.to_account_info(),
            ctx.accounts.base_mint.key(),
        )?;
        validate_hook_meta_list(
            &ctx.accounts.extra_account_meta_list.to_account_info(),
            ctx.accounts.base_vault.key(),
        )?;
        require!(
            ctx.accounts.base_vault.amount == INITIAL_BASE_RESERVE,
            AmmError::InvalidPoolSetup
        );
        require!(
            ctx.accounts.base_mint.supply == INITIAL_BASE_RESERVE,
            AmmError::InvalidPoolSetup
        );
        require!(
            ctx.accounts.quote_vault.amount == 0 && ctx.accounts.reward_vault.amount == 0,
            AmmError::InvalidPoolSetup
        );
        let pool = &mut ctx.accounts.pool;
        pool.authority_bump = ctx.bumps.amm_authority;
        pool.base_mint = ctx.accounts.base_mint.key();
        pool.quote_mint = ctx.accounts.quote_mint.key();
        pool.base_vault = ctx.accounts.base_vault.key();
        pool.quote_vault = ctx.accounts.quote_vault.key();
        pool.reward_vault = ctx.accounts.reward_vault.key();
        pool.mode = AmmMode::Launch as u8;
        pool.quote_reserve = 0;
        pool.base_reserve = INITIAL_BASE_RESERVE;
        pool.nft_sale_fee_collected = 0;
        pool.last_floor_lowering_swap_slot = 0;
        Ok(())
    }

    pub fn swap<'info>(
        ctx: Context<'info, Swap<'info>>,
        quote_to_base: bool,
        amount_in: u64,
        minimum_out: u64,
    ) -> Result<()> {
        require!(amount_in > 0, AmmError::AmountIsZero);
        if quote_to_base {
            buy(ctx, amount_in, minimum_out)
        } else {
            sell(ctx, amount_in, minimum_out)
        }
    }
    pub fn claim_reward<'info>(ctx: Context<'info, ClaimReward<'info>>) -> Result<()> {
        require_ata(
            &ctx.accounts.holder_base.to_account_info(),
            ctx.accounts.holder.key(),
            ctx.accounts.base_mint.key(),
            mint_token_program(&ctx.accounts.base_mint.to_account_info()),
        )?;
        require_ata(
            &ctx.accounts.holder_quote.to_account_info(),
            ctx.accounts.holder.key(),
            ctx.accounts.quote_mint.key(),
            ctx.accounts.quote_token_program.key(),
        )?;
        settle_reward_cpi(&ctx, 0)?;
        let (owed, cleanup_required) = read_settle_reward_return()?;
        require!(owed > 0 || cleanup_required, AmmError::NoRewardOwed);
        if owed == 0 {
            return Ok(());
        }
        let pool_key = ctx.accounts.pool.key();
        let bump = [ctx.accounts.pool.authority_bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"amm-authority", pool_key.as_ref(), &bump]];
        transfer_interface(
            ctx.accounts.reward_vault.to_account_info(),
            ctx.accounts.quote_mint.to_account_info(),
            ctx.accounts.holder_quote.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.quote_token_program.key(),
            &[],
            signer_seeds,
            owed,
            ctx.accounts.quote_mint.decimals,
        )?;
        Ok(())
    }

    pub fn initialize_receipt_registry(_ctx: Context<InitializeReceiptRegistry>) -> Result<()> {
        err!(AmmError::ManualReceiptRegistryDisabled)
    }

    pub fn initialize_receipt_host(ctx: Context<InitializeReceiptHost>) -> Result<()> {
        let owner_receipt = &mut ctx.accounts.owner_receipt_index;
        owner_receipt.base_mint = ctx.accounts.base_mint.key();
        owner_receipt.owner = ctx.accounts.owner.key();
        owner_receipt.receipt_mint = Pubkey::default();
        owner_receipt.active = false;
        Ok(())
    }

    pub fn execute_nft_sale<'info>(
        ctx: Context<'info, ExecuteNftSale<'info>>,
        sale_lamports: u64,
    ) -> Result<()> {
        require!(sale_lamports > 0, AmmError::AmountIsZero);
        require_keys_eq!(
            ctx.accounts.pool.quote_mint,
            NATIVE_MINT_ID,
            AmmError::InvalidTokenAccount
        );
        require_keys_eq!(
            ctx.accounts.base_token_program.key(),
            anchor_spl::token_2022::ID,
            AmmError::InvalidTokenAccount
        );
        require_keys_eq!(
            sale_quote_token_program_account(ctx.remaining_accounts)?.key(),
            anchor_spl::token::ID,
            AmmError::InvalidTokenAccount
        );
        require_ata(
            &ctx.accounts.buyer_base.to_account_info(),
            ctx.accounts.buyer.key(),
            ctx.accounts.base_mint.key(),
            anchor_spl::token_2022::ID,
        )?;
        require_ata(
            &ctx.accounts.seller_base.to_account_info(),
            ctx.accounts.seller.key(),
            ctx.accounts.base_mint.key(),
            anchor_spl::token_2022::ID,
        )?;
        require_ata(
            &ctx.accounts.buyer_quote.to_account_info(),
            ctx.accounts.buyer.key(),
            NATIVE_MINT_ID,
            anchor_spl::token::ID,
        )?;
        require_ata(
            &ctx.accounts.seller_quote.to_account_info(),
            ctx.accounts.seller.key(),
            NATIVE_MINT_ID,
            anchor_spl::token::ID,
        )?;
        require_ata(
            &ctx.accounts.seller_receipt.to_account_info(),
            ctx.accounts.seller.key(),
            ctx.accounts.receipt_mint.key(),
            anchor_spl::token_2022::ID,
        )?;
        require_ata(
            &ctx.accounts.buyer_receipt.to_account_info(),
            ctx.accounts.buyer.key(),
            ctx.accounts.receipt_mint.key(),
            anchor_spl::token_2022::ID,
        )?;
        validate_receipt_mint(&ctx.accounts.receipt_mint.to_account_info())?;
        let fee = nft_sale_fee(sale_lamports)?;
        let seller_proceeds = sale_lamports
            .checked_sub(fee)
            .ok_or(AmmError::InsufficientReserves)?;
        require!(fee > 0, AmmError::AmountIsZero);
        require!(ctx.accounts.seller_base.amount > 0, AmmError::AmountIsZero);
        require_min_nft_sale_price(
            &ctx.accounts.pool,
            ctx.accounts.seller_base.amount,
            sale_lamports,
        )?;
        require_heirloom_live_balance(
            ctx.accounts.seller_base.amount,
            ctx.accounts.base_mint.supply,
        )?;
        require_nft_floor_observation_ready(&ctx.accounts.pool)?;
        require!(ctx.accounts.receipt.active, AmmError::InvalidReceipt);
        require_keys_eq!(
            ctx.accounts.receipt.base_mint,
            ctx.accounts.base_mint.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            ctx.accounts.receipt.receipt_mint,
            ctx.accounts.receipt_mint.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            ctx.accounts.receipt.current_owner,
            ctx.accounts.seller.key(),
            AmmError::InvalidReceipt
        );
        require!(
            ctx.accounts.seller_receipt_index.active
                && ctx.accounts.seller_receipt_index.receipt_mint
                    == ctx.accounts.receipt_mint.key(),
            AmmError::InvalidReceipt
        );
        require!(
            !ctx.accounts.buyer_receipt_index.active,
            AmmError::ReceiptDestinationOccupied
        );
        require!(
            ctx.accounts.seller_receipt.amount == 1,
            AmmError::ReceiptNotHeld
        );
        require!(
            ctx.accounts.buyer_receipt.amount == 0,
            AmmError::ReceiptDestinationOccupied
        );
        require_active_seller_nft_position_matches_live_balance(
            base_sale_hook_accounts(ctx.remaining_accounts)?,
            ctx.accounts.base_mint.key(),
            ctx.accounts.seller.key(),
            ctx.accounts.seller_base.amount,
        )?;
        let buyback_base = nft_sale_buyback_base_out(&ctx.accounts.pool, fee)?;
        let slot = Clock::get()?.slot;
        let (buyer_trade_state, system_program) =
            sale_trade_state_accounts(ctx.remaining_accounts)?;
        let buyer_trade_state = read_or_create_trade_state_raw(
            &ctx.accounts.buyer.to_account_info(),
            system_program,
            buyer_trade_state,
            ctx.accounts.base_mint.key(),
            ctx.accounts.buyer.key(),
            slot,
        )?;

        transfer_unchecked_interface(
            ctx.accounts.buyer_quote.to_account_info(),
            ctx.accounts.quote_vault.to_account_info(),
            ctx.accounts.buyer.to_account_info(),
            anchor_spl::token::ID,
            &[],
            fee,
        )?;
        if seller_proceeds > 0 {
            transfer_unchecked_interface(
                ctx.accounts.buyer_quote.to_account_info(),
                ctx.accounts.seller_quote.to_account_info(),
                ctx.accounts.buyer.to_account_info(),
                anchor_spl::token::ID,
                &[],
                seller_proceeds,
            )?;
        }

        transfer_interface(
            ctx.accounts.seller_receipt.to_account_info(),
            ctx.accounts.receipt_mint.to_account_info(),
            ctx.accounts.buyer_receipt.to_account_info(),
            ctx.accounts.seller.to_account_info(),
            ctx.accounts.base_token_program.key(),
            receipt_hook_accounts(ctx.remaining_accounts),
            &[],
            1,
            ctx.accounts.receipt_mint.decimals,
        )?;

        transfer_interface(
            ctx.accounts.seller_base.to_account_info(),
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.buyer_base.to_account_info(),
            ctx.accounts.seller.to_account_info(),
            ctx.accounts.base_token_program.key(),
            base_sale_hook_accounts(ctx.remaining_accounts)?,
            &[],
            ctx.accounts.seller_base.amount,
            ctx.accounts.base_mint.decimals,
        )?;
        ctx.accounts.receipt.current_owner = ctx.accounts.buyer.key();
        ctx.accounts.seller_receipt_index.active = false;
        ctx.accounts.seller_receipt_index.receipt_mint = Pubkey::default();
        ctx.accounts.buyer_receipt_index.receipt_mint = ctx.accounts.receipt_mint.key();
        ctx.accounts.buyer_receipt_index.active = true;
        write_trade_state(
            sale_trade_state_accounts(ctx.remaining_accounts)?.0,
            buyer_trade_state.base_mint,
            buyer_trade_state.owner,
            slot,
        )?;

        burn_nft_fee_buyback_base(
            &ctx.accounts.pool,
            ctx.accounts.pool.key(),
            base_sale_hook_accounts(ctx.remaining_accounts)?,
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.base_token_program.key(),
            buyback_base,
            ctx.accounts.base_mint.decimals,
        )?;
        ctx.accounts.pool.quote_reserve = ctx.accounts.pool.quote_reserve.saturating_add(fee);
        ctx.accounts.pool.base_reserve = ctx
            .accounts
            .pool
            .base_reserve
            .checked_sub(buyback_base)
            .ok_or(AmmError::InsufficientReserves)?;
        ctx.accounts.pool.nft_sale_fee_collected =
            ctx.accounts.pool.nft_sale_fee_collected.saturating_add(fee);
        maybe_graduate(&mut ctx.accounts.pool);
        Ok(())
    }

    pub fn create_listing(ctx: Context<CreateListing>, price_lamports: u64) -> Result<()> {
        require!(price_lamports > 0, AmmError::AmountIsZero);
        require!(nft_sale_fee(price_lamports)? > 0, AmmError::AmountIsZero);
        require_ata(
            &ctx.accounts.seller_base.to_account_info(),
            ctx.accounts.seller.key(),
            ctx.accounts.base_mint.key(),
            ctx.accounts.base_token_program.key(),
        )?;
        require_ata(
            &ctx.accounts.seller_receipt.to_account_info(),
            ctx.accounts.seller.key(),
            ctx.accounts.receipt_mint.key(),
            ctx.accounts.receipt_token_program.key(),
        )?;
        validate_receipt_mint(&ctx.accounts.receipt_mint.to_account_info())?;
        require!(ctx.accounts.seller_base.amount > 0, AmmError::AmountIsZero);
        require_min_nft_sale_price(
            &ctx.accounts.pool,
            ctx.accounts.seller_base.amount,
            price_lamports,
        )?;
        require_heirloom_live_balance(
            ctx.accounts.seller_base.amount,
            ctx.accounts.base_mint.supply,
        )?;
        require_nft_floor_observation_ready(&ctx.accounts.pool)?;
        require!(
            ctx.accounts.seller_receipt.amount == 1,
            AmmError::ReceiptNotHeld
        );
        require!(ctx.accounts.receipt.active, AmmError::InvalidReceipt);
        require_keys_eq!(
            ctx.accounts.receipt.current_owner,
            ctx.accounts.seller.key(),
            AmmError::InvalidReceipt
        );
        require!(
            ctx.accounts.seller_receipt_index.active
                && ctx.accounts.seller_receipt_index.receipt_mint
                    == ctx.accounts.receipt_mint.key(),
            AmmError::InvalidReceipt
        );
        let origin_slot_snapshot = read_position_origin_for_live_balance(
            ctx.remaining_accounts,
            ctx.accounts.base_mint.key(),
            ctx.accounts.seller.key(),
            ctx.accounts.seller_base.amount,
        )?;

        approve_interface(
            ctx.accounts.seller_base.to_account_info(),
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.seller.to_account_info(),
            ctx.accounts.base_token_program.to_account_info(),
            ctx.accounts.seller_base.amount,
            ctx.accounts.base_mint.decimals,
        )?;
        approve_interface(
            ctx.accounts.seller_receipt.to_account_info(),
            ctx.accounts.receipt_mint.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.seller.to_account_info(),
            ctx.accounts.receipt_token_program.to_account_info(),
            1,
            ctx.accounts.receipt_mint.decimals,
        )?;

        let listing = &mut ctx.accounts.listing;
        listing.pool = ctx.accounts.pool.key();
        listing.base_mint = ctx.accounts.base_mint.key();
        listing.receipt_mint = ctx.accounts.receipt_mint.key();
        listing.receipt = ctx.accounts.receipt.key();
        listing.seller = ctx.accounts.seller.key();
        listing.seller_base = ctx.accounts.seller_base.key();
        listing.seller_receipt = ctx.accounts.seller_receipt.key();
        listing.price_lamports = price_lamports;
        listing.base_amount_snapshot = ctx.accounts.seller_base.amount;
        listing.origin_slot_snapshot = origin_slot_snapshot;
        listing.listed_slot = Clock::get()?.slot;
        listing.active = true;
        Ok(())
    }

    pub fn cancel_listing(ctx: Context<CancelListing>) -> Result<()> {
        require_keys_eq!(ctx.accounts.listing.seller, ctx.accounts.seller.key());
        require_ata(
            &ctx.accounts.seller_base.to_account_info(),
            ctx.accounts.seller.key(),
            ctx.accounts.base_mint.key(),
            mint_token_program(&ctx.accounts.base_mint.to_account_info()),
        )?;
        require_ata(
            &ctx.accounts.seller_receipt.to_account_info(),
            ctx.accounts.seller.key(),
            ctx.accounts.receipt_mint.key(),
            mint_token_program(&ctx.accounts.receipt_mint.to_account_info()),
        )?;
        revoke_interface(
            ctx.accounts.seller_base.to_account_info(),
            ctx.accounts.seller.to_account_info(),
            ctx.accounts.base_token_program.to_account_info(),
        )?;
        revoke_interface(
            ctx.accounts.seller_receipt.to_account_info(),
            ctx.accounts.seller.to_account_info(),
            ctx.accounts.receipt_token_program.to_account_info(),
        )?;
        ctx.accounts.listing.active = false;
        Ok(())
    }

    pub fn buy_listing<'info>(
        ctx: Context<'info, BuyListing<'info>>,
        max_price_lamports: u64,
    ) -> Result<()> {
        require!(ctx.accounts.listing.active, AmmError::ListingInactive);
        require_keys_eq!(
            ctx.accounts.pool.quote_mint,
            NATIVE_MINT_ID,
            AmmError::InvalidTokenAccount
        );
        require_keys_eq!(
            ctx.accounts.base_token_program.key(),
            anchor_spl::token_2022::ID,
            AmmError::InvalidTokenAccount
        );
        require_keys_eq!(
            ctx.accounts.quote_token_program.key(),
            anchor_spl::token::ID,
            AmmError::InvalidTokenAccount
        );
        require!(
            ctx.accounts.listing.price_lamports <= max_price_lamports,
            AmmError::Slippage
        );
        require_ata(
            &ctx.accounts.seller_base.to_account_info(),
            ctx.accounts.seller.key(),
            ctx.accounts.base_mint.key(),
            anchor_spl::token_2022::ID,
        )?;
        require_ata(
            &ctx.accounts.buyer_base.to_account_info(),
            ctx.accounts.buyer.key(),
            ctx.accounts.base_mint.key(),
            anchor_spl::token_2022::ID,
        )?;
        require_ata(
            &ctx.accounts.seller_receipt.to_account_info(),
            ctx.accounts.seller.key(),
            ctx.accounts.receipt_mint.key(),
            anchor_spl::token_2022::ID,
        )?;
        require_ata(
            &ctx.accounts.buyer_receipt.to_account_info(),
            ctx.accounts.buyer.key(),
            ctx.accounts.receipt_mint.key(),
            anchor_spl::token_2022::ID,
        )?;
        require_ata(
            &ctx.accounts.buyer_quote.to_account_info(),
            ctx.accounts.buyer.key(),
            NATIVE_MINT_ID,
            anchor_spl::token::ID,
        )?;
        require_ata(
            &ctx.accounts.seller_quote.to_account_info(),
            ctx.accounts.seller.key(),
            NATIVE_MINT_ID,
            anchor_spl::token::ID,
        )?;
        validate_receipt_mint(&ctx.accounts.receipt_mint.to_account_info())?;
        require_keys_eq!(
            ctx.accounts.listing.pool,
            ctx.accounts.pool.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            ctx.accounts.listing.seller,
            ctx.accounts.seller.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            ctx.accounts.listing.base_mint,
            ctx.accounts.base_mint.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            ctx.accounts.listing.receipt_mint,
            ctx.accounts.receipt_mint.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            ctx.accounts.listing.receipt,
            ctx.accounts.receipt.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            ctx.accounts.listing.seller_base,
            ctx.accounts.seller_base.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            ctx.accounts.listing.seller_receipt,
            ctx.accounts.seller_receipt.key(),
            AmmError::InvalidReceipt
        );
        require!(ctx.accounts.seller_base.amount > 0, AmmError::AmountIsZero);
        require!(
            ctx.accounts.seller_base.amount == ctx.accounts.listing.base_amount_snapshot,
            AmmError::ListingStale
        );
        require_min_nft_sale_price(
            &ctx.accounts.pool,
            ctx.accounts.listing.base_amount_snapshot,
            ctx.accounts.listing.price_lamports,
        )?;
        require_heirloom_live_balance(
            ctx.accounts.seller_base.amount,
            ctx.accounts.base_mint.supply,
        )?;
        require_nft_floor_observation_ready(&ctx.accounts.pool)?;
        require!(
            ctx.accounts.seller_receipt.amount == 1,
            AmmError::ReceiptNotHeld
        );
        require!(
            ctx.accounts.buyer_receipt.amount == 0,
            AmmError::ReceiptDestinationOccupied
        );
        require!(ctx.accounts.receipt.active, AmmError::InvalidReceipt);
        require_keys_eq!(
            ctx.accounts.receipt.current_owner,
            ctx.accounts.seller.key(),
            AmmError::InvalidReceipt
        );
        require!(
            ctx.accounts.seller_receipt_index.active
                && ctx.accounts.seller_receipt_index.receipt_mint
                    == ctx.accounts.receipt_mint.key(),
            AmmError::InvalidReceipt
        );
        require!(
            !ctx.accounts.buyer_receipt_index.active,
            AmmError::ReceiptDestinationOccupied
        );
        let current_origin = read_position_origin_for_live_balance(
            ctx.remaining_accounts,
            ctx.accounts.base_mint.key(),
            ctx.accounts.seller.key(),
            ctx.accounts.seller_base.amount,
        )?;
        require!(
            current_origin == ctx.accounts.listing.origin_slot_snapshot,
            AmmError::ListingStale
        );

        let fee = nft_sale_fee(ctx.accounts.listing.price_lamports)?;
        let seller_proceeds = ctx
            .accounts
            .listing
            .price_lamports
            .checked_sub(fee)
            .ok_or(AmmError::InsufficientReserves)?;
        require!(fee > 0, AmmError::AmountIsZero);
        let buyback_base = nft_sale_buyback_base_out(&ctx.accounts.pool, fee)?;
        let slot = Clock::get()?.slot;
        let (buyer_trade_state_info, system_program) =
            sale_trade_state_accounts(ctx.remaining_accounts)?;
        let buyer_trade_state = read_or_create_trade_state_raw(
            &ctx.accounts.buyer.to_account_info(),
            system_program,
            buyer_trade_state_info,
            ctx.accounts.base_mint.key(),
            ctx.accounts.buyer.key(),
            slot,
        )?;

        transfer_unchecked_interface(
            ctx.accounts.buyer_quote.to_account_info(),
            ctx.accounts.quote_vault.to_account_info(),
            ctx.accounts.buyer.to_account_info(),
            ctx.accounts.quote_token_program.key(),
            &[],
            fee,
        )?;
        transfer_unchecked_interface(
            ctx.accounts.buyer_quote.to_account_info(),
            ctx.accounts.seller_quote.to_account_info(),
            ctx.accounts.buyer.to_account_info(),
            ctx.accounts.quote_token_program.key(),
            &[],
            seller_proceeds,
        )?;

        let pool_key = ctx.accounts.pool.key();
        let bump = [ctx.accounts.pool.authority_bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"amm-authority", pool_key.as_ref(), &bump]];
        transfer_interface(
            ctx.accounts.seller_receipt.to_account_info(),
            ctx.accounts.receipt_mint.to_account_info(),
            ctx.accounts.buyer_receipt.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.base_token_program.key(),
            receipt_hook_accounts(ctx.remaining_accounts),
            signer_seeds,
            1,
            ctx.accounts.receipt_mint.decimals,
        )?;
        transfer_interface(
            ctx.accounts.seller_base.to_account_info(),
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.buyer_base.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.base_token_program.key(),
            base_sale_hook_accounts(ctx.remaining_accounts)?,
            signer_seeds,
            ctx.accounts.listing.base_amount_snapshot,
            ctx.accounts.base_mint.decimals,
        )?;

        ctx.accounts.receipt.current_owner = ctx.accounts.buyer.key();
        ctx.accounts.seller_receipt_index.active = false;
        ctx.accounts.seller_receipt_index.receipt_mint = Pubkey::default();
        ctx.accounts.buyer_receipt_index.receipt_mint = ctx.accounts.receipt_mint.key();
        ctx.accounts.buyer_receipt_index.active = true;
        ctx.accounts.listing.active = false;
        write_trade_state(
            buyer_trade_state_info,
            buyer_trade_state.base_mint,
            buyer_trade_state.owner,
            slot,
        )?;
        burn_nft_fee_buyback_base(
            &ctx.accounts.pool,
            ctx.accounts.pool.key(),
            base_sale_hook_accounts(ctx.remaining_accounts)?,
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.base_token_program.key(),
            buyback_base,
            ctx.accounts.base_mint.decimals,
        )?;
        ctx.accounts.pool.quote_reserve = ctx.accounts.pool.quote_reserve.saturating_add(fee);
        ctx.accounts.pool.base_reserve = ctx
            .accounts
            .pool
            .base_reserve
            .checked_sub(buyback_base)
            .ok_or(AmmError::InsufficientReserves)?;
        ctx.accounts.pool.nft_sale_fee_collected =
            ctx.accounts.pool.nft_sale_fee_collected.saturating_add(fee);
        maybe_graduate(&mut ctx.accounts.pool);
        Ok(())
    }
}

fn buy<'info>(
    ctx: Context<'info, Swap<'info>>,
    quote_in: u64,
    minimum_base_out: u64,
) -> Result<()> {
    require_ata(
        &ctx.accounts.user_base.to_account_info(),
        ctx.accounts.user.key(),
        ctx.accounts.base_mint.key(),
        ctx.accounts.base_token_program.key(),
    )?;
    require_ata(
        &ctx.accounts.user_quote.to_account_info(),
        ctx.accounts.user.key(),
        ctx.accounts.quote_mint.key(),
        ctx.accounts.quote_token_program.key(),
    )?;
    let protocol_fee_quote = buy_protocol_fee_account(ctx.remaining_accounts)?;
    require_ata(
        protocol_fee_quote,
        PROTOCOL_FEE_OWNER,
        ctx.accounts.quote_mint.key(),
        ctx.accounts.quote_token_program.key(),
    )?;
    let fee = quote_in.saturating_mul(BUY_FEE_BPS) / BPS_DENOMINATOR;
    let protocol_fee = quote_in.saturating_mul(BUY_PROTOCOL_FEE_BPS) / BPS_DENOMINATOR;
    let quote_after_fee = quote_in.saturating_sub(fee);
    let quote_to_pool = quote_in.saturating_sub(protocol_fee);
    let buy_outcome = buy_outcome(&ctx.accounts.pool, quote_after_fee, quote_to_pool)?;
    let base_out = buy_outcome.base_out;
    require!(base_out > 0, AmmError::AmountIsZero);
    require!(
        base_out <= ctx.accounts.pool.base_reserve,
        AmmError::InsufficientReserves
    );
    require!(base_out >= minimum_base_out, AmmError::Slippage);
    let user_base_before = ctx.accounts.user_base.amount;
    let user_base_after = user_base_before.saturating_add(base_out);

    if quote_to_pool > 0 {
        transfer_interface(
            ctx.accounts.user_quote.to_account_info(),
            ctx.accounts.quote_mint.to_account_info(),
            ctx.accounts.quote_vault.to_account_info(),
            ctx.accounts.user.to_account_info(),
            ctx.accounts.quote_token_program.key(),
            &[],
            &[],
            quote_to_pool,
            ctx.accounts.quote_mint.decimals,
        )?;
    }
    if protocol_fee > 0 {
        transfer_interface(
            ctx.accounts.user_quote.to_account_info(),
            ctx.accounts.quote_mint.to_account_info(),
            protocol_fee_quote.clone(),
            ctx.accounts.user.to_account_info(),
            ctx.accounts.quote_token_program.key(),
            &[],
            &[],
            protocol_fee,
            ctx.accounts.quote_mint.decimals,
        )?;
    }

    let pool_key = ctx.accounts.pool.key();
    let bump = [ctx.accounts.pool.authority_bump];
    let signer_seeds: &[&[&[u8]]] = &[&[b"amm-authority", pool_key.as_ref(), &bump]];
    let hook_accounts = buy_hook_accounts(ctx.remaining_accounts);
    validate_swap_hook_accounts(
        &ctx,
        hook_accounts,
        ctx.accounts.amm_authority.key(),
        ctx.accounts.user.key(),
        ctx.accounts.base_vault.key(),
        ctx.accounts.user_base.key(),
    )?;
    ensure_buy_nft_host(&ctx, hook_accounts)?;
    transfer_interface(
        ctx.accounts.base_vault.to_account_info(),
        ctx.accounts.base_mint.to_account_info(),
        ctx.accounts.user_base.to_account_info(),
        ctx.accounts.amm_authority.to_account_info(),
        ctx.accounts.base_token_program.key(),
        hook_accounts,
        signer_seeds,
        base_out,
        ctx.accounts.base_mint.decimals,
    )?;
    maybe_create_auto_receipt(&ctx, hook_accounts, user_base_before, user_base_after)?;
    touch_trade_state_for_swap(&ctx, Clock::get()?.slot)?;
    ctx.accounts.pool.quote_reserve = buy_outcome.quote_reserve_after;
    ctx.accounts.pool.base_reserve = buy_outcome.base_reserve_after;
    ctx.accounts.pool.mode = buy_outcome.mode_after;
    Ok(())
}

fn sell<'info>(
    ctx: Context<'info, Swap<'info>>,
    base_in: u64,
    minimum_quote_out: u64,
) -> Result<()> {
    require_ata(
        &ctx.accounts.user_base.to_account_info(),
        ctx.accounts.user.key(),
        ctx.accounts.base_mint.key(),
        ctx.accounts.base_token_program.key(),
    )?;
    require_ata(
        &ctx.accounts.user_quote.to_account_info(),
        ctx.accounts.user.key(),
        ctx.accounts.quote_mint.key(),
        ctx.accounts.quote_token_program.key(),
    )?;
    let user_base_before = ctx.accounts.user_base.amount;
    let user_base_after = user_base_before
        .checked_sub(base_in)
        .ok_or(AmmError::InsufficientReserves)?;
    let sell_hook_accounts = sell_hook_accounts(ctx.remaining_accounts)?;
    validate_swap_hook_accounts(
        &ctx,
        sell_hook_accounts,
        ctx.accounts.user.key(),
        ctx.accounts.amm_authority.key(),
        ctx.accounts.user_base.key(),
        ctx.accounts.base_vault.key(),
    )?;
    let slot = Clock::get()?.slot;
    let trade_state = trade_state_account(ctx.remaining_accounts)?;
    let last_trade_slot =
        read_or_create_trade_state(&ctx, trade_state, ctx.accounts.user.key(), slot)?
            .last_activity_slot;
    let sell_tax_bps = sell_tax_bps(
        last_trade_slot,
        slot,
        base_in,
        user_base_before,
        ctx.accounts.pool.base_reserve,
    )?;
    let total_tax_base = tax_amount_base(base_in, sell_tax_bps);
    let burn_base = total_tax_base / 2;
    let reward_tax_base = total_tax_base.saturating_sub(burn_base);
    let effective_base_in = base_in.saturating_sub(burn_base);
    require!(effective_base_in > 0, AmmError::AmountIsZero);

    let quote_out = if ctx.accounts.pool.mode == AmmMode::Launch as u8 {
        launch_curve_quote_out(effective_base_in, ctx.accounts.pool.base_reserve)?
    } else {
        constant_product_out(
            effective_base_in,
            ctx.accounts.pool.base_reserve,
            ctx.accounts.pool.quote_reserve,
        )
    };
    require!(quote_out > 0, AmmError::AmountIsZero);
    require!(
        quote_out <= ctx.accounts.pool.quote_reserve,
        AmmError::InsufficientReserves
    );
    let reward_fee = reward_quote_fee(quote_out, reward_tax_base, effective_base_in);
    let seller_quote_out = quote_out.saturating_sub(reward_fee);
    require!(seller_quote_out >= minimum_quote_out, AmmError::Slippage);

    let receipt_burn_required =
        receipt_burn_required_after_sell(&ctx, sell_hook_accounts, user_base_after)?;
    authorize_transfer_intent(&ctx, sell_hook_accounts, base_in, reward_fee)?;

    transfer_interface(
        ctx.accounts.user_base.to_account_info(),
        ctx.accounts.base_mint.to_account_info(),
        ctx.accounts.base_vault.to_account_info(),
        ctx.accounts.user.to_account_info(),
        ctx.accounts.base_token_program.key(),
        sell_hook_accounts,
        &[],
        base_in,
        ctx.accounts.base_mint.decimals,
    )?;
    let pool_key = ctx.accounts.pool.key();
    let bump = [ctx.accounts.pool.authority_bump];
    let signer_seeds: &[&[&[u8]]] = &[&[b"amm-authority", pool_key.as_ref(), &bump]];
    if burn_base > 0 {
        token_2022::burn_checked(
            CpiContext::new_with_signer(
                ctx.accounts.base_token_program.key(),
                token_2022::BurnChecked {
                    from: ctx.accounts.base_vault.to_account_info(),
                    mint: ctx.accounts.base_mint.to_account_info(),
                    authority: ctx.accounts.amm_authority.to_account_info(),
                },
                signer_seeds,
            ),
            burn_base,
            ctx.accounts.base_mint.decimals,
        )?;
    }
    maybe_burn_receipt_after_sell(&ctx, user_base_after, receipt_burn_required)?;

    if reward_fee > 0 {
        transfer_interface(
            ctx.accounts.quote_vault.to_account_info(),
            ctx.accounts.quote_mint.to_account_info(),
            ctx.accounts.reward_vault.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.quote_token_program.key(),
            &[],
            signer_seeds,
            reward_fee,
            ctx.accounts.quote_mint.decimals,
        )?;
    }

    transfer_interface(
        ctx.accounts.quote_vault.to_account_info(),
        ctx.accounts.quote_mint.to_account_info(),
        ctx.accounts.user_quote.to_account_info(),
        ctx.accounts.amm_authority.to_account_info(),
        ctx.accounts.quote_token_program.key(),
        &[],
        signer_seeds,
        seller_quote_out,
        ctx.accounts.quote_mint.decimals,
    )?;
    ctx.accounts.pool.base_reserve = ctx
        .accounts
        .pool
        .base_reserve
        .saturating_add(effective_base_in);
    ctx.accounts.pool.quote_reserve = ctx
        .accounts
        .pool
        .quote_reserve
        .checked_sub(quote_out)
        .ok_or(AmmError::InsufficientReserves)?;
    if ctx.accounts.pool.mode == AmmMode::PostBonding as u8 {
        ctx.accounts.pool.last_floor_lowering_swap_slot = Clock::get()?.slot;
    }

    write_trade_state(
        trade_state,
        ctx.accounts.base_mint.key(),
        ctx.accounts.user.key(),
        slot,
    )?;
    maybe_graduate(&mut ctx.accounts.pool);
    Ok(())
}

fn authorize_transfer_intent<'info>(
    ctx: &Context<'info, Swap<'info>>,
    accounts: &[AccountInfo<'info>],
    amount: u64,
    reward_amount: u64,
) -> Result<()> {
    require!(
        accounts.len() >= HOOK_ACCOUNTS_LEN,
        AmmError::MissingHookAccounts
    );
    require!(
        accounts[HOOK_ACCOUNTS_LEN - 1].key() == TRANSFER_HOOK_ID,
        AmmError::MissingHookAccounts
    );
    let expected_intent = Pubkey::find_program_address(
        &[
            TRANSFER_INTENT_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            ctx.accounts.user_base.key().as_ref(),
            ctx.accounts.base_vault.key().as_ref(),
        ],
        &TRANSFER_HOOK_ID,
    )
    .0;
    require_keys_eq!(
        accounts[HOOK_ACCOUNTS_LEN - 2].key(),
        expected_intent,
        AmmError::MissingHookAccounts
    );
    let pool_key = ctx.accounts.pool.key();
    let bump = [ctx.accounts.pool.authority_bump];
    let signer_seeds: &[&[&[u8]]] = &[&[b"amm-authority", pool_key.as_ref(), &bump]];
    let mut data = AUTHORIZE_TRANSFER_INTENT_DISCRIMINATOR.to_vec();
    data.extend_from_slice(&amount.to_le_bytes());
    data.extend_from_slice(&reward_amount.to_le_bytes());
    let ix = Instruction {
        program_id: TRANSFER_HOOK_ID,
        accounts: vec![
            AccountMeta::new(ctx.accounts.user.key(), true),
            AccountMeta::new_readonly(ctx.accounts.amm_authority.key(), true),
            AccountMeta::new_readonly(ctx.accounts.pool.key(), false),
            AccountMeta::new_readonly(ctx.accounts.base_mint.key(), false),
            AccountMeta::new_readonly(ctx.accounts.user_base.key(), false),
            AccountMeta::new_readonly(ctx.accounts.base_vault.key(), false),
            AccountMeta::new_readonly(ctx.accounts.base_vault.key(), false),
            AccountMeta::new(accounts[HOOK_ACCOUNTS_LEN - 2].key(), false),
            AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
        ],
        data,
    };
    invoke_signed(
        &ix,
        &[
            accounts[HOOK_ACCOUNTS_LEN - 1].clone(),
            ctx.accounts.user.to_account_info(),
            ctx.accounts.amm_authority.to_account_info(),
            ctx.accounts.pool.to_account_info(),
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.user_base.to_account_info(),
            ctx.accounts.base_vault.to_account_info(),
            ctx.accounts.base_vault.to_account_info(),
            accounts[HOOK_ACCOUNTS_LEN - 2].clone(),
            ctx.accounts.system_program.to_account_info(),
        ],
        signer_seeds,
    )?;
    Ok(())
}

fn validate_swap_hook_accounts<'info>(
    ctx: &Context<'info, Swap<'info>>,
    accounts: &[AccountInfo<'info>],
    source_owner: Pubkey,
    dest_owner: Pubkey,
    source_token: Pubkey,
    dest_token: Pubkey,
) -> Result<()> {
    require!(
        accounts.len() >= HOOK_ACCOUNTS_LEN,
        AmmError::MissingHookAccounts
    );
    let base_mint = ctx.accounts.base_mint.key();
    let expected_extra_meta = Pubkey::find_program_address(
        &[EXTRA_ACCOUNT_META_SEED, base_mint.as_ref()],
        &TRANSFER_HOOK_ID,
    )
    .0;
    let expected_source_position = expected_vintage_position(base_mint, source_owner);
    let expected_dest_position = expected_vintage_position(base_mint, dest_owner);
    let expected_reward =
        Pubkey::find_program_address(&[REWARD_STATE_SEED, base_mint.as_ref()], &TRANSFER_HOOK_ID).0;
    let expected_intent = Pubkey::find_program_address(
        &[
            TRANSFER_INTENT_SEED,
            base_mint.as_ref(),
            source_token.as_ref(),
            dest_token.as_ref(),
        ],
        &TRANSFER_HOOK_ID,
    )
    .0;
    require_keys_eq!(
        accounts[0].key(),
        expected_extra_meta,
        AmmError::MissingHookAccounts
    );
    require_keys_eq!(
        accounts[1].key(),
        ctx.accounts.base_vault.key(),
        AmmError::MissingHookAccounts
    );
    require_keys_eq!(
        accounts[2].key(),
        INSTRUCTIONS_SYSVAR_ID,
        AmmError::MissingHookAccounts
    );
    require_keys_eq!(
        accounts[3].key(),
        expected_source_position,
        AmmError::MissingHookAccounts
    );
    require_keys_eq!(
        accounts[4].key(),
        expected_dest_position,
        AmmError::MissingHookAccounts
    );
    require_keys_eq!(
        accounts[5].key(),
        expected_reward,
        AmmError::MissingHookAccounts
    );
    require_keys_eq!(
        accounts[6].key(),
        expected_intent,
        AmmError::MissingHookAccounts
    );
    require_keys_eq!(
        accounts[7].key(),
        TRANSFER_HOOK_ID,
        AmmError::MissingHookAccounts
    );
    Ok(())
}

fn expected_vintage_position(base_mint: Pubkey, owner: Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[VINTAGE_SEED, base_mint.as_ref(), owner.as_ref()],
        &TRANSFER_HOOK_ID,
    )
    .0
}

fn ensure_buy_nft_host<'info>(
    ctx: &Context<'info, Swap<'info>>,
    accounts: &[AccountInfo<'info>],
) -> Result<()> {
    require!(
        accounts.len() >= HOOK_ACCOUNTS_LEN,
        AmmError::MissingHookAccounts
    );
    require!(
        accounts[HOOK_ACCOUNTS_LEN - 1].key() == TRANSFER_HOOK_ID,
        AmmError::MissingHookAccounts
    );
    let buyer_position = &accounts[4];
    require_keys_eq!(
        buyer_position.key(),
        expected_vintage_position(ctx.accounts.base_mint.key(), ctx.accounts.user.key()),
        AmmError::MissingHookAccounts
    );
    if buyer_position.owner == &TRANSFER_HOOK_ID {
        let data = buyer_position.try_borrow_data()?;
        require!(
            data.len() >= NFT_POSITION_CORE_LEN,
            AmmError::InvalidReceipt
        );
        require!(
            data[8..40] == ctx.accounts.user.key().to_bytes()
                && data[40..72] == ctx.accounts.base_mint.key().to_bytes(),
            AmmError::InvalidReceipt
        );
        return Ok(());
    }
    let ix = Instruction {
        program_id: TRANSFER_HOOK_ID,
        accounts: vec![
            AccountMeta::new(ctx.accounts.user.key(), true),
            AccountMeta::new_readonly(ctx.accounts.user.key(), true),
            AccountMeta::new_readonly(ctx.accounts.base_mint.key(), false),
            AccountMeta::new(buyer_position.key(), false),
            AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
        ],
        data: INITIALIZE_NFT_HOST_DISCRIMINATOR.to_vec(),
    };
    invoke(
        &ix,
        &[
            accounts[HOOK_ACCOUNTS_LEN - 1].clone(),
            ctx.accounts.user.to_account_info(),
            ctx.accounts.user.to_account_info(),
            ctx.accounts.base_mint.to_account_info(),
            buyer_position.clone(),
            ctx.accounts.system_program.to_account_info(),
        ],
    )?;
    Ok(())
}

fn maybe_create_auto_receipt<'info>(
    ctx: &Context<'info, Swap<'info>>,
    hook_accounts: &[AccountInfo<'info>],
    base_before: u64,
    base_after: u64,
) -> Result<()> {
    let threshold = NFT_MINT_THRESHOLD_UNITS;
    if base_after <= threshold {
        return Ok(());
    }
    let accounts = auto_receipt_accounts(ctx.remaining_accounts);
    if accounts.len() < AUTO_RECEIPT_ACCOUNTS_LEN {
        return err!(AmmError::MissingReceiptAccounts);
    }

    let owner_index_info = &accounts[4];
    if owner_index_info.owner == &crate::ID
        && owner_index_info.data_len() >= 8 + NftReceiptOwner::INIT_SPACE
    {
        let mut data: &[u8] = &owner_index_info.try_borrow_data()?;
        let owner_index = NftReceiptOwner::try_deserialize(&mut data)?;
        require_keys_eq!(
            owner_index.base_mint,
            ctx.accounts.base_mint.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            owner_index.owner,
            ctx.accounts.user.key(),
            AmmError::InvalidReceipt
        );
        if owner_index.active {
            return Ok(());
        }
    }

    let counter_info = &accounts[0];
    let mut counter = if counter_info.owner == &crate::ID
        && counter_info.data_len() >= 8 + NftReceiptCounter::INIT_SPACE
    {
        let mut data: &[u8] = &counter_info.try_borrow_data()?;
        let counter = NftReceiptCounter::try_deserialize(&mut data)?;
        require_keys_eq!(
            counter.base_mint,
            ctx.accounts.base_mint.key(),
            AmmError::InvalidReceipt
        );
        require_keys_eq!(
            counter.owner,
            ctx.accounts.user.key(),
            AmmError::InvalidReceipt
        );
        counter
    } else {
        create_receipt_counter(ctx, counter_info)?;
        NftReceiptCounter {
            base_mint: ctx.accounts.base_mint.key(),
            owner: ctx.accounts.user.key(),
            next_generation: 0,
            bump: Pubkey::find_program_address(
                &[
                    RECEIPT_COUNTER_SEED,
                    ctx.accounts.base_mint.key().as_ref(),
                    ctx.accounts.user.key().as_ref(),
                ],
                &crate::ID,
            )
            .1,
        }
    };

    let generation = counter.next_generation;
    let generation_bytes = generation.to_le_bytes();
    let (expected_receipt_mint, receipt_mint_bump) = Pubkey::find_program_address(
        &[
            RECEIPT_MINT_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            ctx.accounts.user.key().as_ref(),
            &generation_bytes,
        ],
        &crate::ID,
    );
    require_keys_eq!(
        accounts[1].key(),
        expected_receipt_mint,
        AmmError::InvalidReceipt
    );

    let expected_owner_receipt = get_associated_token_address_with_program_id(
        &ctx.accounts.user.key(),
        &expected_receipt_mint,
        &anchor_spl::token_2022::ID,
    );
    require_keys_eq!(
        accounts[2].key(),
        expected_owner_receipt,
        AmmError::InvalidTokenAccount
    );
    let expected_receipt = Pubkey::find_program_address(
        &[
            RECEIPT_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            expected_receipt_mint.as_ref(),
        ],
        &crate::ID,
    )
    .0;
    require_keys_eq!(
        accounts[3].key(),
        expected_receipt,
        AmmError::InvalidReceipt
    );
    let expected_owner_index = Pubkey::find_program_address(
        &[
            RECEIPT_OWNER_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            ctx.accounts.user.key().as_ref(),
        ],
        &crate::ID,
    )
    .0;
    require_keys_eq!(
        accounts[4].key(),
        expected_owner_index,
        AmmError::InvalidReceipt
    );
    let expected_extra_meta = Pubkey::find_program_address(
        &[EXTRA_ACCOUNT_META_SEED, expected_receipt_mint.as_ref()],
        &TRANSFER_HOOK_ID,
    )
    .0;
    require_keys_eq!(
        accounts[5].key(),
        expected_extra_meta,
        AmmError::MissingHookAccounts
    );
    require_keys_eq!(
        accounts[6].key(),
        anchor_spl::associated_token::ID,
        AmmError::InvalidTokenAccount
    );

    create_receipt_mint(ctx, &accounts[1], receipt_mint_bump, generation_bytes)?;
    initialize_receipt_mint_and_token(ctx, hook_accounts, accounts, generation_bytes)?;
    create_receipt_registry_accounts(ctx, accounts)?;

    counter.next_generation = counter.next_generation.saturating_add(1);
    write_anchor_account(counter_info, &counter)?;

    msg!(
        "Auto-created receipt NFT {} for {} after buy crossed threshold: {} -> {}",
        expected_receipt_mint,
        ctx.accounts.user.key(),
        base_before,
        base_after
    );
    Ok(())
}

fn create_receipt_counter<'info>(
    ctx: &Context<'info, Swap<'info>>,
    counter: &AccountInfo<'info>,
) -> Result<()> {
    let (expected, bump) = Pubkey::find_program_address(
        &[
            RECEIPT_COUNTER_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            ctx.accounts.user.key().as_ref(),
        ],
        &crate::ID,
    );
    require_keys_eq!(counter.key(), expected, AmmError::InvalidReceipt);
    let bump_bytes = [bump];
    create_pda_account(
        &ctx.accounts.user.to_account_info(),
        counter,
        &ctx.accounts.system_program.to_account_info(),
        &crate::ID,
        &[
            RECEIPT_COUNTER_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            ctx.accounts.user.key().as_ref(),
            &bump_bytes,
        ],
        8 + NftReceiptCounter::INIT_SPACE,
    )
}

fn create_receipt_mint<'info>(
    ctx: &Context<'info, Swap<'info>>,
    receipt_mint: &AccountInfo<'info>,
    bump: u8,
    generation_bytes: [u8; 8],
) -> Result<()> {
    require!(
        receipt_mint.owner == &anchor_lang::system_program::ID && receipt_mint.data_is_empty(),
        AmmError::InvalidReceipt
    );
    let bump_bytes = [bump];
    let space = receipt_mint_fixed_space()?;
    create_pda_account(
        &ctx.accounts.user.to_account_info(),
        receipt_mint,
        &ctx.accounts.system_program.to_account_info(),
        &anchor_spl::token_2022::ID,
        &[
            RECEIPT_MINT_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            ctx.accounts.user.key().as_ref(),
            &generation_bytes,
            &bump_bytes,
        ],
        space,
    )
}

fn receipt_mint_fixed_space() -> Result<usize> {
    ExtensionType::try_calculate_account_len::<Token2022MintState>(&[
        ExtensionType::TransferHook,
        ExtensionType::MetadataPointer,
    ])
    .map_err(|_| AmmError::InvalidReceipt.into())
}

fn receipt_mint_final_space(mint: Pubkey, generation_bytes: [u8; 8]) -> Result<usize> {
    let metadata = receipt_token_metadata(mint, generation_bytes)?;
    let metadata_len = metadata
        .tlv_size_of()
        .map_err(|_| AmmError::InvalidReceipt)?
        .checked_sub(SPL_TOKEN_METADATA_TLV_HEADER_LEN)
        .ok_or(AmmError::InvalidReceipt)?;
    receipt_mint_fixed_space()?
        .checked_add(TOKEN_2022_TLV_HEADER_LEN)
        .and_then(|len| len.checked_add(metadata_len))
        .ok_or(AmmError::InvalidReceipt.into())
}

fn receipt_token_metadata(mint: Pubkey, generation_bytes: [u8; 8]) -> Result<SplTokenMetadata> {
    let generation = u64::from_le_bytes(generation_bytes);
    Ok(SplTokenMetadata {
        update_authority: OptionalNonZeroPubkey::try_from(None)
            .map_err(|_| AmmError::InvalidReceipt)?,
        mint,
        name: format!("Heirloom #{}", generation),
        symbol: RECEIPT_METADATA_SYMBOL.to_string(),
        uri: RECEIPT_METADATA_URI.to_string(),
        additional_metadata: vec![],
    })
}

fn fund_receipt_metadata_rent<'info>(
    ctx: &Context<'info, Swap<'info>>,
    receipt_mint: &AccountInfo<'info>,
    generation_bytes: [u8; 8],
) -> Result<()> {
    let final_space = receipt_mint_final_space(receipt_mint.key(), generation_bytes)?;
    let required_lamports = Rent::get()?.minimum_balance(final_space);
    let current_lamports = receipt_mint.lamports();
    if required_lamports <= current_lamports {
        return Ok(());
    }
    let ix = system_instruction::transfer(
        &ctx.accounts.user.key(),
        receipt_mint.key,
        required_lamports - current_lamports,
    );
    invoke(
        &ix,
        &[
            ctx.accounts.user.to_account_info(),
            receipt_mint.clone(),
            ctx.accounts.system_program.to_account_info(),
        ],
    )?;
    Ok(())
}

fn initialize_receipt_mint_and_token<'info>(
    ctx: &Context<'info, Swap<'info>>,
    hook_accounts: &[AccountInfo<'info>],
    accounts: &[AccountInfo<'info>],
    generation_bytes: [u8; 8],
) -> Result<()> {
    let receipt_mint = accounts[1].clone();
    let owner_receipt = accounts[2].clone();
    let extra_meta = accounts[5].clone();
    let associated_token_program = accounts[6].clone();
    let user = ctx.accounts.user.to_account_info();
    let token_program = ctx.accounts.base_token_program.to_account_info();
    let system_program = ctx.accounts.system_program.to_account_info();

    metadata_pointer_initialize(
        CpiContext::new(
            token_program.key(),
            MetadataPointerInitialize {
                token_program_id: token_program.clone(),
                mint: receipt_mint.clone(),
            },
        ),
        None,
        Some(receipt_mint.key()),
    )?;
    transfer_hook_initialize(
        CpiContext::new(
            token_program.key(),
            TransferHookInitialize {
                token_program_id: token_program.clone(),
                mint: receipt_mint.clone(),
            },
        ),
        Some(ctx.accounts.user.key()),
        Some(TRANSFER_HOOK_ID),
    )?;
    token_2022::initialize_mint2(
        CpiContext::new(
            token_program.key(),
            token_2022::InitializeMint2 {
                mint: receipt_mint.clone(),
            },
        ),
        0,
        &ctx.accounts.user.key(),
        None,
    )?;
    fund_receipt_metadata_rent(ctx, &receipt_mint, generation_bytes)?;
    let metadata_name = receipt_token_metadata(receipt_mint.key(), generation_bytes)?.name;
    token_metadata_initialize(
        CpiContext::new(
            token_program.key(),
            TokenMetadataInitialize {
                program_id: token_program.clone(),
                metadata: receipt_mint.clone(),
                update_authority: user.clone(),
                mint_authority: user.clone(),
                mint: receipt_mint.clone(),
            },
        ),
        metadata_name,
        RECEIPT_METADATA_SYMBOL.to_string(),
        RECEIPT_METADATA_URI.to_string(),
    )?;
    token_metadata_update_authority(
        CpiContext::new(
            token_program.key(),
            TokenMetadataUpdateAuthority {
                program_id: token_program.clone(),
                metadata: receipt_mint.clone(),
                current_authority: user.clone(),
                new_authority: user.clone(),
            },
        ),
        OptionalNonZeroPubkey::try_from(None).map_err(|_| AmmError::InvalidReceipt)?,
    )?;
    associated_token::create_idempotent(CpiContext::new(
        associated_token_program.key(),
        associated_token::Create {
            payer: user.clone(),
            associated_token: owner_receipt.clone(),
            authority: user.clone(),
            mint: receipt_mint.clone(),
            system_program: system_program.clone(),
            token_program: token_program.clone(),
        },
    ))?;
    token_2022::mint_to_checked(
        CpiContext::new(
            token_program.key(),
            token_2022::MintToChecked {
                mint: receipt_mint.clone(),
                to: owner_receipt.clone(),
                authority: user.clone(),
            },
        ),
        1,
        0,
    )?;
    token_2022::set_authority(
        CpiContext::new(
            token_program.key(),
            token_2022::SetAuthority {
                current_authority: user.clone(),
                account_or_mint: receipt_mint.clone(),
            },
        ),
        AuthorityType::MintTokens,
        None,
    )?;

    let hook_program = hook_accounts
        .get(HOOK_ACCOUNTS_LEN - 1)
        .ok_or(AmmError::MissingHookAccounts)?
        .clone();
    require_keys_eq!(
        hook_program.key(),
        TRANSFER_HOOK_ID,
        AmmError::MissingHookAccounts
    );
    let mut data = INITIALIZE_EXTRA_ACCOUNT_META_LIST_DISCRIMINATOR.to_vec();
    data.extend_from_slice(anchor_lang::system_program::ID.as_ref());
    data.extend_from_slice(anchor_lang::system_program::ID.as_ref());
    let ix = Instruction {
        program_id: TRANSFER_HOOK_ID,
        accounts: vec![
            AccountMeta::new(ctx.accounts.user.key(), true),
            AccountMeta::new(extra_meta.key(), false),
            AccountMeta::new_readonly(receipt_mint.key(), false),
            AccountMeta::new_readonly(ctx.accounts.base_token_program.key(), false),
            AccountMeta::new_readonly(accounts[6].key(), false),
            AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
        ],
        data,
    };
    invoke(
        &ix,
        &[
            hook_program,
            user.clone(),
            extra_meta,
            receipt_mint.clone(),
            token_program.clone(),
            accounts[6].clone(),
            system_program,
        ],
    )?;

    token_2022::set_authority(
        CpiContext::new(
            token_program.key(),
            token_2022::SetAuthority {
                current_authority: user,
                account_or_mint: receipt_mint,
            },
        ),
        AuthorityType::TransferHookProgramId,
        None,
    )
}

fn create_receipt_registry_accounts<'info>(
    ctx: &Context<'info, Swap<'info>>,
    accounts: &[AccountInfo<'info>],
) -> Result<()> {
    let receipt = &accounts[3];
    let owner_index = &accounts[4];
    let receipt_bump = Pubkey::find_program_address(
        &[
            RECEIPT_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            accounts[1].key().as_ref(),
        ],
        &crate::ID,
    )
    .1;
    let receipt_bump_bytes = [receipt_bump];
    create_pda_account(
        &ctx.accounts.user.to_account_info(),
        receipt,
        &ctx.accounts.system_program.to_account_info(),
        &crate::ID,
        &[
            RECEIPT_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            accounts[1].key().as_ref(),
            &receipt_bump_bytes,
        ],
        8 + NftReceipt::INIT_SPACE,
    )?;

    if owner_index.owner != &crate::ID || owner_index.data_is_empty() {
        let owner_bump = Pubkey::find_program_address(
            &[
                RECEIPT_OWNER_SEED,
                ctx.accounts.base_mint.key().as_ref(),
                ctx.accounts.user.key().as_ref(),
            ],
            &crate::ID,
        )
        .1;
        let owner_bump_bytes = [owner_bump];
        create_pda_account(
            &ctx.accounts.user.to_account_info(),
            owner_index,
            &ctx.accounts.system_program.to_account_info(),
            &crate::ID,
            &[
                RECEIPT_OWNER_SEED,
                ctx.accounts.base_mint.key().as_ref(),
                ctx.accounts.user.key().as_ref(),
                &owner_bump_bytes,
            ],
            8 + NftReceiptOwner::INIT_SPACE,
        )?;
    }

    let receipt_data = NftReceipt {
        base_mint: ctx.accounts.base_mint.key(),
        receipt_mint: accounts[1].key(),
        current_owner: ctx.accounts.user.key(),
        active: true,
    };
    write_anchor_account(receipt, &receipt_data)?;
    let owner_data = NftReceiptOwner {
        base_mint: ctx.accounts.base_mint.key(),
        owner: ctx.accounts.user.key(),
        receipt_mint: accounts[1].key(),
        active: true,
    };
    write_anchor_account(owner_index, &owner_data)
}

fn maybe_burn_receipt_after_sell<'info>(
    ctx: &Context<'info, Swap<'info>>,
    base_after: u64,
    receipt_burn_required: bool,
) -> Result<()> {
    let threshold = NFT_MINT_THRESHOLD_UNITS;
    if base_after > threshold {
        return Ok(());
    }
    let accounts = sell_receipt_accounts(ctx.remaining_accounts);
    if accounts.len() < SELL_RECEIPT_ACCOUNTS_LEN {
        if receipt_burn_required {
            return err!(AmmError::MissingReceiptAccounts);
        }
        return Ok(());
    }

    let receipt_mint = &accounts[0];
    let owner_receipt = &accounts[1];
    let receipt_info = &accounts[2];
    let owner_index_info = &accounts[3];
    if owner_index_info.owner != &crate::ID
        || owner_index_info.data_len() < 8 + NftReceiptOwner::INIT_SPACE
    {
        if receipt_burn_required {
            return err!(AmmError::InvalidReceipt);
        }
        return Ok(());
    }

    let mut owner_index = {
        let owner_index_data = owner_index_info.try_borrow_data()?;
        let mut owner_index_slice: &[u8] = &owner_index_data;
        NftReceiptOwner::try_deserialize(&mut owner_index_slice)?
    };
    require_keys_eq!(
        owner_index.base_mint,
        ctx.accounts.base_mint.key(),
        AmmError::InvalidReceipt
    );
    require_keys_eq!(
        owner_index.owner,
        ctx.accounts.user.key(),
        AmmError::InvalidReceipt
    );
    if !owner_index.active {
        if receipt_burn_required {
            return err!(AmmError::InvalidReceipt);
        }
        return Ok(());
    }
    require_keys_eq!(
        owner_index.receipt_mint,
        receipt_mint.key(),
        AmmError::InvalidReceipt
    );
    let expected_owner_index = Pubkey::find_program_address(
        &[
            RECEIPT_OWNER_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            ctx.accounts.user.key().as_ref(),
        ],
        &crate::ID,
    )
    .0;
    require_keys_eq!(
        owner_index_info.key(),
        expected_owner_index,
        AmmError::InvalidReceipt
    );
    let expected_receipt = Pubkey::find_program_address(
        &[
            RECEIPT_SEED,
            ctx.accounts.base_mint.key().as_ref(),
            receipt_mint.key().as_ref(),
        ],
        &crate::ID,
    )
    .0;
    require_keys_eq!(
        receipt_info.key(),
        expected_receipt,
        AmmError::InvalidReceipt
    );
    require_ata(
        owner_receipt,
        ctx.accounts.user.key(),
        receipt_mint.key(),
        anchor_spl::token_2022::ID,
    )?;
    let receipt_supply = validate_receipt_mint_for_cleanup(receipt_mint)?;
    let owner_receipt_amount = token_2022_account_amount(owner_receipt)?;

    let mut receipt = {
        let receipt_data = receipt_info.try_borrow_data()?;
        let mut receipt_slice: &[u8] = &receipt_data;
        NftReceipt::try_deserialize(&mut receipt_slice)?
    };
    require!(
        receipt.active && receipt.current_owner == ctx.accounts.user.key(),
        AmmError::InvalidReceipt
    );
    require_keys_eq!(
        receipt.base_mint,
        ctx.accounts.base_mint.key(),
        AmmError::InvalidReceipt
    );
    require_keys_eq!(
        receipt.receipt_mint,
        receipt_mint.key(),
        AmmError::InvalidReceipt
    );

    if receipt_supply == 1 {
        require!(owner_receipt_amount == 1, AmmError::ReceiptNotHeld);
        token_2022::burn_checked(
            CpiContext::new(
                ctx.accounts.base_token_program.key(),
                token_2022::BurnChecked {
                    from: owner_receipt.clone(),
                    mint: receipt_mint.clone(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            1,
            0,
        )?;
    } else {
        require!(owner_receipt_amount == 0, AmmError::InvalidReceipt);
    }
    receipt.active = false;
    owner_index.active = false;
    owner_index.receipt_mint = Pubkey::default();
    write_anchor_account(receipt_info, &receipt)?;
    write_anchor_account(owner_index_info, &owner_index)?;
    msg!(
        "Burned receipt NFT {} for {} after sell dropped balance to {}",
        receipt_mint.key(),
        ctx.accounts.user.key(),
        base_after
    );
    Ok(())
}

fn receipt_burn_required_after_sell<'info>(
    ctx: &Context<'info, Swap<'info>>,
    hook_accounts: &[AccountInfo<'info>],
    base_after: u64,
) -> Result<bool> {
    let threshold = NFT_MINT_THRESHOLD_UNITS;
    if base_after > threshold {
        return Ok(false);
    }
    let Some(position_info) = hook_accounts.get(3) else {
        return err!(AmmError::MissingHookAccounts);
    };
    require_keys_eq!(
        position_info.key(),
        expected_vintage_position(ctx.accounts.base_mint.key(), ctx.accounts.user.key()),
        AmmError::MissingHookAccounts
    );
    if position_info.owner != &TRANSFER_HOOK_ID {
        return Ok(false);
    }
    let data = position_info.try_borrow_data()?;
    if data.len() <= VP_NFT_MODE_OFF {
        return err!(AmmError::InvalidReceipt);
    }
    let user_bytes = ctx.accounts.user.key().to_bytes();
    let mint_bytes = ctx.accounts.base_mint.key().to_bytes();
    if data[8..40] != user_bytes || data[40..72] != mint_bytes {
        return err!(AmmError::InvalidReceipt);
    }
    Ok(data[VP_NFT_MODE_OFF] == 1)
}

fn trade_state_pda(base_mint: Pubkey, owner: Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[TRADE_STATE_SEED, base_mint.as_ref(), owner.as_ref()],
        &crate::ID,
    )
}

fn trade_state_account<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> Result<&'info AccountInfo<'info>> {
    remaining
        .last()
        .ok_or_else(|| AmmError::MissingTradeState.into())
}

fn read_or_create_trade_state<'info>(
    ctx: &Context<'info, Swap<'info>>,
    account: &AccountInfo<'info>,
    owner: Pubkey,
    slot: u64,
) -> Result<TradeState> {
    read_or_create_trade_state_raw(
        &ctx.accounts.user.to_account_info(),
        &ctx.accounts.system_program.to_account_info(),
        account,
        ctx.accounts.base_mint.key(),
        owner,
        slot,
    )
}

fn read_or_create_trade_state_raw<'info>(
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    account: &AccountInfo<'info>,
    base_mint: Pubkey,
    owner: Pubkey,
    slot: u64,
) -> Result<TradeState> {
    require_keys_eq!(
        system_program.key(),
        anchor_lang::system_program::ID,
        AmmError::InvalidTradeState
    );
    let (expected, bump) = trade_state_pda(base_mint, owner);
    require_keys_eq!(account.key(), expected, AmmError::MissingTradeState);
    if account.owner == &crate::ID && account.data_len() >= 8 + TradeState::INIT_SPACE {
        let data = account.try_borrow_data()?;
        let mut slice: &[u8] = &data;
        let state = TradeState::try_deserialize(&mut slice)?;
        require_keys_eq!(state.base_mint, base_mint, AmmError::InvalidTradeState);
        require_keys_eq!(state.owner, owner, AmmError::InvalidTradeState);
        return Ok(state);
    }
    require!(
        account.owner == &anchor_lang::system_program::ID && account.data_is_empty(),
        AmmError::InvalidTradeState
    );
    let bump_bytes = [bump];
    let base_mint_bytes = base_mint.to_bytes();
    let owner_bytes = owner.to_bytes();
    create_pda_account(
        payer,
        account,
        system_program,
        &crate::ID,
        &[
            TRADE_STATE_SEED,
            base_mint_bytes.as_ref(),
            owner_bytes.as_ref(),
            &bump_bytes,
        ],
        8 + TradeState::INIT_SPACE,
    )?;
    let state = TradeState {
        base_mint,
        owner,
        last_activity_slot: slot,
        bump,
    };
    write_anchor_account(account, &state)?;
    Ok(state)
}

fn touch_trade_state_for_swap<'info>(ctx: &Context<'info, Swap<'info>>, slot: u64) -> Result<()> {
    let account = trade_state_account(ctx.remaining_accounts)?;
    let state = read_or_create_trade_state(ctx, account, ctx.accounts.user.key(), slot)?;
    write_trade_state(account, state.base_mint, state.owner, slot)
}

fn write_trade_state(
    account: &AccountInfo,
    base_mint: Pubkey,
    owner: Pubkey,
    slot: u64,
) -> Result<()> {
    let (_expected, bump) = trade_state_pda(base_mint, owner);
    let state = TradeState {
        base_mint,
        owner,
        last_activity_slot: slot,
        bump,
    };
    write_anchor_account(account, &state)
}

fn sell_tax_bps(
    last_activity_slot: u64,
    slot: u64,
    base_in: u64,
    base_before: u64,
    pool_base_reserve: u64,
) -> Result<u64> {
    require!(
        base_before > 0 && base_in <= base_before,
        AmmError::InsufficientReserves
    );
    let age = slot.saturating_sub(last_activity_slot);
    let decay_extra = SELL_TAX_DECAY_MAX_BPS.saturating_sub(SELL_TAX_FLOOR_BPS);
    let age_capped = age.min(SELL_TAX_DECAY_SLOTS);
    let decay_component = SELL_TAX_FLOOR_BPS
        + decay_extra.saturating_mul(SELL_TAX_DECAY_SLOTS.saturating_sub(age_capped))
            / SELL_TAX_DECAY_SLOTS;
    let impact_denominator = pool_base_reserve as u128 + base_in as u128;
    require!(impact_denominator > 0, AmmError::InsufficientReserves);
    let depth_component = (((SELL_TAX_DEPTH_MAX_BPS as u128 * BPS_DENOMINATOR as u128)
        / SELL_TAX_DEPTH_FULL_IMPACT_BPS as u128)
        * base_in as u128
        / impact_denominator)
        .min(SELL_TAX_DEPTH_MAX_BPS as u128) as u64;
    Ok(decay_component
        .saturating_add(depth_component)
        .min(SELL_TAX_MAX_BPS))
}

fn tax_amount_base(base_in: u64, tax_bps: u64) -> u64 {
    let amount = (base_in as u128 * tax_bps as u128) / BPS_DENOMINATOR as u128;
    amount as u64
}

fn reward_quote_fee(quote_out: u64, reward_tax_base: u64, effective_base_in: u64) -> u64 {
    if quote_out == 0 || reward_tax_base == 0 {
        return 0;
    }
    let fee = (quote_out as u128 * reward_tax_base as u128) / effective_base_in as u128;
    (fee as u64).min(quote_out)
}

fn create_pda_account<'info>(
    payer: &AccountInfo<'info>,
    account: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    owner: &Pubkey,
    signer_seeds: &[&[u8]],
    space: usize,
) -> Result<()> {
    require_keys_eq!(
        system_program.key(),
        anchor_lang::system_program::ID,
        AmmError::InvalidReceipt
    );
    require!(
        account.owner == &anchor_lang::system_program::ID && account.data_is_empty(),
        AmmError::InvalidReceipt
    );
    let required_lamports = Rent::get()?.minimum_balance(space);
    let current_lamports = account.lamports();
    if current_lamports == 0 {
        let ix = system_instruction::create_account(
            payer.key,
            account.key,
            required_lamports,
            space as u64,
            owner,
        );
        invoke_signed(
            &ix,
            &[payer.clone(), account.clone(), system_program.clone()],
            &[signer_seeds],
        )?;
        return Ok(());
    }
    if current_lamports < required_lamports {
        let ix = system_instruction::transfer(
            payer.key,
            account.key,
            required_lamports - current_lamports,
        );
        invoke(
            &ix,
            &[payer.clone(), account.clone(), system_program.clone()],
        )?;
    }
    let allocate_ix = system_instruction::allocate(account.key, space as u64);
    invoke_signed(
        &allocate_ix,
        &[account.clone(), system_program.clone()],
        &[signer_seeds],
    )?;
    let assign_ix = system_instruction::assign(account.key, owner);
    invoke_signed(
        &assign_ix,
        &[account.clone(), system_program.clone()],
        &[signer_seeds],
    )?;
    Ok(())
}

fn write_anchor_account<T: AccountSerialize>(account: &AccountInfo, value: &T) -> Result<()> {
    let mut data = account.try_borrow_mut_data()?;
    let mut writer: &mut [u8] = &mut data;
    value.try_serialize(&mut writer)?;
    Ok(())
}

fn read_settle_reward_return() -> Result<(u64, bool)> {
    let (program_id, data) = get_return_data().ok_or(AmmError::MissingRewardAccounts)?;
    require_keys_eq!(
        program_id,
        TRANSFER_HOOK_ID,
        AmmError::MissingRewardAccounts
    );
    require!(data.len() == 9, AmmError::MissingRewardAccounts);
    let owed = u64::from_le_bytes(data[..8].try_into().unwrap());
    let cleanup_required = match data[8] {
        0 => false,
        1 => true,
        _ => return err!(AmmError::MissingRewardAccounts),
    };
    Ok((owed, cleanup_required))
}
fn settle_reward_cpi<'info>(ctx: &Context<'info, ClaimReward<'info>>, amount: u64) -> Result<()> {
    let mut data = SETTLE_REWARD_DISCRIMINATOR.to_vec();
    data.extend_from_slice(&amount.to_le_bytes());
    let ix = Instruction {
        program_id: TRANSFER_HOOK_ID,
        accounts: vec![
            AccountMeta::new_readonly(ctx.accounts.base_mint.key(), false),
            AccountMeta::new_readonly(ctx.accounts.holder.key(), false),
            AccountMeta::new(ctx.accounts.reward_state.key(), false),
            AccountMeta::new(ctx.accounts.vintage_position.key(), false),
            AccountMeta::new_readonly(ctx.accounts.holder_base.key(), false),
            AccountMeta::new_readonly(INSTRUCTIONS_SYSVAR_ID, false),
        ],
        data,
    };
    invoke(
        &ix,
        &[
            ctx.accounts.transfer_hook_program.to_account_info(),
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.holder.to_account_info(),
            ctx.accounts.reward_state.to_account_info(),
            ctx.accounts.vintage_position.to_account_info(),
            ctx.accounts.holder_base.to_account_info(),
            ctx.accounts.instructions_sysvar.to_account_info(),
        ],
    )?;
    Ok(())
}

fn buy_hook_accounts<'info>(remaining: &'info [AccountInfo<'info>]) -> &'info [AccountInfo<'info>] {
    if remaining.len() >= HOOK_ACCOUNTS_LEN {
        &remaining[..HOOK_ACCOUNTS_LEN]
    } else {
        remaining
    }
}

fn auto_receipt_accounts<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> &'info [AccountInfo<'info>] {
    if remaining.len() >= HOOK_ACCOUNTS_LEN + AUTO_RECEIPT_ACCOUNTS_LEN + 1 {
        &remaining[HOOK_ACCOUNTS_LEN..HOOK_ACCOUNTS_LEN + AUTO_RECEIPT_ACCOUNTS_LEN]
    } else {
        &[]
    }
}

fn buy_protocol_fee_account<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> Result<&'info AccountInfo<'info>> {
    let protocol_fee_index = HOOK_ACCOUNTS_LEN + AUTO_RECEIPT_ACCOUNTS_LEN;
    require!(
        remaining.len() >= protocol_fee_index + 2,
        AmmError::MissingReceiptAccounts
    );
    Ok(&remaining[protocol_fee_index])
}

fn sell_hook_accounts<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> Result<&'info [AccountInfo<'info>]> {
    require!(
        remaining.len() >= HOOK_ACCOUNTS_LEN,
        AmmError::MissingHookAccounts
    );
    Ok(&remaining[..HOOK_ACCOUNTS_LEN])
}

fn sell_receipt_accounts<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> &'info [AccountInfo<'info>] {
    if remaining.len() >= HOOK_ACCOUNTS_LEN + SELL_RECEIPT_ACCOUNTS_LEN + 1 {
        &remaining[HOOK_ACCOUNTS_LEN..HOOK_ACCOUNTS_LEN + SELL_RECEIPT_ACCOUNTS_LEN]
    } else {
        &[]
    }
}

fn receipt_hook_accounts<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> &'info [AccountInfo<'info>] {
    if remaining.len() >= RECEIPT_HOOK_ACCOUNTS_LEN + HOOK_ACCOUNTS_LEN {
        &remaining[..RECEIPT_HOOK_ACCOUNTS_LEN]
    } else {
        &[]
    }
}

fn base_sale_hook_accounts<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> Result<&'info [AccountInfo<'info>]> {
    require!(
        remaining.len() >= RECEIPT_HOOK_ACCOUNTS_LEN + HOOK_ACCOUNTS_LEN,
        AmmError::MissingHookAccounts
    );
    Ok(&remaining[RECEIPT_HOOK_ACCOUNTS_LEN..RECEIPT_HOOK_ACCOUNTS_LEN + HOOK_ACCOUNTS_LEN])
}

fn sale_trade_state_accounts<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> Result<(&'info AccountInfo<'info>, &'info AccountInfo<'info>)> {
    let trade_state_index = RECEIPT_HOOK_ACCOUNTS_LEN + HOOK_ACCOUNTS_LEN;
    require!(
        remaining.len() >= trade_state_index + 2,
        AmmError::MissingTradeState
    );
    Ok((
        &remaining[trade_state_index],
        &remaining[trade_state_index + 1],
    ))
}

fn sale_quote_token_program_account<'info>(
    remaining: &'info [AccountInfo<'info>],
) -> Result<&'info AccountInfo<'info>> {
    let quote_program_index = RECEIPT_HOOK_ACCOUNTS_LEN + HOOK_ACCOUNTS_LEN + 2;
    remaining
        .get(quote_program_index)
        .ok_or_else(|| AmmError::InvalidTokenAccount.into())
}

fn read_position_origin_for_live_balance<'info>(
    remaining: &'info [AccountInfo<'info>],
    base_mint: Pubkey,
    seller: Pubkey,
    live_balance: u64,
) -> Result<u64> {
    let position = find_active_seller_nft_position(remaining, base_mint, seller)?;
    let data = position.try_borrow_data()?;
    let share = u64::from_le_bytes(
        data[VP_SHARE_AMOUNT_OFF..VP_SHARE_AMOUNT_OFF + 8]
            .try_into()
            .unwrap(),
    );
    require!(share == live_balance, AmmError::ListingStale);
    Ok(u64::from_le_bytes(data[72..80].try_into().unwrap()))
}

fn require_ata(
    account: &AccountInfo,
    authority: Pubkey,
    mint: Pubkey,
    token_program: Pubkey,
) -> Result<()> {
    let expected = get_associated_token_address_with_program_id(&authority, &mint, &token_program);
    require_keys_eq!(account.key(), expected, AmmError::InvalidTokenAccount);
    Ok(())
}

fn mint_token_program(mint: &AccountInfo) -> Pubkey {
    *mint.owner
}

fn transfer_interface<'info>(
    source: AccountInfo<'info>,
    mint: AccountInfo<'info>,
    destination: AccountInfo<'info>,
    authority: AccountInfo<'info>,
    token_program: Pubkey,
    extra_accounts: &[AccountInfo<'info>],
    signer_seeds: &[&[&[u8]]],
    amount: u64,
    decimals: u8,
) -> Result<()> {
    let mut ix = transfer_checked(
        &token_program,
        source.key,
        mint.key,
        destination.key,
        authority.key,
        &[],
        amount,
        decimals,
    )?;
    let mut infos = vec![
        source.clone(),
        mint.clone(),
        destination.clone(),
        authority.clone(),
    ];
    if let Some(hook_program_id) = get_transfer_hook_program_id(&mint)? {
        let _ = hook_program_id;
        ix.accounts
            .extend(extra_accounts.iter().map(|account| AccountMeta {
                pubkey: account.key(),
                is_signer: account.is_signer,
                is_writable: account.is_writable,
            }));
        infos.extend(extra_accounts.iter().cloned());
    }
    if signer_seeds.is_empty() {
        invoke(&ix, &infos)?;
    } else {
        invoke_signed(&ix, &infos, signer_seeds)?;
    }
    Ok(())
}

fn transfer_unchecked_interface<'info>(
    source: AccountInfo<'info>,
    destination: AccountInfo<'info>,
    authority: AccountInfo<'info>,
    token_program: Pubkey,
    signer_seeds: &[&[&[u8]]],
    amount: u64,
) -> Result<()> {
    let ix = transfer_unchecked_instruction(
        &token_program,
        source.key,
        destination.key,
        authority.key,
        &[],
        amount,
    )?;
    let infos = [source, destination, authority];
    if signer_seeds.is_empty() {
        invoke(&ix, &infos)?;
    } else {
        invoke_signed(&ix, &infos, signer_seeds)?;
    }
    Ok(())
}

fn approve_interface<'info>(
    source: AccountInfo<'info>,
    mint: AccountInfo<'info>,
    delegate: AccountInfo<'info>,
    owner: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    let ix = approve_checked(
        token_program.key,
        source.key,
        mint.key,
        delegate.key,
        owner.key,
        &[],
        amount,
        decimals,
    )?;
    invoke(&ix, &[source, mint, delegate, owner])?;
    Ok(())
}

fn revoke_interface<'info>(
    source: AccountInfo<'info>,
    owner: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
) -> Result<()> {
    let ix = revoke(token_program.key, source.key, owner.key, &[])?;
    invoke(&ix, &[source, owner])?;
    Ok(())
}

fn get_transfer_hook_program_id(mint: &AccountInfo) -> Result<Option<Pubkey>> {
    if mint.owner == &anchor_spl::token::ID {
        return Ok(None);
    }
    let data = mint.try_borrow_data()?;
    let mint_state = StateWithExtensions::<spl_token_2022::state::Mint>::unpack(&data)?;
    Ok(transfer_hook::get_program_id(&mint_state))
}

fn has_extension(extension_types: &[ExtensionType], extension_type: ExtensionType) -> bool {
    extension_types
        .iter()
        .any(|candidate| *candidate == extension_type)
}

fn is_hook_only_mint(extension_types: &[ExtensionType]) -> bool {
    extension_types.len() == 1 && has_extension(extension_types, ExtensionType::TransferHook)
}

fn is_hook_metadata_mint(extension_types: &[ExtensionType]) -> bool {
    extension_types.len() == 3
        && has_extension(extension_types, ExtensionType::TransferHook)
        && has_extension(extension_types, ExtensionType::MetadataPointer)
        && has_extension(extension_types, ExtensionType::TokenMetadata)
}

fn validate_base_mint_hook(mint: &AccountInfo) -> Result<()> {
    require!(
        mint.owner == &anchor_spl::token_2022::ID,
        AmmError::InvalidPoolSetup
    );
    let data = mint.try_borrow_data()?;
    let mint_state = StateWithExtensions::<spl_token_2022::state::Mint>::unpack(&data)?;
    let extension_types = mint_state.get_extension_types()?;
    require!(
        is_hook_only_mint(&extension_types) || is_hook_metadata_mint(&extension_types),
        AmmError::InvalidPoolSetup
    );
    if is_hook_metadata_mint(&extension_types) {
        let pointer = mint_state
            .get_extension::<metadata_pointer::MetadataPointer>()
            .map_err(|_| AmmError::InvalidPoolSetup)?;
        let pointer_authority: Option<Pubkey> = pointer.authority.into();
        let metadata_address: Option<Pubkey> = pointer.metadata_address.into();
        require!(pointer_authority.is_none(), AmmError::InvalidPoolSetup);
        require!(
            metadata_address == Some(mint.key()),
            AmmError::InvalidPoolSetup
        );
        let metadata = mint_state
            .get_variable_len_extension::<SplTokenMetadata>()
            .map_err(|_| AmmError::InvalidPoolSetup)?;
        let update_authority: Option<Pubkey> = metadata.update_authority.into();
        require!(update_authority.is_none(), AmmError::InvalidPoolSetup);
        require_keys_eq!(metadata.mint, mint.key(), AmmError::InvalidPoolSetup);
    }
    require!(
        mint_state.base.mint_authority.is_none() && mint_state.base.freeze_authority.is_none(),
        AmmError::InvalidPoolSetup
    );
    let hook = mint_state
        .get_extension::<transfer_hook::TransferHook>()
        .map_err(|_| AmmError::InvalidPoolSetup)?;
    require!(
        transfer_hook::get_program_id(&mint_state) == Some(TRANSFER_HOOK_ID),
        AmmError::InvalidPoolSetup
    );
    let hook_authority: Option<Pubkey> = hook.authority.into();
    require!(hook_authority.is_none(), AmmError::InvalidPoolSetup);
    Ok(())
}

fn validate_quote_mint(mint: &AccountInfo) -> Result<()> {
    require!(
        mint.owner == &anchor_spl::token::ID,
        AmmError::InvalidPoolSetup
    );
    require_keys_eq!(mint.key(), NATIVE_MINT_ID, AmmError::InvalidPoolSetup);
    Ok(())
}

fn validate_reward_state(reward_state: &AccountInfo, base_mint: Pubkey) -> Result<()> {
    require!(
        reward_state.owner == &TRANSFER_HOOK_ID,
        AmmError::InvalidPoolSetup
    );
    let data = reward_state.try_borrow_data()?;
    require!(
        data.len() >= REWARD_MINT_OFF + 32,
        AmmError::InvalidPoolSetup
    );
    require!(
        data[..8] == REWARD_STATE_DISCRIMINATOR
            && data[REWARD_VERSION_OFF] == REWARD_VERSION
            && data[REWARD_PHASE_OFF] == MIGRATION_PHASE_ACTIVE
            && data[REWARD_MINT_OFF..REWARD_MINT_OFF + 32] == base_mint.to_bytes(),
        AmmError::InvalidPoolSetup
    );
    Ok(())
}

fn validate_hook_meta_list(meta_list: &AccountInfo, base_vault: Pubkey) -> Result<()> {
    require!(
        meta_list.owner == &TRANSFER_HOOK_ID,
        AmmError::InvalidPoolSetup
    );
    let data = meta_list.try_borrow_data()?;
    let state = TlvStateBorrowed::unpack(&data).map_err(|_| AmmError::InvalidPoolSetup)?;
    let metas = ExtraAccountMetaList::unpack_with_tlv_state::<ExecuteInstruction>(&state)
        .map_err(|_| AmmError::InvalidPoolSetup)?;
    let metas = metas.data();
    require!(metas.len() == 6, AmmError::InvalidPoolSetup);
    require_meta(&metas[0], 0, base_vault.to_bytes(), false, false)?;
    require_meta(
        &metas[1],
        0,
        INSTRUCTIONS_SYSVAR_ID.to_bytes(),
        false,
        false,
    )?;
    require_meta(
        &metas[2],
        1,
        seed_config(&[
            Seed::Literal {
                bytes: VINTAGE_SEED.to_vec(),
            },
            Seed::AccountKey { index: 1 },
            Seed::AccountData {
                account_index: 0,
                data_index: 32,
                length: 32,
            },
        ])?,
        false,
        true,
    )?;
    require_meta(
        &metas[3],
        1,
        seed_config(&[
            Seed::Literal {
                bytes: VINTAGE_SEED.to_vec(),
            },
            Seed::AccountKey { index: 1 },
            Seed::AccountData {
                account_index: 2,
                data_index: 32,
                length: 32,
            },
        ])?,
        false,
        true,
    )?;
    require_meta(
        &metas[4],
        1,
        seed_config(&[
            Seed::Literal {
                bytes: REWARD_STATE_SEED.to_vec(),
            },
            Seed::AccountKey { index: 1 },
        ])?,
        false,
        true,
    )?;
    require_meta(
        &metas[5],
        1,
        seed_config(&[
            Seed::Literal {
                bytes: TRANSFER_INTENT_SEED.to_vec(),
            },
            Seed::AccountKey { index: 1 },
            Seed::AccountKey { index: 0 },
            Seed::AccountKey { index: 2 },
        ])?,
        false,
        true,
    )?;
    Ok(())
}

fn validate_receipt_mint(mint: &AccountInfo) -> Result<()> {
    require!(
        validate_receipt_mint_for_cleanup(mint)? == 1,
        AmmError::InvalidReceipt
    );
    Ok(())
}

fn validate_receipt_mint_for_cleanup(mint: &AccountInfo) -> Result<u64> {
    require!(
        mint.owner == &anchor_spl::token_2022::ID,
        AmmError::InvalidReceipt
    );
    let data = mint.try_borrow_data()?;
    let mint_state = StateWithExtensions::<spl_token_2022::state::Mint>::unpack(&data)?;
    let extension_types = mint_state.get_extension_types()?;
    require!(
        is_hook_only_mint(&extension_types) || is_hook_metadata_mint(&extension_types),
        AmmError::InvalidReceipt
    );
    if is_hook_metadata_mint(&extension_types) {
        let pointer = mint_state
            .get_extension::<metadata_pointer::MetadataPointer>()
            .map_err(|_| AmmError::InvalidReceipt)?;
        let pointer_authority: Option<Pubkey> = pointer.authority.into();
        let metadata_address: Option<Pubkey> = pointer.metadata_address.into();
        require!(pointer_authority.is_none(), AmmError::InvalidReceipt);
        require!(
            metadata_address == Some(mint.key()),
            AmmError::InvalidReceipt
        );
        let metadata = mint_state
            .get_variable_len_extension::<SplTokenMetadata>()
            .map_err(|_| AmmError::InvalidReceipt)?;
        let update_authority: Option<Pubkey> = metadata.update_authority.into();
        require!(update_authority.is_none(), AmmError::InvalidReceipt);
        require_keys_eq!(metadata.mint, mint.key(), AmmError::InvalidReceipt);
        require!(
            metadata.symbol == RECEIPT_METADATA_SYMBOL && metadata.uri == RECEIPT_METADATA_URI,
            AmmError::InvalidReceipt
        );
    }
    require!(mint_state.base.decimals == 0, AmmError::InvalidReceipt);
    require!(mint_state.base.supply <= 1, AmmError::InvalidReceipt);
    require!(
        mint_state.base.mint_authority.is_none(),
        AmmError::InvalidReceipt
    );
    require!(
        mint_state.base.freeze_authority.is_none(),
        AmmError::InvalidReceipt
    );
    require!(
        transfer_hook::get_program_id(&mint_state) == Some(TRANSFER_HOOK_ID),
        AmmError::InvalidReceipt
    );
    let hook = mint_state
        .get_extension::<transfer_hook::TransferHook>()
        .map_err(|_| AmmError::InvalidReceipt)?;
    let hook_authority: Option<Pubkey> = hook.authority.into();
    require!(hook_authority.is_none(), AmmError::InvalidReceipt);
    Ok(mint_state.base.supply)
}

fn token_2022_account_amount(account: &AccountInfo) -> Result<u64> {
    require!(
        account.owner == &anchor_spl::token_2022::ID,
        AmmError::InvalidTokenAccount
    );
    let data = account.try_borrow_data()?;
    let token_state = StateWithExtensions::<Token2022AccountState>::unpack(&data)?;
    Ok(token_state.base.amount)
}

fn seed_config(seeds: &[Seed]) -> Result<[u8; 32]> {
    Seed::pack_into_address_config(seeds).map_err(|_| AmmError::InvalidPoolSetup.into())
}

fn require_meta(
    meta: &spl_tlv_account_resolution::account::ExtraAccountMeta,
    discriminator: u8,
    address_config: [u8; 32],
    is_signer: bool,
    is_writable: bool,
) -> Result<()> {
    require!(
        meta.discriminator == discriminator
            && meta.address_config == address_config
            && bool::from(meta.is_signer) == is_signer
            && bool::from(meta.is_writable) == is_writable,
        AmmError::InvalidPoolSetup
    );
    Ok(())
}

fn require_active_seller_nft_position_matches_live_balance<'info>(
    remaining: &'info [AccountInfo<'info>],
    base_mint: Pubkey,
    seller: Pubkey,
    live_balance: u64,
) -> Result<()> {
    let position = find_active_seller_nft_position(remaining, base_mint, seller)?;
    let data = position.try_borrow_data()?;
    let share = u64::from_le_bytes(
        data[VP_SHARE_AMOUNT_OFF..VP_SHARE_AMOUNT_OFF + 8]
            .try_into()
            .unwrap(),
    );
    require!(share == live_balance, AmmError::ListingStale);
    Ok(())
}

fn find_active_seller_nft_position<'info>(
    remaining: &'info [AccountInfo<'info>],
    base_mint: Pubkey,
    seller: Pubkey,
) -> Result<&'info AccountInfo<'info>> {
    let expected_position = expected_vintage_position(base_mint, seller);
    for position in remaining {
        if position.key() != expected_position {
            continue;
        }
        if position.owner != &TRANSFER_HOOK_ID {
            continue;
        }
        let data = position.try_borrow_data()?;
        if data.len() > 114
            && data[8..40] == seller.to_bytes()
            && data[40..72] == base_mint.to_bytes()
            && data[114] == 1
        {
            return Ok(position);
        }
    }
    err!(AmmError::InvalidReceipt)
}

fn require_heirloom_live_balance(base_amount: u64, _mint_supply: u64) -> Result<()> {
    require!(
        base_amount > NFT_MINT_THRESHOLD_UNITS,
        AmmError::InvalidReceipt
    );
    Ok(())
}

fn constant_product_out(amount_in: u64, reserve_in: u64, reserve_out: u64) -> u64 {
    if amount_in == 0 || reserve_in == 0 || reserve_out == 0 {
        return 0;
    }
    let amount_in = amount_in as u128;
    let reserve_in = reserve_in as u128;
    let reserve_out = reserve_out as u128;
    (reserve_out.saturating_mul(amount_in) / reserve_in.saturating_add(amount_in)) as u64
}

struct BuyOutcome {
    base_out: u64,
    quote_reserve_after: u64,
    base_reserve_after: u64,
    mode_after: u8,
}

fn buy_outcome(pool: &Pool, quote_after_fee: u64, quote_to_pool: u64) -> Result<BuyOutcome> {
    let quote_reserve_after = pool
        .quote_reserve
        .checked_add(quote_to_pool)
        .ok_or(AmmError::MathOverflow)?;
    if pool.mode != AmmMode::Launch as u8 {
        let base_out = constant_product_out(quote_after_fee, pool.quote_reserve, pool.base_reserve);
        let base_reserve_after = pool
            .base_reserve
            .checked_sub(base_out)
            .ok_or(AmmError::InsufficientReserves)?;
        return Ok(BuyOutcome {
            base_out,
            quote_reserve_after,
            base_reserve_after,
            mode_after: pool.mode,
        });
    }

    let sold_units = launch_curve_sold_units(pool.base_reserve)?;
    let available_curve_units = LAUNCH_CURVE_TARGET_SOLD_UNITS
        .checked_sub(sold_units)
        .ok_or(AmmError::InsufficientReserves)?;
    let high_bound = pool.base_reserve.min(available_curve_units);
    let max_curve_cost = launch_curve_cost(sold_units, high_bound)?;
    if quote_after_fee <= max_curve_cost {
        let base_out = launch_curve_base_out(quote_after_fee, pool.base_reserve)?;
        let base_reserve_after = pool
            .base_reserve
            .checked_sub(base_out)
            .ok_or(AmmError::InsufficientReserves)?;
        let (base_reserve_after, mode_after) =
            launch_buy_final_state(quote_reserve_after, base_reserve_after);
        return Ok(BuyOutcome {
            base_out,
            quote_reserve_after,
            base_reserve_after,
            mode_after,
        });
    }

    let curve_gross_quote = gross_quote_for_curve_cost(max_curve_cost)?;
    let curve_quote_to_pool = quote_to_pool_after_protocol_fee(curve_gross_quote);
    let quote_reserve_after_curve = pool
        .quote_reserve
        .checked_add(curve_quote_to_pool)
        .ok_or(AmmError::MathOverflow)?;
    let base_reserve_after_curve = pool
        .base_reserve
        .checked_sub(high_bound)
        .ok_or(AmmError::InsufficientReserves)?;
    let mut post_base_reserve = post_graduation_base_reserve_for_quote(quote_reserve_after_curve)?;
    if post_base_reserve >= base_reserve_after_curve {
        post_base_reserve = base_reserve_after_curve;
    }
    require!(post_base_reserve > 0, AmmError::InsufficientReserves);

    let leftover_quote_after_fee = quote_after_fee.saturating_sub(max_curve_cost);
    let post_base_out = constant_product_out(
        leftover_quote_after_fee,
        quote_reserve_after_curve,
        post_base_reserve,
    );
    require!(
        post_base_out <= post_base_reserve,
        AmmError::InsufficientReserves
    );
    let base_out = high_bound
        .checked_add(post_base_out)
        .ok_or(AmmError::MathOverflow)?;
    let base_reserve_after = post_base_reserve
        .checked_sub(post_base_out)
        .ok_or(AmmError::InsufficientReserves)?;
    Ok(BuyOutcome {
        base_out,
        quote_reserve_after,
        base_reserve_after,
        mode_after: AmmMode::PostBonding as u8,
    })
}

fn launch_curve_sold_units(base_reserve: u64) -> Result<u64> {
    INITIAL_BASE_RESERVE
        .checked_sub(base_reserve)
        .ok_or_else(|| AmmError::MathOverflow.into())
}

fn launch_curve_scaled_integral(units: u64) -> Result<u128> {
    let units = units.min(LAUNCH_CURVE_TARGET_SOLD_UNITS);
    let first_units = units.min(LAUNCH_CURVE_SEGMENT_ONE_UNITS);
    let mut total = trapezoid_scaled_cost(
        first_units,
        LAUNCH_CURVE_START_PRICE_SCALED,
        LAUNCH_CURVE_MID_PRICE_SCALED,
        LAUNCH_CURVE_SEGMENT_ONE_UNITS,
    )?;
    if units > LAUNCH_CURVE_SEGMENT_ONE_UNITS {
        let second_units = units - LAUNCH_CURVE_SEGMENT_ONE_UNITS;
        total += trapezoid_scaled_cost(
            second_units,
            LAUNCH_CURVE_MID_PRICE_SCALED,
            LAUNCH_CURVE_END_PRICE_SCALED,
            LAUNCH_CURVE_TARGET_SOLD_UNITS - LAUNCH_CURVE_SEGMENT_ONE_UNITS,
        )?;
    }
    Ok(total)
}

fn trapezoid_scaled_cost(
    units: u64,
    start_price_scaled: u128,
    end_price_scaled: u128,
    segment_units: u64,
) -> Result<u128> {
    if units == 0 {
        return Ok(0);
    }
    let units_u128 = units as u128;
    let segment_units_u128 = segment_units as u128;
    let delta_price = end_price_scaled.saturating_sub(start_price_scaled);
    let end_at_units = start_price_scaled + (delta_price * units_u128) / segment_units_u128;
    let scaled = ((start_price_scaled + end_at_units) * units_u128) / 2;
    Ok(scaled)
}

fn launch_curve_cost(sold_units: u64, delta_units: u64) -> Result<u64> {
    require!(
        sold_units + delta_units <= LAUNCH_CURVE_TARGET_SOLD_UNITS,
        AmmError::InsufficientReserves
    );
    let start = launch_curve_scaled_integral(sold_units)?;
    let end = launch_curve_scaled_integral(sold_units + delta_units)?;
    let scaled_cost = end.saturating_sub(start);
    u64::try_from(scaled_cost.div_ceil(LAUNCH_CURVE_PRICE_SCALE))
        .map_err(|_| AmmError::MathOverflow.into())
}

fn launch_curve_base_out(quote_in: u64, base_reserve: u64) -> Result<u64> {
    if quote_in == 0 || base_reserve == 0 {
        return Ok(0);
    }
    let sold_units = launch_curve_sold_units(base_reserve)?;
    let available_curve_units = LAUNCH_CURVE_TARGET_SOLD_UNITS
        .checked_sub(sold_units)
        .ok_or(AmmError::InsufficientReserves)?;
    let high_bound = base_reserve.min(available_curve_units);
    let max_cost = launch_curve_cost(sold_units, high_bound)?;
    require!(quote_in <= max_cost, AmmError::InsufficientReserves);

    let mut low = 0u64;
    let mut high = high_bound;
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if launch_curve_cost(sold_units, mid)? <= quote_in {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    Ok(low)
}

fn launch_curve_base_out_capped(quote_in: u64, base_reserve: u64) -> Result<u64> {
    if quote_in == 0 || base_reserve == 0 {
        return Ok(0);
    }
    let sold_units = launch_curve_sold_units(base_reserve)?;
    let available_curve_units = LAUNCH_CURVE_TARGET_SOLD_UNITS
        .checked_sub(sold_units)
        .ok_or(AmmError::InsufficientReserves)?;
    let high_bound = base_reserve.min(available_curve_units);
    if high_bound == 0 {
        return Ok(0);
    }
    let max_cost = launch_curve_cost(sold_units, high_bound)?;
    if quote_in >= max_cost {
        return Ok(high_bound);
    }

    let mut low = 0u64;
    let mut high = high_bound;
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if launch_curve_cost(sold_units, mid)? <= quote_in {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    Ok(low)
}

fn launch_curve_quote_out(base_in: u64, base_reserve: u64) -> Result<u64> {
    if base_in == 0 {
        return Ok(0);
    }
    let sold_units = launch_curve_sold_units(base_reserve)?;
    require!(base_in <= sold_units, AmmError::InsufficientReserves);
    launch_curve_cost(sold_units.saturating_sub(base_in), base_in)
}

fn require_min_nft_sale_price(pool: &Pool, base_amount: u64, sale_lamports: u64) -> Result<()> {
    let minimum = min_nft_sale_price(pool, base_amount)?;
    require!(sale_lamports >= minimum, AmmError::SalePriceTooLow);
    Ok(())
}

fn require_nft_floor_observation_ready(pool: &Pool) -> Result<()> {
    if pool.mode == AmmMode::PostBonding as u8 {
        require!(
            pool.last_floor_lowering_swap_slot == 0
                || Clock::get()?.slot > pool.last_floor_lowering_swap_slot,
            AmmError::NftFloorObservationStale
        );
    }
    Ok(())
}

fn nft_sale_fee(sale_lamports: u64) -> Result<u64> {
    let fee = (sale_lamports as u128)
        .checked_mul(NFT_SALE_FEE_BPS as u128)
        .ok_or(AmmError::MathOverflow)?
        / BPS_DENOMINATOR as u128;
    u64::try_from(fee).map_err(|_| AmmError::MathOverflow.into())
}

fn nft_sale_buyback_base_out(pool: &Pool, fee: u64) -> Result<u64> {
    if fee == 0 || pool.base_reserve == 0 {
        return Ok(0);
    }
    if pool.mode == AmmMode::Launch as u8 {
        launch_curve_base_out_capped(fee, pool.base_reserve)
    } else {
        Ok(constant_product_out(
            fee,
            pool.quote_reserve,
            pool.base_reserve,
        ))
    }
}

fn burn_nft_fee_buyback_base<'info>(
    pool: &Pool,
    pool_key: Pubkey,
    base_hook_accounts: &[AccountInfo<'info>],
    base_mint: AccountInfo<'info>,
    amm_authority: AccountInfo<'info>,
    base_token_program: Pubkey,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let base_vault = base_hook_accounts
        .get(1)
        .ok_or_else(|| AmmError::MissingHookAccounts)?;
    require_keys_eq!(
        base_vault.key(),
        pool.base_vault,
        AmmError::InvalidTokenAccount
    );
    require!(base_vault.is_writable, AmmError::InvalidTokenAccount);
    require_keys_eq!(
        base_mint.key(),
        pool.base_mint,
        AmmError::InvalidTokenAccount
    );
    require!(base_mint.is_writable, AmmError::InvalidTokenAccount);
    let (expected_authority, _) =
        Pubkey::find_program_address(&[b"amm-authority", pool_key.as_ref()], &crate::ID);
    require_keys_eq!(
        amm_authority.key(),
        expected_authority,
        AmmError::InvalidTokenAccount
    );
    require_keys_eq!(
        base_token_program,
        anchor_spl::token_2022::ID,
        AmmError::InvalidTokenAccount
    );
    let bump = [pool.authority_bump];
    let signer_seeds: &[&[&[u8]]] = &[&[b"amm-authority", pool_key.as_ref(), &bump]];
    token_2022::burn_checked(
        CpiContext::new_with_signer(
            base_token_program,
            token_2022::BurnChecked {
                from: base_vault.to_account_info(),
                mint: base_mint,
                authority: amm_authority,
            },
            signer_seeds,
        ),
        amount,
        decimals,
    )?;
    Ok(())
}

fn min_nft_sale_price(pool: &Pool, base_amount: u64) -> Result<u64> {
    require!(base_amount > 0, AmmError::AmountIsZero);
    let value = if pool.mode == AmmMode::Launch as u8 {
        launch_curve_quote_out(base_amount, pool.base_reserve)? as u128
    } else {
        require!(pool.base_reserve > 0, AmmError::InsufficientReserves);
        (base_amount as u128 * pool.quote_reserve as u128) / pool.base_reserve as u128
    };
    let min_num = value * NFT_SALE_MIN_PRICE_BPS as u128;
    let value = (min_num + (BPS_DENOMINATOR as u128 - 1)) / BPS_DENOMINATOR as u128;
    u64::try_from(value).map_err(|_| AmmError::MathOverflow.into())
}

fn maybe_graduate(pool: &mut Pool) {
    if pool.mode == AmmMode::Launch as u8
        && launch_curve_sold_units(pool.base_reserve).unwrap_or(0) >= LAUNCH_CURVE_TARGET_SOLD_UNITS
    {
        if let Ok(post_base_reserve) = post_graduation_base_reserve_for_quote(pool.quote_reserve) {
            if post_base_reserve > 0 && post_base_reserve < pool.base_reserve {
                pool.base_reserve = post_base_reserve;
            }
        }
        pool.mode = AmmMode::PostBonding as u8;
    }
}

fn launch_buy_final_state(quote_reserve_after: u64, base_reserve_after: u64) -> (u64, u8) {
    if launch_curve_sold_units(base_reserve_after).unwrap_or(0) < LAUNCH_CURVE_TARGET_SOLD_UNITS {
        return (base_reserve_after, AmmMode::Launch as u8);
    }
    let mut final_base_reserve = base_reserve_after;
    if let Ok(post_base_reserve) = post_graduation_base_reserve_for_quote(quote_reserve_after) {
        if post_base_reserve > 0 && post_base_reserve < final_base_reserve {
            final_base_reserve = post_base_reserve;
        }
    }
    (final_base_reserve, AmmMode::PostBonding as u8)
}

fn post_graduation_base_reserve_for_quote(quote_reserve: u64) -> Result<u64> {
    let raw_units = (quote_reserve as u128)
        .checked_mul(LAUNCH_CURVE_PRICE_SCALE)
        .ok_or(AmmError::MathOverflow)?
        / LAUNCH_CURVE_END_PRICE_SCALED;
    u64::try_from(raw_units).map_err(|_| AmmError::MathOverflow.into())
}

fn quote_after_buy_fee(gross_quote: u64) -> u64 {
    gross_quote.saturating_sub(gross_quote.saturating_mul(BUY_FEE_BPS) / BPS_DENOMINATOR)
}

fn quote_to_pool_after_protocol_fee(gross_quote: u64) -> u64 {
    gross_quote.saturating_sub(gross_quote.saturating_mul(BUY_PROTOCOL_FEE_BPS) / BPS_DENOMINATOR)
}

fn gross_quote_for_curve_cost(curve_cost: u64) -> Result<u64> {
    if curve_cost == 0 {
        return Ok(0);
    }
    let fee_denominator = BPS_DENOMINATOR
        .checked_sub(BUY_FEE_BPS)
        .ok_or(AmmError::MathOverflow)?;
    let mut low = curve_cost;
    let high_u128 = ((curve_cost as u128)
        .checked_mul(BPS_DENOMINATOR as u128)
        .ok_or(AmmError::MathOverflow)?
        + fee_denominator as u128
        - 1)
        / fee_denominator as u128
        + 100;
    let mut high = u64::try_from(high_u128).map_err(|_| AmmError::MathOverflow)?;
    while quote_after_buy_fee(high) < curve_cost {
        high = high.checked_mul(2).ok_or(AmmError::MathOverflow)?;
    }
    while low < high {
        let mid = low + (high - low) / 2;
        if quote_after_buy_fee(mid) >= curve_cost {
            high = mid;
        } else {
            low = mid + 1;
        }
    }
    Ok(low)
}

#[derive(Accounts)]
pub struct InitializePool<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Pool::INIT_SPACE)]
    pub pool: Account<'info, Pool>,
    #[account(seeds = [b"amm-authority", pool.key().as_ref()], bump)]
    /// CHECK: PDA constrained by seeds.
    pub amm_authority: UncheckedAccount<'info>,
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(token::mint = base_mint, token::authority = amm_authority)]
    pub base_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(token::mint = quote_mint, token::authority = amm_authority)]
    pub quote_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(token::mint = quote_mint, token::authority = amm_authority)]
    pub reward_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        seeds = [EXTRA_ACCOUNT_META_SEED, base_mint.key().as_ref()],
        bump,
        seeds::program = TRANSFER_HOOK_ID
    )]
    /// CHECK: Hook-owned PDA constrained by seeds.
    pub extra_account_meta_list: UncheckedAccount<'info>,
    #[account(
        seeds = [REWARD_STATE_SEED, base_mint.key().as_ref()],
        bump,
        seeds::program = TRANSFER_HOOK_ID
    )]
    /// CHECK: Hook-owned PDA constrained by seeds.
    pub reward_state: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Swap<'info> {
    #[account(mut)]
    pub pool: Account<'info, Pool>,
    #[account(seeds = [b"amm-authority", pool.key().as_ref()], bump = pool.authority_bump)]
    /// CHECK: PDA constrained by seeds.
    pub amm_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, address = pool.base_mint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = pool.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, address = pool.base_vault)]
    pub base_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, address = pool.quote_vault)]
    pub quote_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, address = pool.reward_vault, token::mint = quote_mint, token::authority = amm_authority)]
    pub reward_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = base_mint, token::authority = user)]
    pub user_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = quote_mint, token::authority = user)]
    pub user_quote: Box<InterfaceAccount<'info, TokenAccount>>,
    pub base_token_program: Interface<'info, TokenInterface>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeReceiptRegistry<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub owner: Signer<'info>,
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    pub receipt_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(token::mint = base_mint, token::authority = owner)]
    pub owner_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(token::mint = receipt_mint, token::authority = owner)]
    pub owner_receipt: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init,
        seeds = [b"receipt", base_mint.key().as_ref(), receipt_mint.key().as_ref()],
        bump,
        payer = payer,
        space = 8 + NftReceipt::INIT_SPACE
    )]
    pub receipt: Box<Account<'info, NftReceipt>>,
    #[account(
        init_if_needed,
        seeds = [b"receipt-owner", base_mint.key().as_ref(), owner.key().as_ref()],
        bump,
        payer = payer,
        space = 8 + NftReceiptOwner::INIT_SPACE
    )]
    pub owner_receipt_index: Account<'info, NftReceiptOwner>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeReceiptHost<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub owner: Signer<'info>,
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        init,
        seeds = [b"receipt-owner", base_mint.key().as_ref(), owner.key().as_ref()],
        bump,
        payer = payer,
        space = 8 + NftReceiptOwner::INIT_SPACE
    )]
    pub owner_receipt_index: Account<'info, NftReceiptOwner>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteNftSale<'info> {
    #[account(mut)]
    pub pool: Account<'info, Pool>,
    pub buyer: Signer<'info>,
    pub seller: Signer<'info>,
    #[account(mut, address = pool.base_mint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    pub receipt_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        seeds = [b"receipt", base_mint.key().as_ref(), receipt_mint.key().as_ref()],
        bump,
        constraint = receipt.current_owner == seller.key() @ AmmError::InvalidReceipt
    )]
    pub receipt: Account<'info, NftReceipt>,
    #[account(
        mut,
        seeds = [b"receipt-owner", base_mint.key().as_ref(), seller.key().as_ref()],
        bump,
        constraint = seller_receipt_index.owner == seller.key() @ AmmError::InvalidReceipt
    )]
    pub seller_receipt_index: Box<Account<'info, NftReceiptOwner>>,
    #[account(
        mut,
        seeds = [b"receipt-owner", base_mint.key().as_ref(), buyer.key().as_ref()],
        bump,
        constraint = buyer_receipt_index.owner == buyer.key() @ AmmError::InvalidReceipt
    )]
    pub buyer_receipt_index: Box<Account<'info, NftReceiptOwner>>,
    #[account(mut, address = pool.quote_vault)]
    pub quote_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = base_mint, token::authority = buyer)]
    pub buyer_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = base_mint, token::authority = seller)]
    pub seller_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = buyer_quote.mint == NATIVE_MINT_ID @ AmmError::InvalidTokenAccount,
        constraint = buyer_quote.owner == buyer.key() @ AmmError::InvalidTokenAccount
    )]
    pub buyer_quote: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = seller_quote.mint == NATIVE_MINT_ID @ AmmError::InvalidTokenAccount,
        constraint = seller_quote.owner == seller.key() @ AmmError::InvalidTokenAccount
    )]
    pub seller_quote: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = receipt_mint, token::authority = seller)]
    pub seller_receipt: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = receipt_mint, token::authority = buyer)]
    pub buyer_receipt: Box<InterfaceAccount<'info, TokenAccount>>,
    pub base_token_program: Interface<'info, TokenInterface>,
    #[account(seeds = [b"amm-authority", pool.key().as_ref()], bump = pool.authority_bump)]
    /// CHECK: PDA constrained by seeds.
    pub amm_authority: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CreateListing<'info> {
    #[account(mut)]
    pub pool: Account<'info, Pool>,
    #[account(seeds = [b"amm-authority", pool.key().as_ref()], bump = pool.authority_bump)]
    /// CHECK: PDA constrained by seeds.
    pub amm_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub seller: Signer<'info>,
    #[account(mut, address = pool.base_mint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    pub receipt_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        seeds = [b"receipt", base_mint.key().as_ref(), receipt_mint.key().as_ref()],
        bump,
        constraint = receipt.current_owner == seller.key() @ AmmError::InvalidReceipt
    )]
    pub receipt: Box<Account<'info, NftReceipt>>,
    #[account(
        seeds = [b"receipt-owner", base_mint.key().as_ref(), seller.key().as_ref()],
        bump,
        constraint = seller_receipt_index.owner == seller.key() @ AmmError::InvalidReceipt
    )]
    pub seller_receipt_index: Box<Account<'info, NftReceiptOwner>>,
    #[account(mut, token::mint = base_mint, token::authority = seller)]
    pub seller_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = receipt_mint, token::authority = seller)]
    pub seller_receipt: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init,
        seeds = [b"listing", pool.key().as_ref(), receipt_mint.key().as_ref(), seller.key().as_ref()],
        bump,
        payer = seller,
        space = 8 + NftListing::INIT_SPACE
    )]
    pub listing: Box<Account<'info, NftListing>>,
    pub base_token_program: Interface<'info, TokenInterface>,
    pub receipt_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelListing<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    #[account(mut, has_one = seller, close = seller)]
    pub listing: Box<Account<'info, NftListing>>,
    #[account(address = listing.base_mint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = listing.receipt_mint)]
    pub receipt_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, address = listing.seller_base, token::mint = base_mint, token::authority = seller)]
    pub seller_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, address = listing.seller_receipt, token::mint = receipt_mint, token::authority = seller)]
    pub seller_receipt: Box<InterfaceAccount<'info, TokenAccount>>,
    pub base_token_program: Interface<'info, TokenInterface>,
    pub receipt_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct BuyListing<'info> {
    #[account(mut)]
    pub pool: Account<'info, Pool>,
    #[account(seeds = [b"amm-authority", pool.key().as_ref()], bump = pool.authority_bump)]
    /// CHECK: PDA constrained by seeds.
    pub amm_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut)]
    /// CHECK: Seller identity is bound by listing and receipt-owner PDA constraints.
    pub seller: UncheckedAccount<'info>,
    #[account(mut, address = pool.base_mint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    pub receipt_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        seeds = [b"receipt", base_mint.key().as_ref(), receipt_mint.key().as_ref()],
        bump
    )]
    pub receipt: Box<Account<'info, NftReceipt>>,
    #[account(
        mut,
        seeds = [b"receipt-owner", base_mint.key().as_ref(), seller.key().as_ref()],
        bump,
        constraint = seller_receipt_index.owner == seller.key() @ AmmError::InvalidReceipt
    )]
    pub seller_receipt_index: Box<Account<'info, NftReceiptOwner>>,
    #[account(
        mut,
        seeds = [b"receipt-owner", base_mint.key().as_ref(), buyer.key().as_ref()],
        bump,
        constraint = buyer_receipt_index.owner == buyer.key() @ AmmError::InvalidReceipt
    )]
    pub buyer_receipt_index: Box<Account<'info, NftReceiptOwner>>,
    #[account(
        mut,
        seeds = [b"listing", pool.key().as_ref(), receipt_mint.key().as_ref(), seller.key().as_ref()],
        bump,
        constraint = listing.active @ AmmError::ListingInactive,
        close = seller
    )]
    pub listing: Box<Account<'info, NftListing>>,
    #[account(mut, address = pool.quote_vault)]
    pub quote_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = base_mint, token::authority = seller)]
    pub seller_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = base_mint, token::authority = buyer)]
    pub buyer_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = receipt_mint, token::authority = seller)]
    pub seller_receipt: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = receipt_mint, token::authority = buyer)]
    pub buyer_receipt: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = buyer_quote.mint == NATIVE_MINT_ID @ AmmError::InvalidTokenAccount,
        constraint = buyer_quote.owner == buyer.key() @ AmmError::InvalidTokenAccount
    )]
    pub buyer_quote: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = seller_quote.mint == NATIVE_MINT_ID @ AmmError::InvalidTokenAccount,
        constraint = seller_quote.owner == seller.key() @ AmmError::InvalidTokenAccount
    )]
    pub seller_quote: Box<InterfaceAccount<'info, TokenAccount>>,
    pub base_token_program: Interface<'info, TokenInterface>,
    pub quote_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct ClaimReward<'info> {
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [b"amm-authority", pool.key().as_ref()], bump = pool.authority_bump)]
    /// CHECK: PDA constrained by seeds.
    pub amm_authority: UncheckedAccount<'info>,
    #[account(address = pool.base_mint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = pool.quote_mint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, address = pool.reward_vault)]
    pub reward_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: Holder identity is bound by token account authority and PDA seeds.
    pub holder: UncheckedAccount<'info>,
    #[account(token::mint = base_mint, token::authority = holder)]
    pub holder_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = quote_mint, token::authority = holder)]
    pub holder_quote: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = TRANSFER_HOOK_ID)]
    /// CHECK: Address constrained to transfer-hook program id.
    pub transfer_hook_program: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [REWARD_STATE_SEED, base_mint.key().as_ref()],
        bump,
        seeds::program = TRANSFER_HOOK_ID
    )]
    /// CHECK: Hook-owned PDA constrained by seeds and validated before payout.
    pub reward_state: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [VINTAGE_SEED, base_mint.key().as_ref(), holder.key().as_ref()],
        bump,
        seeds::program = TRANSFER_HOOK_ID
    )]
    /// CHECK: Hook-owned PDA constrained by seeds and validated before payout.
    pub vintage_position: UncheckedAccount<'info>,
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    /// CHECK: Address constrained to instructions sysvar.
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub quote_token_program: Interface<'info, TokenInterface>,
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub authority_bump: u8,
    pub mode: u8,
    pub base_mint: Pubkey,
    pub quote_mint: Pubkey,
    pub base_vault: Pubkey,
    pub quote_vault: Pubkey,
    pub reward_vault: Pubkey,
    pub quote_reserve: u64,
    pub base_reserve: u64,
    pub nft_sale_fee_collected: u64,
    pub last_floor_lowering_swap_slot: u64,
}

#[account]
#[derive(InitSpace)]
pub struct NftReceipt {
    pub base_mint: Pubkey,
    pub receipt_mint: Pubkey,
    pub current_owner: Pubkey,
    pub active: bool,
}

#[account]
#[derive(InitSpace)]
pub struct NftReceiptOwner {
    pub base_mint: Pubkey,
    pub owner: Pubkey,
    pub receipt_mint: Pubkey,
    pub active: bool,
}

#[account]
#[derive(InitSpace)]
pub struct NftReceiptCounter {
    pub base_mint: Pubkey,
    pub owner: Pubkey,
    pub next_generation: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct TradeState {
    pub base_mint: Pubkey,
    pub owner: Pubkey,
    pub last_activity_slot: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct NftListing {
    pub pool: Pubkey,
    pub base_mint: Pubkey,
    pub receipt_mint: Pubkey,
    pub receipt: Pubkey,
    pub seller: Pubkey,
    pub seller_base: Pubkey,
    pub seller_receipt: Pubkey,
    pub price_lamports: u64,
    pub base_amount_snapshot: u64,
    pub origin_slot_snapshot: u64,
    pub listed_slot: u64,
    pub active: bool,
}

#[repr(u8)]
pub enum AmmMode {
    Launch = 0,
    PostBonding = 1,
}

#[error_code]
pub enum AmmError {
    #[msg("Amount is zero")]
    AmountIsZero,
    #[msg("Slippage exceeded")]
    Slippage,
    #[msg("Missing reward release accounts")]
    MissingRewardAccounts,
    #[msg("Missing transfer-hook accounts")]
    MissingHookAccounts,
    #[msg("Missing deterministic receipt accounts")]
    MissingReceiptAccounts,
    #[msg("Invalid or stale NFT receipt")]
    InvalidReceipt,
    #[msg("Seller does not hold the receipt NFT")]
    ReceiptNotHeld,
    #[msg("Buyer receipt account is not empty")]
    ReceiptDestinationOccupied,
    #[msg("NFT listing is inactive")]
    ListingInactive,
    #[msg("NFT listing no longer matches the seller base balance")]
    ListingStale,
    #[msg("No reward owed for this position")]
    NoRewardOwed,
    #[msg("Internally tracked reserves are insufficient for this swap")]
    InsufficientReserves,
    #[msg("Token account must be the canonical associated token account")]
    InvalidTokenAccount,
    #[msg("Pool setup is missing the required hook or reward configuration")]
    InvalidPoolSetup,
    #[msg("AMM math overflow")]
    MathOverflow,
    #[msg("HeirloomNFT rail sale price is below the pool-price floor")]
    SalePriceTooLow,
    #[msg("NFT floor cannot be used in the same slot as the last post-bonding BASE sell")]
    NftFloorObservationStale,
    #[msg("Manual receipt registry is disabled")]
    ManualReceiptRegistryDisabled,
    #[msg("Missing short-term trade tax state account")]
    MissingTradeState,
    #[msg("Invalid short-term trade tax state account")]
    InvalidTradeState,
}
