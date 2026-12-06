//! The ledger, the observer and pending jobs belong to the native process, not
//! a JS request, Worker, or libuv pool slot. Only the deferred belongs to its
//! initiating JS environment: napi-rs detaches it when that environment dies.
use botlake_custody::platform::Native;
use futures_executor::ThreadPool;
use futures_util::FutureExt;
use napi::bindgen_prelude::{PromiseRaw, ToNapiValue};
use napi::{Env, Error, JsValue, Result};
use std::{future::Future, panic::AssertUnwindSafe, sync::OnceLock};

// Contract-only receipt: a Worker may vanish while the reply is still pending.
#[cfg(all(feature = "panic-probe", not(test)))]
static SETTLED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

#[cfg(all(feature = "panic-probe", not(test)))]
#[napi_derive::napi(catch_unwind)]
pub fn completed_replies_probe() -> u32 {
    SETTLED.load(std::sync::atomic::Ordering::Acquire)
}

pub fn platform() -> Result<&'static Native> {
    static PLATFORM: OnceLock<std::io::Result<Native>> = OnceLock::new();
    PLATFORM
        .get_or_init(Native::new)
        .as_ref()
        .map_err(|e| Error::from_reason(format!("custody bridge initialization: {e}")))
}

pub fn executor() -> Result<&'static ThreadPool> {
    static POOL: OnceLock<std::io::Result<ThreadPool>> = OnceLock::new();
    POOL.get_or_init(|| {
        ThreadPool::builder()
            .pool_size(4)
            .name_prefix("custody-work-")
            .create()
    })
    .as_ref()
    .map_err(|e| Error::from_reason(format!("custody bridge initialization: {e}")))
}

pub fn promise<T: ToNapiValue + Send + 'static>(
    env: &Env,
    work: impl Future<Output = Result<T>> + Send + 'static,
) -> Result<PromiseRaw<'_, T>> {
    let pool = executor()?;
    let (reply, promise) = env.create_deferred()?;
    pool.spawn_ok(async move {
        match AssertUnwindSafe(work).catch_unwind().await {
            Ok(Ok(value)) => reply.resolve(move |_| Ok(value)),
            Ok(Err(e)) => reply.reject(e),
            Err(panic) => {
                let why = panic
                    .downcast_ref::<String>()
                    .map(String::as_str)
                    .or_else(|| panic.downcast_ref::<&str>().copied())
                    .unwrap_or("non-string panic");
                reply.reject(Error::from_reason(format!(
                    "native custody task panicked: {why}"
                )));
            }
        }
        #[cfg(all(feature = "panic-probe", not(test)))]
        SETTLED.fetch_add(1, std::sync::atomic::Ordering::Release);
    });
    Ok(PromiseRaw::new(env.raw(), promise.raw()))
}

#[cfg(all(feature = "panic-probe", not(test)))]
#[napi_derive::napi(catch_unwind)]
pub fn panic_async_probe(env: &Env) -> Result<PromiseRaw<'_, ()>> {
    promise(env, async { panic!("botlake-node deliberate async panic") })
}
