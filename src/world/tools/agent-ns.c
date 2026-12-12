/*
 * agent-ns — an agent's own mount namespace, where other agents' trees are
 * read only (wiki planned/concurrent-agents § Decided 7). Installed setuid
 * root in the world; the harness launcher execs through it, so the agent
 * keeps its pid and runs as its own user again.
 *
 *   agent-ns SPEC -- COMMAND [ARG...]
 *   agent-ns --probe            exit 0 when a mount namespace can be made
 *
 * SPEC has one operation per line, applied in order:
 *   ro /abs/path    bind it onto itself, read only (every mount below it too)
 *   rw /abs/path    put back the path as it was before (writable again)
 * Every operation only takes write access away or gives back what was there:
 * nothing becomes writable that was not. Read-only mounts guard against
 * accidents, not against an agent with root.
 *
 * Fail-open: when anything fails, the half-made namespace is left, the
 * command runs as it would have (with TAVYA_AGENT_NS=off and the reason on
 * stderr), never not at all.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#define MAX_OPS 256

struct op { int rw; char path[PATH_MAX]; char stash[PATH_MAX]; };
static struct op ops[MAX_OPS];
static int nops;
static char failure[512];

static int fail(const char *what, const char *path) {
  snprintf(failure, sizeof failure, "%s %s: %s", what, path ? path : "", strerror(errno));
  return -1;
}

static void unescape(char *s) {
  char *o = s;
  for (char *i = s; *i; ) {
    if (i[0] == '\\' && i[1] >= '0' && i[1] <= '7' && i[2] && i[3]) { *o++ = (char)(((i[1] - '0') << 6) | ((i[2] - '0') << 3) | (i[3] - '0')); i += 4; }
    else *o++ = *i++;
  }
  *o = 0;
}

/* Read the spec as the user who ran us, never as root. */
static int read_spec(const char *file, uid_t uid) {
  if (seteuid(uid) < 0) return fail("seteuid", NULL);
  FILE *f = fopen(file, "re");
  int saved = errno;
  if (seteuid(0) < 0) return fail("seteuid", NULL);
  if (!f) { errno = saved; return fail("open", file); }
  char line[PATH_MAX + 8];
  while (fgets(line, sizeof line, f)) {
    size_t l = strlen(line);
    while (l && (line[l - 1] == '\n' || line[l - 1] == '\r')) line[--l] = 0;
    if (!l || line[0] == '#') continue;
    if (nops >= MAX_OPS) { fclose(f); errno = E2BIG; return fail("spec", file); }
    struct op *op = &ops[nops];
    if (!strncmp(line, "ro /", 4)) op->rw = 0;
    else if (!strncmp(line, "rw /", 4)) op->rw = 1;
    else { fclose(f); errno = EINVAL; return fail("spec line", line); }
    snprintf(op->path, sizeof op->path, "%s", line + 3);
    size_t p = strlen(op->path);
    while (p > 1 && op->path[p - 1] == '/') op->path[--p] = 0;
    if (strstr(op->path, "/../") || (p >= 3 && !strcmp(op->path + p - 3, "/.."))) { fclose(f); errno = EINVAL; return fail("spec path", op->path); }
    nops++;
  }
  fclose(f);
  return 0;
}

/* Every mount point at or below `path` (from /proc/self/mountinfo), with its
 * per-mount flags, remounted read only. */
static int remount_ro(const char *path) {
  FILE *f = fopen("/proc/self/mountinfo", "re");
  if (!f) return fail("open", "/proc/self/mountinfo");
  size_t plen = strlen(path);
  char line[8192];
  int rc = 0;
  while (fgets(line, sizeof line, f)) {
    char *save = NULL, *field = strtok_r(line, " ", &save);
    for (int i = 0; field && i < 4; i++) field = strtok_r(NULL, " ", &save);
    char *options = field ? strtok_r(NULL, " ", &save) : NULL;
    if (!field || !options) continue;
    unescape(field);
    if (strcmp(field, path) && !(strncmp(field, path, plen) == 0 && (field[plen] == '/' || !strcmp(path, "/")))) continue;
    unsigned long flags = MS_REMOUNT | MS_BIND | MS_RDONLY;
    char *osave = NULL;
    for (char *o = strtok_r(options, ",", &osave); o; o = strtok_r(NULL, ",", &osave)) {
      if (!strcmp(o, "nosuid")) flags |= MS_NOSUID;
      else if (!strcmp(o, "nodev")) flags |= MS_NODEV;
      else if (!strcmp(o, "noexec")) flags |= MS_NOEXEC;
      else if (!strcmp(o, "noatime")) flags |= MS_NOATIME;
      else if (!strcmp(o, "nodiratime")) flags |= MS_NODIRATIME;
      else if (!strcmp(o, "relatime")) flags |= MS_RELATIME;
    }
    if (mount(NULL, field, NULL, flags, NULL) < 0) { rc = fail("remount read-only", field); break; }
  }
  fclose(f);
  return rc;
}

static char stash_root[PATH_MAX];

static int build(void) {
  /* Mounts made outside after this (an agent's new overlay) still reach us. */
  if (mount(NULL, "/", NULL, MS_SLAVE | MS_REC, NULL) < 0) return fail("make slave", "/");
  /* Each writable path as it is now, kept aside before anything is read only. */
  snprintf(stash_root, sizeof stash_root, "/tmp/.tavya-ns-XXXXXX");
  if (!mkdtemp(stash_root)) return fail("mkdtemp", stash_root);
  if (mount("tavya-ns", stash_root, "tmpfs", MS_NOSUID | MS_NODEV, "size=64k,mode=0700") < 0) return fail("mount tmpfs", stash_root);
  for (int i = 0; i < nops; i++) {
    if (!ops[i].rw) continue;
    struct stat st;
    if (stat(ops[i].path, &st) < 0) { ops[i].stash[0] = 0; continue; } /* nothing to keep writable */
    snprintf(ops[i].stash, sizeof ops[i].stash, "%s/%d", stash_root, i);
    if (S_ISDIR(st.st_mode) ? mkdir(ops[i].stash, 0700) < 0 : close(open(ops[i].stash, O_CREAT | O_WRONLY | O_CLOEXEC, 0600)) < 0)
      return fail("stash", ops[i].stash);
    if (mount(ops[i].path, ops[i].stash, NULL, MS_BIND | MS_REC, NULL) < 0) return fail("bind", ops[i].path);
  }
  for (int i = 0; i < nops; i++) {
    if (ops[i].rw) {
      if (!ops[i].stash[0]) continue;
      if (mount(ops[i].stash, ops[i].path, NULL, MS_BIND | MS_REC, NULL) < 0) return fail("bind back", ops[i].path);
    } else {
      struct stat st;
      if (stat(ops[i].path, &st) < 0) continue; /* gone meanwhile: nothing to protect */
      if (mount(ops[i].path, ops[i].path, NULL, MS_BIND | MS_REC, NULL) < 0) return fail("bind", ops[i].path);
      if (remount_ro(ops[i].path) < 0) return -1;
    }
  }
  /* The stash goes; the mounts made from it stay. */
  umount2(stash_root, MNT_DETACH);
  rmdir(stash_root);
  stash_root[0] = 0;
  return 0;
}

static int probe(void) {
  pid_t child = fork();
  if (child < 0) return 1;
  if (child == 0) _exit(unshare(CLONE_NEWNS) == 0 && mount(NULL, "/", NULL, MS_SLAVE | MS_REC, NULL) == 0 ? 0 : 1);
  int status;
  if (waitpid(child, &status, 0) < 0) return 1;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

int main(int argc, char **argv) {
  uid_t uid = getuid();
  gid_t gid = getgid();
  if (argc == 2 && !strcmp(argv[1], "--probe")) {
    int rc = geteuid() == 0 ? probe() : 1;
    return rc;
  }
  if (argc < 4 || strcmp(argv[2], "--")) { fprintf(stderr, "usage: agent-ns SPEC -- COMMAND [ARG...] | agent-ns --probe\n"); return 2; }
  char cwd[PATH_MAX];
  if (!getcwd(cwd, sizeof cwd)) cwd[0] = 0;
  int ok = 0, old = -1;
  if (geteuid() != 0) { errno = EPERM; fail("not set-user-ID root", NULL); }
  else if (read_spec(argv[1], uid) == 0) {
    old = open("/proc/self/ns/mnt", O_RDONLY | O_CLOEXEC);
    if (old < 0) fail("open", "/proc/self/ns/mnt");
    else if (unshare(CLONE_NEWNS) < 0) fail("unshare", NULL);
    else if (build() == 0) ok = 1;
    else {
      /* Back to the world's namespace: no half-made one. */
      if (setns(old, CLONE_NEWNS) < 0) { fprintf(stderr, "agent-ns: setns back: %s\n", strerror(errno)); }
      if (stash_root[0]) rmdir(stash_root);
    }
  }
  if (old >= 0) close(old);
  /* The process's directory still points into the mounts it had: enter the new ones. */
  if (cwd[0] && chdir(cwd) < 0) { if (chdir("/")) {} }
  if (setresgid(gid, gid, gid) < 0 || setresuid(uid, uid, uid) < 0) { fprintf(stderr, "agent-ns: cannot drop privileges: %s\n", strerror(errno)); return 126; }
  if (uid != 0 && (setuid(0) == 0 || geteuid() == 0)) { fprintf(stderr, "agent-ns: privileges not dropped\n"); return 126; }
  if (ok) setenv("TAVYA_AGENT_NS", "on", 1);
  else { setenv("TAVYA_AGENT_NS", "off", 1); fprintf(stderr, "agent-ns: %s; running without read-only trees\n", failure); }
  execvp(argv[3], argv + 3);
  fprintf(stderr, "agent-ns: %s: %s\n", argv[3], strerror(errno));
  return 127;
}
