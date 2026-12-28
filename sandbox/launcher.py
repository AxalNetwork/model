"""Runs one command in an isolated guest. Linux only, standard library only. See sandbox/README.md.

Reads one JSON object from stdin and writes one JSON object to file descriptor 3 when the guest has
ended. The guest's own output goes to stdout and stderr. The caller must be trusted: this program
enforces the boundary, and src/sandbox decides who may run what.

The order matters. Join the control groups while still privileged, become an unprivileged host user,
enter new namespaces, build a root file system that contains only what the job needs, drop every
capability, install the system call filter, and only then start the guest command.
"""
import ctypes
import errno
import json
import os
import platform
import resource
import signal
import struct
import sys
import time

GUEST_ID = 10001
libc = ctypes.CDLL(None, use_errno=True)

CLONE_NEWNS, CLONE_NEWCGROUP, CLONE_NEWUTS, CLONE_NEWIPC, CLONE_NEWUSER, CLONE_NEWPID, CLONE_NEWNET = (
    0x20000, 0x2000000, 0x4000000, 0x8000000, 0x10000000, 0x20000000, 0x40000000)
MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC, MS_REMOUNT, MS_BIND, MS_REC, MS_PRIVATE = 1, 2, 4, 8, 32, 4096, 16384, 1 << 18
MNT_DETACH = 2
PR_SET_PDEATHSIG, PR_SET_DUMPABLE, PR_SET_SECCOMP, PR_CAPBSET_DROP, PR_SET_NO_NEW_PRIVS, PR_CAP_AMBIENT = 1, 4, 22, 24, 38, 47

# (audit architecture, pivot_root, capset, system calls by name)
ARCHITECTURES = {
    "x86_64": (0xC000003E, 155, 126, {
        "socket": 41, "socketpair": 53, "clone": 56, "clone3": 435, "ptrace": 101, "mount": 165, "umount2": 166, "pivot_root": 155, "chroot": 161, "unshare": 272, "setns": 308,
        "bpf": 321, "perf_event_open": 298, "userfaultfd": 323, "add_key": 248, "request_key": 249, "keyctl": 250, "init_module": 175, "finit_module": 313, "delete_module": 176, "kexec_load": 246, "kexec_file_load": 320,
        "io_uring_setup": 425, "io_uring_enter": 426, "io_uring_register": 427, "open_by_handle_at": 304, "name_to_handle_at": 303, "process_vm_readv": 310, "process_vm_writev": 311, "kcmp": 312, "pidfd_getfd": 438, "pidfd_open": 434, "process_madvise": 440,
        "open_tree": 428, "move_mount": 429, "fsopen": 430, "fsconfig": 431, "fsmount": 432, "fspick": 433, "mount_setattr": 442, "acct": 163, "swapon": 167, "swapoff": 168, "reboot": 169, "sethostname": 170, "setdomainname": 171, "iopl": 172, "ioperm": 173,
        "personality": 135, "quotactl": 179, "syslog": 103, "settimeofday": 164, "clock_settime": 227, "adjtimex": 159, "clock_adjtime": 305, "vhangup": 153, "mknod": 133, "mknodat": 259, "fanotify_init": 300, "lookup_dcookie": 212}),
    "aarch64": (0xC00000B7, 41, 91, {
        "socket": 198, "socketpair": 199, "clone": 220, "clone3": 435, "ptrace": 117, "mount": 40, "umount2": 39, "pivot_root": 41, "chroot": 51, "unshare": 97, "setns": 268,
        "bpf": 280, "perf_event_open": 241, "userfaultfd": 282, "add_key": 217, "request_key": 218, "keyctl": 219, "init_module": 105, "finit_module": 273, "delete_module": 106, "kexec_load": 104, "kexec_file_load": 294,
        "io_uring_setup": 425, "io_uring_enter": 426, "io_uring_register": 427, "open_by_handle_at": 265, "name_to_handle_at": 264, "process_vm_readv": 270, "process_vm_writev": 271, "kcmp": 272, "pidfd_getfd": 438, "pidfd_open": 434, "process_madvise": 440,
        "open_tree": 428, "move_mount": 429, "fsopen": 430, "fsconfig": 431, "fsmount": 432, "fspick": 433, "mount_setattr": 442, "acct": 89, "swapon": 224, "swapoff": 225, "reboot": 142, "sethostname": 161, "setdomainname": 162,
        "personality": 92, "quotactl": 60, "syslog": 116, "settimeofday": 170, "clock_settime": 112, "adjtimex": 171, "clock_adjtime": 266, "vhangup": 58, "mknodat": 33, "fanotify_init": 262, "lookup_dcookie": 18}),
}


class Refused(Exception):
    """The code is the only thing that leaves. It never holds guest output."""


def check(result, code):
    if result != 0:
        raise Refused(f"{code}:{errno.errorcode.get(ctypes.get_errno(), 'UNKNOWN')}")


def mount(source, target, kind, flags, data=None):
    check(libc.mount(source and source.encode(), target.encode(), kind and kind.encode(), ctypes.c_ulong(flags), data and data.encode()), "MOUNT_FAILED")


def write_file(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CLOEXEC)
    try:
        os.write(fd, text.encode())
    finally:
        os.close(fd)


def bind_read_only(source, target):
    """Bind and then remount: the kernel ignores the read-only flag on the first call."""
    mount(source, target, None, MS_BIND)  # not recursive, so nothing mounted below the source comes along
    kept = os.statvfs(target).f_flag & 0xF  # flags a user namespace may not clear: ro, nosuid, nodev, noexec
    mount(None, target, None, MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV | kept)


def install_filter(arch, calls):
    """Allow by default, refuse what a guest never needs. Namespaces and lost capabilities are the main fence; this one narrows the kernel."""
    LOAD, JEQ, JGE, JSET, RET = 0x20, 0x15, 0x35, 0x45, 0x06
    ALLOW, KILL, EPERM, ENOSYS = 0x7FFF0000, 0x80000000, 0x00050000 | errno.EPERM, 0x00050000 | errno.ENOSYS
    rules = [(LOAD, 0, 0, 4), (JEQ, 1, 0, arch), (RET, 0, 0, KILL), (LOAD, 0, 0, 0)]
    if arch == 0xC000003E:
        rules += [(JGE, 0, 1, 0x40000000), (RET, 0, 0, KILL)]  # the x32 calls have other numbers for the same work
    special = {"socket", "socketpair", "clone", "clone3"}
    for name, number in calls.items():
        if name not in special:
            rules += [(JEQ, 0, 1, number), (RET, 0, 0, EPERM)]
    rules += [(JEQ, 0, 1, calls["clone3"]), (RET, 0, 0, ENOSYS)]  # its flags are behind a pointer; libc then falls back to clone
    namespaces = CLONE_NEWNS | CLONE_NEWCGROUP | CLONE_NEWUTS | CLONE_NEWIPC | CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET
    rules += [(JEQ, 0, 4, calls["clone"]), (LOAD, 0, 0, 16), (JSET, 0, 1, namespaces), (RET, 0, 0, EPERM), (RET, 0, 0, ALLOW)]
    for name in ("socket", "socketpair"):  # only sockets inside the guest itself: no IP, netlink, packet or vsock
        rules += [(JEQ, 0, 4, calls[name]), (LOAD, 0, 0, 16), (JEQ, 1, 0, 1), (RET, 0, 0, EPERM), (RET, 0, 0, ALLOW)]
    rules.append((RET, 0, 0, ALLOW))
    code = b"".join(struct.pack("HBBI", *rule) for rule in rules)
    buffer = ctypes.create_string_buffer(code, len(code))

    class Program(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ushort), ("filter", ctypes.c_void_p)]

    program = Program(len(rules), ctypes.addressof(buffer))
    check(libc.prctl(PR_SET_SECCOMP, 2, ctypes.byref(program), 0, 0), "FILTER_FAILED")


def drop_capabilities(capset):
    for capability in range(64):
        if libc.prctl(PR_CAPBSET_DROP, capability, 0, 0, 0) != 0:
            if ctypes.get_errno() != errno.EINVAL:
                raise Refused("CAPABILITIES_KEPT")
            break
    libc.prctl(PR_CAP_AMBIENT, 4, 0, 0, 0)
    header = ctypes.create_string_buffer(struct.pack("II", 0x20080522, 0))
    check(libc.syscall(capset, header, ctypes.create_string_buffer(24)), "CAPABILITIES_KEPT")


def build_root(spec, pivot):
    """A file system that holds only the toolchain, the snapshot and small temporary directories."""
    root = spec["mountpoint"]
    limits = spec["limits"]
    mount(None, "/", None, MS_REC | MS_PRIVATE)
    mount("tmpfs", root, "tmpfs", MS_NOSUID | MS_NODEV, "size=1m,nr_inodes=256,mode=0755")
    for name in ("toolchain", "work", "tmp", "out", "dev", "old"):
        os.mkdir(f"{root}/{name}", 0o755)
    bind_read_only(spec["toolchain"], f"{root}/toolchain")
    for name in ("lib", "lib64", "usr"):  # the loader path is written into the binary
        if os.path.isdir(f"{spec['toolchain']}/{name}"):
            os.symlink(f"toolchain/{name}", f"{root}/{name}")
    bind_read_only(spec["tree"], f"{root}/work")
    if spec["dependencies"] is not None:
        bind_read_only(spec["dependencies"], f"{root}/work/node_modules")
    for name in ("tmp", "out"):
        mount("tmpfs", f"{root}/{name}", "tmpfs", MS_NOSUID | MS_NODEV | MS_NOEXEC, f"size={limits['storageBytes'] // 2},nr_inodes={max(1, limits['files'] // 2)},mode=0700")
    for name in ("null", "zero", "full", "random", "urandom"):
        os.close(os.open(f"{root}/dev/{name}", os.O_CREAT | os.O_WRONLY | os.O_CLOEXEC, 0o600))
        mount(f"/dev/{name}", f"{root}/dev/{name}", None, MS_BIND)
    os.chdir(root)
    check(libc.syscall(pivot, b".", b"old"), "PIVOT_FAILED")
    os.chdir("/")
    check(libc.umount2(b"/old", MNT_DETACH), "HOST_STILL_MOUNTED")
    os.rmdir("/old")
    mount(None, "/", None, MS_REMOUNT | MS_BIND | MS_RDONLY | MS_NOSUID | MS_NODEV)


def set_limits(limits):
    for name, value in (("RLIMIT_CORE", 0), ("RLIMIT_CPU", limits["cpuSeconds"]), ("RLIMIT_FSIZE", limits["storageBytes"] // 2), ("RLIMIT_NOFILE", limits["openFiles"]), ("RLIMIT_MEMLOCK", 0), ("RLIMIT_MSGQUEUE", 0)):
        resource.setrlimit(getattr(resource, name), (value, value))


def guest_init(spec, arch, pivot, capset, calls, report):
    """Process 1 of the guest. When it ends, the kernel kills everything else in the guest."""
    try:
        check(libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0), "PARENT_LINK_FAILED")
        build_root(spec, pivot)
        check(libc.sethostname(b"guest", 5), "HOSTNAME_FAILED")
        set_limits(spec["limits"])
        drop_capabilities(capset)
        check(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "PRIVILEGES_KEPT")
        install_filter(arch, calls)
        child = os.fork()
        if child == 0:
            os.setsid()
            os.chdir("/work")
            for number in (signal.SIGPIPE, signal.SIGXFSZ):
                signal.signal(number, signal.SIG_DFL)
            try:
                os.execve(spec["argv"][0], spec["argv"], spec["env"])
            finally:
                os._exit(127)
    except Refused as refusal:
        os.write(report, f"setup {refusal}".encode())
        os._exit(1)
    except OSError as problem:
        os.write(report, f"setup SETUP_FAILED:{errno.errorcode.get(problem.errno, 'UNKNOWN')}".encode())
        os._exit(1)
    os.write(report, b"started")
    while True:
        pid, status = os.wait()
        if pid == child:
            code = os.waitstatus_to_exitcode(status)
            os.write(report, f" exit {code}".encode())
            os._exit(0)


def write_maps(process, uid, gid):
    """The namespace gets exactly one user and one group. Host root is never among them."""
    write_file(f"/proc/{process}/setgroups", "deny")
    write_file(f"/proc/{process}/uid_map", f"{GUEST_ID} {uid} 1")
    write_file(f"/proc/{process}/gid_map", f"{GUEST_ID} {gid} 1")


def enter_namespaces(host_id):
    """
    Ends as the unprivileged host user, inside new namespaces.

    Started by root, it creates them before it gives root up. Ubuntu restricts namespaces that
    ordinary users create, and this way that setting can stay on. A child that stays outside
    writes the maps, because only a process of the outer namespace may name another user.
    """
    flags = CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWIPC | CLONE_NEWUTS | CLONE_NEWCGROUP
    if os.getuid() != 0:
        uid, gid = os.getuid(), os.getgid()
        check(libc.unshare(flags), "NAMESPACES_UNAVAILABLE")
        write_maps("self", uid, gid)
        return
    if not isinstance(host_id, int) or host_id < 100000:
        raise Refused("HOST_ID_INVALID")
    os.setgroups([])
    target = os.getpid()
    reader, writer = os.pipe2(os.O_CLOEXEC)
    helper = os.fork()
    if helper == 0:
        try:
            os.close(writer)
            os.close(3)
            if os.read(reader, 1) == b"1":  # nothing arrives when the parent failed or died
                write_maps(target, host_id, host_id)
                os._exit(0)
        finally:
            os._exit(1)
    os.close(reader)
    created = libc.unshare(flags)
    problem = ctypes.get_errno()
    if created == 0:
        os.write(writer, b"1")
    os.close(writer)
    _, status = os.waitpid(helper, 0)
    if created != 0:
        raise Refused(f"NAMESPACES_UNAVAILABLE:{errno.errorcode.get(problem, 'UNKNOWN')}")
    if status != 0:
        raise Refused("MAPS_REFUSED")
    os.setresgid(GUEST_ID, GUEST_ID, GUEST_ID)
    os.setresuid(GUEST_ID, GUEST_ID, GUEST_ID)
    # Changing the user clears this.
    check(libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0), "PARENT_LINK_FAILED")


def supervise(spec, arch, pivot, capset, calls):
    """Runs as the unprivileged host user, outside the guest's own process namespace."""
    reader, writer = os.pipe2(os.O_CLOEXEC)
    init = os.fork()
    if init == 0:
        os.close(reader)
        os.close(3)
        guest_init(spec, arch, pivot, capset, calls, writer)
        os._exit(1)
    os.close(writer)
    null = os.open("/dev/null", os.O_RDWR)
    for fd in (1, 2):  # the guest alone holds the output pipes now, so they close when it ends
        os.dup2(null, fd)
    os.close(null)
    # The deadline lives here, so it holds even when the program that started this one hangs.
    deadline = time.monotonic() + spec["limits"]["wallMs"] / 1000
    timed_out = False
    while True:
        pid, status = os.waitpid(init, os.WNOHANG)
        if pid == init:
            break
        if not timed_out and time.monotonic() >= deadline:
            timed_out = True
            os.kill(init, signal.SIGKILL)
        time.sleep(0.005)
    said = os.read(reader, 4096).decode("ascii", "replace")
    answer = {"started": said.startswith("started"), "exitCode": None, "signal": None, "timedOut": timed_out, "problem": None}
    if said.startswith("setup "):
        answer["problem"] = said[6:]
    elif " exit " in said:
        code = int(said.split(" exit ")[1])
        answer["exitCode" if code >= 0 else "signal"] = code if code >= 0 else -code
    elif not timed_out:
        answer["signal"] = os.WTERMSIG(status) if os.WIFSIGNALED(status) else None
    return answer


def main():
    check(libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0), "PARENT_LINK_FAILED")
    if platform.system() != "Linux" or platform.machine() not in ARCHITECTURES:
        raise Refused("PLATFORM_UNSUPPORTED")
    arch, pivot, capset, calls = ARCHITECTURES[platform.machine()]
    spec = json.loads(sys.stdin.buffer.read(1 << 20))
    os.closerange(4, 1 << 16)
    null = os.open("/dev/null", os.O_RDONLY)
    os.dup2(null, 0)
    os.umask(0o077)
    for path in spec["controlGroups"]:
        write_file(f"{path}/cgroup.procs", str(os.getpid()))
    enter_namespaces(spec["hostId"])
    if os.getresuid() != (GUEST_ID,) * 3 or os.getresgid() != (GUEST_ID,) * 3 or os.getgroups():
        raise Refused("WRONG_USER")
    return supervise(spec, arch, pivot, capset, calls)


if __name__ == "__main__":
    try:
        result = main()
    except Refused as refusal:
        result = {"started": False, "exitCode": None, "signal": None, "timedOut": False, "problem": str(refusal)}
    except (OSError, ValueError, KeyError, TypeError) as problem:
        result = {"started": False, "exitCode": None, "signal": None, "timedOut": False, "problem": f"LAUNCH_FAILED:{type(problem).__name__}:{errno.errorcode.get(getattr(problem, 'errno', None), 'UNKNOWN')}"}
    os.write(3, json.dumps(result).encode())
