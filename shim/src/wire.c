#if !defined(_WIN32) && !defined(WIN32)
  #define _POSIX_C_SOURCE 200809L
#endif

#include "wire.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32) || defined(WIN32)
  #define WIN32_LEAN_AND_MEAN
  #include <windows.h>
  typedef HANDLE ipc_fd_t;
  #define IPC_INVALID_FD INVALID_HANDLE_VALUE
#else
  #include <errno.h>
  #include <poll.h>
  #include <signal.h>
  #include <sys/socket.h>
  #include <sys/un.h>
  #include <time.h>
  #include <unistd.h>
  typedef int ipc_fd_t;
  #define IPC_INVALID_FD (-1)
#endif

#define MAX_WIRE_FRAME (16u * 1024u * 1024u)

void wire_writer_init(WireWriter *w) {
    w->data = NULL;
    w->len = 0;
    w->cap = 0;
}

void wire_writer_free(WireWriter *w) {
    free(w->data);
    w->data = NULL;
    w->len = 0;
    w->cap = 0;
}

static bool wire_reserve(WireWriter *w, size_t extra) {
    if (w->len + extra <= w->cap) return true;
    size_t next = w->cap == 0 ? 256 : w->cap * 2;
    while (next < w->len + extra) next *= 2;
    uint8_t *p = (uint8_t *)realloc(w->data, next);
    if (!p) return false;
    w->data = p;
    w->cap = next;
    return true;
}

bool wire_write_u8(WireWriter *w, uint8_t v) {
    if (!wire_reserve(w, 1)) return false;
    w->data[w->len++] = v;
    return true;
}

bool wire_write_u16(WireWriter *w, uint16_t v) {
    if (!wire_reserve(w, 2)) return false;
    w->data[w->len++] = (uint8_t)((v >> 8) & 0xFF);
    w->data[w->len++] = (uint8_t)(v & 0xFF);
    return true;
}

bool wire_write_u32(WireWriter *w, uint32_t v) {
    if (!wire_reserve(w, 4)) return false;
    w->data[w->len++] = (uint8_t)((v >> 24) & 0xFF);
    w->data[w->len++] = (uint8_t)((v >> 16) & 0xFF);
    w->data[w->len++] = (uint8_t)((v >> 8) & 0xFF);
    w->data[w->len++] = (uint8_t)(v & 0xFF);
    return true;
}

bool wire_write_i32(WireWriter *w, int32_t v) {
    return wire_write_u32(w, (uint32_t)v);
}

bool wire_write_f32(WireWriter *w, float v) {
    uint32_t bits = 0;
    memcpy(&bits, &v, sizeof(bits));
    return wire_write_u32(w, bits);
}

bool wire_write_str(WireWriter *w, const char *s) {
    const char *src = s ? s : "";
    size_t len = strlen(src);
    if (!wire_write_u32(w, (uint32_t)len)) return false;
    if (len == 0) return true;
    if (!wire_reserve(w, len)) return false;
    memcpy(w->data + w->len, src, len);
    w->len += len;
    return true;
}

void wire_reader_init(WireReader *r, const uint8_t *data, size_t len) {
    r->data = data;
    r->len = len;
    r->pos = 0;
    r->err = false;
}

static bool wire_can_read(WireReader *r, size_t n) {
    if (r->err || n > r->len - r->pos) {
        r->err = true;
        return false;
    }
    return true;
}

uint8_t wire_read_u8(WireReader *r) {
    if (!wire_can_read(r, 1)) return 0;
    return r->data[r->pos++];
}

uint16_t wire_read_u16(WireReader *r) {
    if (!wire_can_read(r, 2)) return 0;
    uint16_t v = ((uint16_t)r->data[r->pos] << 8) | (uint16_t)r->data[r->pos + 1];
    r->pos += 2;
    return v;
}

uint32_t wire_read_u32(WireReader *r) {
    if (!wire_can_read(r, 4)) return 0;
    uint32_t v = ((uint32_t)r->data[r->pos] << 24) |
                 ((uint32_t)r->data[r->pos + 1] << 16) |
                 ((uint32_t)r->data[r->pos + 2] << 8) |
                 (uint32_t)r->data[r->pos + 3];
    r->pos += 4;
    return v;
}

int32_t wire_read_i32(WireReader *r) {
    return (int32_t)wire_read_u32(r);
}

float wire_read_f32(WireReader *r) {
    uint32_t bits = wire_read_u32(r);
    float f = 0.0f;
    memcpy(&f, &bits, sizeof(f));
    return f;
}

char *wire_read_str_dup(WireReader *r) {
    uint32_t len = wire_read_u32(r);
    if (len > MAX_WIRE_FRAME || !wire_can_read(r, len)) {
        r->err = true;
        return NULL;
    }
    char *out = (char *)malloc((size_t)len + 1);
    if (!out) {
        r->err = true;
        return NULL;
    }
    if (len > 0) memcpy(out, r->data + r->pos, len);
    out[len] = '\0';
    r->pos += len;
    return out;
}

typedef struct EventNode {
    WireFrame frame;
    struct EventNode *next;
} EventNode;

struct PgIpcClient {
    ipc_fd_t fd;
    uint32_t next_req_id;
    EventNode *evt_head;
    EventNode *evt_tail;
#if defined(_WIN32) || defined(WIN32)
    HANDLE child_proc;
#else
    pid_t child_pid;
#endif
};

static bool write_all(ipc_fd_t fd, const uint8_t *buf, size_t len) {
    size_t sent = 0;
    while (sent < len) {
#if defined(_WIN32) || defined(WIN32)
        DWORD written = 0;
        if (!WriteFile(fd, buf + sent, (DWORD)(len - sent), &written, NULL) || written == 0) {
            return false;
        }
        sent += (size_t)written;
#else
        ssize_t n = send(fd, buf + sent, len - sent, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        sent += (size_t)n;
#endif
    }
    return true;
}

static bool read_exact(ipc_fd_t fd, uint8_t *buf, size_t len) {
    size_t got = 0;
    while (got < len) {
#if defined(_WIN32) || defined(WIN32)
        DWORD nread = 0;
        if (!ReadFile(fd, buf + got, (DWORD)(len - got), &nread, NULL) || nread == 0) {
            return false;
        }
        got += (size_t)nread;
#else
        ssize_t n = recv(fd, buf + got, len - got, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        got += (size_t)n;
#endif
    }
    return true;
}

static bool read_frame(ipc_fd_t fd, WireFrame *out) {
    uint8_t hdr[4];
    if (!read_exact(fd, hdr, 4)) return false;
    uint32_t len = ((uint32_t)hdr[0] << 24) | ((uint32_t)hdr[1] << 16) |
                   ((uint32_t)hdr[2] << 8) | (uint32_t)hdr[3];
    if (len < 5 || len > MAX_WIRE_FRAME) return false;
    uint8_t *payload = (uint8_t *)malloc(len);
    if (!payload) return false;
    if (!read_exact(fd, payload, len)) {
        free(payload);
        return false;
    }
    out->payload = payload;
    out->len = len;
    return true;
}

static void push_event(PgIpcClient *c, WireFrame frame) {
    EventNode *node = (EventNode *)malloc(sizeof(EventNode));
    if (!node) {
        free(frame.payload);
        return;
    }
    node->frame = frame;
    node->next = NULL;
    if (c->evt_tail) {
        c->evt_tail->next = node;
    } else {
        c->evt_head = node;
    }
    c->evt_tail = node;
}

static bool has_readable_bytes(ipc_fd_t fd) {
#if defined(_WIN32) || defined(WIN32)
    DWORD avail = 0;
    if (!PeekNamedPipe(fd, NULL, 0, NULL, &avail, NULL)) return false;
    return avail > 0;
#else
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    return poll(&pfd, 1, 0) > 0 && (pfd.revents & POLLIN) != 0;
#endif
}

static ipc_fd_t try_connect_endpoint(const char *endpoint) {
#if defined(_WIN32) || defined(WIN32)
    HANDLE h = CreateFileA(
        endpoint, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
    return h;
#else
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return IPC_INVALID_FD;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(endpoint) >= sizeof(addr.sun_path)) {
        close(fd);
        return IPC_INVALID_FD;
    }
    strncpy(addr.sun_path, endpoint, sizeof(addr.sun_path) - 1);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return IPC_INVALID_FD;
    }
    return fd;
#endif
}

static void sleep_ms(unsigned int ms) {
#if defined(_WIN32) || defined(WIN32)
    Sleep(ms);
#else
    struct timespec ts;
    ts.tv_sec = (time_t)(ms / 1000u);
    ts.tv_nsec = (long)((ms % 1000u) * 1000000u);
    nanosleep(&ts, NULL);
#endif
}

static void spawn_daemon(PgIpcClient *c, const char *endpoint) {
    const char *bin = getenv("PG_DAEMON_BIN");
#if defined(_WIN32) || defined(WIN32)
    if (!bin || !bin[0]) bin = "plugins\\samp-pgsql-daemon.exe";
    char cmd[1024];
    snprintf(cmd, sizeof(cmd), "\"%s\" --socket \"%s\"", bin, endpoint);
    STARTUPINFOA si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    if (CreateProcessA(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
        CloseHandle(pi.hThread);
        c->child_proc = pi.hProcess;
    }
#else
    if (!bin || !bin[0]) bin = "plugins/samp-pgsql-daemon";
    pid_t pid = fork();
    if (pid == 0) {
        execlp(bin, bin, "--socket", endpoint, (char *)NULL);
        _exit(127);
    } else if (pid > 0) {
        c->child_pid = pid;
    }
#endif
}

PgIpcClient *ipc_create(void) {
    PgIpcClient *c = (PgIpcClient *)calloc(1, sizeof(PgIpcClient));
    if (!c) return NULL;
    c->fd = IPC_INVALID_FD;
    c->next_req_id = 1;
#if defined(_WIN32) || defined(WIN32)
    c->child_proc = NULL;
#else
    c->child_pid = -1;
#endif
    return c;
}

void ipc_destroy(PgIpcClient *c) {
    if (!c) return;
    if (c->fd != IPC_INVALID_FD) {
#if defined(_WIN32) || defined(WIN32)
        CloseHandle(c->fd);
#else
        close(c->fd);
#endif
        c->fd = IPC_INVALID_FD;
    }
#if defined(_WIN32) || defined(WIN32)
    if (c->child_proc) {
        TerminateProcess(c->child_proc, 0);
        CloseHandle(c->child_proc);
        c->child_proc = NULL;
    }
#else
    if (c->child_pid > 0) {
        kill(c->child_pid, SIGTERM);
        c->child_pid = -1;
    }
#endif
    EventNode *cur = c->evt_head;
    while (cur) {
        EventNode *next = cur->next;
        free(cur->frame.payload);
        free(cur);
        cur = next;
    }
    free(c);
}

bool ipc_connect_or_spawn(PgIpcClient *c) {
    if (!c) return false;
    const char *env_sock = getenv("PG_BRIDGE_SOCK");
    char endpoint[256];
    if (env_sock && env_sock[0]) {
        snprintf(endpoint, sizeof(endpoint), "%s", env_sock);
    } else {
#if defined(_WIN32) || defined(WIN32)
        snprintf(endpoint, sizeof(endpoint), "\\\\.\\pipe\\samp-pgsql-%lu", (unsigned long)GetCurrentProcessId());
#else
        snprintf(endpoint, sizeof(endpoint), "/tmp/samp-pgsql-%d.sock", (int)getpid());
#endif
    }

    c->fd = try_connect_endpoint(endpoint);
    if (c->fd != IPC_INVALID_FD) return true;

    spawn_daemon(c, endpoint);
    for (int attempt = 0; attempt < 60; attempt += 1) {
        sleep_ms(50);
        c->fd = try_connect_endpoint(endpoint);
        if (c->fd != IPC_INVALID_FD) return true;
    }
    return false;
}

bool ipc_rpc(PgIpcClient *c, uint8_t opcode, const WireWriter *body, WireFrame *out_resp) {
    if (!c || c->fd == IPC_INVALID_FD) return false;

    uint32_t req_id = c->next_req_id++;
    if (c->next_req_id == 0) c->next_req_id = 1;

    uint32_t body_len = body ? (uint32_t)body->len : 0u;
    uint32_t payload_len = 1u + 4u + body_len;

    uint8_t header[9];
    header[0] = (uint8_t)((payload_len >> 24) & 0xFF);
    header[1] = (uint8_t)((payload_len >> 16) & 0xFF);
    header[2] = (uint8_t)((payload_len >> 8) & 0xFF);
    header[3] = (uint8_t)(payload_len & 0xFF);
    header[4] = opcode;
    header[5] = (uint8_t)((req_id >> 24) & 0xFF);
    header[6] = (uint8_t)((req_id >> 16) & 0xFF);
    header[7] = (uint8_t)((req_id >> 8) & 0xFF);
    header[8] = (uint8_t)(req_id & 0xFF);

    if (!write_all(c->fd, header, sizeof(header))) return false;
    if (body_len > 0 && !write_all(c->fd, body->data, body_len)) return false;

    for (;;) {
        WireFrame frame;
        if (!read_frame(c->fd, &frame)) return false;
        uint32_t frame_req_id = ((uint32_t)frame.payload[1] << 24) |
                                ((uint32_t)frame.payload[2] << 16) |
                                ((uint32_t)frame.payload[3] << 8) |
                                (uint32_t)frame.payload[4];
        if (frame_req_id == 0) {
            push_event(c, frame);
            continue;
        }
        if (frame_req_id == req_id) {
            *out_resp = frame;
            return true;
        }
        /* Unexpected mismatched frame: drop safely. */
        free(frame.payload);
    }
}

void ipc_poll(PgIpcClient *c) {
    if (!c || c->fd == IPC_INVALID_FD) return;
    while (has_readable_bytes(c->fd)) {
        WireFrame frame;
        if (!read_frame(c->fd, &frame)) break;
        uint32_t frame_req_id = ((uint32_t)frame.payload[1] << 24) |
                                ((uint32_t)frame.payload[2] << 16) |
                                ((uint32_t)frame.payload[3] << 8) |
                                (uint32_t)frame.payload[4];
        if (frame_req_id == 0) {
            push_event(c, frame);
        } else {
            free(frame.payload);
        }
    }
}

bool ipc_pop_event(PgIpcClient *c, WireFrame *out_evt) {
    if (!c || !c->evt_head) return false;
    EventNode *node = c->evt_head;
    c->evt_head = node->next;
    if (!c->evt_head) c->evt_tail = NULL;
    *out_evt = node->frame;
    free(node);
    return true;
}
