mod storage;

use alloy_consensus::{
    Header, Receipt, ReceiptEnvelope, Transaction, TxEnvelope,
    proofs::{calculate_receipt_root, calculate_transaction_root},
    transaction::SignerRecoverable,
};
use alloy_eips::eip2718::Decodable2718;
use alloy_primitives::{Address, B256, Bytes, TxKind, U256, b256, keccak256};
use alloy_trie::{
    EMPTY_ROOT_HASH, TrieAccount,
    root::{state_root_unhashed, storage_root_unhashed},
};
use anyhow::{Context, Result, ensure};
use reth_chainspec::{Chain, ChainSpec};
use reth_evm::{ConfigureEvm, Evm};
use reth_evm_ethereum::EthEvmConfig;
use revm::{context::TxEnv, database::InMemoryDB, state::AccountInfo};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead},
    path::Path,
};
use storage::Archive;

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Plan {
    timestamp: u64,
    head: B256,
    transactions: Vec<Bytes>,
    registry: Option<Address>,
}

#[derive(Deserialize)]
#[serde(tag = "method", rename_all = "camelCase")]
enum Command {
    Propose(Plan),
    Pending {
        plans: Vec<Plan>,
        #[serde(flatten)]
        query: Query,
    },
    Block {
        number: u64,
    },
    Commit {
        hash: B256,
    },
    Info,
    Read {
        number: Option<u64>,
        #[serde(flatten)]
        query: Query,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Query {
    Account {
        address: Address,
        registry: Option<Address>,
        raw: Option<Bytes>,
    },
    Storage {
        address: Address,
        slot: U256,
    },
    Call {
        from: Option<Address>,
        to: Option<Address>,
        data: Bytes,
        value: Option<U256>,
        gas: Option<u64>,
    },
}

#[derive(Clone, Default)]
struct State {
    db: InMemoryDB,
    header: Header,
}

fn state_root(db: &InMemoryDB) -> B256 {
    state_root_unhashed(db.cache.accounts.iter().filter_map(|(address, account)| {
        let info = account.info().filter(|info| !info.is_empty())?;
        let slots = account
            .storage
            .iter()
            .filter(|(_, value)| !value.is_zero())
            .map(|(key, value)| (B256::from(*key), *value));
        Some((
            *address,
            TrieAccount {
                nonce: info.nonce,
                balance: info.balance,
                storage_root: storage_root_unhashed(slots),
                code_hash: info.code_hash,
            },
        ))
    }))
}

fn storage(db: &InMemoryDB, account: Address, slot: U256) -> U256 {
    db.cache
        .accounts
        .get(&account)
        .and_then(|a| a.storage.get(&slot))
        .copied()
        .unwrap_or_default()
}

fn mapping(key: U256, slot: U256) -> U256 {
    let mut data = [0; 64];
    data[..32].copy_from_slice(&key.to_be_bytes::<32>());
    data[32..].copy_from_slice(&slot.to_be_bytes::<32>());
    U256::from_be_bytes(keccak256(data).0)
}

// Reads must use the same packed fields as RegistryLayout, including changes earlier in this block.
fn eligible(db: &InMemoryDB, registry: Option<Address>, sender: Address, timestamp: u64) -> bool {
    let Some(registry) = registry else {
        return true;
    };
    let slot: U256 =
        b256!("8fe41602647df745ca7420aedc6edbf55eb356a7ee29e0fe07118b9b158f2e00").into();
    if !storage(db, registry, slot + U256::from(2)).bit(0) {
        return true;
    }
    let key = U256::from_be_slice(sender.as_slice());
    let blocklist = storage(db, registry, slot + U256::from(9));
    let blocklist = Address::from_word(B256::from(blocklist));
    if blocklist.is_zero() || storage(db, blocklist, mapping(key, U256::ZERO)).bit(0) {
        return false;
    }
    let account = storage(db, registry, mapping(key, slot));
    let vasp = (account >> 16usize) & U256::from(u32::MAX);
    let expiry = (account >> 48usize).wrapping_to::<u64>();
    account.wrapping_to::<u8>() == 1
        && (expiry == 0 || timestamp <= expiry)
        && storage(db, registry, mapping(vasp, slot + U256::ONE)).wrapping_to::<u8>() == 1
}

#[test]
fn blocklist_overrides_active_registration() {
    let mut db = InMemoryDB::default();
    let registry = Address::repeat_byte(0x22);
    let blocklist = Address::repeat_byte(0x33);
    let sender = Address::repeat_byte(0x11);
    let base: U256 =
        b256!("8fe41602647df745ca7420aedc6edbf55eb356a7ee29e0fe07118b9b158f2e00").into();
    let key = U256::from_be_slice(sender.as_slice());
    for (slot, value) in [
        (base + U256::from(2), U256::ONE),
        (
            base + U256::from(9),
            U256::from_be_slice(blocklist.as_slice()),
        ),
        (mapping(key, base), U256::from(0x301)),
        (mapping(U256::ZERO, base + U256::ONE), U256::ONE),
    ] {
        db.insert_account_storage(registry, slot, value).unwrap();
    }
    assert!(eligible(&db, Some(registry), sender, 1000));
    let entry = mapping(key, U256::ZERO);
    db.insert_account_storage(blocklist, entry, U256::ONE)
        .unwrap();
    assert!(!eligible(&db, Some(registry), sender, 1000));
    db.insert_account_storage(blocklist, entry, U256::ZERO)
        .unwrap();
    assert!(eligible(&db, Some(registry), sender, 1000));
}

impl State {
    fn genesis(relayers: &[Address], chain_id: u64, gas_limit: u64) -> Self {
        let mut db = InMemoryDB::default();
        for &relayer in relayers {
            db.insert_account_info(
                relayer,
                AccountInfo {
                    balance: U256::from(1_000_000_000_000_000_000_000u128),
                    ..Default::default()
                },
            );
        }
        let header = Header {
            gas_limit,
            state_root: state_root(&db),
            base_fee_per_gas: Some(0),
            extra_data: Bytes::copy_from_slice(&chain_id.to_be_bytes()),
            withdrawals_root: Some(EMPTY_ROOT_HASH),
            blob_gas_used: Some(0),
            excess_blob_gas: Some(0),
            parent_beacon_block_root: Some(B256::ZERO),
            ..Default::default()
        };
        Self { db, header }
    }

    fn query(&mut self, config: &EthEvmConfig, query: Query) -> Result<Value> {
        match query {
            Query::Account {
                address,
                registry,
                raw,
            } => {
                if let Some(bytes) = raw {
                    let tx = TxEnvelope::decode_2718_exact(&bytes)?;
                    ensure!(
                        matches!(tx, TxEnvelope::Eip1559(_))
                            && tx.chain_id() == Some(config.chain_spec().chain().id())
                            && tx.recover_signer()? == address,
                        "invalid transaction"
                    );
                }
                let info = self
                    .db
                    .cache
                    .accounts
                    .get(&address)
                    .and_then(|a| a.info())
                    .unwrap_or_default();
                let code = self
                    .db
                    .cache
                    .contracts
                    .get(&info.code_hash)
                    .map(|c| c.original_bytes())
                    .unwrap_or_default();
                Ok(
                    json!({"nonce": info.nonce, "balance": info.balance, "code": code,
                    "eligible": eligible(&self.db, registry, address, self.header.timestamp)}),
                )
            }
            Query::Storage { address, slot } => {
                Ok(json!(B256::from(storage(&self.db, address, slot))))
            }
            Query::Call {
                from,
                to,
                data,
                value,
                gas,
            } => {
                let caller = from.unwrap_or_default();
                let nonce = self
                    .db
                    .cache
                    .accounts
                    .get(&caller)
                    .map_or(0, |a| a.info.nonce);
                let tx = TxEnv::builder()
                    .chain_id(Some(config.chain_spec().chain().id()))
                    .caller(caller)
                    .nonce(nonce)
                    .kind(to.map(TxKind::Call).unwrap_or(TxKind::Create))
                    .data(data)
                    .value(value.unwrap_or_default())
                    .gas_limit(
                        gas.unwrap_or(self.header.gas_limit)
                            .min(self.header.gas_limit),
                    )
                    .build()?;
                let mut evm = config.evm_for_block(&mut self.db, &self.header)?;
                let result = evm.transact_raw(tx)?.result;
                Ok(
                    json!({"success":result.is_success(),"data": result.output().cloned().unwrap_or_default(),"gas":result.tx_gas_used()}),
                )
            }
        }
    }

    fn execute(&mut self, config: &EthEvmConfig, plan: &Plan) -> Result<Value> {
        ensure!(
            plan.timestamp > self.header.timestamp,
            "timestamp must increase"
        );
        let mut header = Header {
            parent_hash: self.header.hash_slow(),
            number: self.header.number + 1,
            timestamp: plan.timestamp,
            extra_data: Bytes::copy_from_slice(plan.head.as_slice()),
            gas_used: 0,
            logs_bloom: Default::default(),
            ..self.header.clone()
        };
        self.db
            .cache
            .block_hashes
            .insert(U256::from(self.header.number), header.parent_hash);
        let mut evm = config.evm_for_block(&mut self.db, &header)?;
        let mut txs = Vec::new();
        let mut receipts = Vec::new();
        let mut results = Vec::new();
        let mut excluded = Vec::new();
        for bytes in &plan.transactions {
            let tx = TxEnvelope::decode_2718_exact(bytes)?;
            ensure!(
                matches!(tx, TxEnvelope::Eip1559(_))
                    && tx.chain_id() == Some(config.chain_spec().chain().id()),
                "invalid transaction type or chain"
            );
            ensure!(
                tx.gas_limit() <= header.gas_limit - header.gas_used,
                "block gas limit exceeded"
            );
            let tx = tx.try_into_recovered()?;
            let sender = tx.signer();
            let info = evm
                .db()
                .cache
                .accounts
                .get(&sender)
                .and_then(|a| a.info())
                .unwrap_or_default();
            let reason = if !eligible(evm.db(), plan.registry, sender, plan.timestamp) {
                Some("SENDER_NOT_ALLOWED")
            } else if tx.nonce() != info.nonce {
                Some("INVALID_NONCE")
            } else if tx
                .value()
                .saturating_add(U256::from(tx.gas_limit()) * U256::from(tx.max_fee_per_gas()))
                > info.balance
            {
                Some("INSUFFICIENT_FUNDS")
            } else {
                None
            };
            if let Some(reason) = reason {
                excluded.push(json!({"hash": tx.tx_hash(), "reason": reason}));
                continue;
            }
            let result = match evm.transact_commit(&tx) {
                Ok(result) => result,
                Err(revm::context_interface::result::EVMError::Transaction(_)) => {
                    excluded.push(json!({"hash": tx.tx_hash(), "reason":"INVALID_TX"}));
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let used = result.tx_gas_used();
            header.gas_used += used;
            let contract = result.created_address();
            let receipt = ReceiptEnvelope::Eip1559(
                Receipt {
                    status: result.is_success().into(),
                    cumulative_gas_used: header.gas_used,
                    logs: result.into_logs(),
                }
                .with_bloom(),
            );
            results.push(json!({"gasUsed": used, "cumulativeGasUsed":header.gas_used, "contractAddress":contract,
                "logs": receipt.logs(), "logsBloom": receipt.logs_bloom()}));
            header.logs_bloom.accrue_bloom(receipt.logs_bloom());
            receipts.push(receipt);
            txs.push(tx.into_inner());
        }
        header.transactions_root = calculate_transaction_root(&txs);
        header.receipts_root = calculate_receipt_root(&receipts);
        header.state_root = state_root(&self.db);
        self.header = header;
        Ok(
            json!({"hash": self.header.hash_slow(), "header": self.header, "results":results,"excluded":excluded,
            "transactions": txs.iter().map(TxEnvelope::tx_hash).collect::<Vec<_>>(),
            "success": receipts.iter().map(ReceiptEnvelope::is_success).collect::<Vec<_>>()}),
        )
    }
}

fn main() -> Result<()> {
    let relayers = std::env::args()
        .skip(1)
        .map(|address| address.parse())
        .collect::<Result<Vec<Address>, _>>()?;
    ensure!(!relayers.is_empty(), "missing genesis relayers");
    let chain_id = std::env::var("EXEC_CHAIN_ID")
        .unwrap_or_else(|_| "31337".into())
        .parse()?;
    let gas_limit = std::env::var("EXEC_GAS_LIMIT")
        .unwrap_or_else(|_| "60000000".into())
        .parse()?;
    let spec = ChainSpec::builder()
        .chain(Chain::from_id(chain_id))
        .genesis(Default::default())
        .cancun_activated()
        .build();
    let config = EthEvmConfig::new(spec.into());
    let genesis = State::genesis(&relayers, chain_id, gas_limit);
    let archive = std::env::var_os("EXEC_DATA_DIR")
        .map(|dir| Archive::open(Path::new(&dir), &genesis))
        .transpose()?;
    let mut finalized = if let Some(db) = &archive {
        db.load(&config, db.height()?)?
    } else {
        genesis.clone()
    };
    let mut proposal = None;
    let mut pending: Option<(Vec<Plan>, State)> = None;
    for line in io::stdin().lock().lines() {
        let Ok(command) = serde_json::from_str::<Command>(&line?) else {
            println!("{}", json!({"error":"invalid execution request"}));
            continue;
        };
        let reply = match command {
            Command::Block { number } => {
                archive.as_ref().context("missing archive")?.block(number)?
            }
            Command::Pending { plans, query } => {
                let simulate = || -> Result<Value> {
                    if let Some((cached, state)) = &mut pending
                        && *cached == plans
                    {
                        return state.query(&config, query);
                    }
                    let mut state = finalized.clone();
                    for plan in &plans {
                        state.execute(&config, plan)?;
                    }
                    let result = state.query(&config, query)?;
                    pending = Some((plans, state));
                    Ok(result)
                };
                simulate().unwrap_or_else(|err| json!({"error":err.to_string()}))
            }
            Command::Propose(plan) => {
                ensure!(proposal.is_none(), "previous proposal is still pending");
                let mut state = finalized.clone();
                let result = state.execute(&config, &plan)?;
                proposal = Some((state, plan, result.clone()));
                result
            }
            Command::Commit { hash } => {
                let (state, plan, result) = proposal.take().context("no proposal")?;
                ensure!(state.header.hash_slow() == hash, "committed hash mismatch");
                if let Some(db) = &archive {
                    db.save(&state, &plan, &result)?;
                }
                finalized = state;
                pending = None;
                json!(hash)
            }
            Command::Info => {
                json!({"genesis":{"header":genesis.header,"hash":genesis.header.hash_slow()},"height":finalized.header.number,"hash":finalized.header.hash_slow()})
            }
            Command::Read { number, query } => {
                let result = match number {
                    Some(n) if n != finalized.header.number => archive
                        .as_ref()
                        .context("historical reads require MDBX")
                        .and_then(|db| db.load(&config, n))
                        .and_then(|mut state| state.query(&config, query)),
                    _ => finalized.query(&config, query),
                };
                result.unwrap_or_else(|err| json!({"error":err.to_string()}))
            }
        };
        println!("{reply}");
    }
    Ok(())
}
