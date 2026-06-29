use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    program::invoke,
    program_error::ProgramError,
    pubkey::Pubkey,
};

const AMM_SWAP_DISCRIMINATOR: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];

entrypoint!(process_instruction);

pub fn process_instruction(
    _program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 17 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let quote_to_base = data[0];
    if quote_to_base > 1 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let amount_in = u64::from_le_bytes(data[1..9].try_into().unwrap());
    let minimum_out = u64::from_le_bytes(data[9..17].try_into().unwrap());

    let mut iter = accounts.iter();
    let amm_program = next_account_info(&mut iter)?;
    let pool = next_account_info(&mut iter)?;
    let amm_authority = next_account_info(&mut iter)?;
    let user = next_account_info(&mut iter)?;
    let base_mint = next_account_info(&mut iter)?;
    let quote_mint = next_account_info(&mut iter)?;
    let base_vault = next_account_info(&mut iter)?;
    let quote_vault = next_account_info(&mut iter)?;
    let reward_vault = next_account_info(&mut iter)?;
    let user_base = next_account_info(&mut iter)?;
    let user_quote = next_account_info(&mut iter)?;
    let base_token_program = next_account_info(&mut iter)?;
    let quote_token_program = next_account_info(&mut iter)?;
    let system_program = next_account_info(&mut iter)?;

    let mut ix_data = AMM_SWAP_DISCRIMINATOR.to_vec();
    ix_data.push(quote_to_base);
    ix_data.extend_from_slice(&amount_in.to_le_bytes());
    ix_data.extend_from_slice(&minimum_out.to_le_bytes());

    let mut metas = vec![
        AccountMeta::new(*pool.key, false),
        AccountMeta::new_readonly(*amm_authority.key, false),
        AccountMeta::new(*user.key, true),
        AccountMeta::new(*base_mint.key, false),
        AccountMeta::new_readonly(*quote_mint.key, false),
        AccountMeta::new(*base_vault.key, false),
        AccountMeta::new(*quote_vault.key, false),
        AccountMeta::new(*reward_vault.key, false),
        AccountMeta::new(*user_base.key, false),
        AccountMeta::new(*user_quote.key, false),
        AccountMeta::new_readonly(*base_token_program.key, false),
        AccountMeta::new_readonly(*quote_token_program.key, false),
        AccountMeta::new_readonly(*system_program.key, false),
    ];
    metas.extend(accounts[14..].iter().map(|account| {
        if account.is_writable {
            AccountMeta::new(*account.key, account.is_signer)
        } else {
            AccountMeta::new_readonly(*account.key, account.is_signer)
        }
    }));

    let ix = Instruction {
        program_id: *amm_program.key,
        accounts: metas,
        data: ix_data,
    };
    invoke(&ix, accounts)?;
    Ok(())
}
