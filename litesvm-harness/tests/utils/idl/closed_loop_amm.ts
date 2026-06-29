/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/closed_loop_amm.json`.
 */
export type ClosedLoopAmm = {
  "address": "CF3jLS1fUijzYX242z6CKuuxjRBigmXpyExBJ7rALoom",
  "metadata": {
    "name": "closedLoopAmm",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "HeirloomAMM coordinator for Token-2022 hook reward mechanics"
  },
  "instructions": [
    {
      "name": "buyListing",
      "discriminator": [
        115,
        149,
        42,
        108,
        44,
        49,
        140,
        153
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true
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
            ]
          }
        },
        {
          "name": "buyer",
          "writable": true,
          "signer": true
        },
        {
          "name": "seller",
          "writable": true
        },
        {
          "name": "baseMint",
          "writable": true
        },
        {
          "name": "receiptMint"
        },
        {
          "name": "receipt",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "receiptMint"
              }
            ]
          }
        },
        {
          "name": "sellerReceiptIndex",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116,
                  45,
                  111,
                  119,
                  110,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "seller"
              }
            ]
          }
        },
        {
          "name": "buyerReceiptIndex",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116,
                  45,
                  111,
                  119,
                  110,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "buyer"
              }
            ]
          }
        },
        {
          "name": "listing",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  108,
                  105,
                  115,
                  116,
                  105,
                  110,
                  103
                ]
              },
              {
                "kind": "account",
                "path": "pool"
              },
              {
                "kind": "account",
                "path": "receiptMint"
              },
              {
                "kind": "account",
                "path": "seller"
              }
            ]
          }
        },
        {
          "name": "quoteVault",
          "writable": true
        },
        {
          "name": "sellerBase",
          "writable": true
        },
        {
          "name": "buyerBase",
          "writable": true
        },
        {
          "name": "sellerReceipt",
          "writable": true
        },
        {
          "name": "buyerReceipt",
          "writable": true
        },
        {
          "name": "buyerQuote",
          "writable": true
        },
        {
          "name": "sellerQuote",
          "writable": true
        },
        {
          "name": "baseTokenProgram"
        },
        {
          "name": "quoteTokenProgram"
        }
      ],
      "args": [
        {
          "name": "maxPriceLamports",
          "type": "u64"
        }
      ]
    },
    {
      "name": "cancelListing",
      "discriminator": [
        41,
        183,
        50,
        232,
        230,
        233,
        157,
        70
      ],
      "accounts": [
        {
          "name": "seller",
          "writable": true,
          "signer": true,
          "relations": [
            "listing"
          ]
        },
        {
          "name": "listing",
          "writable": true
        },
        {
          "name": "baseMint"
        },
        {
          "name": "receiptMint"
        },
        {
          "name": "sellerBase",
          "writable": true
        },
        {
          "name": "sellerReceipt",
          "writable": true
        },
        {
          "name": "baseTokenProgram"
        },
        {
          "name": "receiptTokenProgram"
        }
      ],
      "args": []
    },
    {
      "name": "claimReward",
      "discriminator": [
        149,
        95,
        181,
        242,
        94,
        90,
        158,
        162
      ],
      "accounts": [
        {
          "name": "pool"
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
            ]
          }
        },
        {
          "name": "baseMint"
        },
        {
          "name": "quoteMint"
        },
        {
          "name": "rewardVault",
          "writable": true
        },
        {
          "name": "holder"
        },
        {
          "name": "holderBase"
        },
        {
          "name": "holderQuote",
          "writable": true
        },
        {
          "name": "transferHookProgram",
          "address": "De4LhsB3fCYUkRosygSYpgWgAqK68d1JRFyXcUggw68r"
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
                "path": "baseMint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                187,
                202,
                130,
                97,
                144,
                221,
                59,
                236,
                25,
                55,
                243,
                161,
                3,
                203,
                83,
                221,
                203,
                232,
                207,
                175,
                149,
                251,
                126,
                60,
                68,
                146,
                234,
                197,
                221,
                25,
                190,
                251
              ]
            }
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
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "holder"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                187,
                202,
                130,
                97,
                144,
                221,
                59,
                236,
                25,
                55,
                243,
                161,
                3,
                203,
                83,
                221,
                203,
                232,
                207,
                175,
                149,
                251,
                126,
                60,
                68,
                146,
                234,
                197,
                221,
                25,
                190,
                251
              ]
            }
          }
        },
        {
          "name": "instructionsSysvar",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "quoteTokenProgram"
        }
      ],
      "args": []
    },
    {
      "name": "createListing",
      "discriminator": [
        18,
        168,
        45,
        24,
        191,
        31,
        117,
        54
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true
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
            ]
          }
        },
        {
          "name": "seller",
          "writable": true,
          "signer": true
        },
        {
          "name": "baseMint",
          "writable": true
        },
        {
          "name": "receiptMint"
        },
        {
          "name": "receipt",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "receiptMint"
              }
            ]
          }
        },
        {
          "name": "sellerReceiptIndex",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116,
                  45,
                  111,
                  119,
                  110,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "seller"
              }
            ]
          }
        },
        {
          "name": "sellerBase",
          "writable": true
        },
        {
          "name": "sellerReceipt",
          "writable": true
        },
        {
          "name": "listing",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  108,
                  105,
                  115,
                  116,
                  105,
                  110,
                  103
                ]
              },
              {
                "kind": "account",
                "path": "pool"
              },
              {
                "kind": "account",
                "path": "receiptMint"
              },
              {
                "kind": "account",
                "path": "seller"
              }
            ]
          }
        },
        {
          "name": "baseTokenProgram"
        },
        {
          "name": "receiptTokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "priceLamports",
          "type": "u64"
        }
      ]
    },
    {
      "name": "executeNftSale",
      "discriminator": [
        93,
        120,
        2,
        120,
        130,
        96,
        102,
        151
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true
        },
        {
          "name": "buyer",
          "signer": true
        },
        {
          "name": "seller",
          "signer": true
        },
        {
          "name": "baseMint",
          "writable": true
        },
        {
          "name": "receiptMint"
        },
        {
          "name": "receipt",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "receiptMint"
              }
            ]
          }
        },
        {
          "name": "sellerReceiptIndex",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116,
                  45,
                  111,
                  119,
                  110,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "seller"
              }
            ]
          }
        },
        {
          "name": "buyerReceiptIndex",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116,
                  45,
                  111,
                  119,
                  110,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "buyer"
              }
            ]
          }
        },
        {
          "name": "quoteVault",
          "writable": true
        },
        {
          "name": "buyerBase",
          "writable": true
        },
        {
          "name": "sellerBase",
          "writable": true
        },
        {
          "name": "buyerQuote",
          "writable": true
        },
        {
          "name": "sellerQuote",
          "writable": true
        },
        {
          "name": "sellerReceipt",
          "writable": true
        },
        {
          "name": "buyerReceipt",
          "writable": true
        },
        {
          "name": "baseTokenProgram"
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
            ]
          }
        }
      ],
      "args": [
        {
          "name": "saleLamports",
          "type": "u64"
        }
      ]
    },
    {
      "name": "initializePool",
      "discriminator": [
        95,
        180,
        10,
        172,
        84,
        174,
        232,
        40
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "pool",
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
            ]
          }
        },
        {
          "name": "baseMint"
        },
        {
          "name": "quoteMint"
        },
        {
          "name": "baseVault"
        },
        {
          "name": "quoteVault"
        },
        {
          "name": "rewardVault"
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
                "path": "baseMint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                187,
                202,
                130,
                97,
                144,
                221,
                59,
                236,
                25,
                55,
                243,
                161,
                3,
                203,
                83,
                221,
                203,
                232,
                207,
                175,
                149,
                251,
                126,
                60,
                68,
                146,
                234,
                197,
                221,
                25,
                190,
                251
              ]
            }
          }
        },
        {
          "name": "rewardState",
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
                "path": "baseMint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                187,
                202,
                130,
                97,
                144,
                221,
                59,
                236,
                25,
                55,
                243,
                161,
                3,
                203,
                83,
                221,
                203,
                232,
                207,
                175,
                149,
                251,
                126,
                60,
                68,
                146,
                234,
                197,
                221,
                25,
                190,
                251
              ]
            }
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
      "name": "initializeReceiptHost",
      "discriminator": [
        147,
        240,
        117,
        229,
        14,
        74,
        47,
        61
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
          "name": "baseMint"
        },
        {
          "name": "ownerReceiptIndex",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116,
                  45,
                  111,
                  119,
                  110,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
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
      "name": "initializeReceiptRegistry",
      "discriminator": [
        40,
        121,
        89,
        179,
        4,
        43,
        222,
        32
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
          "name": "baseMint"
        },
        {
          "name": "receiptMint"
        },
        {
          "name": "ownerBase"
        },
        {
          "name": "ownerReceipt"
        },
        {
          "name": "receipt",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
              },
              {
                "kind": "account",
                "path": "receiptMint"
              }
            ]
          }
        },
        {
          "name": "ownerReceiptIndex",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116,
                  45,
                  111,
                  119,
                  110,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "baseMint"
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
      "name": "swap",
      "discriminator": [
        248,
        198,
        158,
        145,
        225,
        117,
        135,
        200
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true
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
            ]
          }
        },
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "baseMint",
          "writable": true
        },
        {
          "name": "quoteMint"
        },
        {
          "name": "baseVault",
          "writable": true
        },
        {
          "name": "quoteVault",
          "writable": true
        },
        {
          "name": "rewardVault",
          "writable": true
        },
        {
          "name": "userBase",
          "writable": true
        },
        {
          "name": "userQuote",
          "writable": true
        },
        {
          "name": "baseTokenProgram"
        },
        {
          "name": "quoteTokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "quoteToBase",
          "type": "bool"
        },
        {
          "name": "amountIn",
          "type": "u64"
        },
        {
          "name": "minimumOut",
          "type": "u64"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "nftListing",
      "discriminator": [
        254,
        39,
        90,
        234,
        155,
        58,
        137,
        70
      ]
    },
    {
      "name": "nftReceipt",
      "discriminator": [
        153,
        40,
        201,
        0,
        124,
        73,
        47,
        210
      ]
    },
    {
      "name": "nftReceiptOwner",
      "discriminator": [
        250,
        87,
        171,
        150,
        120,
        25,
        160,
        251
      ]
    },
    {
      "name": "pool",
      "discriminator": [
        241,
        154,
        109,
        4,
        17,
        177,
        109,
        188
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "amountIsZero",
      "msg": "Amount is zero"
    },
    {
      "code": 6001,
      "name": "slippage",
      "msg": "Slippage exceeded"
    },
    {
      "code": 6002,
      "name": "missingRewardAccounts",
      "msg": "Missing reward release accounts"
    },
    {
      "code": 6003,
      "name": "missingHookAccounts",
      "msg": "Missing transfer-hook accounts"
    },
    {
      "code": 6004,
      "name": "missingReceiptAccounts",
      "msg": "Missing deterministic receipt accounts"
    },
    {
      "code": 6005,
      "name": "invalidReceipt",
      "msg": "Invalid or stale NFT receipt"
    },
    {
      "code": 6006,
      "name": "receiptNotHeld",
      "msg": "Seller does not hold the receipt NFT"
    },
    {
      "code": 6007,
      "name": "receiptDestinationOccupied",
      "msg": "Buyer receipt account is not empty"
    },
    {
      "code": 6008,
      "name": "listingInactive",
      "msg": "NFT listing is inactive"
    },
    {
      "code": 6009,
      "name": "listingStale",
      "msg": "NFT listing no longer matches the seller base balance"
    },
    {
      "code": 6010,
      "name": "invalidRewardTier",
      "msg": "Reward tier is invalid"
    },
    {
      "code": 6011,
      "name": "noRewardOwed",
      "msg": "No reward owed for this position"
    },
    {
      "code": 6012,
      "name": "insufficientReserves",
      "msg": "Internally tracked reserves are insufficient for this swap"
    },
    {
      "code": 6013,
      "name": "invalidTokenAccount",
      "msg": "Token account must be the canonical associated token account"
    },
    {
      "code": 6014,
      "name": "invalidPoolSetup",
      "msg": "Pool setup is missing the required hook or reward configuration"
    },
    {
      "code": 6015,
      "name": "mathOverflow",
      "msg": "AMM math overflow"
    },
    {
      "code": 6016,
      "name": "salePriceTooLow",
      "msg": "HeirloomNFT rail sale price is below the pool-price floor"
    },
    {
      "code": 6017,
      "name": "nftFloorObservationStale",
      "msg": "NFT floor cannot be used in the same slot as the last post-bonding BASE sell"
    },
    {
      "code": 6018,
      "name": "manualReceiptRegistryDisabled",
      "msg": "Manual receipt registry is disabled"
    },
    {
      "code": 6019,
      "name": "missingTradeState",
      "msg": "Missing short-term trade tax state account"
    },
    {
      "code": 6020,
      "name": "invalidTradeState",
      "msg": "Invalid short-term trade tax state account"
    }
  ],
  "types": [
    {
      "name": "nftListing",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "baseMint",
            "type": "pubkey"
          },
          {
            "name": "receiptMint",
            "type": "pubkey"
          },
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "seller",
            "type": "pubkey"
          },
          {
            "name": "sellerBase",
            "type": "pubkey"
          },
          {
            "name": "sellerReceipt",
            "type": "pubkey"
          },
          {
            "name": "priceLamports",
            "type": "u64"
          },
          {
            "name": "baseAmountSnapshot",
            "type": "u64"
          },
          {
            "name": "originSlotSnapshot",
            "type": "u64"
          },
          {
            "name": "listedSlot",
            "type": "u64"
          },
          {
            "name": "active",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "nftReceipt",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "baseMint",
            "type": "pubkey"
          },
          {
            "name": "receiptMint",
            "type": "pubkey"
          },
          {
            "name": "currentOwner",
            "type": "pubkey"
          },
          {
            "name": "active",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "nftReceiptOwner",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "baseMint",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "receiptMint",
            "type": "pubkey"
          },
          {
            "name": "active",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "pool",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "authorityBump",
            "type": "u8"
          },
          {
            "name": "mode",
            "type": "u8"
          },
          {
            "name": "baseMint",
            "type": "pubkey"
          },
          {
            "name": "quoteMint",
            "type": "pubkey"
          },
          {
            "name": "baseVault",
            "type": "pubkey"
          },
          {
            "name": "quoteVault",
            "type": "pubkey"
          },
          {
            "name": "rewardVault",
            "type": "pubkey"
          },
          {
            "name": "quoteReserve",
            "type": "u64"
          },
          {
            "name": "baseReserve",
            "type": "u64"
          },
          {
            "name": "nftSaleFeeCollected",
            "type": "u64"
          },
          {
            "name": "lastFloorLoweringSwapSlot",
            "type": "u64"
          }
        ]
      }
    }
  ]
};
