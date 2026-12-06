type Spelling = string | { readonly darwin: string; readonly linux: string };

/** Go's `syscall.Signal.String()`, whose Darwin spellings differ from Linux for a few signals. */
const spellings: Readonly<Record<string, Spelling>> = {
  SIGHUP: "hangup",
  SIGINT: "interrupt",
  SIGQUIT: "quit",
  SIGILL: "illegal instruction",
  SIGTRAP: { darwin: "trace/BPT trap", linux: "trace/breakpoint trap" },
  SIGABRT: { darwin: "abort trap", linux: "aborted" },
  SIGEMT: "EMT trap",
  SIGBUS: "bus error",
  SIGFPE: "floating point exception",
  SIGKILL: "killed",
  SIGUSR1: "user defined signal 1",
  SIGSEGV: "segmentation fault",
  SIGUSR2: "user defined signal 2",
  SIGPIPE: "broken pipe",
  SIGALRM: "alarm clock",
  SIGTERM: "terminated",
  SIGSTKFLT: "stack fault",
  SIGXCPU: { darwin: "cputime limit exceeded", linux: "CPU time limit exceeded" },
  SIGXFSZ: { darwin: "filesize limit exceeded", linux: "file size limit exceeded" },
  SIGVTALRM: "virtual timer expired",
  SIGPROF: "profiling timer expired",
  SIGIO: "I/O possible",
  SIGPWR: "power failure",
  SIGSYS: "bad system call",
};

/**
 * Go's text for a signal name, or undefined when Go's spelling is unknown. Without a platform,
 * only spellings shared by Darwin and Linux are known.
 */
export function goSignalText(signal: string | number, platform?: string): string | undefined {
  const spelling = typeof signal === "string" ? spellings[signal] : undefined;
  if (typeof spelling !== "object") return spelling;
  if (platform === "darwin") return spelling.darwin;
  return platform === "linux" ? spelling.linux : undefined;
}
