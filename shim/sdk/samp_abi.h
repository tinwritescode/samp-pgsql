#ifndef SAMP_PGSQL_SAMP_ABI_H
#define SAMP_PGSQL_SAMP_ABI_H

#include <stdint.h>
#include <stddef.h>

/*
 * Clean C11 ABI definitions compatible with SA-MP 0.3.7 / 0.3.DL and open.mp
 * plugin interface (matching plugincommon.h and amx.h).
 */

#define SAMP_PLUGIN_VERSION 0x0200

#if defined(_WIN32) || defined(WIN32)
  #define PLUGIN_CALL __stdcall
  #define PLUGIN_EXPORT __declspec(dllexport)
  #define AMX_NATIVE_CALL __cdecl
  #define AMXAPI __cdecl
#else
  #define PLUGIN_CALL
  #define PLUGIN_EXPORT __attribute__((visibility("default")))
  #define AMX_NATIVE_CALL
  #define AMXAPI
#endif

typedef int32_t cell;
typedef uint32_t ucell;

typedef struct tagAMX AMX;
typedef cell (AMX_NATIVE_CALL *AMX_NATIVE)(AMX *amx, cell *params);

typedef struct tagAMX_NATIVE_INFO {
    const char *name;
    AMX_NATIVE func;
} AMX_NATIVE_INFO;

enum {
    AMX_ERR_NONE = 0,
    AMX_ERR_NOTFOUND = 19
};

enum SUPPORTS_FLAGS {
    SUPPORTS_VERSION      = SAMP_PLUGIN_VERSION,
    SUPPORTS_VERSION_MASK = 0xffff,
    SUPPORTS_AMX_NATIVES  = 0x10000,
    SUPPORTS_PROCESS_TICK = 0x20000
};

enum PLUGIN_DATA_TYPE {
    PLUGIN_DATA_LOGPRINTF   = 0x00,
    PLUGIN_DATA_AMX_EXPORTS = 0x10
};

enum PLUGIN_AMX_EXPORT {
    PLUGIN_AMX_EXPORT_Allot      = 3,
    PLUGIN_AMX_EXPORT_Exec       = 7,
    PLUGIN_AMX_EXPORT_FindPublic = 9,
    PLUGIN_AMX_EXPORT_GetAddr    = 13,
    PLUGIN_AMX_EXPORT_GetString  = 17,
    PLUGIN_AMX_EXPORT_Push       = 29,
    PLUGIN_AMX_EXPORT_PushString = 31,
    PLUGIN_AMX_EXPORT_Register   = 33,
    PLUGIN_AMX_EXPORT_Release    = 34,
    PLUGIN_AMX_EXPORT_SetString  = 37,
    PLUGIN_AMX_EXPORT_StrLen     = 39
};

typedef void (*logprintf_t)(const char *format, ...);

typedef int (AMXAPI *amx_Allot_t)(AMX *amx, int cells, cell *amx_addr, cell **phys_addr);
typedef int (AMXAPI *amx_Exec_t)(AMX *amx, cell *retval, int index);
typedef int (AMXAPI *amx_FindPublic_t)(AMX *amx, const char *funcname, int *index);
typedef int (AMXAPI *amx_GetAddr_t)(AMX *amx, cell amx_addr, cell **phys_addr);
typedef int (AMXAPI *amx_GetString_t)(char *dest, const cell *source, int use_wchar, size_t size);
typedef int (AMXAPI *amx_Push_t)(AMX *amx, cell value);
typedef int (AMXAPI *amx_PushString_t)(AMX *amx, cell *amx_addr, cell **phys_addr, const char *string, int pack, int use_wchar);
typedef int (AMXAPI *amx_Register_t)(AMX *amx, const AMX_NATIVE_INFO *nativelist, int number);
typedef int (AMXAPI *amx_Release_t)(AMX *amx, cell amx_addr);
typedef int (AMXAPI *amx_SetString_t)(cell *dest, const char *source, int pack, int use_wchar, size_t size);
typedef int (AMXAPI *amx_StrLen_t)(const cell *cstring, int *length);

static inline float cell_to_float(cell c) {
    union { cell c; float f; } u;
    u.c = c;
    return u.f;
}

static inline cell float_to_cell(float f) {
    union { cell c; float f; } u;
    u.f = f;
    return u.c;
}

#endif /* SAMP_PGSQL_SAMP_ABI_H */
