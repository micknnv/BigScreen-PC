#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <tlhelp32.h>

#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>

#include "frida-core.h"
#include "peer_movie_ipc.h"
#include "projected_video_ipc.h"

namespace fs = std::filesystem;

namespace {

GMainLoop* g_loop = nullptr;
FridaSession* g_session = nullptr;
FridaScript* g_script = nullptr;
std::ofstream g_logFile;
std::mutex g_logMutex;

HANDLE g_peerMap = nullptr;
const bigscreen_peer_movie::State* g_peerView = nullptr;
HANDLE g_projMap = nullptr;
const bigscreen_projected_video::State* g_projView = nullptr;
std::string g_lastIpcLine;

void write_log(const char* tag, const std::string& text) {
    SYSTEMTIME st{};
    GetLocalTime(&st);
    char ts[32];
    std::snprintf(ts, sizeof(ts), "%02u:%02u:%02u.%03u",
                  st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);

    std::lock_guard<std::mutex> lock(g_logMutex);
    std::printf("[%s] [%s] %s\n", ts, tag, text.c_str());
    std::fflush(stdout);
    if (g_logFile.is_open()) {
        g_logFile << "[" << ts << "] [" << tag << "] " << text << "\n";
        g_logFile.flush();
    }
}

DWORD find_bigscreen() {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    DWORD pid = 0;
    if (Process32FirstW(snapshot, &entry)) {
        do {
            if (_wcsicmp(entry.szExeFile, L"Bigscreen.exe") == 0) {
                pid = entry.th32ProcessID;
                break;
            }
        } while (Process32NextW(snapshot, &entry));
    }
    CloseHandle(snapshot);
    return pid;
}

bool process_exists(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return false;
    DWORD code = 0;
    const bool alive = GetExitCodeProcess(process, &code) && code == STILL_ACTIVE;
    CloseHandle(process);
    return alive;
}

fs::path local_app_data() {
    wchar_t buffer[MAX_PATH]{};
    const DWORD length = GetEnvironmentVariableW(L"LOCALAPPDATA", buffer, MAX_PATH);
    return length ? fs::path(buffer) : fs::current_path();
}

std::string read_text_file(const fs::path& path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) return {};
    return std::string((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
}

fs::path locate_agent_script(const fs::path& exeDir) {
    const fs::path candidates[] = {
        exeDir / "media_diag_agent.js",
        exeDir.parent_path().parent_path() / "runtime_camera_probe" / "media_diag_agent.js",
        fs::current_path() / "runtime_camera_probe" / "media_diag_agent.js"
    };
    for (const auto& p : candidates) {
        if (fs::exists(p)) return p;
    }
    return {};
}

// Extract JSON string field from Frida message envelope without external JSON parser.
std::string extract_json_string_field(const std::string& json, const char* key) {
    const std::string needle = std::string("\"") + key + "\":\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return {};
    pos += needle.size();
    std::string out;
    out.reserve(256);
    for (size_t i = pos; i < json.size(); ++i) {
        const char c = json[i];
        if (c == '"') break;
        if (c == '\\' && i + 1 < json.size()) {
            const char next = json[++i];
            if (next == 'n') out.push_back('\n');
            else if (next == 'r') out.push_back('\r');
            else if (next == 't') out.push_back('\t');
            else out.push_back(next);
        } else {
            out.push_back(c);
        }
    }
    return out;
}

void poll_readonly_viewer_ipc() {
    if (!g_peerView) {
        if (!g_peerMap) {
            g_peerMap = OpenFileMappingW(FILE_MAP_READ, FALSE, bigscreen_peer_movie::kMappingName);
        }
        if (g_peerMap) {
            g_peerView = static_cast<const bigscreen_peer_movie::State*>(
                MapViewOfFile(g_peerMap, FILE_MAP_READ, 0, 0, sizeof(bigscreen_peer_movie::State)));
        }
    }
    if (!g_projView) {
        if (!g_projMap) {
            g_projMap = OpenFileMappingW(FILE_MAP_READ, FALSE, bigscreen_projected_video::kMappingName);
        }
        if (g_projMap) {
            g_projView = static_cast<const bigscreen_projected_video::State*>(
                MapViewOfFile(g_projMap, FILE_MAP_READ, 0, 0, sizeof(bigscreen_projected_video::State)));
        }
    }

    if (g_peerView && g_peerView->magic == bigscreen_peer_movie::kMagic) {
        const char* kindStr = "None";
        if (g_peerView->sourceKind == static_cast<uint32_t>(bigscreen_peer_movie::SourceKind::BigSoupPeer)) {
            kindStr = "BigSoupPeer";
        } else if (g_peerView->sourceKind == static_cast<uint32_t>(bigscreen_peer_movie::SourceKind::BigMediaPlayer)) {
            kindStr = "BigMediaPlayer";
        }
        char buf[512];
        std::snprintf(
            buf, sizeof(buf),
            "viewer_ipc active=%u sourceKind=%s(%u) tex=%ux%u inOwnRoom=%u loading=%u remoteUsers=%u micMuted=%u allMuted=%u",
            g_peerView->active, kindStr, g_peerView->sourceKind,
            g_peerView->width, g_peerView->height,
            g_peerView->inOwnRoom, g_peerView->isLoadingRoom, g_peerView->remoteUserCount,
            g_peerView->micMuted, g_peerView->allMuted);
        std::string line(buf);
        if (line != g_lastIpcLine) {
            g_lastIpcLine = line;
            write_log("VIEWER_IPC", line);
        }
    }
}

void on_detached(FridaSession*, FridaSessionDetachReason reason, FridaCrash*, gpointer) {
    char buf[64];
    std::snprintf(buf, sizeof(buf), "Frida detached (reason=%d)", static_cast<int>(reason));
    write_log("HOST", buf);
    if (g_loop) g_main_loop_quit(g_loop);
}

void on_message(FridaScript*, const gchar* message, GBytes*, gpointer) {
    if (!message) return;
    const std::string raw(message);
    const std::string tag = extract_json_string_field(raw, "tag");
    const std::string text = extract_json_string_field(raw, "text");
    if (!tag.empty() || !text.empty()) {
        write_log(tag.empty() ? "AGENT" : tag.c_str(), text.empty() ? raw : text);
    } else {
        write_log("FRIDA", raw);
    }
}

gboolean monitor_timer(gpointer user_data) {
    const DWORD pid = static_cast<DWORD>(reinterpret_cast<uintptr_t>(user_data));
    if (!process_exists(pid)) {
        write_log("HOST", "Bigscreen.exe exited.");
        if (g_loop) g_main_loop_quit(g_loop);
        return G_SOURCE_REMOVE;
    }
    poll_readonly_viewer_ipc();
    return G_SOURCE_CONTINUE;
}

BOOL WINAPI on_ctrl_c(DWORD) {
    if (g_loop) g_main_loop_quit(g_loop);
    return TRUE;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    (void)argc;
    SetConsoleCtrlHandler(on_ctrl_c, TRUE);

    wchar_t modulePath[MAX_PATH]{};
    GetModuleFileNameW(nullptr, modulePath, MAX_PATH);
    const fs::path exeDir = fs::path(modulePath).parent_path();

    const fs::path logDir = local_app_data() / "BigscreenNOVR";
    fs::create_directories(logDir);
    const fs::path logPath = logDir / "BigscreenMediaDiag.log";
    g_logFile.open(logPath, std::ios::out | std::ios::trunc);

    std::printf("BigscreenMediaDiag (strictly read-only diagnostic probe)\n");
    std::printf("Log file: %ls\n", logPath.c_str());

    const fs::path scriptPath = locate_agent_script(exeDir);
    if (scriptPath.empty()) {
        write_log("ERROR", "Could not locate media_diag_agent.js");
        return 1;
    }
    const std::string agentSrc = read_text_file(scriptPath);
    if (agentSrc.empty()) {
        write_log("ERROR", "media_diag_agent.js is empty");
        return 2;
    }

    write_log("HOST", "Waiting for Bigscreen.exe (up to 60s)...");
    DWORD pid = 0;
    for (int i = 0; i < 240 && !(pid = find_bigscreen()); ++i) {
        Sleep(250);
    }
    if (!pid) {
        write_log("ERROR", "Bigscreen.exe not found. Start Steam/Bigscreen and re-run.");
        return 3;
    }
    {
        char msg[128];
        std::snprintf(msg, sizeof(msg), "Attaching read-only to Bigscreen.exe (PID=%lu) using %ls",
                      static_cast<unsigned long>(pid), scriptPath.filename().c_str());
        write_log("HOST", msg);
    }

    GError* error = nullptr;
    frida_init();
    FridaDeviceManager* manager = frida_device_manager_new();
    FridaDeviceList* devices = frida_device_manager_enumerate_devices_sync(manager, nullptr, &error);
    if (error || !devices) {
        write_log("ERROR", error ? error->message : "Failed to enumerate Frida devices");
        if (error) g_error_free(error);
        frida_unref(manager);
        frida_deinit();
        return 4;
    }

    FridaDevice* local = nullptr;
    for (gint i = 0; i < frida_device_list_size(devices); ++i) {
        FridaDevice* dev = frida_device_list_get(devices, i);
        if (frida_device_get_dtype(dev) == FRIDA_DEVICE_TYPE_LOCAL) local = dev;
        else frida_unref(dev);
    }
    frida_unref(devices);

    if (!local) {
        write_log("ERROR", "Local Frida device unavailable");
        frida_unref(manager);
        frida_deinit();
        return 5;
    }

    g_session = frida_device_attach_sync(local, pid, nullptr, nullptr, &error);
    if (error || !g_session) {
        write_log("ERROR", error ? error->message : "Failed to attach to Bigscreen.exe");
        if (error) g_error_free(error);
        frida_unref(local);
        frida_unref(manager);
        frida_deinit();
        return 6;
    }

    g_loop = g_main_loop_new(nullptr, FALSE);
    g_signal_connect(g_session, "detached", G_CALLBACK(on_detached), nullptr);

    FridaScriptOptions* opts = frida_script_options_new();
    frida_script_options_set_name(opts, "bigscreen-media-diag");
    frida_script_options_set_runtime(opts, FRIDA_SCRIPT_RUNTIME_QJS);
    g_script = frida_session_create_script_sync(g_session, agentSrc.c_str(), opts, nullptr, &error);
    g_object_unref(opts);
    if (error || !g_script) {
        write_log("ERROR", error ? error->message : "Failed to create Frida script");
        if (error) g_error_free(error);
        g_main_loop_unref(g_loop);
        frida_unref(g_session);
        frida_unref(local);
        frida_unref(manager);
        frida_deinit();
        return 7;
    }

    g_signal_connect(g_script, "message", G_CALLBACK(on_message), nullptr);
    frida_script_load_sync(g_script, nullptr, &error);
    if (error) {
        write_log("ERROR", error->message);
        g_error_free(error);
    } else {
        write_log("HOST", "Diagnostic probes active. Enter a Bigscreen room now (Ctrl+C to detach cleanly).");
        g_timeout_add(1000, monitor_timer, reinterpret_cast<gpointer>(static_cast<uintptr_t>(pid)));
        g_main_loop_run(g_loop);
    }

    if (g_script) {
        frida_script_unload_sync(g_script, nullptr, nullptr);
        frida_unref(g_script);
        g_script = nullptr;
    }
    if (g_session) {
        frida_session_detach_sync(g_session, nullptr, nullptr);
        frida_unref(g_session);
        g_session = nullptr;
    }
    frida_unref(local);
    frida_device_manager_close_sync(manager, nullptr, nullptr);
    frida_unref(manager);
    g_main_loop_unref(g_loop);
    g_loop = nullptr;
    frida_deinit();

    if (g_peerView) UnmapViewOfFile(g_peerView);
    if (g_peerMap) CloseHandle(g_peerMap);
    if (g_projView) UnmapViewOfFile(g_projView);
    if (g_projMap) CloseHandle(g_projMap);

    write_log("HOST", "Detached cleanly.");
    return 0;
}
