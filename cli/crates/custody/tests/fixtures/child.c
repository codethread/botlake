#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#ifdef __linux__
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#endif

static void check(int ok, const char *what) {
    if (!ok) {
        perror(what);
        _exit(90);
    }
}

static void ready(void) {
    check(write(3, "ready\n", 6) == 6, "write readiness to fd 3");
}

static void report(void) {
    char *cwd = getcwd(NULL, 0);
    check(cwd != NULL, "getcwd");
    const char *value = getenv("CUSTODY_TEST_VALUE");
    check(value != NULL, "CUSTODY_TEST_VALUE");
    printf("cwd=%s\nenv=%s\npgid=%d\nsid=%d\n", cwd, value, getpgrp(), getsid(0));
    free(cwd);

    printf("fds=");
    int limit = getdtablesize();
    for (int fd = 0; fd < limit; fd++) {
        if (fcntl(fd, F_GETFD) >= 0) {
            printf("%d,", fd);
        } else {
            check(errno == EBADF, "fcntl(F_GETFD)");
        }
    }
    sigset_t mask;
    check(sigprocmask(SIG_SETMASK, NULL, &mask) == 0, "sigprocmask");
    printf("\nblocked=");
    for (int sig = 1; sig < NSIG; sig++) {
        if (sigismember(&mask, sig) == 1) {
            printf("%d,", sig);
        }
    }
    printf("\nnondefault=");
    for (int sig = 1; sig < NSIG; sig++) {
        struct sigaction action;
        if (sigaction(sig, NULL, &action) == 0) {
            if (action.sa_handler != SIG_DFL) {
                printf("%d,", sig);
            }
        } else {
            // glibc reserves two signals for its threading implementation.
            check(errno == EINVAL, "sigaction");
        }
    }
    printf("\n");
    check(fflush(stdout) == 0, "flush report");
    check(write(2, "stderr\n", 7) == 7, "write stderr");
    check(write(5, "fd5\n", 4) == 4, "write fd 5");

    char buf[4096];
    ssize_t n;
    while ((n = read(0, buf, sizeof buf)) > 0) {
        ssize_t offset = 0;
        while (offset < n) {
            ssize_t written = write(3, buf + offset, n - offset);
            check(written > 0, "echo stdin to fd 3");
            offset += written;
        }
    }
    check(n == 0, "read stdin to EOF");
}

static void hold(void) {
    char unused;
    check(read(4, &unused, 1) == 0, "wait for control fd EOF");
}

static void tree(const char *mode) {
    pid_t child = fork();
    check(child >= 0, "fork");
    if (child == 0) {
        alarm(10); // alarm timers do not survive fork
        if (strcmp(mode, "zombie") == 0) {
            _exit(0);
        }
#ifdef __linux__
        // /proc/<pid>/stat wraps comm in parentheses, but comm may itself contain ')'.
        check(prctl(PR_SET_NAME, "a) S 1 1 )") == 0, "prctl(PR_SET_NAME)");
#endif
        ready();
        for (;;) {
            pause();
        }
    }
    if (strcmp(mode, "orphan") == 0) {
        _exit(37);
    }
    if (strcmp(mode, "zombie") == 0) {
        siginfo_t info;
        check(waitid(P_PID, child, &info, WEXITED | WNOWAIT) == 0, "waitid(WNOWAIT)");
        ready();
        hold();
    }
    check(waitpid(child, NULL, 0) == child, "waitpid descendant");
}

#ifdef __linux__
static void permission_run(char **argv) {
    // Restrict only this test subprocess. The kernel rejects actual kill(SIGTERM)
    // calls, even under a non-root UID, without involving any foreign process.
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_kill, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SIGTERM, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = {sizeof filter / sizeof filter[0], filter};
    check(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0, "prctl(PR_SET_NO_NEW_PRIVS)");
    check(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) == 0, "prctl(PR_SET_SECCOMP)");
    execv(argv[0], argv);
    check(0, "exec restricted permission test");
}
#endif

int main(int argc, char **argv) {
    check(argc >= 2, "missing fixture mode");
    const char *mode = argv[1];
#ifdef __linux__
    if (strcmp(mode, "permission-run") == 0) {
        permission_run(argv + 2);
    }
#endif
    // A failing test must not leave a live child (or orphan) behind indefinitely.
    alarm(10);
    if (strcmp(mode, "report") == 0) {
        report();
    } else if (strcmp(mode, "exit") == 0) {
        return atoi(argv[2]);
    } else if (strcmp(mode, "orphan") == 0 || strcmp(mode, "zombie") == 0 ||
               strcmp(mode, "job") == 0) {
        tree(mode);
    } else if (strcmp(mode, "hold") == 0 || strcmp(mode, "resist") == 0 ||
               strcmp(mode, "move") == 0) {
        if (strcmp(mode, "resist") == 0) {
            check(signal(SIGTERM, SIG_IGN) != SIG_ERR, "ignore SIGTERM");
        }
        if (strcmp(mode, "move") == 0) {
            check(setpgid(0, atoi(argv[2])) == 0, "join test runner group");
        }
        ready();
        hold();
    } else {
        fprintf(stderr, "unknown fixture mode: %s\n", mode);
        return 91;
    }
    return 0;
}
