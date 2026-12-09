use super::ExitNotice;
use std::collections::HashMap;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicI32, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use libc::pid_t;

#[derive(Default)]
struct RecipientPanics {
    count: AtomicU32,
    last_pid: AtomicI32,
}

fn deliver(pid: pid_t, notify: ExitNotice, result: io::Result<()>, panics: &RecipientPanics) {
    // Contain a recipient panic; unwinding must not strand sibling notices.
    if catch_unwind(AssertUnwindSafe(|| notify(result))).is_err() {
        panics.last_pid.store(pid, Ordering::Relaxed);
        panics.count.fetch_add(1, Ordering::Release);
    }
}

/// Watches children without reaping them. The caller owns the wait status and
/// must not reap a child until its exit notification has been delivered.
pub struct Observer {
    state: Arc<Mutex<State>>,
    recipient_panics: Arc<RecipientPanics>,
    worker: Option<JoinHandle<()>>,
}

enum State {
    Running(Running),
    Failed(io::Error),
}

struct Running {
    queue: Arc<native::Queue>,
    children: HashMap<pid_t, (ExitNotice, native::Watch)>,
    #[cfg(target_os = "macos")]
    recheck: Vec<pid_t>,
}

impl Observer {
    pub fn new() -> io::Result<Self> {
        let queue = Arc::new(native::Queue::new()?);
        let state = Arc::new(Mutex::new(State::Running(Running {
            queue: Arc::clone(&queue),
            children: HashMap::new(),
            #[cfg(target_os = "macos")]
            recheck: Vec::new(),
        })));
        let worker_state = Arc::clone(&state);
        let recipient_panics = Arc::new(RecipientPanics::default());
        let worker_panics = Arc::clone(&recipient_panics);
        let worker = thread::Builder::new()
            .name("custody-exit".into())
            .spawn(move || run(queue, worker_state, &worker_panics, observe))?;
        Ok(Self {
            state,
            recipient_panics,
            worker: Some(worker),
        })
    }

    pub fn recipient_panics(&self) -> (u32, Option<pid_t>) {
        let count = self.recipient_panics.count.load(Ordering::Acquire);
        let pid = self.recipient_panics.last_pid.load(Ordering::Relaxed);
        (count, (pid != 0).then_some(pid))
    }

    /// A terminal queue/worker failure, as distinct from failure to watch one PID.
    pub fn failure(&self) -> Option<io::Error> {
        match &*self.state.lock().unwrap_or_else(|error| error.into_inner()) {
            State::Running(_) => None,
            State::Failed(error) => Some(copy_error(error)),
        }
    }

    /// Registers an owned child. A registration failure is also sent to the
    /// notifier, so callers that already spawned a child can retain its anchor.
    /// Callbacks must only enqueue; delivery can occur before this returns.
    pub fn register(&self, pid: pid_t, notify: ExitNotice) {
        let error = match self.state.lock() {
            Ok(mut state) => match &mut *state {
                State::Running(running) => match running.watch(pid) {
                    Ok(watch) => {
                        running.children.insert(pid, (notify, watch));
                        return;
                    }
                    Err(error) => error,
                },
                State::Failed(error) => copy_error(error),
            },
            Err(_) => io::Error::other("custody exit observer state poisoned"),
        };
        deliver(pid, notify, Err(error), &self.recipient_panics);
    }
}

impl Drop for Observer {
    fn drop(&mut self) {
        let shutdown = {
            let state = self.state.lock().unwrap_or_else(|err| err.into_inner());
            match &*state {
                State::Running(running) => running.queue.shutdown(),
                State::Failed(_) => Ok(()),
            }
        };
        // A failed wake cannot safely be followed by a blocking join.
        shutdown.expect("wake custody exit observer for shutdown");
        let worker = self.worker.take().unwrap();
        if worker.thread().id() != thread::current().id() {
            worker.join().expect("join custody exit observer");
        }
    }
}

impl Running {
    fn watch(&mut self, pid: pid_t) -> io::Result<native::Watch> {
        if self.children.contains_key(&pid) {
            return Err(io::Error::from_raw_os_error(libc::EEXIST));
        }
        // Hold the state lock across the native add and map insertion. An
        // already-exited child can become ready during the add itself.
        let watch = self.queue.watch(pid)?;
        #[cfg(target_os = "macos")]
        if watch == native::Watch::Recheck {
            self.defer(pid)?;
        }
        Ok(watch)
    }

    fn remove(&mut self, pid: pid_t) -> ExitNotice {
        let (notify, _watch) = self
            .children
            .remove(&pid)
            .expect("event for unwatched child");
        notify
    }

    #[cfg(target_os = "macos")]
    fn defer(&mut self, pid: pid_t) -> io::Result<()> {
        if self.recheck.is_empty() {
            self.queue.arm_retry()?;
        }
        self.recheck.push(pid);
        Ok(())
    }

    #[cfg(target_os = "macos")]
    fn confirm(&mut self, pid: pid_t) -> io::Result<Option<Notice>> {
        match super::peek(libc::P_PID, pid as _).map(|ready| ready == pid) {
            Ok(false) => {
                self.defer(pid)?;
                Ok(None)
            }
            result => Ok(Some((pid, self.remove(pid), result.map(|_| ())))),
        }
    }
}

type Notice = (pid_t, ExitNotice, io::Result<()>);

enum Event {
    Shutdown,
    Exit(pid_t),
    #[cfg(target_os = "linux")]
    WatchError(pid_t, io::Error),
    #[cfg(target_os = "macos")]
    Retry,
}

fn run(
    queue: Arc<native::Queue>,
    state: Arc<Mutex<State>>,
    recipient_panics: &RecipientPanics,
    observe: impl FnOnce(&native::Queue, &Mutex<State>, &RecipientPanics) -> io::Result<()>,
) {
    let result = catch_unwind(AssertUnwindSafe(|| {
        observe(&queue, &state, recipient_panics)
    }))
    .unwrap_or_else(|_| Err(io::Error::other("custody exit observer panicked")));
    let error = result.err().unwrap_or_else(|| {
        io::Error::new(io::ErrorKind::BrokenPipe, "custody exit observer closed")
    });
    let old = {
        let mut locked = state.lock().unwrap_or_else(|err| err.into_inner());
        let old = std::mem::replace(&mut *locked, State::Failed(copy_error(&error)));
        state.clear_poison();
        old
    };
    let State::Running(Running {
        queue: registered_queue,
        children,
        ..
    }) = old
    else {
        unreachable!("only the worker can stop the observer")
    };
    drop(registered_queue);
    drop(queue);
    for (pid, (notify, _watch)) in children {
        deliver(pid, notify, Err(copy_error(&error)), recipient_panics);
    }
}

fn observe(
    queue: &native::Queue,
    state: &Mutex<State>,
    recipient_panics: &RecipientPanics,
) -> io::Result<()> {
    let mut notices: Vec<Notice> = Vec::new();
    loop {
        let event = queue.wait()?;
        let keep_running: io::Result<bool> = (|| {
            let mut state = state.lock().unwrap();
            let State::Running(running) = &mut *state else {
                unreachable!("only the worker can stop the observer")
            };
            match event {
                Event::Shutdown => return Ok(false),
                #[cfg(target_os = "linux")]
                Event::Exit(pid) => {
                    let (_, watch) = &running.children[&pid];
                    // Older kernels report EPOLLIN even for a stolen status. Use
                    // the stable pidfd, never a possibly reused PID, to confirm.
                    let result =
                        super::peek(libc::P_PIDFD, watch.as_raw_fd() as _).and_then(|ready| {
                            if ready == pid {
                                Ok(())
                            } else {
                                Err(io::Error::other("pidfd readable without waitable exit"))
                            }
                        });
                    notices.push((pid, running.remove(pid), result));
                }
                #[cfg(target_os = "linux")]
                Event::WatchError(pid, error) => {
                    notices.push((pid, running.remove(pid), Err(error)))
                }
                #[cfg(target_os = "macos")]
                Event::Exit(pid) => notices.extend(running.confirm(pid)?),
                #[cfg(target_os = "macos")]
                Event::Retry => {
                    for pid in std::mem::take(&mut running.recheck) {
                        notices.extend(running.confirm(pid)?);
                    }
                }
            }
            Ok(true)
        })();
        for (pid, notify, result) in notices.drain(..) {
            deliver(pid, notify, result, recipient_panics);
        }
        if !keep_running? {
            return Ok(());
        }
    }
}

fn copy_error(error: &io::Error) -> io::Error {
    match error.raw_os_error() {
        Some(errno) => io::Error::from_raw_os_error(errno),
        None => io::Error::new(error.kind(), error.to_string()),
    }
}

fn check(result: libc::c_int) -> io::Result<libc::c_int> {
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(result)
    }
}

fn retry_interrupted<T>(mut call: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    loop {
        match call() {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => return result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn worker_panic_marks_observer_failed_and_notifies_every_watch() {
        let queue = Arc::new(native::Queue::new().unwrap());
        let (send, receive) = mpsc::channel();
        let children = [101, 102]
            .into_iter()
            .map(|pid| {
                #[cfg(target_os = "macos")]
                let watch = native::Watch::Kqueue;
                #[cfg(target_os = "linux")]
                let watch = std::fs::File::open("/dev/null").unwrap().into();
                let send = send.clone();
                let notify: ExitNotice = Box::new(move |result| {
                    send.send((pid, result.unwrap_err().to_string())).unwrap();
                });
                (pid, (notify, watch))
            })
            .collect();
        let state = Arc::new(Mutex::new(State::Running(Running {
            queue: queue.clone(),
            children,
            #[cfg(target_os = "macos")]
            recheck: Vec::new(),
        })));
        run(
            queue,
            state.clone(),
            &RecipientPanics::default(),
            |_, state, _| {
                let _guard = state.lock().unwrap();
                panic!("injected observer panic with state locked");
            },
        );
        let mut received: Vec<_> = receive.try_iter().collect();
        received.sort_unstable();
        assert_eq!(
            received,
            [101, 102].map(|pid| (pid, String::from("custody exit observer panicked")))
        );
        let State::Failed(error) = &*state.lock().unwrap() else {
            panic!("worker panic must become a terminal observer fault");
        };
        assert_eq!(error.to_string(), "custody exit observer panicked");
    }
}

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use libc::{EV_ADD, EV_ONESHOT, EVFILT_PROC, EVFILT_TIMER, EVFILT_USER, NOTE_EXIT, kevent64_s};
    use std::ptr;

    pub struct Queue(OwnedFd);

    #[derive(PartialEq, Eq)]
    pub enum Watch {
        Kqueue,
        Recheck,
    }

    impl Queue {
        pub fn new() -> io::Result<Self> {
            // Darwin creates kqueues close-on-exec and close-on-fork.
            let fd = check(unsafe { libc::kqueue() })?;
            let queue = Self(unsafe { OwnedFd::from_raw_fd(fd) });
            queue.change(EVFILT_USER, 0, EV_ADD, 0, 0)?;
            Ok(queue)
        }

        pub fn shutdown(&self) -> io::Result<()> {
            self.change(EVFILT_USER, 0, 0, libc::NOTE_TRIGGER, 0)
        }

        pub fn watch(&self, pid: pid_t) -> io::Result<Watch> {
            match self.change(EVFILT_PROC, pid as u64, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0) {
                Ok(()) => Ok(Watch::Kqueue),
                Err(err) if err.raw_os_error() == Some(libc::ESRCH) => {
                    // proc_find stops finding an exiting child before its status
                    // is waitable. Check this exact child, not ESRCH alone.
                    super::super::peek(libc::P_PID, pid as _)?;
                    Ok(Watch::Recheck)
                }
                Err(err) => Err(err),
            }
        }

        pub fn arm_retry(&self) -> io::Result<()> {
            // A single timer serves only children in the kernel's exit-to-zombie
            // transition, not live children with an installed EVFILT_PROC.
            self.change(EVFILT_TIMER, 0, EV_ADD | EV_ONESHOT, 0, 1)
        }

        fn change(
            &self,
            filter: i16,
            ident: u64,
            flags: u16,
            fflags: u32,
            data: i64,
        ) -> io::Result<()> {
            let event = kevent64_s {
                ident,
                filter,
                flags,
                fflags,
                data,
                udata: 0,
                ext: [0; 2],
            };
            retry_interrupted(|| {
                check(unsafe {
                    libc::kevent64(
                        self.0.as_raw_fd(),
                        &event,
                        1,
                        ptr::null_mut(),
                        0,
                        0,
                        ptr::null(),
                    )
                })
            })?;
            Ok(())
        }

        pub fn wait(&self) -> io::Result<Event> {
            let mut event = std::mem::MaybeUninit::<kevent64_s>::uninit();
            let count = retry_interrupted(|| {
                check(unsafe {
                    libc::kevent64(
                        self.0.as_raw_fd(),
                        ptr::null(),
                        0,
                        event.as_mut_ptr(),
                        1,
                        0,
                        ptr::null(),
                    )
                })
            })?;
            if count != 1 {
                return Err(io::Error::other("kevent64 returned no event"));
            }
            let event = unsafe { event.assume_init() };
            if event.flags & libc::EV_ERROR != 0 {
                return Err(io::Error::from_raw_os_error(event.data as libc::c_int));
            }
            match event.filter {
                EVFILT_USER => Ok(Event::Shutdown),
                EVFILT_TIMER => Ok(Event::Retry),
                EVFILT_PROC if event.fflags & NOTE_EXIT != 0 => {
                    Ok(Event::Exit(event.ident as pid_t))
                }
                _ => Err(io::Error::other("unexpected custody kqueue event")),
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod native {
    use super::*;
    use libc::{EPOLL_CTL_ADD, EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLONESHOT, epoll_event};

    pub struct Queue {
        epoll: OwnedFd,
        stop: OwnedFd,
    }

    pub type Watch = OwnedFd;

    impl Queue {
        pub fn new() -> io::Result<Self> {
            let fd = check(unsafe { libc::epoll_create1(libc::EPOLL_CLOEXEC) })?;
            let epoll = unsafe { OwnedFd::from_raw_fd(fd) };
            let fd = check(unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) })?;
            let stop = unsafe { OwnedFd::from_raw_fd(fd) };
            let queue = Self { epoll, stop };
            queue.add(&queue.stop, 0)?;
            Ok(queue)
        }

        pub fn shutdown(&self) -> io::Result<()> {
            let one = 1_u64.to_ne_bytes();
            let written = retry_interrupted(|| {
                let size =
                    unsafe { libc::write(self.stop.as_raw_fd(), one.as_ptr().cast(), one.len()) };
                check(size as libc::c_int)
            })?;
            if written as usize != one.len() {
                return Err(io::Error::other("short write to custody observer eventfd"));
            }
            Ok(())
        }

        pub fn watch(&self, pid: pid_t) -> io::Result<Watch> {
            // pidfd_open includes exited-but-unreaped children, and epoll will
            // deliver that existing readiness even if exit preceded EPOLL_CTL_ADD.
            let fd = check(unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) } as libc::c_int)?;
            let watch = unsafe { OwnedFd::from_raw_fd(fd) };
            self.add(&watch, pid as u64)?;
            Ok(watch)
        }

        fn add(&self, fd: &OwnedFd, token: u64) -> io::Result<()> {
            let mut event = epoll_event {
                events: (EPOLLIN | EPOLLONESHOT) as u32,
                u64: token,
            };
            check(unsafe {
                libc::epoll_ctl(
                    self.epoll.as_raw_fd(),
                    EPOLL_CTL_ADD,
                    fd.as_raw_fd(),
                    &mut event,
                )
            })?;
            Ok(())
        }

        pub fn wait(&self) -> io::Result<Event> {
            let mut event = std::mem::MaybeUninit::<epoll_event>::uninit();
            let count = retry_interrupted(|| {
                check(unsafe {
                    libc::epoll_wait(self.epoll.as_raw_fd(), event.as_mut_ptr(), 1, -1)
                })
            })?;
            if count != 1 {
                return Err(io::Error::other("epoll_wait returned no event"));
            }
            let event = unsafe { event.assume_init() };
            let flags = event.events as libc::c_int;
            if event.u64 == 0 && flags == EPOLLIN {
                return Ok(Event::Shutdown);
            }
            if event.u64 == 0 {
                return Err(io::Error::other("unexpected custody eventfd event"));
            }
            let pid = event.u64 as pid_t;
            if flags & EPOLLHUP != 0 {
                Ok(Event::WatchError(
                    pid,
                    io::Error::from_raw_os_error(libc::ECHILD),
                ))
            } else if flags == EPOLLIN {
                Ok(Event::Exit(pid))
            } else if flags & EPOLLERR != 0 {
                Ok(Event::WatchError(
                    pid,
                    io::Error::other("pidfd reported EPOLLERR"),
                ))
            } else {
                Err(io::Error::other("unexpected custody pidfd event"))
            }
        }
    }
}
