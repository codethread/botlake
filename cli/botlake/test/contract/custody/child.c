#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void check(int ok, const char *what) {
    if (!ok) {
        perror(what);
        _exit(90);
    }
}

static void note_term(int sig) {
    (void)sig;
    int saved = errno;
    if (write(1, "term\n", 5) != 5) _exit(91);
    errno = saved;
}

static void gate(const char *path, int resist) {
    if (resist) {
        struct sigaction action = {0};
        action.sa_handler = note_term;
        action.sa_flags = SA_RESTART;
        check(sigemptyset(&action.sa_mask) == 0, "sigemptyset");
        check(sigaction(SIGTERM, &action, NULL) == 0, "sigaction");
    }
    // Even if the runner has already unwound and closed the writer, opening the
    // FIFO must not block. The subsequent read blocks only while the writer lives.
    int fd = open(path, O_RDONLY | O_NONBLOCK);
    check(fd >= 0, "open gate");
    check(fcntl(fd, F_SETFL, 0) == 0, "clear O_NONBLOCK");
    check(printf("ready %ld\n", (long)getpid()) > 0 && fflush(stdout) == 0, "publish pid");
    char marker;
    ssize_t received = read(fd, &marker, 1);
    check(received >= 0, "read gate");
    if (received == 1 && marker == '!') {
        check(write(1, "alive\n", 6) == 6, "reply after parent exit");
    }
}

static void report(int echo) {
    char *cwd = getcwd(NULL, 0);
    const char *value = getenv("CUSTODY_CONTRACT_VALUE");
    const char *override = getenv("CUSTODY_CONTRACT_OVERRIDE");
    check(cwd != NULL && value != NULL && override != NULL, "expected cwd and test environment");
    check(getenv("CUSTODY_CONTRACT_OMITTED") == NULL, "ambient environment leaked");
    check(printf("%s\n%s\n%s\n", cwd, value, override) > 0, "stdout report");
    check(write(2, "diagnostic\n", 11) == 11, "stderr report");
    free(cwd);
    if (!echo) return;

    char buf[4096];
    ssize_t n;
    while ((n = read(0, buf, sizeof buf)) > 0) {
        for (ssize_t offset = 0; offset < n;) {
            ssize_t written = write(9, buf + offset, (size_t)(n - offset));
            check(written > 0, "copy binary stdin to fd 9");
            offset += written;
        }
    }
    check(n == 0, "read stdin to EOF");
}

int main(int argc, char **argv) {
    // Last resort if a regression leaks an inherited gate writer or the runner dies.
    alarm(75);
    if (argc == 3 && (strcmp(argv[1], "gate") == 0 || strcmp(argv[1], "resist") == 0)) {
        gate(argv[2], strcmp(argv[1], "resist") == 0);
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "report") == 0) {
        report(0);
        return 37;
    }
    if (argc == 2 && strcmp(argv[1], "echo") == 0) {
        report(1);
        return 23;
    }
    fprintf(stderr, "invalid custody fixture arguments\n");
    return 92;
}
