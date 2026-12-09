use crate::{bridge, bytes::OwnedBytes};
use botlake_custody::{
    ledger::{Custody, Reply, SystemClock},
    platform::Native,
};
use napi::{
    Env, Error, Result,
    bindgen_prelude::{PromiseRaw, Uint8Array},
};
use napi_derive::napi;
use std::{collections::BTreeMap, ffi::OsString, sync::Arc};

#[napi]
pub struct NativeCustody {
    custody: Arc<Custody<Native>>,
}

#[napi(catch_unwind)]
pub fn open_custody(env: &Env, root: String) -> Result<PromiseRaw<'_, NativeCustody>> {
    bridge::promise(env, async move {
        let custody = Custody::new(
            root,
            bridge::platform()?.clone(),
            Arc::new(SystemClock),
            Arc::new(bridge::executor()?.clone()),
        )
        .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(NativeCustody {
            custody: Arc::new(custody),
        })
    })
}

#[napi(object)]
pub struct ActiveProcess {
    pub handle: String,
    pub owner: String,
    pub key: String,
}

#[napi(object, use_nullable = true)]
pub struct LiveHandle {
    pub handle: String,
    pub owner: String,
    pub key: String,
    pub pid: Option<i32>,
    pub pgid: Option<i32>,
    pub stdout_path: String,
    pub stderr_path: String,
}

#[napi]
impl NativeCustody {
    #[napi(catch_unwind)]
    pub fn request<'e>(
        &self,
        env: &'e Env,
        operation: String,
        payload: OwnedBytes,
        environment: BTreeMap<String, String>,
    ) -> Result<PromiseRaw<'e, Uint8Array>> {
        let custody = self.custody.clone();
        bridge::promise(env, async move {
            let environment = environment
                .into_iter()
                .map(|(k, v)| (OsString::from(k), OsString::from(v)))
                .collect();
            let bytes = match custody.request(&operation, &payload.0, &environment) {
                Reply::Ready(result) => result,
                Reply::Later(pending) => pending.await,
            }
            .map_err(|e| Error::from_reason(e.message))?;
            Ok(bytes.into())
        })
    }

    #[napi(catch_unwind)]
    pub fn active_processes<'e>(&self, env: &'e Env) -> Result<PromiseRaw<'e, Vec<ActiveProcess>>> {
        let custody = self.custody.clone();
        bridge::promise(env, async move {
            Ok(custody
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
    pub fn seal_and_list_live<'e>(&self, env: &'e Env) -> Result<PromiseRaw<'e, Vec<LiveHandle>>> {
        let custody = self.custody.clone();
        bridge::promise(env, async move {
            Ok(custody
                .seal_and_list_live()
                .into_iter()
                .map(|p| LiveHandle {
                    handle: p.handle,
                    owner: p.owner,
                    key: p.key,
                    pid: p.pid,
                    pgid: p.pgid,
                    stdout_path: p.stdout_path,
                    stderr_path: p.stderr_path,
                })
                .collect())
        })
    }

    #[napi(catch_unwind)]
    pub fn fault<'e>(&self, env: &'e Env) -> Result<PromiseRaw<'e, Option<String>>> {
        let custody = self.custody.clone();
        bridge::promise(env, async move { Ok(custody.fault()) })
    }

    #[napi(catch_unwind)]
    pub fn shutdown<'e>(&self, env: &'e Env) -> Result<PromiseRaw<'e, ()>> {
        let custody = self.custody.clone();
        bridge::promise(env, async move {
            custody
                .shutdown()
                .await
                .map_err(|e| Error::from_reason(e.message))
        })
    }
}
