/*
 * share-guard — tavya's guard over shared project data while two or more
 * agents of one task work at once (wiki planned/concurrent-agents § Data and
 * other non-Git files; § Decided 4). Built static; runs as root in the world.
 *
 *   share-guard probe
 *       exit 0 when fanotify_init(FAN_CLASS_CONTENT) succeeds here.
 *   share-guard run --state DIR --shelf DIR [--deadline-ms N] [--lease-s N] DATA...
 *       the supervisor: bind-mounts each DATA folder (or file) onto itself so
 *       only opens through it are watched, runs the guard in a child, kills it
 *       when its heartbeat stops for 2 s (closing its fanotify group answers
 *       every pending open "allow") and starts it again. Stops on SIGTERM or
 *       when DIR/lease is older than --lease-s (the watcher died).
 *   share-guard bench PATH N
 *       opens and closes PATH N times; prints the mean nanoseconds per open.
 *
 * The guard answers every open of a file in DATA. A file an agent opened for
 * writing is remembered (device, inode, agent). When another agent opens it
 * for writing, the earlier agent's version is copied to the shelf before the
 * open goes on, and one line goes to DIR/events.jsonl, which tavya turns into
 * a quiet notice to both. Only once per file and pair of agents.
 *
 * Fail-open, always: every open is answered within the deadline (default
 * 2 s) — on time out it is allowed and a copy not finished is abandoned
 * ("kept": false). The guard never denies an open. Agents are told apart by
 * TAVYA_AGENT in the opener's environment (jobs and children inherit it);
 * an opener without one (tavya itself, a person's terminal) is not counted.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/fanotify.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <linux/fs.h>

#ifndef FAN_REPORT_TID
#define FAN_REPORT_TID 0x00000100
#endif

#define MAX_DATA 64
#define MAX_AGENTS 63
#define MAX_PENDING 1024
#define HEARTBEAT_MS 250
#define HEARTBEAT_MISSED_MS 2000

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}
static long long wall_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* ── configuration ─────────────────────────────────────────────────────── */
static const char *state_dir, *shelf_dir;
static const char *data[MAX_DATA];
static int ndata;
static long deadline_ms = 2000;
static long lease_s = 0;
static int events_fd = -1;

/* ── events ────────────────────────────────────────────────────────────── */
static pthread_mutex_t events_lock = PTHREAD_MUTEX_INITIALIZER;

static void json_str(char *out, size_t cap, const char *s) {
  size_t o = 0;
  if (cap < 3) { if (cap) out[0] = 0; return; }
  out[o++] = '"';
  for (; s && *s && o + 8 < cap; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') { out[o++] = '\\'; out[o++] = (char)c; }
    else if (c < 0x20) o += (size_t)snprintf(out + o, cap - o, "\\u%04x", c);
    else out[o++] = (char)c;
  }
  out[o++] = '"';
  out[o] = 0;
}

static void emit(const char *fmt, ...) {
  char line[8192];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(line, sizeof line - 2, fmt, ap);
  va_end(ap);
  if (n < 0) return;
  if (n > (int)sizeof line - 2) n = (int)sizeof line - 2;
  line[n++] = '\n';
  pthread_mutex_lock(&events_lock);
  if (events_fd >= 0) { ssize_t w = write(events_fd, line, (size_t)n); (void)w; }
  pthread_mutex_unlock(&events_lock);
}

/* ── probe ─────────────────────────────────────────────────────────────── */
static int probe(void) {
  int fd = fanotify_init(FAN_CLASS_CONTENT | FAN_CLOEXEC, O_RDONLY | O_LARGEFILE);
  if (fd < 0) { fprintf(stderr, "fanotify_init: %s\n", strerror(errno)); return 1; }
  close(fd);
  return 0;
}

/* ── bench ─────────────────────────────────────────────────────────────── */
static int bench(const char *file, long n) {
  long long start;
  struct timespec a, b;
  int fd = open(file, O_RDONLY);
  if (fd < 0) { perror(file); return 1; }
  close(fd);
  clock_gettime(CLOCK_MONOTONIC, &a);
  for (long i = 0; i < n; i++) {
    fd = open(file, O_RDONLY);
    if (fd < 0) { perror(file); return 1; }
    close(fd);
  }
  clock_gettime(CLOCK_MONOTONIC, &b);
  start = (long long)(b.tv_sec - a.tv_sec) * 1000000000LL + (b.tv_nsec - a.tv_nsec);
  printf("%lld\n", start / n);
  return 0;
}

/* ── agents and the files they opened for writing ─────────────────────── */
static char *agents[MAX_AGENTS + 1];
static int nagents;

static int agent_index(const char *name) {
  for (int i = 1; i <= nagents; i++) if (!strcmp(agents[i], name)) return i;
  if (nagents >= MAX_AGENTS) return 0;
  agents[++nagents] = strdup(name);
  return nagents;
}

/* The opener's agent (TAVYA_AGENT in its environment), 0 when none. */
static int agent_of(pid_t tid) {
  char path[64], buf[65536];
  snprintf(path, sizeof path, "/proc/%d/environ", (int)tid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  ssize_t n = read(fd, buf, sizeof buf - 1);
  close(fd);
  if (n <= 0) return 0;
  buf[n] = 0;
  static const char key[] = "TAVYA_AGENT=";
  for (ssize_t i = 0; i < n;) {
    char *entry = buf + i;
    size_t len = strnlen(entry, (size_t)(n - i));
    if (len > sizeof key - 1 && !memcmp(entry, key, sizeof key - 1)) {
      char name[64];
      size_t l = len - (sizeof key - 1);
      if (l >= sizeof name) l = sizeof name - 1;
      memcpy(name, entry + sizeof key - 1, l);
      name[l] = 0;
      for (char *c = name; *c; c++) if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '-' || *c == '_')) *c = '_';
      return name[0] ? agent_index(name) : 0;
    }
    i += (ssize_t)len + 1;
  }
  return 0;
}

/* 1: the thread's open asks to write (or truncate), 0: read only. What the
 * open asked is read from /proc/<tid>/syscall while it waits for us; an open
 * we cannot read (io_uring, an unknown call) counts as a write. */
static int opens_for_write(pid_t tid) {
  char path[64], buf[512];
  snprintf(path, sizeof path, "/proc/%d/syscall", (int)tid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 1;
  ssize_t n = read(fd, buf, sizeof buf - 1);
  close(fd);
  if (n <= 0) return 1;
  buf[n] = 0;
  long nr = strtol(buf, NULL, 10);
  unsigned long long arg[6] = {0};
  char *p = strchr(buf, ' ');
  for (int i = 0; i < 6 && p; i++) { arg[i] = strtoull(p + 1, &p, 16); }
  long long flags = -1;
#if defined(__x86_64__)
  if (nr == SYS_open) flags = (long long)arg[1];
  else if (nr == SYS_creat) return 1;
  else if (nr == SYS_execve || nr == SYS_execveat || nr == SYS_uselib) return 0;
#elif defined(__aarch64__)
  if (nr == SYS_execve || nr == SYS_execveat) return 0;
#endif
  if (nr == SYS_openat) flags = (long long)arg[2];
#ifdef SYS_openat2
  if (nr == SYS_openat2) {
    unsigned long long how = 0;
    snprintf(path, sizeof path, "/proc/%d/mem", (int)tid);
    int mem = open(path, O_RDONLY | O_CLOEXEC);
    if (mem < 0) return 1;
    ssize_t r = pread(mem, &how, sizeof how, (off_t)arg[1]);
    close(mem);
    if (r != (ssize_t)sizeof how) return 1;
    flags = (long long)how;
  }
#endif
  if (flags < 0) return 1;
  return (flags & O_ACCMODE) != O_RDONLY || (flags & O_TRUNC) != 0;
}

struct entry { dev_t dev; ino_t ino; int writer; long long at; uint64_t told; int used; };
static struct entry *table;
static size_t cap, used;

static struct entry *lookup(dev_t dev, ino_t ino, int insert) {
  if (insert && (used + 1) * 2 > cap) {
    size_t ncap = cap ? cap * 2 : 4096;
    struct entry *next = calloc(ncap, sizeof *next);
    if (!next) return NULL;
    for (size_t i = 0; i < cap; i++) if (table[i].used) {
      size_t h = ((size_t)table[i].ino * 0x9E3779B97F4A7C15ULL ^ (size_t)table[i].dev) & (ncap - 1);
      while (next[h].used) h = (h + 1) & (ncap - 1);
      next[h] = table[i];
    }
    free(table);
    table = next;
    cap = ncap;
  }
  if (!cap) return NULL;
  size_t h = ((size_t)ino * 0x9E3779B97F4A7C15ULL ^ (size_t)dev) & (cap - 1);
  while (table[h].used) {
    if (table[h].dev == dev && table[h].ino == ino) return &table[h];
    h = (h + 1) & (cap - 1);
  }
  if (!insert) return NULL;
  table[h] = (struct entry){ .dev = dev, .ino = ino, .used = 1 };
  used++;
  return &table[h];
}

/* ── answers: every permission event is answered once, by its deadline ── */
static int fan = -1;
struct pending { int fd; long long due; int answered; int live; };
static struct pending pend[MAX_PENDING];
static pthread_mutex_t pend_lock = PTHREAD_MUTEX_INITIALIZER;

static void respond(int fd) {
  struct fanotify_response r = { .fd = fd, .response = FAN_ALLOW };
  ssize_t w = write(fan, &r, sizeof r);
  (void)w;
}
/* A slot for an event, or -1 when full (it is then answered at once). */
static int hold(int fd) {
  pthread_mutex_lock(&pend_lock);
  for (int i = 0; i < MAX_PENDING; i++) if (!pend[i].live) {
    pend[i] = (struct pending){ .fd = fd, .due = now_ms() + deadline_ms, .answered = 0, .live = 1 };
    pthread_mutex_unlock(&pend_lock);
    return i;
  }
  pthread_mutex_unlock(&pend_lock);
  return -1;
}
/* Answer (allow) unless the watchdog already did; 1 when it was in time. */
static int answer(int slot) {
  int in_time;
  pthread_mutex_lock(&pend_lock);
  in_time = !pend[slot].answered;
  if (in_time) { respond(pend[slot].fd); pend[slot].answered = 1; }
  pthread_mutex_unlock(&pend_lock);
  return in_time;
}
static void release(int slot) {
  pthread_mutex_lock(&pend_lock);
  close(pend[slot].fd);
  pend[slot].live = 0;
  pthread_mutex_unlock(&pend_lock);
}
static int overdue(int slot) {
  pthread_mutex_lock(&pend_lock);
  int late = pend[slot].answered || now_ms() >= pend[slot].due;
  pthread_mutex_unlock(&pend_lock);
  return late;
}

static void *watchdog(void *arg) {
  (void)arg;
  for (;;) {
    struct timespec ts = { 0, 20 * 1000000L };
    nanosleep(&ts, NULL);
    long long now = now_ms();
    pthread_mutex_lock(&pend_lock);
    for (int i = 0; i < MAX_PENDING; i++)
      if (pend[i].live && !pend[i].answered && now >= pend[i].due) { respond(pend[i].fd); pend[i].answered = 1; }
    pthread_mutex_unlock(&pend_lock);
  }
  return NULL;
}

/* ── the shelf copy ────────────────────────────────────────────────────── */
struct copy_job { int slot; char path[PATH_MAX]; char shelf[PATH_MAX]; int writer, opener; long long writer_at; };

static int mkdirs(const char *dir) {
  char tmp[PATH_MAX];
  snprintf(tmp, sizeof tmp, "%s", dir);
  for (char *p = tmp + 1; *p; p++) if (*p == '/') { *p = 0; mkdir(tmp, 0755); *p = '/'; }
  return mkdir(tmp, 0755) == 0 || errno == EEXIST ? 0 : -1;
}

/* Copy the event's file (its fd, read only) to job->shelf within the event's
 * deadline: a reflink when the filesystem has them, else in 8 MB steps,
 * checking the clock between them. 0 kept, -1 not (too slow or failed). */
static int shelf_copy(struct copy_job *job, const char **why) {
  int src = pend[job->slot].fd;
  char dir[PATH_MAX];
  snprintf(dir, sizeof dir, "%s", job->shelf);
  char *slash = strrchr(dir, '/');
  if (slash) { *slash = 0; mkdirs(dir); }
  int dst = open(job->shelf, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0644);
  if (dst < 0) { *why = "shelf not writable"; return -1; }
  off_t in = 0, out = 0;
  struct stat st;
  if (fstat(src, &st) < 0) { close(dst); unlink(job->shelf); *why = "unreadable"; return -1; }
  /* The kept version belongs to whoever owned the file, so agents may read and remove it. */
  if (fchown(dst, st.st_uid, st.st_gid) == 0 && slash) { int dfd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC); if (dfd >= 0) { if (fchown(dfd, st.st_uid, st.st_gid)) {} close(dfd); } }
  if (ioctl(dst, FICLONE, src) == 0) { close(dst); return 0; }
  char *buf = NULL;
  while (in < st.st_size) {
    if (overdue(job->slot)) { close(dst); unlink(job->shelf); free(buf); *why = "not in time"; return -1; }
    size_t step = (size_t)(st.st_size - in < 8 << 20 ? st.st_size - in : 8 << 20);
    ssize_t n = copy_file_range(src, &in, dst, &out, step, 0);
    if (n < 0) {
      /* Across filesystems on older kernels: read and write. */
      if (!buf && !(buf = malloc(1 << 20))) { n = -1; }
      else {
        ssize_t r = pread(src, buf, step < (1 << 20) ? step : (1 << 20), in);
        n = r > 0 ? pwrite(dst, buf, (size_t)r, out) : r;
        if (n > 0) { in += n; out += n; }
      }
    }
    if (n <= 0) break;
  }
  free(buf);
  if (in < st.st_size || overdue(job->slot)) { close(dst); unlink(job->shelf); *why = in < st.st_size ? "copy failed" : "not in time"; return -1; }
  close(dst);
  return 0;
}

static void *copy_thread(void *arg) {
  struct copy_job *job = arg;
  const char *why = "";
  /* Tests: a copy that cannot finish in time (the watchdog answers the open). */
  const char *hang = getenv("SHARE_GUARD_TEST_HANG");
  if (hang && !strcmp(hang, "copy")) while (!overdue(job->slot)) { struct timespec ts = { 0, 5000000L }; nanosleep(&ts, NULL); }
  int kept = shelf_copy(job, &why) == 0;
  /* After the copy (or giving up on it): the open goes on. */
  int in_time = answer(job->slot);
  if (!in_time && kept) { unlink(job->shelf); kept = 0; why = "not in time"; }
  char p[PATH_MAX * 2], s[PATH_MAX * 2], w[160], o[160], r[64];
  json_str(p, sizeof p, job->path);
  json_str(s, sizeof s, kept ? job->shelf : "");
  json_str(w, sizeof w, agents[job->writer]);
  json_str(o, sizeof o, agents[job->opener]);
  json_str(r, sizeof r, why);
  emit("{\"kind\":\"overwrite\",\"at\":%lld,\"path\":%s,\"writer\":%s,\"writerAt\":%lld,\"opener\":%s,\"kept\":%s%s%s%s%s}",
    wall_ms(), p, w, job->writer_at, o, kept ? "true" : "false",
    kept ? ",\"shelf\":" : "", kept ? s : "", kept ? "" : ",\"reason\":", kept ? "" : r);
  release(job->slot);
  free(job);
  return NULL;
}

/* ── ns scan: the data folders as other mount namespaces see them ─────── */
static ino_t marked_ns[256];
static int nmarked_ns;
static ino_t own_ns;

static void unescape(char *s) {
  char *o = s;
  for (char *i = s; *i; ) {
    if (i[0] == '\\' && i[1] >= '0' && i[1] <= '7' && i[2] && i[3]) { *o++ = (char)(((i[1] - '0') << 6) | ((i[2] - '0') << 3) | (i[3] - '0')); i += 4; }
    else *o++ = *i++;
  }
  *o = 0;
}

/* Whether `dir` is a mount point in /proc/<pid>/mountinfo. */
static int mounted_at(const char *mountinfo, const char *dir) {
  FILE *f = fopen(mountinfo, "re");
  if (!f) return 0;
  char line[8192];
  int found = 0;
  while (!found && fgets(line, sizeof line, f)) {
    char *save = NULL, *field = strtok_r(line, " ", &save);
    for (int i = 0; field && i < 4; i++) field = strtok_r(NULL, " ", &save);
    if (!field) continue;
    unescape(field);
    if (!strcmp(field, dir)) found = 1;
  }
  fclose(f);
  return found;
}

static void mark_namespaces(void) {
  DIR *proc = opendir("/proc");
  if (!proc) return;
  struct dirent *d;
  while ((d = readdir(proc))) {
    if (d->d_name[0] < '1' || d->d_name[0] > '9') continue;
    char path[PATH_MAX];
    struct stat st;
    snprintf(path, sizeof path, "/proc/%s/ns/mnt", d->d_name);
    if (stat(path, &st) < 0 || st.st_ino == own_ns) continue;
    int seen = 0;
    for (int i = 0; i < nmarked_ns; i++) if (marked_ns[i] == st.st_ino) seen = 1;
    if (seen || nmarked_ns >= (int)(sizeof marked_ns / sizeof marked_ns[0])) continue;
    char info[PATH_MAX];
    snprintf(info, sizeof info, "/proc/%s/mountinfo", d->d_name);
    int marks = 0;
    for (int i = 0; i < ndata; i++) {
      if (!mounted_at(info, data[i])) continue;
      snprintf(path, sizeof path, "/proc/%s/root%s", d->d_name, data[i]);
      if (fanotify_mark(fan, FAN_MARK_ADD | FAN_MARK_MOUNT, FAN_OPEN_PERM, AT_FDCWD, path) == 0) {
        marks++;
        char j[PATH_MAX * 2];
        json_str(j, sizeof j, data[i]);
        emit("{\"kind\":\"namespace\",\"at\":%lld,\"pid\":%s,\"path\":%s}", wall_ms(), d->d_name, j);
      }
    }
    /* A namespace still being set up (no data mount yet) is looked at again. */
    if (marks) marked_ns[nmarked_ns++] = st.st_ino;
  }
  closedir(proc);
}

/* ── the guard (child of the supervisor) ───────────────────────────────── */
/* The heartbeat: a byte to the supervisor every HEARTBEAT_MS while the event
 * loop is waiting for events or has been working on a batch for under a
 * second. A loop stuck on one batch stops it, and the supervisor kills the
 * guard. Other mount namespaces are looked for here too, once a second. */
static volatile long long busy_since;
static void *heartbeat_thread(void *arg) {
  int fd = *(int *)arg;
  long long last_scan = now_ms();
  for (;;) {
    struct timespec ts = { 0, HEARTBEAT_MS * 1000000L };
    nanosleep(&ts, NULL);
    long long busy = busy_since, t = now_ms();
    if (!busy || t - busy < 1000) { if (write(fd, "", 1) < 0 && errno == EPIPE) _exit(0); }
    if (t - last_scan >= 1000) { mark_namespaces(); last_scan = t; }
  }
  return NULL;
}

/* Allow at once, unless another agent's version is about to be overwritten. */
static void decide(struct fanotify_event_metadata *m, int slot, const char *hang) {
  struct stat fst;
  pid_t tid = m->pid;
  /* Tests: a guard whose event loop hangs (the supervisor kills it). */
  if (hang && !strcmp(hang, "loop")) for (;;) pause();
  if (fstat(m->fd, &fst) < 0 || !S_ISREG(fst.st_mode) || !opens_for_write(tid)) { answer(slot); release(slot); return; }
  int opener = agent_of(tid);
  if (!opener) { answer(slot); release(slot); return; }
  struct entry *e = lookup(fst.st_dev, fst.st_ino, 1);
  if (!e) { answer(slot); release(slot); return; }
  int writer = e->writer;
  long long writer_at = e->at;
  uint64_t pair = 1ULL << ((writer * 7 + opener) % 64);
  e->writer = opener;
  e->at = wall_ms();
  if (!writer || writer == opener || (e->told & pair) || fst.st_size == 0) { answer(slot); release(slot); return; }
  e->told |= pair;
  struct copy_job *job = calloc(1, sizeof *job);
  char fdpath[64];
  snprintf(fdpath, sizeof fdpath, "/proc/self/fd/%d", m->fd);
  ssize_t pl = job ? readlink(fdpath, job->path, sizeof job->path - 1) : -1;
  if (!job || pl <= 0) { free(job); answer(slot); release(slot); return; }
  job->path[pl] = 0;
  job->slot = slot; job->writer = writer; job->opener = opener; job->writer_at = writer_at;
  time_t secs = (time_t)(wall_ms() / 1000);
  struct tm tm;
  gmtime_r(&secs, &tm);
  char stamp[32];
  strftime(stamp, sizeof stamp, "%Y%m%dT%H%M%SZ", &tm);
  const char *base = strrchr(job->path, '/');
  int n = snprintf(job->shelf, sizeof job->shelf, "%s/%s-%s-%lu/%s", shelf_dir, stamp, agents[writer], (unsigned long)fst.st_ino, base ? base + 1 : job->path);
  pthread_t th;
  if (n >= (int)sizeof job->shelf || pthread_create(&th, NULL, copy_thread, job) != 0) { free(job); answer(slot); release(slot); return; }
  pthread_detach(th);
}

/* ── the guard (child of the supervisor) ───────────────────────────────── */
static int guard(int heartbeat) {
  fan = fanotify_init(FAN_CLASS_CONTENT | FAN_CLOEXEC | FAN_REPORT_TID, O_RDONLY | O_LARGEFILE | O_CLOEXEC);
  if (fan < 0) { emit("{\"kind\":\"error\",\"at\":%lld,\"reason\":\"fanotify_init: %s\"}", wall_ms(), strerror(errno)); return 3; }
  struct stat st;
  if (stat("/proc/self/ns/mnt", &st) == 0) own_ns = st.st_ino;
  int marks = 0;
  for (int i = 0; i < ndata; i++) {
    if (fanotify_mark(fan, FAN_MARK_ADD | FAN_MARK_MOUNT, FAN_OPEN_PERM, AT_FDCWD, data[i]) == 0) marks++;
    else {
      char j[PATH_MAX * 2];
      json_str(j, sizeof j, data[i]);
      emit("{\"kind\":\"error\",\"at\":%lld,\"path\":%s,\"reason\":\"fanotify_mark: %s\"}", wall_ms(), j, strerror(errno));
    }
  }
  if (!marks) return 4;
  pthread_t dog, beat;
  pthread_create(&dog, NULL, watchdog, NULL);
  pthread_detach(dog);
  mark_namespaces();
  static int beat_fd;
  beat_fd = heartbeat;
  pthread_create(&beat, NULL, heartbeat_thread, &beat_fd);
  pthread_detach(beat);
  emit("{\"kind\":\"started\",\"at\":%lld,\"pid\":%d,\"deadlineMs\":%ld}", wall_ms(), (int)getpid(), deadline_ms);
  const char *hang = getenv("SHARE_GUARD_TEST_HANG");
  static char buf[64 * 1024] __attribute__((aligned(8)));
  for (;;) {
    ssize_t len = read(fan, buf, sizeof buf);
    if (len < 0 && errno == EINTR) continue;
    if (len <= 0) return 5;
    busy_since = now_ms();
    for (struct fanotify_event_metadata *m = (void *)buf; FAN_EVENT_OK(m, len); m = FAN_EVENT_NEXT(m, len)) {
      if (m->vers != FANOTIFY_METADATA_VERSION) return 6;
      if (m->fd < 0) continue;
      if (!(m->mask & FAN_OPEN_PERM)) { close(m->fd); continue; }
      int slot = hold(m->fd);
      if (slot < 0) { respond(m->fd); close(m->fd); continue; }
      decide(m, slot, hang);
    }
    busy_since = 0;
  }
}

/* ── the supervisor ────────────────────────────────────────────────────── */
static volatile sig_atomic_t stopping;
static void on_term(int sig) { (void)sig; stopping = 1; }
static char *bound[MAX_DATA];
static int nbound;

/* Bind each data path onto itself where it is not a mount point already:
 * the guard then marks that mount only, and sees no other opens. */
static void bind_data(void) {
  for (int i = 0; i < ndata; i++) {
    if (mounted_at("/proc/self/mountinfo", data[i])) continue;
    if (mount(data[i], data[i], NULL, MS_BIND, NULL) == 0) bound[nbound++] = strdup(data[i]);
    else {
      char j[PATH_MAX * 2];
      json_str(j, sizeof j, data[i]);
      emit("{\"kind\":\"error\",\"at\":%lld,\"path\":%s,\"reason\":\"bind: %s\"}", wall_ms(), j, strerror(errno));
    }
  }
}
static void unbind_data(void) {
  for (int i = 0; i < nbound; i++) umount2(bound[i], MNT_DETACH);
}

static int lease_expired(void) {
  if (lease_s <= 0) return 0;
  char path[PATH_MAX];
  struct stat st;
  snprintf(path, sizeof path, "%s/lease", state_dir);
  if (stat(path, &st) < 0) return 1;
  return time(NULL) - st.st_mtime > lease_s;
}

static int supervise(void) {
  char path[PATH_MAX];
  mkdirs(state_dir);
  mkdirs(shelf_dir);
  snprintf(path, sizeof path, "%s/events.jsonl", state_dir);
  events_fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
  snprintf(path, sizeof path, "%s/pid", state_dir);
  FILE *pf = fopen(path, "we");
  if (pf) { fprintf(pf, "%d\n", (int)getpid()); fclose(pf); }
  struct sigaction sa = { .sa_handler = on_term };
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);
  signal(SIGPIPE, SIG_IGN);
  bind_data();
  int restarts = 0;
  long long window = now_ms();
  while (!stopping) {
    int pipefd[2];
    if (pipe2(pipefd, O_CLOEXEC) < 0) break;
    pid_t child = fork();
    if (child == 0) {
      close(pipefd[0]);
      signal(SIGTERM, SIG_DFL);
      _exit(guard(pipefd[1]));
    }
    close(pipefd[1]);
    if (child < 0) { close(pipefd[0]); break; }
    long long last = now_ms();
    const char *why = "exited";
    int status = 0, done = 0;
    while (!stopping) {
      struct pollfd pfd = { .fd = pipefd[0], .events = POLLIN };
      int r = poll(&pfd, 1, 200);
      char sink[64];
      if (r > 0) {
        ssize_t n = read(pipefd[0], sink, sizeof sink);
        if (n > 0) last = now_ms();
        else { done = 1; break; } /* its end closed: it exited */
      }
      if (now_ms() - last > HEARTBEAT_MISSED_MS) { why = "heartbeat"; break; }
      if (lease_expired()) { stopping = 1; break; }
    }
    /* Killing it closes its fanotify group: every open it holds is allowed. */
    kill(child, stopping ? SIGTERM : SIGKILL);
    if (!done && stopping) {
      for (int i = 0; i < 20 && waitpid(child, &status, WNOHANG) == 0; i++) { struct timespec ts = { 0, 50000000L }; nanosleep(&ts, NULL); }
      kill(child, SIGKILL);
    }
    waitpid(child, &status, 0);
    close(pipefd[0]);
    if (stopping) break;
    emit("{\"kind\":\"restart\",\"at\":%lld,\"reason\":\"%s\",\"status\":%d}", wall_ms(), why, status);
    if (now_ms() - window > 600000) { window = now_ms(); restarts = 0; }
    if (++restarts > 5) { emit("{\"kind\":\"off\",\"at\":%lld,\"reason\":\"restarted too often\"}", wall_ms()); break; }
    if (WIFEXITED(status) && (WEXITSTATUS(status) == 3 || WEXITSTATUS(status) == 4)) {
      emit("{\"kind\":\"off\",\"at\":%lld,\"reason\":\"cannot watch\"}", wall_ms());
      break;
    }
  }
  unbind_data();
  emit("{\"kind\":\"stopped\",\"at\":%lld}", wall_ms());
  snprintf(path, sizeof path, "%s/pid", state_dir);
  unlink(path);
  return 0;
}

static int usage(void) {
  fprintf(stderr, "usage: share-guard probe | run --state DIR --shelf DIR [--deadline-ms N] [--lease-s N] DATA... | bench PATH N\n");
  return 2;
}

int main(int argc, char **argv) {
  if (argc < 2) return usage();
  if (!strcmp(argv[1], "probe")) return probe();
  if (!strcmp(argv[1], "bench")) return argc == 4 ? bench(argv[2], atol(argv[3])) : usage();
  if (strcmp(argv[1], "run")) return usage();
  for (int i = 2; i < argc; i++) {
    if (!strcmp(argv[i], "--state") && i + 1 < argc) state_dir = argv[++i];
    else if (!strcmp(argv[i], "--shelf") && i + 1 < argc) shelf_dir = argv[++i];
    else if (!strcmp(argv[i], "--deadline-ms") && i + 1 < argc) deadline_ms = atol(argv[++i]);
    else if (!strcmp(argv[i], "--lease-s") && i + 1 < argc) lease_s = atol(argv[++i]);
    else if (argv[i][0] == '/' && ndata < MAX_DATA) {
      size_t l = strlen(argv[i]);
      while (l > 1 && argv[i][l - 1] == '/') argv[i][--l] = 0;
      data[ndata++] = argv[i];
    } else return usage();
  }
  if (!state_dir || !shelf_dir || !ndata || deadline_ms <= 0) return usage();
  return supervise();
}
