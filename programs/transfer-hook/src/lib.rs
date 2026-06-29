use std::cell::RefMut;

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::Instruction, program::invoke, program::set_return_data, system_instruction,
};
use anchor_spl::{
    associated_token::{get_associated_token_address_with_program_id, AssociatedToken},
    token_2022::{
        spl_token_2022::{
            extension::{
                transfer_hook::TransferHookAccount, BaseStateWithExtensionsMut,
                PodStateWithExtensionsMut,
            },
            pod::PodAccount,
        },
        Token2022,
    },
    token_2022_extensions::spl_pod::optional_keys::OptionalNonZeroPubkey,
    token_interface::{
        get_mint_extension_data,
        spl_token_2022::extension::transfer_hook::TransferHook as MintTransferHook, Mint,
        TokenAccount,
    },
};
use solana_instructions_sysvar::{
    load_current_index_checked, load_instruction_at_checked, ID as INSTRUCTIONS_SYSVAR_ID,
};
use spl_tlv_account_resolution::{
    account::ExtraAccountMeta, seeds::Seed, solana_pubkey::Pubkey as TlvPubkey,
    state::ExtraAccountMetaList,
};
use spl_transfer_hook_interface::instruction::ExecuteInstruction;

mod uint_types {
    use uint::construct_uint;

    construct_uint! {
        pub struct U256(4);
    }
}
use uint_types::U256;

declare_id!("De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r");
const VINTAGE_POSITION_LEN: usize = 8 + 32 + 32 + 8 + 1;
const VINTAGE_POSITION_FULL_LEN: usize = VINTAGE_POSITION_LEN + 16 + 1 + 8 + 8;
const VP_REWARD_DEBT_OFF: usize = 81;
const VP_RECORDED_TIER_OFF: usize = 97;
const VP_REWARD_CREDITED_OFF: usize = 98;
const VP_SHARE_AMOUNT_OFF: usize = 106;
const VP_NFT_MODE_OFF: usize = 114;
const VP_LIFETIME_EARNED_OFF: usize = 115;
const NFT_POSITION_CORE_LEN: usize = VINTAGE_POSITION_FULL_LEN + 1;
const NFT_POSITION_LEN: usize = NFT_POSITION_CORE_LEN + 8;
const NFT_MINT_THRESHOLD_UNITS: u64 = 100_000_000_000;
const OLD_N_TIERS: usize = 50;
const ACC_SCALE: u128 = 1_000_000_000_000;
const REWARD_STATE_SEED: &[u8] = b"reward";
const REWARD_STATE_DISCRIMINATOR: [u8; 8] = [86, 245, 149, 170, 90, 108, 31, 251];
const REWARD_VERSION: u8 = 1;
const MIGRATION_PHASE_UNINITIALIZED: u8 = 0;
const MIGRATION_PHASE_ACTIVE: u8 = 2;
const ACTIVE_COHORT_SENTINEL: u8 = 254;
const MATURED_SENTINEL: u8 = 255;
const SLOTS_PER_DAY: u64 = 216_000;
const COHORT_BUCKETS: usize = 366;
const FOLD_SNAPSHOT_BUCKETS: usize = 4 * COHORT_BUCKETS;
const MATURITY_DAYS: u64 = 365;
const EMPTY_DAY: u64 = u64::MAX;
const REWARD_RATE_SHIFT: usize = 26;
const DAY_WEIGHT_X1E6: [u64; COHORT_BUCKETS] = [
    1_000_000, 1_693_865, 2_361_854, 3_005_826, 3_627_450, 4_228_224, 4_809_501, 5_372_508,
    5_918_358, 6_448_066, 6_962_559, 7_462_687, 7_949_231, 8_422_908, 8_884_382, 9_334_266,
    9_773_128, 10_201_495, 10_619_857, 11_028_671, 11_428_363, 11_819_332, 12_201_949, 12_576_565,
    12_943_506, 13_303_082, 13_655_582, 14_001_279, 14_340_431, 14_673_281, 15_000_060, 15_320_983,
    15_636_259, 15_946_081, 16_250_636, 16_550_099, 16_844_639, 17_134_414, 17_419_575, 17_700_269,
    17_976_632, 18_248_796, 18_516_887, 18_781_025, 19_041_324, 19_297_895, 19_550_844, 19_800_270,
    20_046_271, 20_288_939, 20_528_364, 20_764_631, 20_997_822, 21_228_017, 21_455_291, 21_679_718,
    21_901_368, 22_120_309, 22_336_606, 22_550_322, 22_761_519, 22_970_255, 23_176_587, 23_380_569,
    23_582_254, 23_781_694, 23_978_938, 24_174_034, 24_367_028, 24_557_965, 24_746_888, 24_933_839,
    25_118_860, 25_301_989, 25_483_265, 25_662_724, 25_840_404, 26_016_339, 26_190_562, 26_363_108,
    26_534_007, 26_703_291, 26_870_991, 27_037_135, 27_201_752, 27_364_870, 27_526_517, 27_686_717,
    27_845_498, 28_002_884, 28_158_899, 28_313_567, 28_466_911, 28_618_953, 28_769_716, 28_919_221,
    29_067_488, 29_214_538, 29_360_391, 29_505_065, 29_648_581, 29_790_956, 29_932_208, 30_072_356,
    30_211_415, 30_349_403, 30_486_337, 30_622_231, 30_757_103, 30_890_966, 31_023_837, 31_155_729,
    31_286_657, 31_416_636, 31_545_678, 31_673_797, 31_801_006, 31_927_319, 32_052_747, 32_177_302,
    32_300_998, 32_423_845, 32_545_856, 32_667_041, 32_787_412, 32_906_980, 33_025_755, 33_143_747,
    33_260_967, 33_377_426, 33_493_132, 33_608_095, 33_722_325, 33_835_832, 33_948_624, 34_060_710,
    34_172_099, 34_282_800, 34_392_821, 34_502_170, 34_610_856, 34_718_886, 34_826_269, 34_933_012,
    35_039_123, 35_144_608, 35_249_477, 35_353_734, 35_457_389, 35_560_447, 35_662_916, 35_764_802,
    35_866_112, 35_966_852, 36_067_029, 36_166_648, 36_265_717, 36_364_241, 36_462_226, 36_559_677,
    36_656_602, 36_753_005, 36_848_892, 36_944_268, 37_039_139, 37_133_511, 37_227_388, 37_320_775,
    37_413_678, 37_506_102, 37_598_052, 37_689_532, 37_780_547, 37_871_102, 37_961_201, 38_050_850,
    38_140_052, 38_228_812, 38_317_135, 38_405_024, 38_492_484, 38_579_519, 38_666_134, 38_752_331,
    38_838_116, 38_923_492, 39_008_463, 39_093_033, 39_177_205, 39_260_984, 39_344_373, 39_427_375,
    39_509_995, 39_592_235, 39_674_100, 39_755_592, 39_836_715, 39_917_472, 39_997_867, 40_077_903,
    40_157_582, 40_236_909, 40_315_886, 40_394_517, 40_472_804, 40_550_750, 40_628_358, 40_705_632,
    40_782_574, 40_859_186, 40_935_473, 41_011_436, 41_087_078, 41_162_402, 41_237_411, 41_312_107,
    41_386_492, 41_460_570, 41_534_344, 41_607_814, 41_680_984, 41_753_857, 41_826_435, 41_898_719,
    41_970_713, 42_042_419, 42_113_839, 42_184_976, 42_255_831, 42_326_407, 42_396_706, 42_466_730,
    42_536_482, 42_605_962, 42_675_175, 42_744_121, 42_812_803, 42_881_222, 42_949_381, 43_017_282,
    43_084_927, 43_152_316, 43_219_454, 43_286_340, 43_352_978, 43_419_369, 43_485_515, 43_551_417,
    43_617_078, 43_682_499, 43_747_682, 43_812_628, 43_877_340, 43_941_819, 44_006_067, 44_070_086,
    44_133_876, 44_197_440, 44_260_779, 44_323_895, 44_386_789, 44_449_463, 44_511_919, 44_574_158,
    44_636_181, 44_697_991, 44_759_588, 44_820_973, 44_882_149, 44_943_117, 45_003_878, 45_064_434,
    45_124_786, 45_184_935, 45_244_882, 45_304_630, 45_364_179, 45_423_531, 45_482_687, 45_541_648,
    45_600_416, 45_658_991, 45_717_376, 45_775_571, 45_833_577, 45_891_397, 45_949_030, 46_006_478,
    46_063_743, 46_120_826, 46_177_727, 46_234_447, 46_290_989, 46_347_353, 46_403_540, 46_459_552,
    46_515_388, 46_571_052, 46_626_543, 46_681_862, 46_737_012, 46_791_991, 46_846_803, 46_901_448,
    46_955_926, 47_010_239, 47_064_388, 47_118_374, 47_172_198, 47_225_860, 47_279_362, 47_332_705,
    47_385_889, 47_438_916, 47_491_787, 47_544_502, 47_597_062, 47_649_468, 47_701_722, 47_753_824,
    47_805_774, 47_857_574, 47_909_225, 47_960_728, 48_012_083, 48_063_291, 48_114_353, 48_165_269,
    48_216_042, 48_266_671, 48_317_157, 48_367_502, 48_417_705, 48_467_768, 48_517_692, 48_567_477,
    48_617_124, 48_666_633, 48_716_006, 48_765_244, 48_814_346, 48_863_315, 48_912_149, 48_960_851,
    49_009_421, 49_057_860, 49_106_168, 49_154_346, 49_202_395, 49_250_315, 49_298_108, 49_345_773,
    49_393_312, 49_440_725, 49_488_013, 49_535_176, 49_582_215, 49_629_132, 49_675_925, 49_722_597,
    49_769_148, 49_815_578, 49_861_887, 49_908_078, 49_954_150, 50_000_000,
];
const REWARD_VERSION_OFF: usize = 8;
const REWARD_PHASE_OFF: usize = 9;
const REWARD_BUMP_OFF: usize = 10;
const REWARD_MINT_OFF: usize = 16;
const REWARD_VAULT_OFF: usize = 48;
const REWARD_MATURED_ACC_OFF: usize = 64;
const REWARD_MATURED_SHARES_OFF: usize = 80;
const REWARD_COHORT_ACC_OFF: usize = 96;
const REWARD_COHORT_SHARES_OFF: usize = REWARD_COHORT_ACC_OFF + 16 * COHORT_BUCKETS;
const REWARD_COHORT_START_DAY_OFF: usize = REWARD_COHORT_SHARES_OFF + 8 * COHORT_BUCKETS;
const REWARD_FOLD_MATURED_ACC_OFF: usize = REWARD_COHORT_START_DAY_OFF + 8 * COHORT_BUCKETS;
const REWARD_FOLD_COHORT_ACC_OFF: usize = REWARD_FOLD_MATURED_ACC_OFF + 16 * FOLD_SNAPSHOT_BUCKETS;
const REWARD_FOLD_DAY_OFF: usize = REWARD_FOLD_COHORT_ACC_OFF + 16 * FOLD_SNAPSHOT_BUCKETS;
const REWARD_LEGACY_ACC_OFF: usize = REWARD_FOLD_DAY_OFF + 8 * FOLD_SNAPSHOT_BUCKETS;
const REWARD_STATE_LEN: usize = REWARD_LEGACY_ACC_OFF + 16 * OLD_N_TIERS;
const REWARD_STATE_INITIAL_LEN: usize = 10_240;
const REWARD_STATE_REALLOC_CHUNK: usize = 10_240;
const TRANSFER_INTENT_SEED: &[u8] = b"transfer-intent";
const TRANSFER_INTENT_LEN: usize = 8 + 32 * 4 + 8 * 3 + 1 + 1 + 1;
const TRANSFER_INTENT_MINT_OFF: usize = 8;
const TRANSFER_INTENT_SOURCE_TOKEN_OFF: usize = TRANSFER_INTENT_MINT_OFF + 32;
const TRANSFER_INTENT_DESTINATION_TOKEN_OFF: usize = TRANSFER_INTENT_SOURCE_TOKEN_OFF + 32;
const TRANSFER_INTENT_POOL_OFF: usize = TRANSFER_INTENT_DESTINATION_TOKEN_OFF + 32;
const TRANSFER_INTENT_AMOUNT_OFF: usize = TRANSFER_INTENT_POOL_OFF + 32;
const TRANSFER_INTENT_REWARD_AMOUNT_OFF: usize = TRANSFER_INTENT_AMOUNT_OFF + 8;
const TRANSFER_INTENT_SLOT_OFF: usize = TRANSFER_INTENT_REWARD_AMOUNT_OFF + 8;
const TRANSFER_INTENT_TRANSFER_CONSUMED_OFF: usize = TRANSFER_INTENT_SLOT_OFF + 8;
const TRANSFER_INTENT_REWARD_CONSUMED_OFF: usize = TRANSFER_INTENT_TRANSFER_CONSUMED_OFF + 1;
const HEIRLOOM_AMM_ID: Pubkey = pubkey!("CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom");
const EXECUTE_NFT_SALE_DISCRIMINATOR: [u8; 8] = [93, 120, 2, 120, 130, 96, 102, 151];
const BUY_LISTING_DISCRIMINATOR: [u8; 8] = [115, 149, 42, 108, 44, 49, 140, 153];
const AMM_CLAIM_REWARD_DISCRIMINATOR: [u8; 8] = [149, 95, 181, 242, 94, 90, 158, 162];

#[error_code]
pub enum TransferError {
    #[msg("The token is not currently transferring")]
    IsNotCurrentlyTransferring,
    #[msg("Destination must be the AMM base vault or authorized sale rail")]
    DestinationNotAllowed,
    #[msg("Wallet balance is below the fixed 100,000 HEIR NFT mint threshold")]
    BelowMintThreshold,
    #[msg("Position is not an NFT position")]
    NotNftPosition,
    #[msg("NFT position is already active; sell to forfeit before re-minting")]
    AlreadyMinted,
    #[msg("Position has no payable reward")]
    NoRewardOwed,
    #[msg("Quote reward operation must carry a consumed HeirloomAMM transfer intent")]
    QuoteRewardNotSwap,
    #[msg("Extra account meta list initializer must be the mint transfer-hook authority")]
    HookMetaAuthorityMismatch,
    #[msg("Mint transfer-hook program id must match this hook program")]
    HookProgramMismatch,
    #[msg("Reward math overflow")]
    RewardMathOverflow,
    #[msg("Invalid HeirloomAMM transfer intent")]
    InvalidTransferIntent,
    #[msg("Invalid reward state account")]
    InvalidRewardState,
    #[msg("Reward state is migrating or not yet migrated")]
    RewardStateMigrating,
    #[msg("Reward state migration is invalid or incomplete")]
    InvalidRewardMigration,
}

#[program]
pub mod transfer_hook {
    use super::*;

    #[instruction(discriminator = [43, 34, 13, 49, 167, 88, 235, 235])]
    pub fn initialize_extra_account_meta_list(
        ctx: Context<InitializeExtraAccountMetaList>,
        base_vault: Pubkey,
        treasury_token_account: Pubkey,
    ) -> Result<()> {
        require_mint_hook_authority(
            &ctx.accounts.mint.to_account_info(),
            &ctx.accounts.payer.key(),
        )?;
        let extra_account_metas = InitializeExtraAccountMetaList::extra_account_metas(
            base_vault,
            treasury_token_account,
        )?;
        ExtraAccountMetaList::init::<ExecuteInstruction>(
            &mut ctx.accounts.extra_account_meta_list.try_borrow_mut_data()?,
            &extra_account_metas,
        )
        .map_err(|_| ProgramError::InvalidAccountData)?;

        Ok(())
    }

    #[instruction(discriminator = [105, 37, 101, 197, 75, 251, 102, 26])]
    pub fn transfer_hook(ctx: Context<TransferHook>, amount: u64) -> Result<()> {
        check_is_transferring(&ctx)?;

        let receipt_like_mint = ctx.accounts.mint.decimals == 0
            && ctx.accounts.mint.supply == 1
            && ctx.accounts.base_vault.key() == anchor_lang::system_program::ID;
        if receipt_like_mint {
            require!(
                amount == 1 && current_instruction_is_amm_receipt_sale(&ctx)?,
                TransferError::DestinationNotAllowed
            );
            msg!("HeirloomNFT transfer authorized by HeirloomAMM sale/listing rail");
            return Ok(());
        }

        let slot = Clock::get()?.slot;
        let base_vault = ctx.accounts.base_vault.key();
        let source = ctx.accounts.source_token.key();
        let destination = ctx.accounts.destination_token.key();
        let mut reward_fee: u64 = 0;
        let mut co_transfer = false;

        if source == base_vault {
            msg!(
                "Buy/inflow from base vault to {}",
                ctx.accounts.destination_token.owner
            );
        } else {
            let reward_mode =
                ctx.remaining_accounts.len() >= 3 && ctx.remaining_accounts[2].owner == &crate::ID;
            let dest_allowed = destination == base_vault;
            co_transfer = !dest_allowed
                && reward_mode
                && current_instruction_is_amm_position_sale(&ctx)?
                && ctx.accounts.source_token.owner != ctx.accounts.destination_token.owner
                && ctx.accounts.source_token.amount == 0
                && ctx.accounts.destination_token.amount >= amount
                && ctx.accounts.destination_token.amount > NFT_MINT_THRESHOLD_UNITS
                && source_has_active_nft(&ctx)
                && dest_is_clean_host(&ctx);

            if !dest_allowed && !co_transfer {
                msg!(
                    "Rejected transfer to {}; only AMM vault or sale rail allowed",
                    destination
                );
                return err!(TransferError::DestinationNotAllowed);
            }

            if co_transfer {
                msg!(
                    "HeirloomNFT-bound atomic co-transfer allowed: whole balance + age carry to {}",
                    ctx.accounts.destination_token.owner
                );
            } else {
                if let Some(intent_reward_fee) = consume_transfer_intent(&ctx, amount, slot)? {
                    reward_fee = intent_reward_fee;
                    msg!(
                        "HeirloomAMM sell allowed for {}; quote-side rewards handled by AMM",
                        ctx.accounts.owner.key()
                    );
                } else {
                    msg!("Rejected transfer to base vault outside HeirloomAMM swap");
                    return err!(TransferError::DestinationNotAllowed);
                }
            }
        }
        apply_rewards(&ctx, slot, amount, reward_fee, co_transfer)?;

        Ok(())
    }

    pub fn initialize_vintage_position(ctx: Context<InitializeVintagePosition>) -> Result<()> {
        let slot = Clock::get()?.slot;
        let vintage_position = &mut ctx.accounts.vintage_position;
        vintage_position.owner = ctx.accounts.owner.key();
        vintage_position.mint = ctx.accounts.mint.key();
        vintage_position.vintage_start_slot = slot;
        vintage_position.bump = ctx.bumps.vintage_position;
        vintage_position.reward_debt = 0;
        vintage_position.recorded_tier = ACTIVE_COHORT_SENTINEL;
        vintage_position.reward_credited = 0;
        vintage_position.share_amount = 0;
        vintage_position.nft_mode = 0;
        vintage_position.lifetime_earned = 0;
        msg!(
            "Initialized vintage position for {} at slot {}",
            vintage_position.owner,
            slot
        );
        Ok(())
    }
    pub fn initialize_nft_position(ctx: Context<InitializeNftPosition>) -> Result<()> {
        let mint = ctx.accounts.mint.key();
        require_base_ata(
            &ctx.accounts.owner_token_account.to_account_info(),
            ctx.accounts.owner.key(),
            mint,
        )?;
        let threshold = NFT_MINT_THRESHOLD_UNITS;
        require!(
            ctx.accounts.owner_token_account.amount > threshold,
            TransferError::BelowMintThreshold
        );
        let slot = Clock::get()?.slot;
        let mut rs_data = ctx.accounts.reward_state.try_borrow_mut_data()?;
        require_new_reward_state(&rs_data, mint, true)?;
        let (reward_debt, recorded_tier) = reward_add_share(
            &mut rs_data,
            slot,
            slot,
            ctx.accounts.owner_token_account.amount,
        )?;
        {
            let vintage_position = &mut ctx.accounts.vintage_position;
            vintage_position.owner = ctx.accounts.owner.key();
            vintage_position.mint = ctx.accounts.mint.key();
            vintage_position.vintage_start_slot = slot;
            vintage_position.bump = ctx.bumps.vintage_position;
            vintage_position.reward_debt = reward_debt;
            vintage_position.recorded_tier = recorded_tier;
            vintage_position.reward_credited = 0;
            vintage_position.share_amount = ctx.accounts.owner_token_account.amount;
            vintage_position.nft_mode = 1;
            vintage_position.lifetime_earned = 0;
        }
        msg!(
            "Minted NFT position for {} at slot {} (balance {} > threshold {})",
            ctx.accounts.owner.key(),
            slot,
            ctx.accounts.owner_token_account.amount,
            threshold
        );
        Ok(())
    }
    pub fn remint_nft_position(ctx: Context<RemintNftPosition>) -> Result<()> {
        let mint = ctx.accounts.mint.key();
        require_base_ata(
            &ctx.accounts.owner_token_account.to_account_info(),
            ctx.accounts.owner.key(),
            mint,
        )?;
        let threshold = NFT_MINT_THRESHOLD_UNITS;
        require!(
            ctx.accounts.owner_token_account.amount > threshold,
            TransferError::BelowMintThreshold
        );
        {
            let info = ctx.accounts.vintage_position.to_account_info();
            let data = info.try_borrow_data()?;
            require!(
                data.len() >= NFT_POSITION_CORE_LEN,
                TransferError::NotNftPosition
            );
            require!(data[VP_NFT_MODE_OFF] == 0, TransferError::AlreadyMinted);
        }
        let slot = Clock::get()?.slot;
        let mut rs_data = ctx.accounts.reward_state.try_borrow_mut_data()?;
        require_new_reward_state(&rs_data, mint, true)?;
        let (reward_debt, recorded_tier) = reward_add_share(
            &mut rs_data,
            slot,
            slot,
            ctx.accounts.owner_token_account.amount,
        )?;
        let mut data = ctx.accounts.vintage_position.try_borrow_mut_data()?;
        require!(
            data.len() >= NFT_POSITION_CORE_LEN,
            TransferError::NotNftPosition
        );
        require!(
            data[8..40] == ctx.accounts.owner.key().to_bytes()
                && data[40..72] == ctx.accounts.mint.key().to_bytes(),
            TransferError::NotNftPosition
        );
        write_u64(&mut data, 72, slot);
        write_u128(&mut data, VP_REWARD_DEBT_OFF, reward_debt);
        data[VP_RECORDED_TIER_OFF] = recorded_tier;
        write_u64(
            &mut data,
            VP_SHARE_AMOUNT_OFF,
            ctx.accounts.owner_token_account.amount,
        );
        data[VP_NFT_MODE_OFF] = 1;
        msg!(
            "Re-minted NFT position for {} at slot {} (balance {} > threshold {})",
            ctx.accounts.owner.key(),
            slot,
            ctx.accounts.owner_token_account.amount,
            threshold
        );
        Ok(())
    }
    pub fn initialize_nft_host(ctx: Context<InitializeNftHost>) -> Result<()> {
        let slot = Clock::get()?.slot;
        let vintage_position = &mut ctx.accounts.vintage_position;
        vintage_position.owner = ctx.accounts.owner.key();
        vintage_position.mint = ctx.accounts.mint.key();
        vintage_position.vintage_start_slot = slot;
        vintage_position.bump = ctx.bumps.vintage_position;
        vintage_position.reward_debt = 0;
        vintage_position.recorded_tier = ACTIVE_COHORT_SENTINEL;
        vintage_position.reward_credited = 0;
        vintage_position.share_amount = 0;
        vintage_position.nft_mode = 0;
        vintage_position.lifetime_earned = 0;
        msg!(
            "Initialized NFT host slot for {} at slot {}",
            vintage_position.owner,
            slot
        );
        Ok(())
    }
    pub fn initialize_reward_state(ctx: Context<InitializeRewardState>) -> Result<()> {
        let mut data = ctx.accounts.reward_state.try_borrow_mut_data()?;
        initialize_partial_reward_state(
            &mut data,
            ctx.accounts.mint.key(),
            ctx.bumps.reward_state,
        )?;
        msg!(
            "Initialized partial cohort reward state for mint {}",
            ctx.accounts.mint.key()
        );
        Ok(())
    }

    pub fn extend_reward_state(ctx: Context<ExtendRewardState>) -> Result<()> {
        let mint = ctx.accounts.mint.key();
        {
            let data = ctx.accounts.reward_state.try_borrow_data()?;
            if is_new_reward_state(&data, mint) {
                return Ok(());
            }
            require_partial_reward_state(&data, mint)?;
        }
        let next_len = ctx
            .accounts
            .reward_state
            .data_len()
            .saturating_add(REWARD_STATE_REALLOC_CHUNK)
            .min(REWARD_STATE_LEN);
        ensure_account_rent_and_len(
            &ctx.accounts.payer.to_account_info(),
            &ctx.accounts.reward_state.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            next_len,
        )?;
        if next_len == REWARD_STATE_LEN {
            let mut data = ctx.accounts.reward_state.try_borrow_mut_data()?;
            initialize_new_reward_state(&mut data, mint, ctx.bumps.reward_state)?;
            msg!("Activated extended cohort reward state for mint {}", mint);
        } else {
            msg!(
                "Extended reward state for mint {} to {} bytes",
                mint,
                next_len
            );
        }
        Ok(())
    }

    pub fn authorize_transfer_intent(
        ctx: Context<AuthorizeTransferIntent>,
        amount: u64,
        reward_amount: u64,
    ) -> Result<()> {
        require!(amount > 0, TransferError::InvalidTransferIntent);
        require!(
            ctx.accounts.pool.owner == &HEIRLOOM_AMM_ID,
            TransferError::InvalidTransferIntent
        );
        require!(
            ctx.accounts.amm_authority.is_signer,
            TransferError::InvalidTransferIntent
        );
        require_keys_eq!(
            ctx.accounts.destination_token.key(),
            ctx.accounts.base_vault.key(),
            TransferError::InvalidTransferIntent
        );
        require_keys_eq!(
            ctx.accounts.destination_token.owner,
            ctx.accounts.amm_authority.key(),
            TransferError::InvalidTransferIntent
        );
        let intent = &mut ctx.accounts.transfer_intent;
        intent.mint = ctx.accounts.mint.key();
        intent.source_token = ctx.accounts.source_token.key();
        intent.destination_token = ctx.accounts.destination_token.key();
        intent.pool = ctx.accounts.pool.key();
        intent.amount = amount;
        intent.reward_amount = reward_amount;
        intent.slot = Clock::get()?.slot;
        intent.transfer_consumed = false;
        intent.reward_consumed = reward_amount == 0;
        intent.bump = ctx.bumps.transfer_intent;
        Ok(())
    }

    // `_amount` is intentionally ignored: owed is computed here from the
    // position's accrued reward and returned to the AMM via set_return_data;
    // the parameter is retained only for AMM CPI instruction-data compatibility.
    pub fn settle_reward(ctx: Context<SettleReward>, _amount: u64) -> Result<()> {
        let mint = ctx.accounts.mint.key();
        require_amm_swap_or_claim(&ctx.accounts.instructions_sysvar.to_account_info(), mint)?;
        let owner = ctx.accounts.owner.key();
        require_base_ata(&ctx.accounts.owner_base.to_account_info(), owner, mint)?;
        let info = ctx.accounts.vintage_position.to_account_info();
        let threshold = NFT_MINT_THRESHOLD_UNITS;
        let mut rs_data = ctx.accounts.reward_state.try_borrow_mut_data()?;
        require_new_reward_state(&rs_data, mint, true)?;
        let settlement = settle_position_payout(
            &info,
            &mut rs_data,
            mint,
            owner,
            ctx.accounts.owner_base.amount,
            threshold,
            Clock::get()?.slot,
        )?;
        require!(
            settlement.owed > 0 || settlement.cleanup_performed,
            TransferError::NoRewardOwed
        );
        let mut out = [0u8; 9];
        out[..8].copy_from_slice(&settlement.owed.to_le_bytes());
        out[8] = u8::from(settlement.cleanup_performed);
        set_return_data(&out);
        Ok(())
    }

    pub fn graduate_position(ctx: Context<GraduatePosition>) -> Result<()> {
        let mint = ctx.accounts.mint.key();
        require_base_ata(
            &ctx.accounts.owner_base.to_account_info(),
            ctx.accounts.owner.key(),
            mint,
        )?;
        let mut rs_data = ctx.accounts.reward_state.try_borrow_mut_data()?;
        require_new_reward_state(&rs_data, mint, true)?;
        let info = ctx.accounts.vintage_position.to_account_info();
        require_position_account(&info, mint, ctx.accounts.owner.key())?;
        bank_position_rewards(
            &info,
            &mut rs_data,
            Clock::get()?.slot,
            ctx.accounts.owner_base.amount,
            NFT_MINT_THRESHOLD_UNITS,
        )
    }

    pub fn initialize_vintage_extra_account_meta_list(
        ctx: Context<InitializeVintageExtraAccountMetaList>,
        base_vault: Pubkey,
        treasury_token_account: Pubkey,
    ) -> Result<()> {
        require_mint_hook_authority(
            &ctx.accounts.mint.to_account_info(),
            &ctx.accounts.payer.key(),
        )?;
        let extra_account_metas = InitializeVintageExtraAccountMetaList::extra_account_metas(
            base_vault,
            treasury_token_account,
        )?;
        ExtraAccountMetaList::init::<ExecuteInstruction>(
            &mut ctx.accounts.extra_account_meta_list.try_borrow_mut_data()?,
            &extra_account_metas,
        )
        .map_err(|_| ProgramError::InvalidAccountData)?;
        Ok(())
    }
}

fn require_mint_hook_authority(mint: &AccountInfo, authority: &Pubkey) -> Result<()> {
    let transfer_hook = get_mint_extension_data::<MintTransferHook>(mint)?;
    let expected_authority = OptionalNonZeroPubkey::try_from(Some(*authority))?;
    let expected_program = OptionalNonZeroPubkey::try_from(Some(crate::ID))?;
    require!(
        transfer_hook.authority == expected_authority,
        TransferError::HookMetaAuthorityMismatch
    );
    require!(
        transfer_hook.program_id == expected_program,
        TransferError::HookProgramMismatch
    );
    Ok(())
}

fn require_base_ata(account: &AccountInfo, owner: Pubkey, mint: Pubkey) -> Result<()> {
    let expected =
        get_associated_token_address_with_program_id(&owner, &mint, &anchor_spl::token_2022::ID);
    require_keys_eq!(account.key(), expected, TransferError::InvalidRewardState);
    Ok(())
}

fn current_amm_instruction(instructions_sysvar: &AccountInfo) -> Result<Instruction> {
    let current_index = load_current_index_checked(instructions_sysvar)
        .map_err(|_| ProgramError::InvalidAccountData)? as usize;
    Ok(
        load_instruction_at_checked(current_index, instructions_sysvar)
            .map_err(|_| ProgramError::InvalidInstructionData)?,
    )
}

fn instruction_account_is(instruction: &Instruction, index: usize, key: Pubkey) -> bool {
    instruction
        .accounts
        .get(index)
        .map(|meta| meta.pubkey == key)
        .unwrap_or(false)
}

fn current_instruction_is_amm_position_sale(ctx: &Context<TransferHook>) -> Result<bool> {
    let instructions_sysvar = ctx.accounts.instructions_sysvar.to_account_info();
    let instruction = current_amm_instruction(&instructions_sysvar)?;
    if instruction.program_id != HEIRLOOM_AMM_ID || instruction.data.len() < 8 {
        return Ok(false);
    }
    let mint = ctx.accounts.mint.key();
    let base_vault = ctx.accounts.base_vault.key();
    if instruction.data[..8] == EXECUTE_NFT_SALE_DISCRIMINATOR {
        return Ok(instruction_account_is(&instruction, 3, mint)
            && instruction_account_is(&instruction, 22, base_vault));
    }
    if instruction.data[..8] == BUY_LISTING_DISCRIMINATOR {
        return Ok(instruction_account_is(&instruction, 4, mint)
            && instruction_account_is(&instruction, 24, base_vault));
    }
    Ok(false)
}

fn current_instruction_is_amm_receipt_sale(ctx: &Context<TransferHook>) -> Result<bool> {
    let instructions_sysvar = ctx.accounts.instructions_sysvar.to_account_info();
    let instruction = current_amm_instruction(&instructions_sysvar)?;
    if instruction.program_id != HEIRLOOM_AMM_ID || instruction.data.len() < 8 {
        return Ok(false);
    }
    let receipt_mint = ctx.accounts.mint.key();
    if instruction.data[..8] == EXECUTE_NFT_SALE_DISCRIMINATOR {
        return Ok(instruction_account_is(&instruction, 4, receipt_mint));
    }
    if instruction.data[..8] == BUY_LISTING_DISCRIMINATOR {
        return Ok(instruction_account_is(&instruction, 5, receipt_mint));
    }
    Ok(false)
}

fn transfer_intent_pda(mint: Pubkey, source_token: Pubkey, destination_token: Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[
            TRANSFER_INTENT_SEED,
            mint.as_ref(),
            source_token.as_ref(),
            destination_token.as_ref(),
        ],
        &crate::ID,
    )
    .0
}

fn consume_transfer_intent(
    ctx: &Context<TransferHook>,
    amount: u64,
    slot: u64,
) -> Result<Option<u64>> {
    let Some(intent_info) = ctx.remaining_accounts.get(3) else {
        return Ok(None);
    };
    let mint = ctx.accounts.mint.key();
    let source = ctx.accounts.source_token.key();
    let destination = ctx.accounts.destination_token.key();
    let expected = transfer_intent_pda(mint, source, destination);
    if intent_info.key() != expected
        || intent_info.owner != &crate::ID
        || intent_info.data_len() < TRANSFER_INTENT_LEN
    {
        return Ok(None);
    }
    let mut data = intent_info.try_borrow_mut_data()?;
    require_transfer_intent_discriminator(&data)?;
    if transfer_intent_pubkey(&data, TRANSFER_INTENT_MINT_OFF) != mint
        || transfer_intent_pubkey(&data, TRANSFER_INTENT_SOURCE_TOKEN_OFF) != source
        || transfer_intent_pubkey(&data, TRANSFER_INTENT_DESTINATION_TOKEN_OFF) != destination
        || transfer_intent_u64(&data, TRANSFER_INTENT_AMOUNT_OFF) != amount
        || transfer_intent_u64(&data, TRANSFER_INTENT_SLOT_OFF) != slot
        || transfer_intent_bool(&data, TRANSFER_INTENT_TRANSFER_CONSUMED_OFF)?
    {
        return Ok(None);
    }
    let reward_amount = transfer_intent_u64(&data, TRANSFER_INTENT_REWARD_AMOUNT_OFF);
    let reward_consumed = transfer_intent_bool(&data, TRANSFER_INTENT_REWARD_CONSUMED_OFF)?;
    if reward_amount > 0 && reward_consumed {
        return Ok(None);
    }
    data[TRANSFER_INTENT_TRANSFER_CONSUMED_OFF] = 1;
    data[TRANSFER_INTENT_REWARD_CONSUMED_OFF] = 1;
    Ok(Some(reward_amount))
}

fn require_transfer_intent_discriminator(data: &[u8]) -> Result<()> {
    require!(
        &data[..8] == TransferIntent::DISCRIMINATOR,
        TransferError::InvalidTransferIntent
    );
    Ok(())
}

fn transfer_intent_pubkey(data: &[u8], offset: usize) -> Pubkey {
    Pubkey::new_from_array(data[offset..offset + 32].try_into().unwrap())
}

fn transfer_intent_u64(data: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(data[offset..offset + 8].try_into().unwrap())
}

fn transfer_intent_bool(data: &[u8], offset: usize) -> Result<bool> {
    match data[offset] {
        0 => Ok(false),
        1 => Ok(true),
        _ => err!(TransferError::InvalidTransferIntent),
    }
}
fn require_position_account(info: &AccountInfo, mint: Pubkey, owner: Pubkey) -> Result<()> {
    require!(info.owner == &crate::ID, TransferError::NotNftPosition);
    let data = info.try_borrow_data()?;
    require!(
        data.len() >= NFT_POSITION_CORE_LEN,
        TransferError::NotNftPosition
    );
    require!(
        data[8..40] == owner.to_bytes() && data[40..72] == mint.to_bytes(),
        TransferError::NotNftPosition
    );
    Ok(())
}
struct RewardSettlement {
    owed: u64,
    cleanup_performed: bool,
}

fn settle_position_payout(
    info: &AccountInfo,
    rs_data: &mut [u8],
    mint: Pubkey,
    owner: Pubkey,
    live: u64,
    threshold: u64,
    slot: u64,
) -> Result<RewardSettlement> {
    require_position_account(info, mint, owner)?;
    let mut data = info.try_borrow_mut_data()?;
    let share = read_u64(&data, VP_SHARE_AMOUNT_OFF);
    let credited = read_u64(&data, VP_REWARD_CREDITED_OFF);
    let nft_active = data[VP_NFT_MODE_OFF] == 1;
    let below_threshold = nft_active && live <= threshold;
    let detected_balance_shrink = nft_active && live < share;
    let effective_share = if below_threshold { 0 } else { share.min(live) };
    let (accrued, next_debt, next_recorded_tier) =
        reward_pending_and_rebase(rs_data, &data, slot, effective_share)?;
    let owed = add_u64_checked(credited, accrued)?;
    add_lifetime_earned(&mut data, accrued)?;
    write_u64(&mut data, VP_REWARD_CREDITED_OFF, 0);
    if below_threshold || detected_balance_shrink {
        reward_remove_share(rs_data, &data, slot, share)?;
        if live > threshold {
            let (fresh_debt, fresh_recorded_tier) = reward_add_share(rs_data, slot, slot, live)?;
            write_u128(&mut data, VP_REWARD_DEBT_OFF, fresh_debt);
            data[VP_RECORDED_TIER_OFF] = fresh_recorded_tier;
            write_u64(&mut data, VP_SHARE_AMOUNT_OFF, live);
            write_u64(&mut data, 72, slot);
            data[VP_NFT_MODE_OFF] = 1;
        } else {
            write_u128(&mut data, VP_REWARD_DEBT_OFF, 0);
            data[VP_RECORDED_TIER_OFF] = ACTIVE_COHORT_SENTINEL;
            write_u64(&mut data, VP_SHARE_AMOUNT_OFF, 0);
            write_u64(&mut data, 72, slot);
            data[VP_NFT_MODE_OFF] = 0;
        }
        return Ok(RewardSettlement {
            owed,
            cleanup_performed: true,
        });
    }
    let graduated =
        data[VP_RECORDED_TIER_OFF] != MATURED_SENTINEL && next_recorded_tier == MATURED_SENTINEL;
    write_u128(&mut data, VP_REWARD_DEBT_OFF, next_debt);
    data[VP_RECORDED_TIER_OFF] = next_recorded_tier;
    Ok(RewardSettlement {
        owed,
        cleanup_performed: graduated,
    })
}

fn bank_position_rewards(
    info: &AccountInfo,
    rs_data: &mut [u8],
    slot: u64,
    live: u64,
    threshold: u64,
) -> Result<()> {
    let mut data = info.try_borrow_mut_data()?;
    let share = read_u64(&data, VP_SHARE_AMOUNT_OFF);
    let credited = read_u64(&data, VP_REWARD_CREDITED_OFF);
    let nft_active = data[VP_NFT_MODE_OFF] == 1;
    let below_threshold = nft_active && live <= threshold;
    let detected_balance_shrink = nft_active && live < share;
    let effective_share = if below_threshold { 0 } else { share.min(live) };
    let (accrued, next_debt, next_recorded_tier) =
        reward_pending_and_rebase(rs_data, &data, slot, effective_share)?;
    write_u64(
        &mut data,
        VP_REWARD_CREDITED_OFF,
        add_u64_checked(credited, accrued)?,
    );
    add_lifetime_earned(&mut data, accrued)?;
    if below_threshold || detected_balance_shrink {
        reward_remove_share(rs_data, &data, slot, share)?;
        if live > threshold {
            let (fresh_debt, fresh_recorded_tier) = reward_add_share(rs_data, slot, slot, live)?;
            write_u128(&mut data, VP_REWARD_DEBT_OFF, fresh_debt);
            data[VP_RECORDED_TIER_OFF] = fresh_recorded_tier;
            write_u64(&mut data, VP_SHARE_AMOUNT_OFF, live);
            write_u64(&mut data, 72, slot);
            data[VP_NFT_MODE_OFF] = 1;
        } else {
            write_u128(&mut data, VP_REWARD_DEBT_OFF, 0);
            data[VP_RECORDED_TIER_OFF] = ACTIVE_COHORT_SENTINEL;
            write_u64(&mut data, VP_SHARE_AMOUNT_OFF, 0);
            write_u64(&mut data, 72, slot);
            data[VP_NFT_MODE_OFF] = 0;
        }
        return Ok(());
    }
    write_u128(&mut data, VP_REWARD_DEBT_OFF, next_debt);
    data[VP_RECORDED_TIER_OFF] = next_recorded_tier;
    Ok(())
}

fn add_lifetime_earned(data: &mut [u8], amount: u64) -> Result<()> {
    if amount == 0 || data.len() < VP_LIFETIME_EARNED_OFF + 8 {
        return Ok(());
    }
    let current = u64::from_le_bytes(
        data[VP_LIFETIME_EARNED_OFF..VP_LIFETIME_EARNED_OFF + 8]
            .try_into()
            .unwrap(),
    );
    let updated = add_u64_checked(current, amount)?;
    data[VP_LIFETIME_EARNED_OFF..VP_LIFETIME_EARNED_OFF + 8]
        .copy_from_slice(&updated.to_le_bytes());
    Ok(())
}
fn require_amm_swap_or_claim(instructions_sysvar: &AccountInfo, mint: Pubkey) -> Result<()> {
    let instruction = current_amm_instruction(instructions_sysvar)?;
    require!(
        instruction.program_id == HEIRLOOM_AMM_ID
            && instruction.data.len() >= 8
            && instruction.data[..8] == AMM_CLAIM_REWARD_DISCRIMINATOR
            && instruction_account_is(&instruction, 2, mint),
        TransferError::QuoteRewardNotSwap
    );
    Ok(())
}

fn check_is_transferring(ctx: &Context<TransferHook>) -> Result<()> {
    let source_token_info = ctx.accounts.source_token.to_account_info();
    let mut account_data_ref: RefMut<&mut [u8]> = source_token_info.try_borrow_mut_data()?;
    let mut account = PodStateWithExtensionsMut::<PodAccount>::unpack(*account_data_ref)?;
    let account_extension = account.get_extension_mut::<TransferHookAccount>()?;

    if !bool::from(account_extension.transferring) {
        return err!(TransferError::IsNotCurrentlyTransferring);
    }

    Ok(())
}
fn maybe_update_vintage(ctx: &Context<TransferHook>, slot: u64) -> Result<()> {
    if ctx.remaining_accounts.len() < 2 {
        return Ok(());
    }
    let mint = ctx.accounts.mint.key();
    let source_owner = ctx.accounts.source_token.owner;
    let dest_owner = ctx.accounts.destination_token.owner;
    touch_vintage(&ctx.remaining_accounts[0], mint, source_owner, slot)?;
    touch_vintage(&ctx.remaining_accounts[1], mint, dest_owner, slot)?;
    Ok(())
}

fn touch_vintage(
    vintage_acc: &AccountInfo,
    mint: Pubkey,
    token_owner: Pubkey,
    slot: u64,
) -> Result<()> {
    if vintage_acc.owner != &crate::ID {
        return Ok(());
    }
    let mut data = vintage_acc.try_borrow_mut_data()?;
    if data.len() < VINTAGE_POSITION_LEN {
        return Ok(());
    }
    let owner_bytes = token_owner.to_bytes();
    let mint_bytes = mint.to_bytes();
    if data[8..40] != owner_bytes || data[40..72] != mint_bytes {
        return Ok(());
    }
    data[72..80].copy_from_slice(&slot.to_le_bytes());
    Ok(())
}
fn read_u64(data: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(data[offset..offset + 8].try_into().unwrap())
}

fn write_u64(data: &mut [u8], offset: usize, value: u64) {
    data[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

fn read_u128(data: &[u8], offset: usize) -> u128 {
    u128::from_le_bytes(data[offset..offset + 16].try_into().unwrap())
}

fn write_u128(data: &mut [u8], offset: usize, value: u128) {
    data[offset..offset + 16].copy_from_slice(&value.to_le_bytes());
}

fn read_pubkey(data: &[u8], offset: usize) -> Pubkey {
    Pubkey::new_from_array(data[offset..offset + 32].try_into().unwrap())
}

fn write_pubkey(data: &mut [u8], offset: usize, value: Pubkey) {
    data[offset..offset + 32].copy_from_slice(value.as_ref());
}

fn cohort_acc_off(index: usize) -> usize {
    REWARD_COHORT_ACC_OFF + 16 * index
}

fn cohort_shares_off(index: usize) -> usize {
    REWARD_COHORT_SHARES_OFF + 8 * index
}

fn cohort_start_day_off(index: usize) -> usize {
    REWARD_COHORT_START_DAY_OFF + 8 * index
}

fn fold_matured_acc_off(index: usize) -> usize {
    REWARD_FOLD_MATURED_ACC_OFF + 16 * index
}

fn fold_cohort_acc_off(index: usize) -> usize {
    REWARD_FOLD_COHORT_ACC_OFF + 16 * index
}

fn fold_day_off(index: usize) -> usize {
    REWARD_FOLD_DAY_OFF + 8 * index
}

fn reward_state_phase(data: &[u8]) -> u8 {
    data[REWARD_PHASE_OFF]
}

fn is_new_reward_state(data: &[u8], mint: Pubkey) -> bool {
    data.len() >= REWARD_STATE_LEN
        && data[..8] == REWARD_STATE_DISCRIMINATOR
        && data[REWARD_VERSION_OFF] == REWARD_VERSION
        && read_pubkey(data, REWARD_MINT_OFF) == mint
}

fn require_partial_reward_state(data: &[u8], mint: Pubkey) -> Result<()> {
    require!(
        data.len() >= REWARD_MINT_OFF + 32
            && data[..8] == REWARD_STATE_DISCRIMINATOR
            && data[REWARD_VERSION_OFF] == REWARD_VERSION
            && read_pubkey(data, REWARD_MINT_OFF) == mint,
        TransferError::InvalidRewardState
    );
    Ok(())
}

fn require_new_reward_state(data: &[u8], mint: Pubkey, require_active: bool) -> Result<()> {
    require!(
        is_new_reward_state(data, mint),
        TransferError::InvalidRewardState
    );
    if require_active {
        require!(
            reward_state_phase(data) == MIGRATION_PHASE_ACTIVE,
            TransferError::RewardStateMigrating
        );
    }
    Ok(())
}

fn initialize_partial_reward_state(data: &mut [u8], mint: Pubkey, bump: u8) -> Result<()> {
    require!(
        data.len() >= REWARD_MINT_OFF + 32,
        TransferError::InvalidRewardState
    );
    data.fill(0);
    data[..8].copy_from_slice(&REWARD_STATE_DISCRIMINATOR);
    data[REWARD_VERSION_OFF] = REWARD_VERSION;
    data[REWARD_PHASE_OFF] = MIGRATION_PHASE_UNINITIALIZED;
    data[REWARD_BUMP_OFF] = bump;
    write_pubkey(data, REWARD_MINT_OFF, mint);
    Ok(())
}

fn initialize_new_reward_state(data: &mut [u8], mint: Pubkey, bump: u8) -> Result<()> {
    initialize_new_reward_state_with_phase(data, mint, bump, MIGRATION_PHASE_ACTIVE)
}

fn initialize_new_reward_state_with_phase(
    data: &mut [u8],
    mint: Pubkey,
    bump: u8,
    phase: u8,
) -> Result<()> {
    require!(
        data.len() >= REWARD_STATE_LEN,
        TransferError::InvalidRewardState
    );
    data[..REWARD_STATE_LEN].fill(0);
    data[..8].copy_from_slice(&REWARD_STATE_DISCRIMINATOR);
    data[REWARD_VERSION_OFF] = REWARD_VERSION;
    data[REWARD_PHASE_OFF] = phase;
    data[REWARD_BUMP_OFF] = bump;
    write_pubkey(data, REWARD_MINT_OFF, mint);
    let mut i = 0usize;
    while i < COHORT_BUCKETS {
        write_u64(data, cohort_start_day_off(i), EMPTY_DAY);
        i += 1;
    }
    let mut f = 0usize;
    while f < FOLD_SNAPSHOT_BUCKETS {
        write_u64(data, fold_day_off(f), EMPTY_DAY);
        f += 1;
    }
    Ok(())
}

fn ensure_account_rent_and_len<'info>(
    payer: &AccountInfo<'info>,
    account: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    len: usize,
) -> Result<()> {
    require_keys_eq!(
        system_program.key(),
        anchor_lang::system_program::ID,
        TransferError::InvalidRewardMigration
    );
    let rent = Rent::get()?.minimum_balance(len);
    if account.lamports() < rent {
        let ix = system_instruction::transfer(payer.key, account.key, rent - account.lamports());
        invoke(
            &ix,
            &[payer.clone(), account.clone(), system_program.clone()],
        )?;
    }
    if account.data_len() < len {
        account.resize(len)?;
    }
    Ok(())
}

fn current_day(slot: u64) -> u64 {
    slot / SLOTS_PER_DAY
}

fn birth_day_ceil(slot: u64) -> Result<u64> {
    Ok(slot
        .checked_add(SLOTS_PER_DAY - 1)
        .ok_or(TransferError::RewardMathOverflow)?
        / SLOTS_PER_DAY)
}

fn day_weight(age_days: u64) -> u64 {
    DAY_WEIGHT_X1E6[age_days.min(MATURITY_DAYS) as usize]
}

fn add_u64_checked(value: u64, add: u64) -> Result<u64> {
    value
        .checked_add(add)
        .ok_or_else(|| TransferError::RewardMathOverflow.into())
}

fn add_u128_checked(value: u128, add: u128) -> Result<u128> {
    value
        .checked_add(add)
        .ok_or_else(|| TransferError::RewardMathOverflow.into())
}

fn sub_u64_checked(value: u64, sub: u64) -> Result<u64> {
    value
        .checked_sub(sub)
        .ok_or_else(|| TransferError::InvalidRewardMigration.into())
}

fn reward_units_for_delta(share: u64, acc_delta: u128) -> Result<u64> {
    if share == 0 || acc_delta == 0 {
        return Ok(0);
    }
    let owed = U256::from(share) * U256::from(acc_delta) / U256::from(ACC_SCALE);
    require!(
        owed <= U256::from(u64::MAX),
        TransferError::RewardMathOverflow
    );
    Ok(owed.as_u64())
}

fn acc_rate_for_fee(fee: u64, total_weight: u128) -> Result<U256> {
    if fee == 0 || total_weight == 0 {
        return Ok(U256::from(0u8));
    }
    Ok(
        (U256::from(fee) * U256::from(ACC_SCALE) * (U256::from(1u8) << REWARD_RATE_SHIFT))
            / U256::from(total_weight),
    )
}

fn acc_delta_from_rate(rate: U256, weight: u128) -> Result<u128> {
    if rate == U256::from(0u8) || weight == 0 {
        return Ok(0);
    }
    let add = (rate * U256::from(weight)) >> REWARD_RATE_SHIFT;
    require!(
        add <= U256::from(u128::MAX),
        TransferError::RewardMathOverflow
    );
    Ok(add.as_u128())
}

fn allocated_units_for_rate(rate: U256, total_weight: u128) -> Result<u64> {
    if rate == U256::from(0u8) || total_weight == 0 {
        return Ok(0);
    }
    let acc_units = (rate * U256::from(total_weight)) >> REWARD_RATE_SHIFT;
    let units = acc_units / U256::from(ACC_SCALE);
    require!(
        units <= U256::from(u64::MAX),
        TransferError::RewardMathOverflow
    );
    Ok(units.as_u64())
}

fn fold_bucket(rs_data: &mut [u8], index: usize, now_day: u64) -> Result<()> {
    let day = read_u64(rs_data, cohort_start_day_off(index));
    if day == EMPTY_DAY {
        return Ok(());
    }
    require!(
        now_day >= day.saturating_add(MATURITY_DAYS),
        TransferError::InvalidRewardMigration
    );
    let shares = read_u64(rs_data, cohort_shares_off(index));
    if shares > 0 {
        let fold_index = (day as usize) % FOLD_SNAPSHOT_BUCKETS;
        write_u64(rs_data, fold_day_off(fold_index), day);
        write_u128(
            rs_data,
            fold_matured_acc_off(fold_index),
            read_u128(rs_data, REWARD_MATURED_ACC_OFF),
        );
        write_u128(
            rs_data,
            fold_cohort_acc_off(fold_index),
            read_u128(rs_data, cohort_acc_off(index)),
        );
        let matured_shares = add_u64_checked(read_u64(rs_data, REWARD_MATURED_SHARES_OFF), shares)?;
        write_u64(rs_data, REWARD_MATURED_SHARES_OFF, matured_shares);
    }
    write_u128(rs_data, cohort_acc_off(index), 0);
    write_u64(rs_data, cohort_shares_off(index), 0);
    write_u64(rs_data, cohort_start_day_off(index), EMPTY_DAY);
    Ok(())
}

fn ensure_cohort_bucket(rs_data: &mut [u8], cohort_day: u64, now_day: u64) -> Result<usize> {
    let index = (cohort_day as usize) % COHORT_BUCKETS;
    let existing = read_u64(rs_data, cohort_start_day_off(index));
    if existing == EMPTY_DAY {
        write_u64(rs_data, cohort_start_day_off(index), cohort_day);
        return Ok(index);
    }
    if existing != cohort_day {
        fold_bucket(rs_data, index, now_day)?;
        write_u64(rs_data, cohort_start_day_off(index), cohort_day);
    }
    Ok(index)
}

fn reward_add_share(
    rs_data: &mut [u8],
    origin_slot: u64,
    current_slot: u64,
    share: u64,
) -> Result<(u128, u8)> {
    if share == 0 {
        return Ok((0, ACTIVE_COHORT_SENTINEL));
    }
    let born_day = birth_day_ceil(origin_slot)?;
    let now_day = current_day(current_slot);
    let age_days = now_day.saturating_sub(born_day);
    if age_days >= MATURITY_DAYS {
        let shares = add_u64_checked(read_u64(rs_data, REWARD_MATURED_SHARES_OFF), share)?;
        write_u64(rs_data, REWARD_MATURED_SHARES_OFF, shares);
        return Ok((read_u128(rs_data, REWARD_MATURED_ACC_OFF), MATURED_SENTINEL));
    }
    let index = ensure_cohort_bucket(rs_data, born_day, now_day)?;
    let shares = add_u64_checked(read_u64(rs_data, cohort_shares_off(index)), share)?;
    write_u64(rs_data, cohort_shares_off(index), shares);
    Ok((
        read_u128(rs_data, cohort_acc_off(index)),
        ACTIVE_COHORT_SENTINEL,
    ))
}

fn reward_remove_share(
    rs_data: &mut [u8],
    position_data: &[u8],
    current_slot: u64,
    share: u64,
) -> Result<()> {
    if share == 0 {
        return Ok(());
    }
    let recorded = position_data[VP_RECORDED_TIER_OFF];
    if recorded == MATURED_SENTINEL {
        let shares = sub_u64_checked(read_u64(rs_data, REWARD_MATURED_SHARES_OFF), share)?;
        write_u64(rs_data, REWARD_MATURED_SHARES_OFF, shares);
        return Ok(());
    }
    require!(
        recorded == ACTIVE_COHORT_SENTINEL,
        TransferError::InvalidRewardMigration
    );
    let born_day = birth_day_ceil(read_u64(position_data, 72))?;
    let now_day = current_day(current_slot);
    if now_day.saturating_sub(born_day) >= MATURITY_DAYS {
        let index = (born_day as usize) % COHORT_BUCKETS;
        if read_u64(rs_data, cohort_start_day_off(index)) == born_day {
            fold_bucket(rs_data, index, now_day)?;
        }
        let shares = sub_u64_checked(read_u64(rs_data, REWARD_MATURED_SHARES_OFF), share)?;
        write_u64(rs_data, REWARD_MATURED_SHARES_OFF, shares);
        return Ok(());
    }
    let index = (born_day as usize) % COHORT_BUCKETS;
    require!(
        read_u64(rs_data, cohort_start_day_off(index)) == born_day,
        TransferError::InvalidRewardMigration
    );
    let shares = sub_u64_checked(read_u64(rs_data, cohort_shares_off(index)), share)?;
    write_u64(rs_data, cohort_shares_off(index), shares);
    Ok(())
}

fn reward_pending_and_rebase(
    rs_data: &mut [u8],
    position_data: &[u8],
    current_slot: u64,
    effective_share: u64,
) -> Result<(u64, u128, u8)> {
    if position_data[VP_NFT_MODE_OFF] != 1 || read_u64(position_data, VP_SHARE_AMOUNT_OFF) == 0 {
        return Ok((0, 0, ACTIVE_COHORT_SENTINEL));
    }
    let recorded = position_data[VP_RECORDED_TIER_OFF];
    let debt = read_u128(position_data, VP_REWARD_DEBT_OFF);
    if recorded == MATURED_SENTINEL {
        let matured_acc = read_u128(rs_data, REWARD_MATURED_ACC_OFF);
        let delta = matured_acc.saturating_sub(debt);
        return Ok((
            reward_units_for_delta(effective_share, delta)?,
            matured_acc,
            MATURED_SENTINEL,
        ));
    }
    require!(
        recorded == ACTIVE_COHORT_SENTINEL,
        TransferError::InvalidRewardMigration
    );
    let born_day = birth_day_ceil(read_u64(position_data, 72))?;
    let now_day = current_day(current_slot);
    let age_days = now_day.saturating_sub(born_day);
    if age_days >= MATURITY_DAYS {
        let index = (born_day as usize) % COHORT_BUCKETS;
        if read_u64(rs_data, cohort_start_day_off(index)) == born_day {
            fold_bucket(rs_data, index, now_day)?;
        }
        let fold_index = (born_day as usize) % FOLD_SNAPSHOT_BUCKETS;
        let matured_acc = read_u128(rs_data, REWARD_MATURED_ACC_OFF);
        let delta = if read_u64(rs_data, fold_day_off(fold_index)) == born_day {
            let cohort_delta =
                read_u128(rs_data, fold_cohort_acc_off(fold_index)).saturating_sub(debt);
            let matured_delta =
                matured_acc.saturating_sub(read_u128(rs_data, fold_matured_acc_off(fold_index)));
            add_u128_checked(cohort_delta, matured_delta)?
        } else {
            msg!("Fold snapshot horizon exceeded for cohort day {}", born_day);
            0
        };
        return Ok((
            reward_units_for_delta(effective_share, delta)?,
            matured_acc,
            MATURED_SENTINEL,
        ));
    }
    let index = (born_day as usize) % COHORT_BUCKETS;
    require!(
        read_u64(rs_data, cohort_start_day_off(index)) == born_day,
        TransferError::InvalidRewardMigration
    );
    let cohort_acc = read_u128(rs_data, cohort_acc_off(index));
    let delta = cohort_acc.saturating_sub(debt);
    Ok((
        reward_units_for_delta(effective_share, delta)?,
        cohort_acc,
        ACTIVE_COHORT_SENTINEL,
    ))
}

fn reward_distribute(rs_data: &mut [u8], fee: u64, slot: u64) -> Result<()> {
    if fee == 0 {
        return Ok(());
    }
    require!(
        reward_state_phase(rs_data) == MIGRATION_PHASE_ACTIVE,
        TransferError::RewardStateMigrating
    );
    let now_day = current_day(slot);
    let mut i = 0usize;
    while i < COHORT_BUCKETS {
        let day = read_u64(rs_data, cohort_start_day_off(i));
        if day != EMPTY_DAY && now_day.saturating_sub(day) >= MATURITY_DAYS {
            fold_bucket(rs_data, i, now_day)?;
        }
        i += 1;
    }

    let mut total_weight = (read_u64(rs_data, REWARD_MATURED_SHARES_OFF) as u128)
        .checked_mul(day_weight(MATURITY_DAYS) as u128)
        .ok_or(TransferError::RewardMathOverflow)?;
    i = 0;
    while i < COHORT_BUCKETS {
        let day = read_u64(rs_data, cohort_start_day_off(i));
        if day != EMPTY_DAY {
            let shares = read_u64(rs_data, cohort_shares_off(i));
            if shares > 0 {
                let weight = (shares as u128)
                    .checked_mul(day_weight(now_day.saturating_sub(day)) as u128)
                    .ok_or(TransferError::RewardMathOverflow)?;
                total_weight = total_weight
                    .checked_add(weight)
                    .ok_or(TransferError::RewardMathOverflow)?;
            }
        }
        i += 1;
    }

    if total_weight == 0 {
        let vault = add_u64_checked(read_u64(rs_data, REWARD_VAULT_OFF), fee)?;
        write_u64(rs_data, REWARD_VAULT_OFF, vault);
        return Ok(());
    }
    let distributable = add_u64_checked(fee, read_u64(rs_data, REWARD_VAULT_OFF))?;
    write_u64(rs_data, REWARD_VAULT_OFF, 0);
    let rate = acc_rate_for_fee(distributable, total_weight)?;

    let matured_shares = read_u64(rs_data, REWARD_MATURED_SHARES_OFF);
    let matured_weight = (matured_shares as u128)
        .checked_mul(day_weight(MATURITY_DAYS) as u128)
        .ok_or(TransferError::RewardMathOverflow)?;
    if matured_weight > 0 {
        let add = acc_delta_from_rate(rate, day_weight(MATURITY_DAYS) as u128)?;
        let acc = add_u128_checked(read_u128(rs_data, REWARD_MATURED_ACC_OFF), add)?;
        write_u128(rs_data, REWARD_MATURED_ACC_OFF, acc);
    }
    i = 0;
    while i < COHORT_BUCKETS {
        let day = read_u64(rs_data, cohort_start_day_off(i));
        if day != EMPTY_DAY {
            let shares = read_u64(rs_data, cohort_shares_off(i));
            if shares > 0 {
                let add =
                    acc_delta_from_rate(rate, day_weight(now_day.saturating_sub(day)) as u128)?;
                let acc = add_u128_checked(read_u128(rs_data, cohort_acc_off(i)), add)?;
                write_u128(rs_data, cohort_acc_off(i), acc);
            }
        }
        i += 1;
    }
    let allocated_units = allocated_units_for_rate(rate, total_weight)?;
    require!(
        allocated_units <= distributable,
        TransferError::RewardMathOverflow
    );
    write_u64(rs_data, REWARD_VAULT_OFF, distributable - allocated_units);
    Ok(())
}

fn vintage_settle_remove(
    info: &AccountInfo,
    rs_data: &mut [u8],
    mint: Pubkey,
    owner: Pubkey,
    live_cap: u64,
    threshold: u64,
    slot: u64,
) -> Result<()> {
    if info.owner != &crate::ID {
        return Ok(());
    }
    let mut data = info.try_borrow_mut_data()?;
    if data.len() < VINTAGE_POSITION_FULL_LEN {
        return Ok(());
    }
    let owner_bytes = owner.to_bytes();
    let mint_bytes = mint.to_bytes();
    if data[8..40] != owner_bytes || data[40..72] != mint_bytes {
        return Ok(());
    }
    if data.len() < NFT_POSITION_CORE_LEN || data[VP_NFT_MODE_OFF] != 1 {
        return Ok(());
    }
    require!(
        data[VP_RECORDED_TIER_OFF] >= ACTIVE_COHORT_SENTINEL,
        TransferError::InvalidRewardMigration
    );
    let share = read_u64(&data, VP_SHARE_AMOUNT_OFF);
    let credited = read_u64(&data, VP_REWARD_CREDITED_OFF);
    let effective_share = if live_cap <= threshold {
        0
    } else {
        share.min(live_cap)
    };
    let (accrued, _next_debt, _next_recorded_tier) =
        reward_pending_and_rebase(rs_data, &data, slot, effective_share)?;
    write_u64(
        &mut data,
        VP_REWARD_CREDITED_OFF,
        add_u64_checked(credited, accrued)?,
    );
    add_lifetime_earned(&mut data, accrued)?;
    reward_remove_share(rs_data, &data, slot, share)?;
    Ok(())
}

fn clear_position_after_reward(data: &mut [u8], slot: u64) {
    write_u128(data, VP_REWARD_DEBT_OFF, 0);
    data[VP_RECORDED_TIER_OFF] = ACTIVE_COHORT_SENTINEL;
    write_u64(data, VP_SHARE_AMOUNT_OFF, 0);
    write_u64(data, 72, slot);
    if data.len() >= NFT_POSITION_CORE_LEN {
        data[VP_NFT_MODE_OFF] = 0;
    }
}

fn vintage_readd_tier0(
    info: &AccountInfo,
    rs_data: &mut [u8],
    mint: Pubkey,
    owner: Pubkey,
    new_balance: u64,
    threshold: u64,
    slot: u64,
) -> Result<()> {
    if info.owner != &crate::ID {
        return Ok(());
    }
    let mut data = info.try_borrow_mut_data()?;
    if data.len() < VINTAGE_POSITION_FULL_LEN {
        return Ok(());
    }
    let owner_bytes = owner.to_bytes();
    let mint_bytes = mint.to_bytes();
    if data[8..40] != owner_bytes || data[40..72] != mint_bytes {
        return Ok(());
    }
    if data.len() >= NFT_POSITION_CORE_LEN && new_balance > threshold {
        let (debt, recorded) = reward_add_share(rs_data, slot, slot, new_balance)?;
        write_u128(&mut data, VP_REWARD_DEBT_OFF, debt);
        data[VP_RECORDED_TIER_OFF] = recorded;
        write_u64(&mut data, VP_SHARE_AMOUNT_OFF, new_balance);
        write_u64(&mut data, 72, slot);
        data[VP_NFT_MODE_OFF] = 1;
        return Ok(());
    }
    clear_position_after_reward(&mut data, slot);
    Ok(())
}

fn vintage_readd_inflow(
    info: &AccountInfo,
    rs_data: &mut [u8],
    mint: Pubkey,
    owner: Pubkey,
    new_balance: u64,
    prior_balance: u64,
    threshold: u64,
    slot: u64,
) -> Result<()> {
    if info.owner != &crate::ID {
        return Ok(());
    }
    let mut data = info.try_borrow_mut_data()?;
    if data.len() < VINTAGE_POSITION_FULL_LEN {
        return Ok(());
    }
    let owner_bytes = owner.to_bytes();
    let mint_bytes = mint.to_bytes();
    if data[8..40] != owner_bytes || data[40..72] != mint_bytes {
        return Ok(());
    }
    let nft = data.len() >= NFT_POSITION_CORE_LEN && data[VP_NFT_MODE_OFF] == 1;
    let share = if data.len() >= NFT_POSITION_CORE_LEN {
        read_u64(&data, VP_SHARE_AMOUNT_OFF)
    } else {
        0
    };
    let continuously_eligible = prior_balance > threshold && share > 0 && prior_balance >= share;
    if data.len() >= NFT_POSITION_CORE_LEN && new_balance > threshold {
        let origin = if nft && continuously_eligible {
            read_u64(&data, 72)
        } else {
            slot
        };
        let (debt, recorded) = reward_add_share(rs_data, origin, slot, new_balance)?;
        write_u128(&mut data, VP_REWARD_DEBT_OFF, debt);
        data[VP_RECORDED_TIER_OFF] = recorded;
        write_u64(&mut data, VP_SHARE_AMOUNT_OFF, new_balance);
        write_u64(&mut data, 72, origin);
        data[VP_NFT_MODE_OFF] = 1;
    } else {
        clear_position_after_reward(&mut data, slot);
    }
    Ok(())
}
fn source_has_active_nft(ctx: &Context<TransferHook>) -> bool {
    if ctx.remaining_accounts.is_empty() {
        return false;
    }
    let info = &ctx.remaining_accounts[0];
    if info.owner != &crate::ID {
        return false;
    }
    let Ok(data) = info.try_borrow_data() else {
        return false;
    };
    if data.len() < NFT_POSITION_CORE_LEN {
        return false;
    }
    let owner_bytes = ctx.accounts.source_token.owner.to_bytes();
    let mint_bytes = ctx.accounts.mint.key().to_bytes();
    data[8..40] == owner_bytes && data[40..72] == mint_bytes && data[VP_NFT_MODE_OFF] == 1
}
fn dest_is_clean_host(ctx: &Context<TransferHook>) -> bool {
    if ctx.remaining_accounts.len() < 2 {
        return false;
    }
    let info = &ctx.remaining_accounts[1];
    if info.owner != &crate::ID {
        return false;
    }
    let Ok(data) = info.try_borrow_data() else {
        return false;
    };
    if data.len() < NFT_POSITION_CORE_LEN {
        return false;
    }
    let owner_bytes = ctx.accounts.destination_token.owner.to_bytes();
    let mint_bytes = ctx.accounts.mint.key().to_bytes();
    data[8..40] == owner_bytes && data[40..72] == mint_bytes && data[VP_NFT_MODE_OFF] == 0
}
fn read_active_nft_origin(info: &AccountInfo, mint: Pubkey, owner: Pubkey) -> Option<u64> {
    if info.owner != &crate::ID {
        return None;
    }
    let data = info.try_borrow_data().ok()?;
    if data.len() < NFT_POSITION_CORE_LEN {
        return None;
    }
    let owner_bytes = owner.to_bytes();
    let mint_bytes = mint.to_bytes();
    if data[8..40] != owner_bytes || data[40..72] != mint_bytes {
        return None;
    }
    if data[VP_NFT_MODE_OFF] != 1 {
        return None;
    }
    Some(u64::from_le_bytes(data[72..80].try_into().unwrap()))
}
fn vintage_readd_co_transfer(
    info: &AccountInfo,
    rs_data: &mut [u8],
    mint: Pubkey,
    owner: Pubkey,
    new_balance: u64,
    carry_origin: u64,
    slot: u64,
) -> Result<()> {
    if info.owner != &crate::ID {
        return Ok(());
    }
    let mut data = info.try_borrow_mut_data()?;
    if data.len() < NFT_POSITION_CORE_LEN {
        return Ok(());
    }
    let owner_bytes = owner.to_bytes();
    let mint_bytes = mint.to_bytes();
    if data[8..40] != owner_bytes || data[40..72] != mint_bytes {
        return Ok(());
    }
    let (debt, recorded) = reward_add_share(rs_data, carry_origin, slot, new_balance)?;
    write_u128(&mut data, VP_REWARD_DEBT_OFF, debt);
    data[VP_RECORDED_TIER_OFF] = recorded;
    write_u64(&mut data, VP_SHARE_AMOUNT_OFF, new_balance);
    write_u64(&mut data, 72, carry_origin);
    data[VP_NFT_MODE_OFF] = 1;
    Ok(())
}
fn apply_rewards(
    ctx: &Context<TransferHook>,
    slot: u64,
    amount: u64,
    fee: u64,
    co_transfer: bool,
) -> Result<()> {
    if ctx.remaining_accounts.len() < 3 {
        require!(fee == 0 && !co_transfer, TransferError::InvalidRewardState);
        return maybe_update_vintage(ctx, slot);
    }
    let rs_info = &ctx.remaining_accounts[2];
    if rs_info.owner != &crate::ID {
        require!(fee == 0 && !co_transfer, TransferError::InvalidRewardState);
        return maybe_update_vintage(ctx, slot);
    }
    let mint = ctx.accounts.mint.key();
    let expected_reward_state =
        Pubkey::find_program_address(&[REWARD_STATE_SEED, mint.as_ref()], &crate::ID).0;
    require_keys_eq!(
        rs_info.key(),
        expected_reward_state,
        TransferError::InvalidRewardState
    );
    let mut rs_data = rs_info.try_borrow_mut_data()?;
    if !is_new_reward_state(&rs_data, mint) {
        return err!(TransferError::RewardStateMigrating);
    }
    require_new_reward_state(&rs_data, mint, false)?;
    let phase = reward_state_phase(&rs_data);
    require!(
        phase == MIGRATION_PHASE_ACTIVE,
        TransferError::RewardStateMigrating
    );

    let src_info = &ctx.remaining_accounts[0];
    let dst_info = &ctx.remaining_accounts[1];
    let src_owner = ctx.accounts.source_token.owner;
    let dst_owner = ctx.accounts.destination_token.owner;
    let src_balance = ctx.accounts.source_token.amount;
    let dst_balance = ctx.accounts.destination_token.amount;
    let src_live_cap = src_balance.saturating_add(amount);
    let dst_live_cap = dst_balance.saturating_sub(amount);
    let threshold = NFT_MINT_THRESHOLD_UNITS;
    let carry_origin = if co_transfer {
        read_active_nft_origin(src_info, mint, src_owner)
    } else {
        None
    };

    vintage_settle_remove(
        src_info,
        &mut rs_data,
        mint,
        src_owner,
        src_live_cap,
        threshold,
        slot,
    )?;
    reward_distribute(&mut rs_data, fee, slot)?;
    vintage_readd_tier0(
        src_info,
        &mut rs_data,
        mint,
        src_owner,
        src_balance,
        threshold,
        slot,
    )?;

    vintage_settle_remove(
        dst_info,
        &mut rs_data,
        mint,
        dst_owner,
        dst_live_cap,
        threshold,
        slot,
    )?;
    if let Some(origin) = carry_origin {
        vintage_readd_co_transfer(
            dst_info,
            &mut rs_data,
            mint,
            dst_owner,
            dst_balance,
            origin,
            slot,
        )?;
    } else {
        vintage_readd_inflow(
            dst_info,
            &mut rs_data,
            mint,
            dst_owner,
            dst_balance,
            dst_live_cap,
            threshold,
            slot,
        )?;
    }

    Ok(())
}

#[derive(Accounts)]
pub struct InitializeExtraAccountMetaList<'info> {
    #[account(mut)]
    payer: Signer<'info>,
    #[account(
        init,
        seeds = [b"extra-account-metas", mint.key().as_ref()],
        bump,
        space = ExtraAccountMetaList::size_of(
            InitializeExtraAccountMetaList::extra_account_metas_count()
        ).unwrap(),
        payer = payer
    )]
    /// CHECK: PDA initialized by seeds.
    pub extra_account_meta_list: AccountInfo<'info>,
    #[account(
        extensions::transfer_hook::authority = payer,
        extensions::transfer_hook::program_id = crate::ID,
    )]
    pub mint: InterfaceAccount<'info, Mint>,
    pub token_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}
impl<'info> InitializeExtraAccountMetaList<'info> {
    pub fn extra_account_metas(
        base_vault: Pubkey,
        _treasury_token_account: Pubkey,
    ) -> Result<Vec<ExtraAccountMeta>> {
        Ok(vec![
            ExtraAccountMeta::new_with_pubkey(
                &TlvPubkey::new_from_array(base_vault.to_bytes()),
                false,
                false,
            )
            .map_err(|_| ProgramError::InvalidArgument)?,
            ExtraAccountMeta::new_with_pubkey(
                &TlvPubkey::new_from_array(INSTRUCTIONS_SYSVAR_ID.to_bytes()),
                false,
                false,
            )
            .map_err(|_| ProgramError::InvalidArgument)?,
        ])
    }
    pub fn extra_account_metas_count() -> usize {
        2
    }
}

#[derive(Accounts)]
pub struct InitializeVintagePosition<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub owner: Signer<'info>,
    #[account(
        extensions::transfer_hook::authority = payer,
        extensions::transfer_hook::program_id = crate::ID,
    )]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        seeds = [b"vintage", mint.key().as_ref(), owner.key().as_ref()],
        bump,
        payer = payer,
        space = NFT_POSITION_LEN
    )]
    pub vintage_position: Account<'info, VintagePosition>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeNftPosition<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub owner: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, seeds = [b"reward", mint.key().as_ref()], bump)]
    /// CHECK: Packed reward state PDA decoded in handler.
    pub reward_state: UncheckedAccount<'info>,
    #[account(
        token::mint = mint,
        token::authority = owner,
        token::token_program = token_program,
    )]
    pub owner_token_account: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init,
        seeds = [b"vintage", mint.key().as_ref(), owner.key().as_ref()],
        bump,
        payer = payer,
        space = NFT_POSITION_LEN
    )]
    pub vintage_position: Account<'info, VintagePosition>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RemintNftPosition<'info> {
    pub owner: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, seeds = [b"reward", mint.key().as_ref()], bump)]
    /// CHECK: Packed reward state PDA decoded in handler.
    pub reward_state: UncheckedAccount<'info>,
    #[account(
        token::mint = mint,
        token::authority = owner,
        token::token_program = token_program,
    )]
    pub owner_token_account: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, seeds = [b"vintage", mint.key().as_ref(), owner.key().as_ref()], bump)]
    /// CHECK: Existing position may be the legacy 115-byte layout; decoded manually.
    pub vintage_position: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token2022>,
}

#[derive(Accounts)]
pub struct InitializeNftHost<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub owner: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        seeds = [b"vintage", mint.key().as_ref(), owner.key().as_ref()],
        bump,
        payer = payer,
        space = NFT_POSITION_LEN
    )]
    pub vintage_position: Account<'info, VintagePosition>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeRewardState<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        seeds = [b"reward", mint.key().as_ref()],
        bump,
        payer = payer,
        space = REWARD_STATE_INITIAL_LEN
    )]
    /// CHECK: Packed reward state initialized and decoded manually.
    pub reward_state: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExtendRewardState<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, seeds = [b"reward", mint.key().as_ref()], bump)]
    /// CHECK: Packed reward state PDA extended and decoded manually.
    pub reward_state: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AuthorizeTransferIntent<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        seeds = [b"amm-authority", pool.key().as_ref()],
        bump,
        seeds::program = HEIRLOOM_AMM_ID
    )]
    /// CHECK: AMM PDA constrained by seeds.
    pub amm_authority: UncheckedAccount<'info>,
    /// CHECK: AMM-owned pool validated in handler.
    pub pool: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(token::mint = mint)]
    pub source_token: InterfaceAccount<'info, TokenAccount>,
    #[account(token::mint = mint)]
    pub destination_token: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: Fixed base vault validated in handler.
    pub base_vault: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        seeds = [
            TRANSFER_INTENT_SEED,
            mint.key().as_ref(),
            source_token.key().as_ref(),
            destination_token.key().as_ref()
        ],
        bump,
        payer = payer,
        space = TRANSFER_INTENT_LEN
    )]
    pub transfer_intent: Account<'info, TransferIntent>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SettleReward<'info> {
    pub mint: InterfaceAccount<'info, Mint>,
    /// CHECK: Owner identity is bound by PDA seeds and token authority.
    pub owner: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"reward", mint.key().as_ref()], bump)]
    /// CHECK: Packed reward state PDA decoded in handler.
    pub reward_state: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"vintage", mint.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    /// CHECK: Hook-owned PDA constrained by seeds and validated in handler.
    pub vintage_position: UncheckedAccount<'info>,
    #[account(token::mint = mint, token::authority = owner)]
    pub owner_base: InterfaceAccount<'info, TokenAccount>,
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    /// CHECK: Address constrained to instructions sysvar.
    pub instructions_sysvar: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct GraduatePosition<'info> {
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, seeds = [b"reward", mint.key().as_ref()], bump)]
    /// CHECK: Packed reward-state PDA decoded in handler.
    pub reward_state: UncheckedAccount<'info>,
    /// CHECK: Owner identity is bound by PDA seeds and token authority.
    pub owner: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"vintage", mint.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    /// CHECK: Hook-owned PDA constrained by seeds and validated in handler.
    pub vintage_position: UncheckedAccount<'info>,
    #[account(token::mint = mint, token::authority = owner)]
    pub owner_base: InterfaceAccount<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct InitializeVintageExtraAccountMetaList<'info> {
    #[account(mut)]
    payer: Signer<'info>,
    #[account(
        init,
        seeds = [b"extra-account-metas", mint.key().as_ref()],
        bump,
        space = ExtraAccountMetaList::size_of(
            InitializeVintageExtraAccountMetaList::extra_account_metas_count()
        ).unwrap(),
        payer = payer
    )]
    /// CHECK: PDA initialized by seeds.
    pub extra_account_meta_list: AccountInfo<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    pub token_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}
impl<'info> InitializeVintageExtraAccountMetaList<'info> {
    pub fn extra_account_metas(
        base_vault: Pubkey,
        _treasury_token_account: Pubkey,
    ) -> Result<Vec<ExtraAccountMeta>> {
        Ok(vec![
            ExtraAccountMeta::new_with_pubkey(
                &TlvPubkey::new_from_array(base_vault.to_bytes()),
                false,
                false,
            )
            .map_err(|_| ProgramError::InvalidArgument)?,
            ExtraAccountMeta::new_with_pubkey(
                &TlvPubkey::new_from_array(INSTRUCTIONS_SYSVAR_ID.to_bytes()),
                false,
                false,
            )
            .map_err(|_| ProgramError::InvalidArgument)?,
            ExtraAccountMeta::new_with_seeds(
                &[
                    Seed::Literal {
                        bytes: b"vintage".to_vec(),
                    },
                    Seed::AccountKey { index: 1 },
                    Seed::AccountData {
                        account_index: 0,
                        data_index: 32,
                        length: 32,
                    },
                ],
                false,
                true,
            )
            .map_err(|_| ProgramError::InvalidArgument)?,
            ExtraAccountMeta::new_with_seeds(
                &[
                    Seed::Literal {
                        bytes: b"vintage".to_vec(),
                    },
                    Seed::AccountKey { index: 1 },
                    Seed::AccountData {
                        account_index: 2,
                        data_index: 32,
                        length: 32,
                    },
                ],
                false,
                true,
            )
            .map_err(|_| ProgramError::InvalidArgument)?,
            ExtraAccountMeta::new_with_seeds(
                &[
                    Seed::Literal {
                        bytes: b"reward".to_vec(),
                    },
                    Seed::AccountKey { index: 1 },
                ],
                false,
                true,
            )
            .map_err(|_| ProgramError::InvalidArgument)?,
            ExtraAccountMeta::new_with_seeds(
                &[
                    Seed::Literal {
                        bytes: TRANSFER_INTENT_SEED.to_vec(),
                    },
                    Seed::AccountKey { index: 1 },
                    Seed::AccountKey { index: 0 },
                    Seed::AccountKey { index: 2 },
                ],
                false,
                true,
            )
            .map_err(|_| ProgramError::InvalidArgument)?,
        ])
    }

    pub fn extra_account_metas_count() -> usize {
        6
    }
}
#[derive(Accounts)]
pub struct TransferHook<'info> {
    #[account(token::mint = mint)]
    pub source_token: InterfaceAccount<'info, TokenAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(token::mint = mint)]
    pub destination_token: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: Token account owner supplied by Token-2022 transfer hook.
    pub owner: UncheckedAccount<'info>,
    #[account(seeds = [b"extra-account-metas", mint.key().as_ref()], bump)]
    /// CHECK: PDA constrained by seeds.
    pub extra_account_meta_list: UncheckedAccount<'info>,
    /// CHECK: Fixed base vault baked into extra-account-meta list.
    pub base_vault: UncheckedAccount<'info>,
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    /// CHECK: Address constrained to instructions sysvar.
    pub instructions_sysvar: UncheckedAccount<'info>,
}
#[account]
pub struct VintagePosition {
    pub owner: Pubkey,
    pub mint: Pubkey,
    pub vintage_start_slot: u64,
    pub bump: u8,
    pub reward_debt: u128,
    pub recorded_tier: u8,
    pub reward_credited: u64,
    pub share_amount: u64,
    pub nft_mode: u8,
    pub lifetime_earned: u64,
}

#[account]
pub struct TransferIntent {
    pub mint: Pubkey,
    pub source_token: Pubkey,
    pub destination_token: Pubkey,
    pub pool: Pubkey,
    pub amount: u64,
    pub reward_amount: u64,
    pub slot: u64,
    pub transfer_consumed: bool,
    pub reward_consumed: bool,
    pub bump: u8,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reward_state(phase: u8) -> Vec<u8> {
        let mut data = vec![0u8; REWARD_STATE_LEN];
        initialize_new_reward_state_with_phase(&mut data, Pubkey::default(), 7, phase).unwrap();
        data
    }

    fn position(origin_slot: u64, share: u64, debt: u128, recorded: u8) -> Vec<u8> {
        let mut data = vec![0u8; NFT_POSITION_LEN];
        data[VP_NFT_MODE_OFF] = 1;
        write_u64(&mut data, 72, origin_slot);
        write_u128(&mut data, VP_REWARD_DEBT_OFF, debt);
        data[VP_RECORDED_TIER_OFF] = recorded;
        write_u64(&mut data, VP_SHARE_AMOUNT_OFF, share);
        data
    }

    #[test]
    fn birth_day_is_conservative_ceil() {
        assert_eq!(birth_day_ceil(0).unwrap(), 0);
        assert_eq!(birth_day_ceil(1).unwrap(), 1);
        assert_eq!(birth_day_ceil(SLOTS_PER_DAY - 1).unwrap(), 1);
        assert_eq!(birth_day_ceil(SLOTS_PER_DAY).unwrap(), 1);
        assert_eq!(birth_day_ceil(SLOTS_PER_DAY + 1).unwrap(), 2);
    }

    #[test]
    fn active_cohort_lazily_graduates_with_exact_fold_snapshot() {
        let mut rs = reward_state(MIGRATION_PHASE_ACTIVE);
        let share = 1_000u64;
        let (debt, recorded) = reward_add_share(&mut rs, 0, 0, share).unwrap();
        assert_eq!(recorded, ACTIVE_COHORT_SENTINEL);
        let mut pos = position(0, share, debt, recorded);

        reward_distribute(&mut rs, 1_000, 10 * SLOTS_PER_DAY).unwrap();
        let mature_slot = MATURITY_DAYS * SLOTS_PER_DAY;
        let (owed, next_debt, next_recorded) =
            reward_pending_and_rebase(&mut rs, &pos, mature_slot, share).unwrap();
        assert_eq!(owed + read_u64(&rs, REWARD_VAULT_OFF), 1_000);
        assert_eq!(next_recorded, MATURED_SENTINEL);
        assert_eq!(read_u64(&rs, REWARD_MATURED_SHARES_OFF), share);

        write_u128(&mut pos, VP_REWARD_DEBT_OFF, next_debt);
        pos[VP_RECORDED_TIER_OFF] = next_recorded;
        let vault_before = read_u64(&rs, REWARD_VAULT_OFF);
        reward_distribute(&mut rs, 2_000, (MATURITY_DAYS + 1) * SLOTS_PER_DAY).unwrap();
        let (owed_after_fold, _, recorded_after_fold) =
            reward_pending_and_rebase(&mut rs, &pos, (MATURITY_DAYS + 1) * SLOTS_PER_DAY, share)
                .unwrap();
        assert_eq!(
            owed_after_fold + read_u64(&rs, REWARD_VAULT_OFF),
            2_000 + vault_before
        );
        assert_eq!(recorded_after_fold, MATURED_SENTINEL);
    }

    #[test]
    fn dense_distribution_uses_single_rate_without_overflow() {
        let mut rs = reward_state(MIGRATION_PHASE_ACTIVE);
        let now_slot = (MATURITY_DAYS - 1) * SLOTS_PER_DAY;
        let mut day = 0u64;
        while day < MATURITY_DAYS {
            reward_add_share(&mut rs, day * SLOTS_PER_DAY, now_slot, 1).unwrap();
            day += 1;
        }

        reward_distribute(&mut rs, 1_000_000, now_slot).unwrap();
        assert!(read_u64(&rs, REWARD_VAULT_OFF) <= 1_000_000);

        let mut non_zero_accs = 0usize;
        let mut i = 0usize;
        while i < COHORT_BUCKETS {
            if read_u64(&rs, cohort_shares_off(i)) > 0 && read_u128(&rs, cohort_acc_off(i)) > 0 {
                non_zero_accs += 1;
            }
            i += 1;
        }
        assert_eq!(non_zero_accs, MATURITY_DAYS as usize);
    }

    #[test]
    fn distribution_keeps_aggregate_rounding_residue_in_vault() {
        let mut rs = reward_state(MIGRATION_PHASE_ACTIVE);
        reward_add_share(&mut rs, 0, 0, 1).unwrap();
        reward_add_share(&mut rs, SLOTS_PER_DAY, SLOTS_PER_DAY, 1).unwrap();

        reward_distribute(&mut rs, 1, 10 * SLOTS_PER_DAY).unwrap();
        assert_eq!(read_u64(&rs, REWARD_VAULT_OFF), 1);
    }

    #[derive(Clone, Copy)]
    struct ModelPosition {
        origin_slot: u64,
        share: u64,
        debt: u128,
        recorded: u8,
        credited: u64,
        nft_active: bool,
    }

    struct RewardModel {
        vault: u64,
        matured_acc: u128,
        matured_shares: u64,
        cohort_acc: [u128; COHORT_BUCKETS],
        cohort_shares: [u64; COHORT_BUCKETS],
        cohort_start_day: [u64; COHORT_BUCKETS],
        fold_matured_acc: [u128; FOLD_SNAPSHOT_BUCKETS],
        fold_cohort_acc: [u128; FOLD_SNAPSHOT_BUCKETS],
        fold_day: [u64; FOLD_SNAPSHOT_BUCKETS],
    }

    impl RewardModel {
        fn new() -> Self {
            Self {
                vault: 0,
                matured_acc: 0,
                matured_shares: 0,
                cohort_acc: [0; COHORT_BUCKETS],
                cohort_shares: [0; COHORT_BUCKETS],
                cohort_start_day: [EMPTY_DAY; COHORT_BUCKETS],
                fold_matured_acc: [0; FOLD_SNAPSHOT_BUCKETS],
                fold_cohort_acc: [0; FOLD_SNAPSHOT_BUCKETS],
                fold_day: [EMPTY_DAY; FOLD_SNAPSHOT_BUCKETS],
            }
        }

        fn fold(&mut self, index: usize, now_day: u64) {
            let day = self.cohort_start_day[index];
            assert_ne!(day, EMPTY_DAY);
            assert!(now_day >= day + MATURITY_DAYS);
            let shares = self.cohort_shares[index];
            if shares > 0 {
                let fold_index = (day as usize) % FOLD_SNAPSHOT_BUCKETS;
                self.fold_day[fold_index] = day;
                self.fold_matured_acc[fold_index] = self.matured_acc;
                self.fold_cohort_acc[fold_index] = self.cohort_acc[index];
                self.matured_shares = self.matured_shares.checked_add(shares).unwrap();
            }
            self.cohort_acc[index] = 0;
            self.cohort_shares[index] = 0;
            self.cohort_start_day[index] = EMPTY_DAY;
        }

        fn ensure_bucket(&mut self, cohort_day: u64, now_day: u64) -> usize {
            let index = (cohort_day as usize) % COHORT_BUCKETS;
            let existing = self.cohort_start_day[index];
            if existing == EMPTY_DAY {
                self.cohort_start_day[index] = cohort_day;
            } else if existing != cohort_day {
                self.fold(index, now_day);
                self.cohort_start_day[index] = cohort_day;
            }
            index
        }

        fn add_share(&mut self, origin_slot: u64, current_slot: u64, share: u64) -> (u128, u8) {
            if share == 0 {
                return (0, ACTIVE_COHORT_SENTINEL);
            }
            let born_day = (origin_slot + SLOTS_PER_DAY - 1) / SLOTS_PER_DAY;
            let now_day = current_slot / SLOTS_PER_DAY;
            if now_day.saturating_sub(born_day) >= MATURITY_DAYS {
                self.matured_shares = self.matured_shares.checked_add(share).unwrap();
                return (self.matured_acc, MATURED_SENTINEL);
            }
            let index = self.ensure_bucket(born_day, now_day);
            self.cohort_shares[index] = self.cohort_shares[index].checked_add(share).unwrap();
            (self.cohort_acc[index], ACTIVE_COHORT_SENTINEL)
        }

        fn remove_share(&mut self, position: &ModelPosition, current_slot: u64) {
            if position.share == 0 {
                return;
            }
            if position.recorded == MATURED_SENTINEL {
                self.matured_shares = self.matured_shares.checked_sub(position.share).unwrap();
                return;
            }
            assert_eq!(position.recorded, ACTIVE_COHORT_SENTINEL);
            let born_day = (position.origin_slot + SLOTS_PER_DAY - 1) / SLOTS_PER_DAY;
            let now_day = current_slot / SLOTS_PER_DAY;
            if now_day.saturating_sub(born_day) >= MATURITY_DAYS {
                let index = (born_day as usize) % COHORT_BUCKETS;
                if self.cohort_start_day[index] == born_day {
                    self.fold(index, now_day);
                }
                self.matured_shares = self.matured_shares.checked_sub(position.share).unwrap();
                return;
            }
            let index = (born_day as usize) % COHORT_BUCKETS;
            assert_eq!(self.cohort_start_day[index], born_day);
            self.cohort_shares[index] = self.cohort_shares[index]
                .checked_sub(position.share)
                .unwrap();
        }

        fn distribute(&mut self, fee: u64, slot: u64) {
            if fee == 0 {
                return;
            }
            let now_day = slot / SLOTS_PER_DAY;
            for i in 0..COHORT_BUCKETS {
                let day = self.cohort_start_day[i];
                if day != EMPTY_DAY && now_day.saturating_sub(day) >= MATURITY_DAYS {
                    self.fold(i, now_day);
                }
            }

            let mut total_weight = (self.matured_shares as u128)
                .checked_mul(day_weight(MATURITY_DAYS) as u128)
                .unwrap();
            for i in 0..COHORT_BUCKETS {
                let day = self.cohort_start_day[i];
                if day != EMPTY_DAY && self.cohort_shares[i] > 0 {
                    total_weight = total_weight
                        .checked_add(
                            (self.cohort_shares[i] as u128)
                                .checked_mul(day_weight(now_day.saturating_sub(day)) as u128)
                                .unwrap(),
                        )
                        .unwrap();
                }
            }
            if total_weight == 0 {
                self.vault = self.vault.checked_add(fee).unwrap();
                return;
            }

            let distributable = self.vault.checked_add(fee).unwrap();
            self.vault = 0;
            let rate = (U256::from(distributable)
                * U256::from(ACC_SCALE)
                * (U256::from(1u8) << REWARD_RATE_SHIFT))
                / U256::from(total_weight);
            if self.matured_shares > 0 {
                self.matured_acc = self
                    .matured_acc
                    .checked_add(
                        ((rate * U256::from(day_weight(MATURITY_DAYS) as u128))
                            >> REWARD_RATE_SHIFT)
                            .as_u128(),
                    )
                    .unwrap();
            }
            for i in 0..COHORT_BUCKETS {
                let day = self.cohort_start_day[i];
                if day != EMPTY_DAY && self.cohort_shares[i] > 0 {
                    self.cohort_acc[i] = self.cohort_acc[i]
                        .checked_add(
                            ((rate * U256::from(day_weight(now_day.saturating_sub(day)) as u128))
                                >> REWARD_RATE_SHIFT)
                                .as_u128(),
                        )
                        .unwrap();
                }
            }
            let allocated = (((rate * U256::from(total_weight)) >> REWARD_RATE_SHIFT)
                / U256::from(ACC_SCALE))
            .as_u64();
            assert!(allocated <= distributable);
            self.vault = distributable - allocated;
        }

        fn pending_and_rebase(
            &mut self,
            position: &ModelPosition,
            current_slot: u64,
            effective_share: u64,
        ) -> (u64, u128, u8) {
            if !position.nft_active || position.share == 0 {
                return (0, 0, ACTIVE_COHORT_SENTINEL);
            }
            if position.recorded == MATURED_SENTINEL {
                let delta = self.matured_acc.saturating_sub(position.debt);
                return (
                    ((U256::from(effective_share) * U256::from(delta)) / U256::from(ACC_SCALE))
                        .as_u64(),
                    self.matured_acc,
                    MATURED_SENTINEL,
                );
            }
            assert_eq!(position.recorded, ACTIVE_COHORT_SENTINEL);
            let born_day = (position.origin_slot + SLOTS_PER_DAY - 1) / SLOTS_PER_DAY;
            let now_day = current_slot / SLOTS_PER_DAY;
            if now_day.saturating_sub(born_day) >= MATURITY_DAYS {
                let index = (born_day as usize) % COHORT_BUCKETS;
                if self.cohort_start_day[index] == born_day {
                    self.fold(index, now_day);
                }
                let fold_index = (born_day as usize) % FOLD_SNAPSHOT_BUCKETS;
                let delta = if self.fold_day[fold_index] == born_day {
                    self.fold_cohort_acc[fold_index]
                        .saturating_sub(position.debt)
                        .checked_add(
                            self.matured_acc
                                .saturating_sub(self.fold_matured_acc[fold_index]),
                        )
                        .unwrap()
                } else {
                    0
                };
                return (
                    ((U256::from(effective_share) * U256::from(delta)) / U256::from(ACC_SCALE))
                        .as_u64(),
                    self.matured_acc,
                    MATURED_SENTINEL,
                );
            }
            let index = (born_day as usize) % COHORT_BUCKETS;
            assert_eq!(self.cohort_start_day[index], born_day);
            let delta = self.cohort_acc[index].saturating_sub(position.debt);
            (
                ((U256::from(effective_share) * U256::from(delta)) / U256::from(ACC_SCALE))
                    .as_u64(),
                self.cohort_acc[index],
                ACTIVE_COHORT_SENTINEL,
            )
        }

        fn assert_matches_packed(&self, rs: &[u8], seed: u64, step: usize) {
            assert_eq!(
                read_u64(rs, REWARD_VAULT_OFF),
                self.vault,
                "seed {seed} step {step}"
            );
            assert_eq!(
                read_u128(rs, REWARD_MATURED_ACC_OFF),
                self.matured_acc,
                "seed {seed} step {step}"
            );
            assert_eq!(
                read_u64(rs, REWARD_MATURED_SHARES_OFF),
                self.matured_shares,
                "seed {seed} step {step}"
            );
            for i in 0..COHORT_BUCKETS {
                assert_eq!(
                    read_u128(rs, cohort_acc_off(i)),
                    self.cohort_acc[i],
                    "seed {seed} step {step} cohort_acc {i}"
                );
                assert_eq!(
                    read_u64(rs, cohort_shares_off(i)),
                    self.cohort_shares[i],
                    "seed {seed} step {step} cohort_shares {i}"
                );
                assert_eq!(
                    read_u64(rs, cohort_start_day_off(i)),
                    self.cohort_start_day[i],
                    "seed {seed} step {step} cohort_start {i}"
                );
            }
        }
    }

    fn next_rand(state: &mut u64) -> u64 {
        *state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        *state
    }

    #[test]
    fn randomized_reward_model_matches_packed_accounting() {
        for seed in [1u64, 7, 42, 99, 2026, 65_537] {
            let mut rng = seed;
            let mut slot = MATURITY_DAYS * SLOTS_PER_DAY;
            let mut rs = reward_state(MIGRATION_PHASE_ACTIVE);
            let mut model = RewardModel::new();
            let mut positions = Vec::new();

            for i in 0..96u64 {
                let age_days = i % COHORT_BUCKETS as u64;
                let origin_slot = slot.saturating_sub(age_days * SLOTS_PER_DAY);
                let share = 1_000 + i * 37;
                let (debt, recorded) = reward_add_share(&mut rs, origin_slot, slot, share).unwrap();
                let (model_debt, model_recorded) = model.add_share(origin_slot, slot, share);
                assert_eq!((debt, recorded), (model_debt, model_recorded));
                positions.push(ModelPosition {
                    origin_slot,
                    share,
                    debt,
                    recorded,
                    credited: 0,
                    nft_active: true,
                });
            }
            model.assert_matches_packed(&rs, seed, 0);

            for step in 1..1_200usize {
                let jump_slots = next_rand(&mut rng) % (3 * SLOTS_PER_DAY + 17);
                slot = slot.checked_add(jump_slots).unwrap();
                match next_rand(&mut rng) % 5 {
                    0 => {
                        let fee = 1 + (next_rand(&mut rng) % 100_000);
                        reward_distribute(&mut rs, fee, slot).unwrap();
                        model.distribute(fee, slot);
                    }
                    1 => {
                        let index = (next_rand(&mut rng) as usize) % positions.len();
                        let live = positions[index].share;
                        let (owed, debt, recorded) = reward_pending_and_rebase(
                            &mut rs,
                            &position(
                                positions[index].origin_slot,
                                positions[index].share,
                                positions[index].debt,
                                positions[index].recorded,
                            ),
                            slot,
                            live,
                        )
                        .unwrap();
                        let (model_owed, model_debt, model_recorded) =
                            model.pending_and_rebase(&positions[index], slot, live);
                        assert_eq!(
                            (owed, debt, recorded),
                            (model_owed, model_debt, model_recorded),
                            "seed {seed} step {step} claim position {index}"
                        );
                        positions[index].credited =
                            positions[index].credited.checked_add(owed).unwrap();
                        positions[index].debt = debt;
                        positions[index].recorded = recorded;
                    }
                    2 => {
                        let index = (next_rand(&mut rng) as usize) % positions.len();
                        if positions[index].nft_active && positions[index].share > 0 {
                            let live_after = if next_rand(&mut rng) % 2 == 0 {
                                0
                            } else {
                                NFT_MINT_THRESHOLD_UNITS + 1 + (next_rand(&mut rng) % 50_000)
                            };
                            let effective = positions[index].share.min(live_after);
                            let (owed, _, _) =
                                model.pending_and_rebase(&positions[index], slot, effective);
                            positions[index].credited =
                                positions[index].credited.checked_add(owed).unwrap();
                            model.remove_share(&positions[index], slot);
                            reward_remove_share(
                                &mut rs,
                                &position(
                                    positions[index].origin_slot,
                                    positions[index].share,
                                    positions[index].debt,
                                    positions[index].recorded,
                                ),
                                slot,
                                positions[index].share,
                            )
                            .unwrap();
                            if live_after > NFT_MINT_THRESHOLD_UNITS {
                                let (debt, recorded) =
                                    reward_add_share(&mut rs, slot, slot, live_after).unwrap();
                                let (model_debt, model_recorded) =
                                    model.add_share(slot, slot, live_after);
                                assert_eq!((debt, recorded), (model_debt, model_recorded));
                                positions[index] = ModelPosition {
                                    origin_slot: slot,
                                    share: live_after,
                                    debt,
                                    recorded,
                                    credited: positions[index].credited,
                                    nft_active: true,
                                };
                            } else {
                                positions[index].share = 0;
                                positions[index].debt = 0;
                                positions[index].recorded = ACTIVE_COHORT_SENTINEL;
                                positions[index].nft_active = false;
                                positions[index].origin_slot = slot;
                            }
                        }
                    }
                    _ => {
                        let index = (next_rand(&mut rng) as usize) % positions.len();
                        if !positions[index].nft_active {
                            let share =
                                NFT_MINT_THRESHOLD_UNITS + 1 + (next_rand(&mut rng) % 250_000);
                            let (debt, recorded) =
                                reward_add_share(&mut rs, slot, slot, share).unwrap();
                            let (model_debt, model_recorded) = model.add_share(slot, slot, share);
                            assert_eq!((debt, recorded), (model_debt, model_recorded));
                            positions[index] = ModelPosition {
                                origin_slot: slot,
                                share,
                                debt,
                                recorded,
                                credited: positions[index].credited,
                                nft_active: true,
                            };
                        }
                    }
                }
                model.assert_matches_packed(&rs, seed, step);
            }
        }
    }

    // Conservation test: drives the real packed reward functions and asserts the
    // economic invariants across a full claim lifecycle:
    //   I1 solvency: total_paid + Σ(credited_i + pending_now_i) <= total_distributed
    //   I2 shares:   Σ active position.share == Σ cohort_shares + matured_shares
    // pending_now_i is measured on a fresh clone per position so a measurement's
    // lazy fold cannot affect sibling positions.
    #[derive(Clone)]
    struct LedgerPos {
        origin_slot: u64,
        share: u64,
        debt: u128,
        recorded: u8,
        credited: u64,
        active: bool,
    }

    fn pos_bytes(p: &LedgerPos) -> Vec<u8> {
        let mut d = position(p.origin_slot, p.share, p.debt, p.recorded);
        write_u64(&mut d, VP_REWARD_CREDITED_OFF, p.credited);
        d
    }

    fn live_owed_now(rs: &[u8], p: &LedgerPos, slot: u64) -> u64 {
        if !p.active || p.share == 0 {
            return p.credited;
        }
        // fresh clone: measurement-only, never mutate the shared state
        let mut rs_clone = rs.to_vec();
        let pos = pos_bytes(p);
        let (owed, _, _) = reward_pending_and_rebase(&mut rs_clone, &pos, slot, p.share).unwrap();
        p.credited.checked_add(owed).unwrap()
    }

    fn assert_invariants(
        rs: &[u8],
        positions: &[LedgerPos],
        total_distributed: u128,
        total_paid: u128,
        slot: u64,
        seed: u64,
        step: usize,
    ) {
        // I1 solvency
        let mut owed_now: u128 = 0;
        for p in positions {
            owed_now += live_owed_now(rs, p, slot) as u128;
        }
        assert!(
            total_paid + owed_now <= total_distributed,
            "SOLVENCY VIOLATED seed {seed} step {step}: paid {total_paid} + owed {owed_now} > distributed {total_distributed}"
        );
        // I2 share conservation
        let mut model_shares: u64 = 0;
        for p in positions {
            if p.active {
                model_shares = model_shares.checked_add(p.share).unwrap();
            }
        }
        let mut packed_shares: u64 = read_u64(rs, REWARD_MATURED_SHARES_OFF);
        for i in 0..COHORT_BUCKETS {
            packed_shares = packed_shares
                .checked_add(read_u64(rs, cohort_shares_off(i)))
                .unwrap();
        }
        assert_eq!(
            model_shares, packed_shares,
            "SHARE CONSERVATION VIOLATED seed {seed} step {step}"
        );
    }

    #[test]
    fn independent_value_conservation_and_solvency() {
        let threshold = NFT_MINT_THRESHOLD_UNITS;
        for seed in [3u64, 11, 64, 777, 100_003, 999_983] {
            let mut rng = seed ^ 0xA5A5_5A5A;
            let mut slot = MATURITY_DAYS * SLOTS_PER_DAY;
            let mut rs = reward_state(MIGRATION_PHASE_ACTIVE);
            let mut positions: Vec<LedgerPos> = Vec::new();
            let mut total_distributed: u128 = 0;
            let mut total_paid: u128 = 0;

            // seed an initial spread of cohorts (ages 0..96 days)
            for i in 0..32u64 {
                let age_days = i % 130;
                let origin = slot.saturating_sub(age_days * SLOTS_PER_DAY);
                let share = threshold + 1 + i * 7_919;
                let (debt, recorded) = reward_add_share(&mut rs, origin, slot, share).unwrap();
                positions.push(LedgerPos {
                    origin_slot: origin,
                    share,
                    debt,
                    recorded,
                    credited: 0,
                    active: true,
                });
            }
            assert_invariants(
                &rs,
                &positions,
                total_distributed,
                total_paid,
                slot,
                seed,
                0,
            );

            for step in 1..700usize {
                slot = slot
                    .checked_add(next_rand(&mut rng) % (3 * SLOTS_PER_DAY + 5))
                    .unwrap();
                let pidx = (next_rand(&mut rng) as usize) % positions.len();
                match next_rand(&mut rng) % 5 {
                    0 => {
                        // sell-fee distribution
                        let fee = 1 + (next_rand(&mut rng) % 250_000);
                        reward_distribute(&mut rs, fee, slot).unwrap();
                        total_distributed += fee as u128;
                    }
                    1 => {
                        // claim: real settle on shared rs
                        let p = positions[pidx].clone();
                        if p.active && p.share > 0 {
                            let pos = pos_bytes(&p);
                            let (owed, debt, recorded) =
                                reward_pending_and_rebase(&mut rs, &pos, slot, p.share).unwrap();
                            let paid = (p.credited as u128) + (owed as u128);
                            total_paid += paid;
                            positions[pidx].credited = 0;
                            positions[pidx].debt = debt;
                            positions[pidx].recorded = recorded;
                        }
                    }
                    2 => {
                        // sell: settle (bank) -> remove full share -> maybe re-add fresh
                        let p = positions[pidx].clone();
                        if p.active && p.share > 0 {
                            let owed = live_owed_now(&rs, &p, slot);
                            // bank everything owed into credited (claimable later)
                            positions[pidx].credited = owed;
                            let pos = pos_bytes(&p);
                            reward_remove_share(&mut rs, &pos, slot, p.share).unwrap();
                            let live_after = if next_rand(&mut rng) % 2 == 0 {
                                0
                            } else {
                                threshold + 1 + (next_rand(&mut rng) % 400_000)
                            };
                            if live_after > threshold {
                                let (debt, recorded) =
                                    reward_add_share(&mut rs, slot, slot, live_after).unwrap();
                                positions[pidx].origin_slot = slot;
                                positions[pidx].share = live_after;
                                positions[pidx].debt = debt;
                                positions[pidx].recorded = recorded;
                                positions[pidx].active = true;
                            } else {
                                positions[pidx].share = 0;
                                positions[pidx].debt = 0;
                                positions[pidx].recorded = ACTIVE_COHORT_SENTINEL;
                                positions[pidx].active = false;
                                positions[pidx].origin_slot = slot;
                            }
                        }
                    }
                    _ => {
                        // re-enter an inactive position above threshold
                        if !positions[pidx].active {
                            let share = threshold + 1 + (next_rand(&mut rng) % 600_000);
                            let (debt, recorded) =
                                reward_add_share(&mut rs, slot, slot, share).unwrap();
                            positions[pidx] = LedgerPos {
                                origin_slot: slot,
                                share,
                                debt,
                                recorded,
                                credited: positions[pidx].credited,
                                active: true,
                            };
                        }
                    }
                }
                assert_invariants(
                    &rs,
                    &positions,
                    total_distributed,
                    total_paid,
                    slot,
                    seed,
                    step,
                );
            }

            // Final drain: everyone claims; total ever paid must never exceed
            // total ever distributed (strict solvency / over-collateralization).
            for p in positions.iter_mut() {
                if p.active && p.share > 0 {
                    let pos = pos_bytes(p);
                    let (owed, _, _) =
                        reward_pending_and_rebase(&mut rs, &pos, slot, p.share).unwrap();
                    total_paid += (p.credited as u128) + (owed as u128);
                } else {
                    total_paid += p.credited as u128;
                }
                p.credited = 0;
            }
            assert!(
                total_paid <= total_distributed,
                "FINAL DRAIN INSOLVENT seed {seed}: paid {total_paid} > distributed {total_distributed}"
            );
        }
    }
}
