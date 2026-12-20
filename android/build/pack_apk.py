#!/usr/bin/env python3
"""Собирает и выравнивает APK: resources.arsc без сжатия,
stored-записи (ресурсы, libs, архивы) выровнены (4/4096), deflate для мелких текстов."""
import os
import sys
import struct
import zipfile
import zlib

ALIGN_EXTRA_ID = 0xD935  # Android zip alignment extra field
NO_COMPRESS_EXT = ('.png', '.webp', '.jpg', '.jpeg', '.gz', '.tgz', '.woff2', '.so')


def dos_datetime(dt):
    y, mo, d, h, mi, s = dt
    return ((h << 11) | (mi << 5) | (s // 2), ((y - 1980) << 9) | (mo << 5) | d)


def make_extra(pad):
    return struct.pack('<HH', ALIGN_EXTRA_ID, pad - 4) + b'\x00' * (pad - 4)


def write_zip(out_path, entries):
    central = []
    with open(out_path, 'wb') as out:
        for e in entries:
            name = e['name'].encode('utf-8')
            data = e['data']
            method = e['method']
            crc = zlib.crc32(data) & 0xFFFFFFFF
            if method == zipfile.ZIP_STORED:
                payload = data
            else:
                co = zlib.compressobj(6, zlib.DEFLATED, -15)
                payload = co.compress(data) + co.flush()
            pos = out.tell()
            extra = b''
            if method == zipfile.ZIP_STORED and e.get('align', 1) > 1:
                align = e['align']
                base = pos + 30 + len(name)
                pad = 4 + ((align - ((base + 4) % align)) % align)
                extra = make_extra(pad)
            flags = 0x0800
            dtime, ddate = dos_datetime(e['date_time'])
            local_off = pos
            out.write(struct.pack('<IHHHHHIIIHH', 0x04034B50, 20, flags, method, dtime, ddate,
                                  crc, len(payload), len(data), len(name), len(extra)))
            out.write(name)
            out.write(extra)
            out.write(payload)
            central.append((name, flags, method, dtime, ddate, crc, len(payload), len(data), extra, local_off))
        cd_start = out.tell()
        for (name, flags, method, dtime, ddate, crc, csize, usize, extra, local_off) in central:
            out.write(struct.pack('<IHHHHHHIIIHHHHHII', 0x02014B50, (3 << 8) | 20, 20, flags, method,
                                  dtime, ddate, crc, csize, usize, len(name), len(extra), 0, 0, 0,
                                  0o100644 << 16, local_off))
            out.write(name)
            out.write(extra)
        cd_size = out.tell() - cd_start
        out.write(struct.pack('<IHHHHIIH', 0x06054B50, 0, 0, len(central), len(central), cd_size, cd_start, 0))


def main():
    base, dex_path, dex_name, out_path = sys.argv[1:5]
    libs_dir = sys.argv[5] if len(sys.argv) > 5 else None
    entries = []
    with zipfile.ZipFile(base) as zf:
        names = zf.namelist()
        for info in zf.infolist():
            if info.is_dir():
                continue
            name = info.filename
            data = zf.read(name)
            method = info.compress_type
            align = 1
            if name == 'resources.arsc':
                method = zipfile.ZIP_STORED
                align = 4
            elif name.endswith(NO_COMPRESS_EXT):
                method = zipfile.ZIP_STORED
                align = 4096 if name.endswith('.so') else 4
            elif name.startswith('assets/') or name == 'classes.dex':
                # мелкие текстовые ассеты и dex сжимаем, если они ещё не сжаты
                if method == zipfile.ZIP_DEFLATED:
                    pass
            entries.append({
                'name': name,
                'data': data,
                'method': method,
                'align': align,
                'date_time': info.date_time if info.date_time[0] >= 1980 else (2026, 12, 18, 12, 0, 0),
            })
    if dex_name not in names:
        with open(dex_path, 'rb') as f:
            dex = f.read()
        entries.append({
            'name': dex_name,
            'data': dex,
            'method': zipfile.ZIP_DEFLATED,
            'align': 1,
            'date_time': (2026, 12, 18, 12, 0, 0),
        })
    if libs_dir and os.path.isdir(libs_dir):
        for fn in sorted(os.listdir(libs_dir)):
            if not fn.endswith('.so'):
                continue
            full = os.path.join(libs_dir, fn)
            if not os.path.isfile(full):
                continue
            with open(full, 'rb') as f:
                data = f.read()
            entries.append({
                'name': 'lib/arm64-v8a/' + fn,
                'data': data,
                'method': zipfile.ZIP_STORED,
                'align': 4096,
                'date_time': (2026, 12, 18, 12, 0, 0),
            })
    write_zip(out_path, entries)
    print('packed:', out_path, 'entries:', len(entries))


if __name__ == '__main__':
    main()
