use solana_program::{
    account_info::AccountInfo,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    program::invoke,
    program_error::ProgramError,
    pubkey::Pubkey,
};

entrypoint!(process_instruction);

pub fn process_instruction(
    _program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 17 || accounts.len() < 2 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let cpi_router_program = &accounts[0];
    let forwarded_accounts = &accounts[1..];
    let metas = forwarded_accounts
        .iter()
        .map(|account| {
            if account.is_writable {
                AccountMeta::new(*account.key, account.is_signer)
            } else {
                AccountMeta::new_readonly(*account.key, account.is_signer)
            }
        })
        .collect();

    invoke(
        &Instruction {
            program_id: *cpi_router_program.key,
            accounts: metas,
            data: data.to_vec(),
        },
        forwarded_accounts,
    )
}
