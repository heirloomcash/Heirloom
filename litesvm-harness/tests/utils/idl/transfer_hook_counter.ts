/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/transfer_hook.json`.
 */
export type TransferHook = {
  "address": "De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r",
  "metadata": {
    "name": "transferHook",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Token-2022 transfer hook for Heirloom transfer policy and reward accounting"
  },
  "instructions": [
    {
      "name": "authorizeTransferIntent",
      "discriminator": [
        233,
        252,
        176,
        139,
        124,
        10,
        94,
        0
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "ammAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  109,
                  109,
                  45,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              },
              {
                "kind": "account",
                "path": "pool"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                167,
                9,
                198,
                52,
                163,
                148,
                168,
                229,
                205,
                226,
                226,
                26,
                102,
                48,
                49,
                192,
                255,
                151,
                183,
                130,
                102,
                237,
                203,
                151,
                234,
                158,
                233,
                253,
                234,
                181,
                77,
                56
              ]
            }
          }
        },
        {
          "name": "pool"
        },
        {
          "name": "mint"
        },
        {
          "name": "sourceToken"
        },
        {
          "name": "destinationToken"
        },
        {
          "name": "baseVault"
        },
        {
          "name": "transferIntent",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  116,
                  114,
                  97,
                  110,
                  115,
                  102,
                  101,
                  114,
                  45,
                  105,
                  110,
                  116,
                  101,
                  110,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "sourceToken"
              },
              {
                "kind": "account",
                "path": "destinationToken"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        },
        {
          "name": "rewardAmount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "distributeQuoteReward",
      "discriminator": [
        247,
        50,
        188,
        126,
        163,
        157,
        42,
        245
      ],
      "accounts": [
        {
          "name": "mint"
        },
        {
          "name": "rewardState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "instructionsSysvar",
          "address": "Sysvar1nstructions1111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "initializeExtraAccountMetaList",
      "discriminator": [
        43,
        34,
        13,
        49,
        167,
        88,
        235,
        235
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "extraAccountMetaList",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  120,
                  116,
                  114,
                  97,
                  45,
                  97,
                  99,
                  99,
                  111,
                  117,
                  110,
                  116,
                  45,
                  109,
                  101,
                  116,
                  97,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "baseVault",
          "type": "pubkey"
        },
        {
          "name": "treasuryTokenAccount",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "initializeNftHost",
      "discriminator": [
        101,
        35,
        225,
        91,
        110,
        27,
        60,
        110
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "owner",
          "signer": true
        },
        {
          "name": "mint"
        },
        {
          "name": "vintagePosition",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  105,
                  110,
                  116,
                  97,
                  103,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "owner"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "initializeNftPosition",
      "discriminator": [
        66,
        44,
        243,
        188,
        221,
        159,
        177,
        187
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "owner",
          "signer": true
        },
        {
          "name": "mint"
        },
        {
          "name": "rewardState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "ownerTokenAccount"
        },
        {
          "name": "vintagePosition",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  105,
                  110,
                  116,
                  97,
                  103,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "owner"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "initializeRewardState",
      "discriminator": [
        60,
        253,
        250,
        204,
        156,
        103,
        4,
        254
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "mint"
        },
        {
          "name": "rewardState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "initializeVintageExtraAccountMetaList",
      "discriminator": [
        239,
        233,
        126,
        47,
        91,
        104,
        31,
        88
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "extraAccountMetaList",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  120,
                  116,
                  114,
                  97,
                  45,
                  97,
                  99,
                  99,
                  111,
                  117,
                  110,
                  116,
                  45,
                  109,
                  101,
                  116,
                  97,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "baseVault",
          "type": "pubkey"
        },
        {
          "name": "treasuryTokenAccount",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "initializeVintagePosition",
      "discriminator": [
        168,
        18,
        154,
        98,
        83,
        203,
        0,
        162
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "owner",
          "signer": true
        },
        {
          "name": "mint"
        },
        {
          "name": "vintagePosition",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  105,
                  110,
                  116,
                  97,
                  103,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "owner"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "remintNftPosition",
      "discriminator": [
        133,
        185,
        85,
        227,
        50,
        75,
        98,
        14
      ],
      "accounts": [
        {
          "name": "owner",
          "signer": true
        },
        {
          "name": "mint"
        },
        {
          "name": "rewardState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "ownerTokenAccount"
        },
        {
          "name": "vintagePosition",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  105,
                  110,
                  116,
                  97,
                  103,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "owner"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        }
      ],
      "args": []
    },
    {
      "name": "settleReward",
      "discriminator": [
        199,
        79,
        145,
        49,
        213,
        101,
        70,
        251
      ],
      "accounts": [
        {
          "name": "mint"
        },
        {
          "name": "owner"
        },
        {
          "name": "rewardState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "vintagePosition",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  105,
                  110,
                  116,
                  97,
                  103,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "owner"
              }
            ]
          }
        },
        {
          "name": "ownerBase"
        },
        {
          "name": "instructionsSysvar",
          "address": "Sysvar1nstructions1111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "transferHook",
      "discriminator": [
        105,
        37,
        101,
        197,
        75,
        251,
        102,
        26
      ],
      "accounts": [
        {
          "name": "sourceToken"
        },
        {
          "name": "mint"
        },
        {
          "name": "destinationToken"
        },
        {
          "name": "owner"
        },
        {
          "name": "extraAccountMetaList",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  120,
                  116,
                  114,
                  97,
                  45,
                  97,
                  99,
                  99,
                  111,
                  117,
                  110,
                  116,
                  45,
                  109,
                  101,
                  116,
                  97,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "baseVault"
        },
        {
          "name": "instructionsSysvar",
          "address": "Sysvar1nstructions1111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "rewardState",
      "discriminator": [
        86,
        245,
        149,
        170,
        90,
        108,
        31,
        251
      ]
    },
    {
      "name": "transferIntent",
      "discriminator": [
        178,
        203,
        155,
        38,
        191,
        229,
        173,
        173
      ]
    },
    {
      "name": "vintagePosition",
      "discriminator": [
        17,
        11,
        231,
        74,
        203,
        68,
        86,
        239
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "amountTooBig",
      "msg": "The amount is too big"
    },
    {
      "code": 6001,
      "name": "isNotCurrentlyTransferring",
      "msg": "The token is not currently transferring"
    },
    {
      "code": 6002,
      "name": "destinationNotAllowed",
      "msg": "Destination must be the AMM base vault or authorized sale rail"
    },
    {
      "code": 6003,
      "name": "invalidTier",
      "msg": "Recorded reward tier is out of range"
    },
    {
      "code": 6004,
      "name": "belowMintThreshold",
      "msg": "Wallet balance is below the fixed 100,000 HEIR NFT mint threshold"
    },
    {
      "code": 6005,
      "name": "notNftPosition",
      "msg": "Position is not an NFT position"
    },
    {
      "code": 6006,
      "name": "alreadyMinted",
      "msg": "NFT position is already active; sell to forfeit before re-minting"
    },
    {
      "code": 6007,
      "name": "rewardReleaseNotAuthorized",
      "msg": "Reward settlement amount does not match the position's owed amount"
    },
    {
      "code": 6008,
      "name": "noRewardOwed",
      "msg": "Position has no payable reward"
    },
    {
      "code": 6009,
      "name": "quoteRewardNotSwap",
      "msg": "Quote reward operation must carry a consumed HeirloomAMM transfer intent"
    },
    {
      "code": 6010,
      "name": "hookMetaAuthorityMismatch",
      "msg": "Extra account meta list initializer must be the mint transfer-hook authority"
    },
    {
      "code": 6011,
      "name": "hookProgramMismatch",
      "msg": "Mint transfer-hook program id must match this hook program"
    },
    {
      "code": 6012,
      "name": "rewardMathOverflow",
      "msg": "Reward math overflow"
    },
    {
      "code": 6013,
      "name": "invalidTransferIntent",
      "msg": "Invalid HeirloomAMM transfer intent"
    }
  ],
  "types": [
    {
      "name": "rewardState",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "acc",
            "type": {
              "array": [
                "u128",
                50
              ]
            }
          },
          {
            "name": "tierShares",
            "type": {
              "array": [
                "u64",
                50
              ]
            }
          },
          {
            "name": "vault",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "transferIntent",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "sourceToken",
            "type": "pubkey"
          },
          {
            "name": "destinationToken",
            "type": "pubkey"
          },
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "rewardAmount",
            "type": "u64"
          },
          {
            "name": "slot",
            "type": "u64"
          },
          {
            "name": "transferConsumed",
            "type": "bool"
          },
          {
            "name": "rewardConsumed",
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "vintagePosition",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "vintageStartSlot",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "rewardDebt",
            "type": "u128"
          },
          {
            "name": "recordedTier",
            "type": "u8"
          },
          {
            "name": "rewardCredited",
            "type": "u64"
          },
          {
            "name": "shareAmount",
            "type": "u64"
          },
          {
            "name": "nftMode",
            "type": "u8"
          },
          {
            "name": "lifetimeEarned",
            "type": "u64"
          }
        ]
      }
    }
  ]
};
