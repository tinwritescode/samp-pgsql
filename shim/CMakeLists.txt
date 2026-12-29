cmake_minimum_required(VERSION 3.16)
project(samp_pgsql C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)

option(SAMP_BUILD_32BIT "Compile 32-bit x86 binary for SA-MP / open.mp server" OFF)

add_library(pgsql SHARED
    src/wire.c
    src/stmt.c
    src/result.c
    src/plugin.c
)

set_target_properties(pgsql PROPERTIES
    PREFIX ""
    C_VISIBILITY_PRESET hidden
)

if(MSVC)
    target_compile_options(pgsql PRIVATE /W4)
else()
    target_compile_options(pgsql PRIVATE -Wall -Wextra)
    if(SAMP_BUILD_32BIT)
        target_compile_options(pgsql PRIVATE -m32)
        target_link_options(pgsql PRIVATE -m32)
    endif()
endif()
