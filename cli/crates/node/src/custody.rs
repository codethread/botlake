use crate::bridge;
use botlake_custody::{
    ledger::{Custody, Reply, SystemClock},
    platform::Native,
};
use napi::{
    Env, Error, Result,
    bindgen_prelude::{PromiseRaw, Uint8Array, Uint8ArraySlice},
};
use napi_derive::napi;
use std::{collections::BTreeMap, ffi::OsString, sync::Arc};

#[napi]
pub struct CustodyInstance {
    ledger: Arc<Custody<Native>>,
}

#[napi(catch_unwind)]
pub fn open_custody(env: &Env, root: String) -> Result<PromiseRaw<'_, CustodyInstance>> {
    bridge::promise(env, async move {
        let ledger = Custody::new(
            root,
            bridge::platform()?.clone(),
            Arc::new(SystemClock),
            Arc::new(bridge::executor()?.clone()),
        )
        .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(CustodyInstance {
            ledger: Arc::new(ledger),
        })
    })
}

#[napi(object)]
pub struct ActiveProcess {
    pub handle: String,
    pub owner: String,
    pub key: String,
}

#[napi]
impl CustodyInstance {
    #[napi(catch_unwind)]
    pub fn request<'e>(
        &self,
        env: &'e Env,
        operation: String,
        payload: Uint8ArraySlice,
        environment: BTreeMap<String, String>,
    ) -> Result<PromiseRaw<'e, Uint8Array>> {
        // Never retain a view into a mutable or transferable JS buffer.
        let payload = payload.to_vec();
        let ledger = self.ledger.clone();
        bridge::promise(env, async move {
            let environment = environment
                .into_iter()
                .map(|(k, v)| (OsString::from(k), OsString::from(v)))
                .collect();
            let bytes = match ledger.call(&operation, &payload, &environment) {
                Reply::Ready(result) => result,
                Reply::Later(pending) => pending.await,
            }
            .map_err(|e| Error::from_reason(e.message))?;
            Ok(bytes.into())
        })
    }

    #[napi(catch_unwind)]
    pub fn active_processes<'e>(&self, env: &'e Env) -> Result<PromiseRaw<'e, Vec<ActiveProcess>>> {
        let ledger = self.ledger.clone();
        bridge::promise(env, async move {
            Ok(ledger
                .active_processes()
                .into_iter()
                .map(|p| ActiveProcess {
                    handle: p.handle,
                    owner: p.owner,
                    key: p.key,
                })
                .collect())
        })
    }

    #[napi(catch_unwind)]
    pub fn fault<'e>(&self, env: &'e Env) -> Result<PromiseRaw<'e, Option<String>>> {
        let ledger = self.ledger.clone();
        bridge::promise(env, async move { Ok(ledger.fault()) })
    }

    #[napi(catch_unwind)]
    pub fn shutdown<'e>(&self, env: &'e Env) -> Result<PromiseRaw<'e, ()>> {
        let ledger = self.ledger.clone();
        bridge::promise(env, async move {
            ledger
                .shutdown()
                .await
                .map_err(|e| Error::from_reason(e.message))
        })
    }
}
