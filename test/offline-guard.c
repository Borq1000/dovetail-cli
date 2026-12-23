// Linux-only test launcher. SIGSYS makes even a failed network attempt visible.
// Install before starting Node so native code and subprocesses inherit the rule.
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

int main(int argc, char **argv) {
    // For the two positive controls exec this same binary under the guard.
    // Avoid invoking host crash collection (including WSL's piped core handler).
    if (argc == 2 && (!strcmp(argv[1], "ipv4") || !strcmp(argv[1], "ipv6"))) {
        if (prctl(PR_SET_DUMPABLE, 0)) return 125;
        socket(!strcmp(argv[1], "ipv4") ? AF_INET : AF_INET6, SOCK_STREAM, 0);
        return 1; // The filter must terminate us before this statement.
    }
    struct sock_filter rules[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 0, 4),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 1, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = { .len = sizeof rules / sizeof rules[0], .filter = rules };
    if (argc < 2 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
        prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program))
        return 125;
    execv(argv[1], argv + 1);
    return 126;
}
