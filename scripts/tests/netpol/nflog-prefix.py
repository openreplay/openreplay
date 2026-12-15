#!/usr/bin/env python3
"""Print one line per NFLOG packet: time src:sport dst:dport flags prefix.
Reads a pcap with linktype NFLOG (239). Prefix TLV type 10, payload type 9."""
import struct, sys, socket, datetime
f = open(sys.argv[1], 'rb')
gh = f.read(24)
end = '<' if gh[:4] == b'\xd4\xc3\xb2\xa1' else '>'
while True:
    h = f.read(16)
    if len(h) < 16: break
    ts, us, incl, _ = struct.unpack(end + 'IIII', h)
    d = f.read(incl)
    i, prefix, payload = 4, '', b''
    while i + 4 <= len(d):
        ln, ty = struct.unpack('<HH', d[i:i+4])
        if ln < 4: break
        v = d[i+4:i+ln]
        if ty == 10: prefix = v.rstrip(b'\0').decode(errors='replace')
        if ty == 9: payload = v
        i += (ln + 3) & ~3
    if len(payload) < 20 or payload[0] >> 4 != 4: continue
    ihl = (payload[0] & 15) * 4
    src, dst = socket.inet_ntoa(payload[12:16]), socket.inet_ntoa(payload[16:20])
    sp = dp = 0; fl = ''
    if payload[9] in (6, 17) and len(payload) >= ihl + 4:
        sp, dp = struct.unpack('>HH', payload[ihl:ihl+4])
    if payload[9] == 6 and len(payload) >= ihl + 14:
        b = payload[ihl+13]; fl = ''.join(c for c, m in zip('FSRPAU', (1,2,4,8,16,32)) if b & m)
    t = datetime.datetime.fromtimestamp(ts + us/1e6, datetime.timezone.utc).strftime('%H:%M:%S.%f')
    print(f"{t} {src}:{sp} {dst}:{dp} [{fl}] |{prefix or '-'}|")
