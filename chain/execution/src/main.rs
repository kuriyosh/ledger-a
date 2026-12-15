use alloy_consensus::{
    Header, Receipt, ReceiptEnvelope, Transaction, TxEnvelope,
    proofs::{calculate_receipt_root, calculate_transaction_root},
    transaction::SignerRecoverable,
};
use alloy_eips::eip2718::Decodable2718;
use alloy_primitives::{Address, B256, Bytes, U256};
use alloy_trie::{
    EMPTY_ROOT_HASH, TrieAccount,
    root::{state_root_unhashed, storage_root_unhashed},
};
use anyhow::{Context, Result, ensure};
use reth_chainspec::{Chain, ChainSpec};
use reth_evm::{ConfigureEvm, Evm};
use reth_evm_ethereum::EthEvmConfig;
use revm::{context::TxEnv, database::InMemoryDB, state::AccountInfo};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, BufRead};

const CHAIN_ID: u64 = 31337;
const GAS_LIMIT: u64 = 60_000_000;

#[derive(Deserialize)]
#[serde(tag = "method", rename_all = "camelCase")]
enum Command {
    Propose {
        timestamp: u64,
        head: B256,
        transactions: Vec<Bytes>,
    },
    Commit {
        hash: B256,
    },
    Call {
        to: Address,
        data: Bytes,
    },
}

#[derive(Clone)]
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

impl State {
    fn genesis(relayers: &[Address]) -> Self {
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
            gas_limit: GAS_LIMIT,
            state_root: state_root(&db),
            base_fee_per_gas: Some(0),
            withdrawals_root: Some(EMPTY_ROOT_HASH),
            blob_gas_used: Some(0),
            excess_blob_gas: Some(0),
            parent_beacon_block_root: Some(B256::ZERO),
            ..Default::default()
        };
        Self { db, header }
    }

    fn execute(
        &mut self,
        config: &EthEvmConfig,
        timestamp: u64,
        head: B256,
        raw: Vec<Bytes>,
    ) -> Result<Value> {
        ensure!(timestamp > self.header.timestamp, "timestamp must increase");
        let mut header = Header {
            parent_hash: self.header.hash_slow(),
            number: self.header.number + 1,
            timestamp,
            extra_data: Bytes::copy_from_slice(head.as_slice()),
            gas_used: 0,
            logs_bloom: Default::default(),
            ..self.header.clone()
        };
        self.db
            .cache
            .block_hashes
            .insert(U256::from(self.header.number), header.parent_hash);
        let mut evm = config.evm_for_block(&mut self.db, &header)?;
        let mut txs = Vec::with_capacity(raw.len());
        let mut receipts = Vec::with_capacity(raw.len());
        for bytes in raw {
            let tx = TxEnvelope::decode_2718_exact(&bytes)?;
            ensure!(
                matches!(tx, TxEnvelope::Eip1559(_)) && tx.chain_id() == Some(CHAIN_ID),
                "invalid transaction type or chain"
            );
            ensure!(
                tx.gas_limit() <= GAS_LIMIT - header.gas_used,
                "block gas limit exceeded"
            );
            let tx = tx.try_into_recovered()?;
            let result = evm.transact_commit(&tx)?;
            header.gas_used += result.tx_gas_used();
            let receipt = ReceiptEnvelope::Eip1559(
                Receipt {
                    status: result.is_success().into(),
                    cumulative_gas_used: header.gas_used,
                    logs: result.into_logs(),
                }
                .with_bloom(),
            );
            header.logs_bloom.accrue_bloom(receipt.logs_bloom());
            receipts.push(receipt);
            txs.push(tx.into_inner());
        }
        header.transactions_root = calculate_transaction_root(&txs);
        header.receipts_root = calculate_receipt_root(&receipts);
        header.state_root = state_root(&self.db);
        self.header = header;
        Ok(json!({
            "hash": self.header.hash_slow(),
            "header": self.header,
            "transactions": txs.iter().map(TxEnvelope::tx_hash).collect::<Vec<_>>(),
            "success": receipts.iter().map(ReceiptEnvelope::is_success).collect::<Vec<_>>(),
        }))
    }
}

fn main() -> Result<()> {
    let relayers = std::env::args()
        .skip(1)
        .map(|address| address.parse())
        .collect::<Result<Vec<Address>, _>>()?;
    ensure!(!relayers.is_empty(), "missing genesis relayers");
    let spec = ChainSpec::builder()
        .chain(Chain::from_id(CHAIN_ID))
        .genesis(Default::default())
        .cancun_activated()
        .build();
    let config = EthEvmConfig::new(spec.into());
    let mut finalized = State::genesis(&relayers);
    let mut proposal = None;
    for line in io::stdin().lock().lines() {
        let reply = match serde_json::from_str(&line?)? {
            Command::Propose {
                timestamp,
                head,
                transactions,
            } => {
                ensure!(proposal.is_none(), "previous proposal is still pending");
                // Reads must not observe the speculative writes while quorum is outstanding.
                let mut state = finalized.clone();
                let result = state.execute(&config, timestamp, head, transactions)?;
                proposal = Some(state);
                result
            }
            Command::Commit { hash } => {
                let state = proposal.take().context("no proposal")?;
                ensure!(state.header.hash_slow() == hash, "committed hash mismatch");
                finalized = state;
                json!(hash)
            }
            Command::Call { to, data } => {
                let mut evm = config.evm_for_block(&mut finalized.db, &finalized.header)?;
                let tx = TxEnv::builder()
                    .chain_id(Some(CHAIN_ID))
                    .call(to)
                    .data(data)
                    .gas_limit(GAS_LIMIT)
                    .build()?;
                let result = evm.transact_raw(tx)?.result;
                ensure!(result.is_success(), "call reverted");
                json!(result.output())
            }
        };
        println!("{reply}");
    }
    Ok(())
}
