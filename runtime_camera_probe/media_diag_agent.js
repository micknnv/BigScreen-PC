// BigscreenMediaDiag — strictly read-only diagnostic Frida agent for Bigscreen.exe.
// Inspects UDP/RTP/RTCP/SCTP flows, Comedia latches, BigSoup trailers, BigSoup.dll exports,
// and IL2CPP Room/MediaPeer/Audio/MediaPlayer settings without altering viewer or game behavior.
"use strict";

(function () {
    function emit(tag, msg) {
        send({ type: "diag", tag: tag, text: msg });
    }

    function findExport(modName, fnName) {
        try {
            if (typeof Process.findModuleByName === "function") {
                const mod = modName ? Process.findModuleByName(modName) : null;
                if (mod && typeof mod.findExportByName === "function") {
                    const p = mod.findExportByName(fnName);
                    if (p && !p.isNull()) return p;
                }
            }
            if (typeof Module.findExportByName === "function") {
                const p = Module.findExportByName(modName, fnName);
                if (p && !p.isNull()) return p;
            }
            if (!modName && typeof Module.findGlobalExportByName === "function") {
                const p = Module.findGlobalExportByName(fnName);
                if (p && !p.isNull()) return p;
            }
        } catch (_) {}
        return null;
    }

    function findModule(modName) {
        try {
            if (typeof Process.findModuleByName === "function") {
                return Process.findModuleByName(modName);
            }
        } catch (_) {}
        return null;
    }

    function hexBytes(ptr, len, maxBytes) {
        const n = Math.min(len, maxBytes || 32);
        const out = [];
        for (let i = 0; i < n; i++) {
            const b = ptr.add(i).readU8();
            out.push((b < 16 ? "0" : "") + b.toString(16));
        }
        return out.join(" ") + (len > n ? " ..." : "");
    }

    function hexTail(ptr, len, tailBytes) {
        const n = Math.min(len, tailBytes || 12);
        const start = len - n;
        const out = [];
        for (let i = start; i < len; i++) {
            const b = ptr.add(i).readU8();
            out.push((b < 16 ? "0" : "") + b.toString(16));
        }
        return out.join(" ");
    }

    function ntohs(v) {
        return ((v & 0xff) << 8) | ((v >>> 8) & 0xff);
    }

    function parseSockaddr(sa) {
        if (!sa || sa.isNull()) return null;
        try {
            const family = sa.readU16();
            if (family === 2) { // AF_INET
                const port = ntohs(sa.add(2).readU16());
                const a = sa.add(4).readU8();
                const b = sa.add(5).readU8();
                const c = sa.add(6).readU8();
                const d = sa.add(7).readU8();
                return { family: 2, ip: `${a}.${b}.${c}.${d}`, port: port };
            }
            if (family === 23) { // AF_INET6
                const port = ntohs(sa.add(2).readU16());
                const parts = [];
                for (let i = 0; i < 8; i++) {
                    parts.push(ntohs(sa.add(8 + i * 2).readU16()).toString(16));
                }
                return { family: 23, ip: `[${parts.join(":")}]`, port: port };
            }
        } catch (_) {}
        return null;
    }

    function shouldIgnorePort(port, ip) {
        if (!port || port === 53 || port === 5353 || port === 1900 || port === 137 || port === 138) {
            return true;
        }
        if (ip === "255.255.255.255" || ip === "224.0.0.251" || ip === "239.255.255.250") {
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------------------
    // 1. Read-only Winsock2 UDP / RTP / RTCP / SCTP / Comedia Inspector
    // ------------------------------------------------------------------------
    const ws2 = findModule("ws2_32.dll");
    const pGetsockname = findExport("ws2_32.dll", "getsockname");
    const pGetsockopt = findExport("ws2_32.dll", "getsockopt");
    const fnGetsockname = pGetsockname ? new NativeFunction(pGetsockname, "int", ["pointer", "pointer", "pointer"]) : null;
    const fnGetsockopt = pGetsockopt ? new NativeFunction(pGetsockopt, "int", ["pointer", "int", "int", "pointer", "pointer"]) : null;

    const sockCache = {}; // key -> { isUdp, localPort, remote }
    const flowStats = {}; // key -> summary object
    const wsGuard = {};   // tid -> depth
    const tmpSa = Memory.alloc(64);
    const tmpLen = Memory.alloc(8);
    const tmpOpt = Memory.alloc(8);

    function sockKey(sock) {
        return sock.toString();
    }

    function getSocketInfo(sock) {
        const key = sockKey(sock);
        let info = sockCache[key];
        if (!info) {
            info = { isUdp: null, localPort: 0, remote: null };
            sockCache[key] = info;
        }
        if (info.isUdp === null && fnGetsockopt) {
            try {
                tmpOpt.writeS32(0);
                tmpLen.writeS32(4);
                const rc = fnGetsockopt(sock, 0xffff /* SOL_SOCKET */, 0x1008 /* SO_TYPE */, tmpOpt, tmpLen);
                if (rc === 0) {
                    info.isUdp = (tmpOpt.readS32() === 2 /* SOCK_DGRAM */);
                }
            } catch (_) {}
        }
        if (info.localPort === 0 && fnGetsockname) {
            try {
                tmpLen.writeS32(64);
                if (fnGetsockname(sock, tmpSa, tmpLen) === 0) {
                    const parsed = parseSockaddr(tmpSa);
                    if (parsed) info.localPort = parsed.port;
                }
            } catch (_) {}
        }
        return info;
    }

    function getFlow(sock, localPort, remote) {
        const rKey = `${localPort || "?"}->${remote.ip}:${remote.port}`;
        let f = flowStats[rKey];
        if (!f) {
            f = {
                key: rKey,
                sock: sockKey(sock),
                localPort: localPort,
                remoteIp: remote.ip,
                remotePort: remote.port,
                txPkts: 0,
                txBytes: 0,
                rxPkts: 0,
                rxBytes: 0,
                txLogged: 0,
                rxLogged: 0,
                pts: {},
                ssrcs: {},
                videoWxH: "",
                videoNalSample: "",
                audioTsSteps: {},
                audioLastTsBySsrc: {},
                audioTrailerYes: 0,
                audioTrailerNo: 0,
                audioLastFidBySsrc: {},
                audioDup2xCount: 0,
                audioTailSamples: 0,
                rtcpSeen: {},
                sctpChunks: {},
                lastActivityMs: Date.now()
            };
            flowStats[rKey] = f;
            emit("NET", `NEW UDP FLOW ${f.key} (sock=${f.sock})`);
        }
        f.lastActivityMs = Date.now();
        return f;
    }

    function readU32LE(buf, off) {
        return (buf.add(off).readU8() |
            (buf.add(off + 1).readU8() << 8) |
            (buf.add(off + 2).readU8() << 16) |
            (buf.add(off + 3).readU8() << 24)) >>> 0;
    }

    function readU16LE(buf, off) {
        return buf.add(off).readU8() | (buf.add(off + 1).readU8() << 8);
    }

    function readU32BE(buf, off) {
        return ((buf.add(off).readU8() << 24) |
            (buf.add(off + 1).readU8() << 16) |
            (buf.add(off + 2).readU8() << 8) |
            buf.add(off + 3).readU8()) >>> 0;
    }

    function readU16BE(buf, off) {
        return (buf.add(off).readU8() << 8) | buf.add(off + 1).readU8();
    }

    function inspectUdpPacket(dir, sock, remote, buf, len) {
        if (!remote || !buf || buf.isNull() || len <= 0) return;
        if (shouldIgnorePort(remote.port, remote.ip)) return;

        const info = getSocketInfo(sock);
        if (info.isUdp === false) return;

        const flow = getFlow(sock, info.localPort, remote);
        if (dir === "TX") {
            flow.txPkts++;
            flow.txBytes += len;
        } else {
            flow.rxPkts++;
            flow.rxBytes += len;
        }

        // Log first N raw packets for Comedia/latch inspection
        const shouldLogRaw = (dir === "TX" && flow.txLogged < 6) || (dir === "RX" && flow.rxLogged < 3);
        let classification = `raw len=${len}`;

        if (len === 1) {
            classification = `probe-1B (0x${buf.readU8().toString(16)})`;
        } else if (len >= 4) {
            const b0 = buf.readU8();
            const b1 = buf.add(1).readU8();
            const ver = (b0 >>> 6) & 0x03;

            if (ver === 2 && b1 >= 192 && b1 <= 223 && len >= 8) {
                // RTCP
                const fmt = b0 & 0x1f;
                const ssrc1 = readU32BE(buf, 4);
                const ssrc2 = len >= 12 ? readU32BE(buf, 8) : 0;
                const rtcpName = b1 === 200 ? "SR" : b1 === 201 ? "RR" : b1 === 206 ? `PSFB(fmt=${fmt})` : `PT=${b1}`;
                flow.rtcpSeen[`${dir}:${rtcpName}`] = (flow.rtcpSeen[`${dir}:${rtcpName}`] || 0) + 1;
                classification = `RTCP ${rtcpName} sender=0x${ssrc1.toString(16)} media=0x${ssrc2.toString(16)} len=${len}`;
            } else if (ver === 2 && len >= 12) {
                // RTP
                const xBit = (b0 >> 4) & 1;
                const cc = b0 & 0x0f;
                const marker = (b1 >> 7) & 1;
                const pt = b1 & 0x7f;
                const seq = readU16BE(buf, 2);
                const ts = readU32BE(buf, 4);
                const rtpSsrc = readU32BE(buf, 8);

                let hdrLen = 12 + cc * 4;
                let extInfo = "";
                if (xBit && len >= hdrLen + 4) {
                    const extWords = readU16BE(buf, hdrLen + 2);
                    extInfo = ` ext=${4 + extWords * 4}B`;
                    hdrLen += 4 + extWords * 4;
                }
                const payloadLen = len >= hdrLen ? (len - hdrLen) : 0;

                flow.pts[`${dir}:${pt}`] = (flow.pts[`${dir}:${pt}`] || 0) + 1;
                const ssrcHex = `0x${rtpSsrc.toString(16)}`;
                flow.ssrcs[ssrcHex] = (flow.ssrcs[ssrcHex] || 0) + 1;

                classification = `RTP pt=${pt} m=${marker} x=${xBit}${extInfo} seq=${seq} ts=${ts} ssrc=${ssrcHex} pay=${payloadLen}`;

                if (pt === 111 && payloadLen > 16) {
                    const trOff = len - 16;
                    const trSess = readU32LE(buf, trOff);
                    const w = readU16LE(buf, trOff + 4);
                    const h = readU16LE(buf, trOff + 6);
                    const lo = readU32LE(buf, trOff + 8);
                    const hi = readU32LE(buf, trOff + 12);
                    const tsDelta = lo & 0xff;
                    const total = ((lo >>> 8) & 0xffff);
                    const fi = (((lo >>> 24) & 0xff) | ((hi & 0xff) << 8));
                    const frame = (hi >>> 8);
                    const nalByte = buf.add(hdrLen).readU8();
                    const nalType = nalByte & 0x1f;
                    flow.videoWxH = `${w}x${h}`;
                    if (fi === 0) {
                        flow.videoNalSample = `nal=${nalType}(0x${nalByte.toString(16)})`;
                    }
                    classification += ` [BigSoupVideo sess=0x${trSess.toString(16)} ${w}x${h} frame=${frame} fi=${fi}/${total} dt=${tsDelta} nal0=${nalType}]`;
                } else if (pt === 100 && payloadLen > 8) {
                    const prevTs = flow.audioLastTsBySsrc[ssrcHex];
                    if (prevTs !== undefined) {
                        const dt = (ts - prevTs) >>> 0;
                        if (dt > 0 && dt <= 5760) {
                            flow.audioTsSteps[dt] = (flow.audioTsSteps[dt] || 0) + 1;
                        }
                    }
                    flow.audioLastTsBySsrc[ssrcHex] = ts;

                    const trOff = len - 8;
                    const trSsrc = readU32LE(buf, trOff);
                    const trFid = readU32LE(buf, trOff + 4);
                    const prevFid = flow.audioLastFidBySsrc[ssrcHex];
                    const matchesRtpSsrc = (trSsrc === rtpSsrc);
                    const sequentialFid = (prevFid !== undefined) && (trFid === prevFid || trFid === ((prevFid + 1) >>> 0));

                    if (matchesRtpSsrc || sequentialFid) {
                        flow.audioTrailerYes++;
                        if (prevFid !== undefined && trFid === prevFid) {
                            flow.audioDup2xCount++;
                        }
                    } else if (prevFid !== undefined) {
                        flow.audioTrailerNo++;
                    }
                    flow.audioLastFidBySsrc[ssrcHex] = trFid;

                    if (flow.audioTailSamples < 5) {
                        flow.audioTailSamples++;
                        emit("AUDIO_SAMPLE", `${dir} ${flow.key} ssrc=${ssrcHex} seq=${seq} ts=${ts} pay=${payloadLen} tr_ssrc=0x${trSsrc.toString(16)} fid=${trFid} tail12=[${hexTail(buf, len, 12)}]`);
                    }
                    classification += ` [Audio tr_ssrc=0x${trSsrc.toString(16)} fid=${trFid} match=${matchesRtpSsrc}]`;
                }
            } else if (len >= 16) {
                // Check raw SCTP over UDP (RFC 6951)
                const sctpSrc = readU16BE(buf, 0);
                const sctpDst = readU16BE(buf, 2);
                const vtag = readU32BE(buf, 4);
                const chunkType = buf.add(12).readU8();
                if (sctpSrc === 5000 || sctpDst === 5000 || chunkType === 1 || chunkType === 2 || chunkType === 10 || chunkType === 11 || chunkType === 0) {
                    const cName = chunkType === 1 ? "INIT" : chunkType === 2 ? "INIT-ACK" : chunkType === 0 ? "DATA" : chunkType === 3 ? "SACK" : `chunk=${chunkType}`;
                    flow.sctpChunks[`${dir}:${cName}`] = (flow.sctpChunks[`${dir}:${cName}`] || 0) + 1;
                    classification = `SCTP ${sctpSrc}->${sctpDst} vtag=0x${vtag.toString(16)} ${cName} len=${len}`;
                }
            }
        }

        if (shouldLogRaw) {
            if (dir === "TX") flow.txLogged++;
            else flow.rxLogged++;
            emit("PKT", `${dir} ${flow.key} | ${classification} | hex=[${hexBytes(buf, len, 28)}]`);
        }
    }

    function enterGuard() {
        const tid = Process.getCurrentThreadId();
        const cur = wsGuard[tid] || 0;
        wsGuard[tid] = cur + 1;
        return cur === 0;
    }

    function leaveGuard() {
        const tid = Process.getCurrentThreadId();
        const cur = wsGuard[tid] || 1;
        wsGuard[tid] = Math.max(0, cur - 1);
    }

    if (ws2) {
        const pConnect = findExport("ws2_32.dll", "connect");
        if (pConnect) {
            Interceptor.attach(pConnect, {
                onEnter(args) {
                    if (!enterGuard()) return;
                    this._ok = true;
                    this._sock = args[0];
                    this._sa = parseSockaddr(args[1]);
                },
                onLeave() {
                    if (this._ok) {
                        if (this._sa && !shouldIgnorePort(this._sa.port, this._sa.ip)) {
                            const info = getSocketInfo(this._sock);
                            if (info.isUdp) {
                                info.remote = this._sa;
                                emit("NET", `UDP connect sock=${sockKey(this._sock)} local=${info.localPort} -> ${this._sa.ip}:${this._sa.port}`);
                            }
                        }
                        leaveGuard();
                    }
                }
            });
        }

        const pSendto = findExport("ws2_32.dll", "sendto");
        if (pSendto) {
            Interceptor.attach(pSendto, {
                onEnter(args) {
                    if (!enterGuard()) return;
                    this._ok = true;
                    try {
                        const sock = args[0];
                        const buf = args[1];
                        const len = args[2].toInt32();
                        const to = parseSockaddr(args[4]) || getSocketInfo(sock).remote;
                        if (to && len > 0) inspectUdpPacket("TX", sock, to, buf, len);
                    } catch (_) {}
                },
                onLeave() { if (this._ok) leaveGuard(); }
            });
        }

        const pWSASendTo = findExport("ws2_32.dll", "WSASendTo");
        if (pWSASendTo) {
            Interceptor.attach(pWSASendTo, {
                onEnter(args) {
                    if (!enterGuard()) return;
                    this._ok = true;
                    try {
                        const sock = args[0];
                        const lpBufs = args[1];
                        const count = args[2].toInt32();
                        const to = parseSockaddr(args[5]) || getSocketInfo(sock).remote;
                        if (to && count > 0 && !lpBufs.isNull()) {
                            const len = lpBufs.readU32();
                            const buf = lpBufs.add(8).readPointer(); // Win64 WSABUF { ULONG len; pad4; CHAR* buf }
                            if (len > 0) inspectUdpPacket("TX", sock, to, buf, len);
                        }
                    } catch (_) {}
                },
                onLeave() { if (this._ok) leaveGuard(); }
            });
        }

        const pSend = findExport("ws2_32.dll", "send");
        if (pSend) {
            Interceptor.attach(pSend, {
                onEnter(args) {
                    if (!enterGuard()) return;
                    this._ok = true;
                    try {
                        const sock = args[0];
                        const info = getSocketInfo(sock);
                        if (info.isUdp && info.remote) {
                            const len = args[2].toInt32();
                            if (len > 0) inspectUdpPacket("TX", sock, info.remote, args[1], len);
                        }
                    } catch (_) {}
                },
                onLeave() { if (this._ok) leaveGuard(); }
            });
        }

        const pRecvfrom = findExport("ws2_32.dll", "recvfrom");
        if (pRecvfrom) {
            Interceptor.attach(pRecvfrom, {
                onEnter(args) {
                    if (!enterGuard()) return;
                    this._ok = true;
                    this._sock = args[0];
                    this._buf = args[1];
                    this._from = args[4];
                    this._fromLen = args[5];
                },
                onLeave(retval) {
                    if (!this._ok) return;
                    try {
                        const n = retval.toInt32();
                        if (n > 0) {
                            const from = (!this._from.isNull()) ? parseSockaddr(this._from) : getSocketInfo(this._sock).remote;
                            if (from) inspectUdpPacket("RX", this._sock, from, this._buf, n);
                        }
                    } catch (_) {}
                    leaveGuard();
                }
            });
        }

        const pWSARecvFrom = findExport("ws2_32.dll", "WSARecvFrom");
        if (pWSARecvFrom) {
            Interceptor.attach(pWSARecvFrom, {
                onEnter(args) {
                    if (!enterGuard()) return;
                    this._ok = true;
                    this._sock = args[0];
                    this._lpBufs = args[1];
                    this._lpBytes = args[3];
                    this._lpFrom = args[5];
                },
                onLeave(retval) {
                    if (!this._ok) return;
                    try {
                        if (retval.toInt32() === 0 && !this._lpBytes.isNull() && !this._lpBufs.isNull()) {
                            const n = this._lpBytes.readU32();
                            const buf = this._lpBufs.add(8).readPointer();
                            const from = (!this._lpFrom.isNull()) ? parseSockaddr(this._lpFrom) : getSocketInfo(this._sock).remote;
                            if (n > 0 && from) inspectUdpPacket("RX", this._sock, from, buf, n);
                        }
                    } catch (_) {}
                    leaveGuard();
                }
            });
        }

        const pRecv = findExport("ws2_32.dll", "recv");
        if (pRecv) {
            Interceptor.attach(pRecv, {
                onEnter(args) {
                    if (!enterGuard()) return;
                    this._ok = true;
                    this._sock = args[0];
                    this._buf = args[1];
                },
                onLeave(retval) {
                    if (!this._ok) return;
                    try {
                        const n = retval.toInt32();
                        if (n > 0) {
                            const info = getSocketInfo(this._sock);
                            if (info.isUdp && info.remote) {
                                inspectUdpPacket("RX", this._sock, info.remote, this._buf, n);
                            }
                        }
                    } catch (_) {}
                    leaveGuard();
                }
            });
        }

        const pClose = findExport("ws2_32.dll", "closesocket");
        if (pClose) {
            Interceptor.attach(pClose, {
                onEnter(args) {
                    delete sockCache[sockKey(args[0])];
                }
            });
        }

        emit("INIT", "Winsock2 read-only UDP/RTP/RTCP/SCTP hooks attached");
    }

    // ------------------------------------------------------------------------
    // 2. BigSoup.dll Export Scanner & Read-Only Call Logger
    // ------------------------------------------------------------------------
    let bigSoupScanned = false;
    let lastIncomingStreams = -1;

    function safeReadAscii(ptr) {
        if (!ptr || ptr.isNull()) return null;
        try {
            const addr = ptr.toString();
            if (addr.length <= 6) return null;
            const s = ptr.readCString(128);
            if (!s || s.length === 0) return null;
            for (let i = 0; i < s.length; i++) {
                const ch = s.charCodeAt(i);
                if (ch < 0x20 || ch > 0x7e) return null;
            }
            return s;
        } catch (_) {}
        return null;
    }

    function tryHookBigSoup() {
        if (bigSoupScanned) return;
        const mod = findModule("BigSoup.dll");
        if (!mod) return;
        bigSoupScanned = true;

        const exports = mod.enumerateExports();
        const interesting = [];
        for (const e of exports) {
            if (e.type !== "function") continue;
            if (/video|audio|mic|data|room|stream|desktop|port|peer|ssrc|connect|start|create|join|codec|payload/i.test(e.name)) {
                interesting.push(e);
            }
        }
        emit("BIGSOUP", `BigSoup.dll loaded @ ${mod.base}; matching exports (${interesting.length}): ${interesting.map(x => x.name).join(", ")}`);

        for (const e of interesting) {
            if (e.name === "BigSoupGetNumberOfIncomingVideoStreams") {
                try {
                    Interceptor.attach(e.address, {
                        onLeave(retval) {
                            const c = retval.toInt32();
                            if (c !== lastIncomingStreams) {
                                lastIncomingStreams = c;
                                emit("BIGSOUP", `BigSoupGetNumberOfIncomingVideoStreams() -> ${c}`);
                            }
                        }
                    });
                } catch (_) {}
                continue;
            }
            if (/Create|Connect|Start|Join|Set.*Streaming|SetLocalMic/i.test(e.name) && !/Render|Texture|Process/i.test(e.name)) {
                try {
                    Interceptor.attach(e.address, {
                        onEnter(args) {
                            const parts = [];
                            for (let i = 0; i < 6; i++) {
                                const a = args[i];
                                const str = safeReadAscii(a);
                                if (str) {
                                    parts.push(`arg${i}="${str}"`);
                                } else {
                                    const val = a.toUInt32();
                                    parts.push(`arg${i}=0x${a.toString(16)}(${val})`);
                                }
                            }
                            emit("BIGSOUP_CALL", `${e.name}(${parts.join(", ")})`);
                        }
                    });
                } catch (_) {}
            }
        }
    }

    // ------------------------------------------------------------------------
    // 3. Read-Only IL2CPP Room / MediaPeer / Audio Settings Snapshot
    // ------------------------------------------------------------------------
    let il2cppAttached = false;
    let lastIl2cppSnap = "";
    let lastIl2cppPollMs = 0;

    function initIl2cppObserver() {
        if (il2cppAttached) return;
        const ga = findModule("GameAssembly.dll");
        if (!ga) return;

        const fnDomainGet = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_domain_get"), "pointer", []);
        const fnDomainAssemblies = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_domain_get_assemblies"), "pointer", ["pointer", "pointer"]);
        const fnAsmImage = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_assembly_get_image"), "pointer", ["pointer"]);
        const fnClassFromName = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_class_from_name"), "pointer", ["pointer", "pointer", "pointer"]);
        const fnMethodFromName = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_class_get_method_from_name"), "pointer", ["pointer", "pointer", "int"]);
        const fnInvoke = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_runtime_invoke"), "pointer", ["pointer", "pointer", "pointer", "pointer"]);
        const fnUnbox = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_object_unbox"), "pointer", ["pointer"]);
        const fnObjClass = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_object_get_class"), "pointer", ["pointer"]);
        const fnClassFields = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_class_get_fields"), "pointer", ["pointer", "pointer"]);
        const fnClassMethods = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_class_get_methods"), "pointer", ["pointer", "pointer"]);
        const fnFieldName = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_field_get_name"), "pointer", ["pointer"]);
        const fnFieldValue = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_field_get_value"), "void", ["pointer", "pointer", "pointer"]);
        const fnFieldType = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_field_get_type"), "pointer", ["pointer"]);
        const fnTypeType = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_type_get_type"), "int", ["pointer"]);
        const fnMethodName = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_method_get_name"), "pointer", ["pointer"]);
        const fnMethodParamCount = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_method_get_param_count"), "int", ["pointer"]);
        const fnMethodRetType = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_method_get_return_type"), "pointer", ["pointer"]);
        const fnThreadAttach = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_thread_attach"), "pointer", ["pointer"]);
        const fnThreadDetach = new NativeFunction(findExport("GameAssembly.dll", "il2cpp_thread_detach"), "void", ["pointer"]);
        const pFieldFlags = findExport("GameAssembly.dll", "il2cpp_field_get_flags");
        const fnFieldFlags = pFieldFlags ? new NativeFunction(pFieldFlags, "int", ["pointer"]) : null;
        const pStaticGet = findExport("GameAssembly.dll", "il2cpp_field_static_get_value");
        const fnFieldStaticGet = pStaticGet ? new NativeFunction(pStaticGet, "void", ["pointer", "pointer"]) : null;
        const pClassGetField = findExport("GameAssembly.dll", "il2cpp_class_get_field_from_name");
        const fnClassGetField = pClassGetField ? new NativeFunction(pClassGetField, "pointer", ["pointer", "pointer"]) : null;
        const pArrLen = findExport("GameAssembly.dll", "il2cpp_array_length");
        const fnArrLen = pArrLen ? new NativeFunction(pArrLen, "uint32", ["pointer"]) : null;

        const domain = fnDomainGet();
        if (!domain || domain.isNull()) return;
        const th = fnThreadAttach(domain);
        if (!th || th.isNull()) return;

        const cntPtr = Memory.alloc(8);
        const asms = fnDomainAssemblies(domain, cntPtr);
        const asmCount = cntPtr.readU32();
        let appClass = ptr(0);
        let roomClass = ptr(0);
        let singletonsClass = ptr(0);
        let bigSoupClass = ptr(0);
        let bigMediaClass = ptr(0);
        let blockingClass = ptr(0);

        const sBigscreen = Memory.allocUtf8String("Bigscreen");
        const sApp = Memory.allocUtf8String("App");
        const sBsCloud = Memory.allocUtf8String("Bigscreen.Cloud");
        const sRoom = Memory.allocUtf8String("Room");
        const sSingletons = Memory.allocUtf8String("BIG_STATIC_SINGLETONS");
        const sBsNative = Memory.allocUtf8String("Bigscreen.Native");
        const sBigSoup = Memory.allocUtf8String("BigSoup");
        const sBsMedia = Memory.allocUtf8String("Bigscreen.Media");
        const sBigMediaRenderer = Memory.allocUtf8String("BigMediaRenderer");
        const sBsUsers = Memory.allocUtf8String("Bigscreen.Users");
        const sBlocking = Memory.allocUtf8String("BlockingController");

        for (let i = 0; i < asmCount; i++) {
            const img = fnAsmImage(asms.add(i * 8).readPointer());
            if (img.isNull()) continue;
            if (appClass.isNull()) appClass = fnClassFromName(img, sBigscreen, sApp);
            if (roomClass.isNull()) roomClass = fnClassFromName(img, sBsCloud, sRoom);
            if (singletonsClass.isNull()) singletonsClass = fnClassFromName(img, sBigscreen, sSingletons);
            if (bigSoupClass.isNull()) bigSoupClass = fnClassFromName(img, sBsNative, sBigSoup);
            if (bigMediaClass.isNull()) bigMediaClass = fnClassFromName(img, sBsMedia, sBigMediaRenderer);
            if (blockingClass.isNull()) blockingClass = fnClassFromName(img, sBsUsers, sBlocking);
        }

        if (appClass.isNull()) {
            fnThreadDetach(th);
            return;
        }

        const mTick = fnMethodFromName(appClass, Memory.allocUtf8String("Tick"), 0);
        const mGetCurrentRoom = fnMethodFromName(appClass, Memory.allocUtf8String("get_CurrentRoom"), 0);
        const mBigSoupIsMic = !bigSoupClass.isNull() ? fnMethodFromName(bigSoupClass, Memory.allocUtf8String("get_IsStreamingLocalMic"), 0) : ptr(0);
        const mGetAllMuted = !blockingClass.isNull() ? fnMethodFromName(blockingClass, Memory.allocUtf8String("get_AllMuted"), 0) : ptr(0);
        const fldBigSoup = !singletonsClass.isNull() && fnClassGetField ? fnClassGetField(singletonsClass, Memory.allocUtf8String("BigSoup")) : ptr(0);
        const fldBlocking = !singletonsClass.isNull() && fnClassGetField ? fnClassGetField(singletonsClass, Memory.allocUtf8String("BlockingController")) : ptr(0);

        if (mTick.isNull() || mGetCurrentRoom.isNull()) {
            fnThreadDetach(th);
            return;
        }
        const mTickTarget = mTick.readPointer();
        if (mTickTarget.isNull()) {
            fnThreadDetach(th);
            return;
        }

        function readIl2CppString(strObj) {
            if (!strObj || strObj.isNull()) return null;
            try {
                const len = strObj.add(0x10).readS32();
                if (len < 0 || len > 512) return null;
                return strObj.add(0x14).readUtf16String(len);
            } catch (_) {}
            return null;
        }

        const excBuf = Memory.alloc(8);
        const valBuf = Memory.alloc(16);
        const iterBuf = Memory.alloc(8);

        function invoke0(method, obj) {
            if (!method || method.isNull()) return null;
            excBuf.writePointer(ptr(0));
            const r = fnInvoke(method, obj, ptr(0), excBuf);
            if (!excBuf.readPointer().isNull()) return null;
            return r;
        }

        function readScalarByType(il2cppType, buf) {
            const t = fnTypeType(il2cppType);
            if (t === 2) return buf.readU8() !== 0; // bool
            if (t === 8) return buf.readS32();      // i4
            if (t === 9) return buf.readU32();      // u4
            if (t === 10) return buf.readS64().toString(); // i8
            if (t === 11) return buf.readU64().toString(); // u8
            if (t === 14) return readIl2CppString(buf.readPointer()); // string
            return undefined;
        }

        const nameFilter = /roomid|^id$|invite|ip|port|session|legacy|seat|peer|screen|user|media|mic|audio|video|ssrc|owner|host|singleplayer|lobby|type|url|source/i;

        function dumpObjectSummary(obj, depth, seen) {
            if (!obj || obj.isNull() || depth > 2) return null;
            const k = obj.toString();
            if (seen[k]) return "<ref>";
            seen[k] = true;

            const klass = fnObjClass(obj);
            if (!klass || klass.isNull()) return null;
            const out = {};

            // 1. Inspect matching instance fields (only when il2cpp_field_get_flags is available to skip static/literal fields safely)
            if (fnFieldFlags) {
                iterBuf.writePointer(ptr(0));
                for (let guard = 0; guard < 128; guard++) {
                    const f = fnClassFields(klass, iterBuf);
                    if (f.isNull()) break;
                    const flags = fnFieldFlags(f);
                    if ((flags & 0x10) !== 0 || (flags & 0x40) !== 0) continue; // skip static (0x10) & literal (0x40)
                    const fname = fnFieldName(f).readCString();
                    if (!fname || !nameFilter.test(fname)) continue;
                    const ftype = fnFieldType(f);
                    const tt = fnTypeType(ftype);
                    try {
                        valBuf.writeU64(0);
                        fnFieldValue(obj, f, valBuf);
                        const scalar = readScalarByType(ftype, valBuf);
                        if (scalar !== undefined) {
                            if (scalar !== null && scalar !== "") out[fname] = scalar;
                        } else if ((tt === 18 /* CLASS */ || tt === 28 /* OBJECT */) && depth < 2) {
                            const sub = valBuf.readPointer();
                            if (!sub.isNull()) {
                                out[fname] = dumpObjectSummary(sub, depth + 1, seen);
                            }
                        } else if (tt === 29 /* SZARRAY */ && fnArrLen && depth < 2) {
                            const arr = valBuf.readPointer();
                            if (!arr.isNull()) {
                                const n = fnArrLen(arr);
                                const arrOut = [];
                                for (let i = 0; i < Math.min(n, 3); i++) {
                                    const elem = arr.add(0x20 + i * 8).readPointer();
                                    if (!elem.isNull()) arrOut.push(dumpObjectSummary(elem, depth + 1, seen));
                                }
                                out[fname] = { count: n, items: arrOut };
                            }
                        }
                    } catch (_) {}
                }
            }

            // 2. Inspect matching 0-arg getters
            iterBuf.writePointer(ptr(0));
            for (let guard = 0; guard < 256; guard++) {
                const m = fnClassMethods(klass, iterBuf);
                if (m.isNull()) break;
                const mname = fnMethodName(m).readCString();
                if (!mname || !mname.startsWith("get_")) continue;
                const propName = mname.slice(4);
                if (!nameFilter.test(propName) || out[propName] !== undefined) continue;
                if (fnMethodParamCount(m) !== 0) continue;
                const rtype = fnMethodRetType(m);
                const tt = fnTypeType(rtype);
                try {
                    const ret = invoke0(m, obj);
                    if (!ret || ret.isNull()) continue;
                    if (tt === 14) {
                        const s = readIl2CppString(ret);
                        if (s !== null && s !== "") out[propName] = s;
                    } else if (tt === 2 || tt === 8 || tt === 9 || tt === 10 || tt === 11) {
                        const u = fnUnbox(ret);
                        const v = readScalarByType(rtype, u);
                        if (v !== undefined) out[propName] = v;
                    } else if ((tt === 18 || tt === 28) && depth < 2) {
                        out[propName] = dumpObjectSummary(ret, depth + 1, seen);
                    }
                } catch (_) {}
            }
            return out;
        }

        fnThreadDetach(th);

        Interceptor.attach(mTickTarget, {
            onEnter(args) {
                const now = Date.now();
                if (now - lastIl2cppPollMs < 2000) return;
                lastIl2cppPollMs = now;
                try {
                    const pApp = args[0];
                    const pRoom = invoke0(mGetCurrentRoom, pApp);
                    const snap = {
                        room: pRoom && !pRoom.isNull() ? dumpObjectSummary(pRoom, 0, {}) : null,
                        streamingLocalMic: null,
                        allMuted: null
                    };
                    if (!fldBigSoup.isNull() && !mBigSoupIsMic.isNull() && fnFieldStaticGet) {
                        valBuf.writePointer(ptr(0));
                        fnFieldStaticGet(fldBigSoup, valBuf);
                        const pSoup = valBuf.readPointer();
                        if (!pSoup.isNull()) {
                            const r = invoke0(mBigSoupIsMic, pSoup);
                            if (r && !r.isNull()) snap.streamingLocalMic = fnUnbox(r).readU8() !== 0;
                        }
                    }
                    if (!fldBlocking.isNull() && !mGetAllMuted.isNull() && fnFieldStaticGet) {
                        valBuf.writePointer(ptr(0));
                        fnFieldStaticGet(fldBlocking, valBuf);
                        const pBlk = valBuf.readPointer();
                        if (!pBlk.isNull()) {
                            const r = invoke0(mGetAllMuted, pBlk);
                            if (r && !r.isNull()) snap.allMuted = fnUnbox(r).readU8() !== 0;
                        }
                    }
                    const json = JSON.stringify(snap);
                    if (json !== lastIl2cppSnap) {
                        lastIl2cppSnap = json;
                        emit("IL2CPP_ROOM", json);
                    }
                } catch (_) {}
            }
        });

        il2cppAttached = true;
        emit("INIT", `IL2CPP read-only Room/BigSoup inspector attached (App.Tick=${mTickTarget})`);
    }

    // ------------------------------------------------------------------------
    // 4. Periodic 2s Diagnostic Summary
    // ------------------------------------------------------------------------
    tryHookBigSoup();
    initIl2cppObserver();

    setInterval(() => {
        tryHookBigSoup();
        initIl2cppObserver();

        const now = Date.now();
        const active = [];
        for (const k in flowStats) {
            const f = flowStats[k];
            if (now - f.lastActivityMs > 15000 && f.txPkts === 0 && f.rxPkts === 0) continue;
            const pts = Object.entries(f.pts).map(([p, c]) => `${p}=${c}`).join(",");
            const ssrcs = Object.keys(f.ssrcs).join(",");
            const steps = Object.entries(f.audioTsSteps).map(([s, c]) => `${s}:${c}`).join(",");
            const rtcp = Object.entries(f.rtcpSeen).map(([r, c]) => `${r}:${c}`).join(",");
            const sctp = Object.entries(f.sctpChunks).map(([s, c]) => `${s}:${c}`).join(",");
            let extra = "";
            if (f.videoWxH) extra += ` video=${f.videoWxH} ${f.videoNalSample}`;
            if (f.audioTrailerYes > 0 || f.audioTrailerNo > 0 || steps) {
                extra += ` audio[ts_step=(${steps || "none"}) trailerYes=${f.audioTrailerYes} trailerNo=${f.audioTrailerNo} dup2x=${f.audioDup2xCount}]`;
            }
            if (rtcp) extra += ` rtcp=(${rtcp})`;
            if (sctp) extra += ` sctp=(${sctp})`;
            active.push(`${f.key} tx=${f.txPkts}/${f.txBytes}B rx=${f.rxPkts}/${f.rxBytes}B pts=[${pts}] ssrc=[${ssrcs}]${extra}`);
        }
        if (active.length > 0) {
            emit("SUMMARY", active.join(" || "));
        }
    }, 2000);

    emit("INIT", "BigscreenMediaDiag agent loaded (strictly read-only)");
})();
