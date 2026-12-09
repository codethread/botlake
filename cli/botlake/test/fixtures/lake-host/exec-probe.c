/* Runs as `bun` on PATH. Inspect the child at exec, before Bun opens fds or changes signals. */
#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void report_signal(const char *name, int signal) {
    struct sigaction action;
    if (sigaction(signal, NULL, &action) == -1) {
        perror("sigaction");
        exit(2);
    }
    printf("%s %s\n", name, action.sa_handler == SIG_DFL ? "default" :
                          action.sa_handler == SIG_IGN ? "ignored" : "handler");
}

int main(int argc, char **argv) {
    if (argc >= 3 && strcmp(argv[1], "--empty-mask") == 0) {
        /* Some noninteractive containers invoke the shell with job-control signals blocked. */
        sigset_t empty;
        if (sigemptyset(&empty) == -1 || sigprocmask(SIG_SETMASK, &empty, NULL) == -1) {
            perror("clear supervisor signal mask");
            return 2;
        }
        execvp(argv[2], argv + 2);
        perror("exec supervisor");
        return 2;
    }

    alarm(15); /* Do not strand the fixture if the test aborts early. */
    const long limit = sysconf(_SC_OPEN_MAX);
    if (limit < 0 || limit > INT_MAX || argc < 2) return 2;
    printf("fds");
    for (int fd = 0; fd < limit; fd++) {
        if (fcntl(fd, F_GETFD) >= 0) printf(" %d", fd);
        else if (errno != EBADF) {
            perror("fcntl");
            return 2;
        }
    }
    puts("");

    report_signal("SIGPIPE", SIGPIPE);
    report_signal("SIGINT", SIGINT);
    report_signal("SIGTERM", SIGTERM);
    report_signal("SIGHUP", SIGHUP);
    sigset_t mask;
    if (sigprocmask(SIG_SETMASK, NULL, &mask) == -1) {
        perror("sigprocmask");
        return 2;
    }
#ifdef SIGRTMAX
    const int max_signal = SIGRTMAX;
#else
    const int max_signal = NSIG - 1;
#endif
    printf("blocked");
    for (int sig = 1; sig <= max_signal; sig++) {
        if (sigismember(&mask, sig) == 1) printf(" %d", sig);
    }
    puts("");

    struct stat lease, path;
    if (fstat(4, &lease) == -1 || stat("world.db.botlake.lock", &path) == -1) {
        perror("lease");
        return 2;
    }
    printf("lease %s\n", lease.st_dev == path.st_dev && lease.st_ino == path.st_ino ? "yes" : "no");
    const char *launch = getenv("BOTLAKE_LAUNCH");
    const char *inherited = getenv("LAKE_HOST_CONTRACT_SUPERVISOR");
    if (launch == NULL || inherited == NULL) return 2;
    printf("launch %s\n", launch);
    printf("inherited %s\n", inherited);
    printf("runner %s\n", argv[argc - 1]);
    fprintf(stderr, "stderr end of exec probe\n");
    return 71; /* Leave the report in a crash log. */
}
