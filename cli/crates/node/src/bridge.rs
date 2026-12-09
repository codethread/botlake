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

static PLATFORM: OnceLock<std::io::Result<Native>> = OnceLock::new();

pub fn platform() -> Result<&'static Native> {
    PLATFORM
        .get_or_init(Native::new)
        .as_ref()
        .map_err(|e| Error::from_reason(format!("custody bridge initialization: {e}")))
}

/// Sampling diagnostics must not start the observer or wait for its state lock.
pub fn exit_notice_panics() -> (u32, Option<libc::pid_t>) {
    match PLATFORM.get() {
        Some(Ok(platform)) => platform.exit_notice_panics(),
        _ => (0, None),
    }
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

/// Exercise the observer's actual callback delivery, not just the panic hook.
#[cfg(all(feature = "panic-probe", not(test)))]
#[napi_derive::napi(catch_unwind)]
pub fn panic_recipient_probe(env: &Env, cwd: String) -> Result<PromiseRaw<'_, ()>> {
    use botlake_custody::platform::{Platform, SpawnSpec};
    use futures_channel::oneshot;
    use futures_timer::Delay;
    use std::os::fd::AsFd;
    use std::time::Duration;

    promise(env, async move {
        let platform = platform()?;
        let spec = SpawnSpec {
            argv: vec!["/usr/bin/true".into()],
            cwd: cwd.into(),
            env: Default::default(),
            stdin: Vec::new(),
        };
        let null = std::fs::File::options()
            .read(true)
            .write(true)
            .open("/dev/null")?;
        let fd = null.as_fd();
        let first = platform.spawn(
            &spec,
            &[(fd, 1), (fd, 2)],
            Box::new(|_| {
                panic!("deliberate panic in an exit recipient");
            }),
        )?;
        let pid = first.pid();
        platform.reap(first)?;
        // Native::reap unblocks when the notice is delivered to the wrapper,
        // before the recipient is invoked. Wait for the actual fault first.
        while platform.exit_notice_panics().1 != Some(pid) {
            Delay::new(Duration::from_millis(1)).await;
        }
        let (send, received) = oneshot::channel();
        let second = platform.spawn(
            &spec,
            &[(fd, 1), (fd, 2)],
            Box::new(move |result| {
                let _ = send.send(result);
            }),
        )?;
        // The second notice and reap must work even after the first recipient unwinds.
        received
            .await
            .map_err(|e| Error::from_reason(e.to_string()))??;
        platform.reap(second)?;
        Ok(())
    })
}
