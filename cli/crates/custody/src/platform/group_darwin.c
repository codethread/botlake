#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/sysctl.h>
#include <sys/proc.h>

// Return an errno or write the count. Retry ENOMEM only for a changing table;
// an allocation failure or a persistently unreadable table isn't an empty group.
int custody_group_members(pid_t leader, size_t *count) {
    int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0};
    for (int attempt = 0; attempt < 8; ++attempt) {
        size_t bytes = 0;
        if (sysctl(mib, 4, NULL, &bytes, NULL, 0) != 0) return errno;
        struct kinfo_proc *table = malloc(bytes);
        if (!table) return ENOMEM;
        if (sysctl(mib, 4, table, &bytes, NULL, 0) != 0) {
            int err = errno;
            free(table);
            if (err == ENOMEM) continue;
            return err;
        }
        *count = 0;
        for (size_t i = 0; i < bytes / sizeof(*table); ++i) {
            const struct kinfo_proc *p = &table[i];
            if (p->kp_eproc.e_pgid == leader &&
                !(p->kp_proc.p_pid == leader && p->kp_proc.p_stat == SZOMB)) ++*count;
        }
        free(table);
        return 0;
    }
    return ENOMEM;
}
