use crate::{Plan, State};
use alloy_primitives::B256;
use anyhow::{Context, Result, ensure};
use reth_evm_ethereum::EthEvmConfig;
use reth_libmdbx::{Environment, Geometry, WriteFlags};
use serde_json::Value;
use std::path::Path;

const INTERVAL: u64 = 100;

pub struct Archive(Environment);

impl Archive {
    pub fn open(path: &Path, genesis: &State) -> Result<Self> {
        std::fs::create_dir_all(path)?;
        let env = Environment::builder()
            .set_geometry(Geometry {
                size: Some(0..(1usize << 40)),
                growth_step: Some(16 << 20),
                ..Default::default()
            })
            .open(path)?;
        let tx = env.begin_rw_txn()?;
        let db = tx.open_db(None)?.dbi();
        let hash = genesis.header.hash_slow();
        if let Some(saved) = tx.get::<Vec<u8>>(db, b"genesis")? {
            ensure!(saved == hash.as_slice(), "genesis differs from database");
        } else {
            tx.put(db, b"genesis", hash.as_slice(), WriteFlags::empty())?;
            tx.put(
                db,
                b"state/0",
                serde_json::to_vec(&(&genesis.header, &genesis.db.cache))?,
                WriteFlags::empty(),
            )?;
        }
        tx.commit()?;
        Ok(Self(env))
    }

    pub fn save(&self, state: &State, plan: &Plan, result: &Value) -> Result<()> {
        let tx = self.0.begin_rw_txn()?;
        let db = tx.open_db(None)?.dbi();
        let n = state.header.number;
        let hash = state.header.hash_slow();
        if let Some(existing) = tx.get::<Vec<u8>>(db, &n.to_be_bytes())? {
            let (saved, _, _): (B256, Plan, Value) = serde_json::from_slice(&existing)?;
            ensure!(saved == hash, "conflicting persisted block {n}");
            return Ok(());
        }
        tx.put(
            db,
            n.to_be_bytes(),
            serde_json::to_vec(&(hash, plan, result))?,
            WriteFlags::empty(),
        )?;
        if n.is_multiple_of(INTERVAL) {
            tx.put(
                db,
                format!("state/{n}"),
                serde_json::to_vec(&(&state.header, &state.db.cache))?,
                WriteFlags::empty(),
            )?;
        }
        tx.put(db, b"height", n.to_be_bytes(), WriteFlags::empty())?;
        tx.commit()?;
        Ok(())
    }

    pub fn block(&self, n: u64) -> Result<Value> {
        let tx = self.0.begin_ro_txn()?;
        let db = tx.open_db(None)?.dbi();
        let bytes = tx
            .get::<Vec<u8>>(db, &n.to_be_bytes())?
            .context("missing block")?;
        let (_, _, result): (B256, Plan, Value) = serde_json::from_slice(&bytes)?;
        Ok(result)
    }

    pub fn height(&self) -> Result<u64> {
        let tx = self.0.begin_ro_txn()?;
        let db = tx.open_db(None)?.dbi();
        let bytes = tx
            .get::<Vec<u8>>(db, b"height")?
            .unwrap_or_else(|| vec![0; 8]);
        Ok(u64::from_be_bytes(
            bytes.try_into().ok().context("bad height")?,
        ))
    }

    pub fn load(&self, config: &EthEvmConfig, n: u64) -> Result<State> {
        let start = n - n % INTERVAL;
        let tx = self.0.begin_ro_txn()?;
        let db = tx.open_db(None)?.dbi();
        let bytes = tx
            .get::<Vec<u8>>(db, format!("state/{start}").as_bytes())?
            .context("missing snapshot")?;
        let mut state = State::default();
        (state.header, state.db.cache) = serde_json::from_slice(&bytes)?;
        ensure!(
            crate::state_root(&state.db) == state.header.state_root,
            "corrupt state snapshot"
        );
        for height in (start + 1)..=n {
            let bytes = tx
                .get::<Vec<u8>>(db, &height.to_be_bytes())?
                .context("missing block")?;
            let (hash, plan, _): (B256, Plan, Value) = serde_json::from_slice(&bytes)?;
            state.execute(config, &plan)?;
            ensure!(state.header.hash_slow() == hash, "corrupt block {height}");
        }
        Ok(state)
    }
}
