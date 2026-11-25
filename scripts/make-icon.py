# 品牌图标生成器（零依赖，纯 python）：多尺寸 ICO + 预览 PNG
# 设计：渐变圆角方底（深业务绿）+ 四根圆头胶囊条（账本/柱状 motif，与 UI logo 同构）
# 抗锯齿：每尺寸 8x 超采样盒式降采样；ICO 含 16/24/32/48/64/128/256 七档
import struct, zlib, io, os, math

SIZES = [16, 24, 32, 48, 64, 128, 256]
SS = 8
TOP = (53, 118, 99)      # #357663
BOT = (30, 66, 56)       # #1E4238
BAR = (246, 245, 241)    # #F6F5F1
R = 0.22                 # 圆角半径（单位坐标）
BARS = [(0.28, 0.42), (0.44, 0.26), (0.60, 0.50), (0.76, 0.34)]  # (cx, top)
BW = 0.10                # 条宽
BOTTOM = 0.72            # 条底基线


def in_rect(x, y):
    if x < 0 or y < 0 or x > 1 or y > 1:
        return False
    cx = min(max(x, R), 1 - R)
    cy = min(max(y, R), 1 - R)
    return (x - cx) ** 2 + (y - cy) ** 2 <= R * R


def in_bar(x, y):
    r = BW / 2
    for cx, top in BARS:
        if abs(x - cx) > r:
            continue
        y0, y1 = top + r, BOTTOM - r
        cy = min(max(y, y0), y1)
        if (x - cx) ** 2 + (y - cy) ** 2 <= r * r:
            return True
    return False


def render(size):
    n = size * SS
    px = bytearray(size * size * 4)
    for py in range(size):
        for px_x in range(size):
            rsum = gsum = bsum = asum = 0
            for sy in range(SS):
                y = (py * SS + sy + 0.5) / n
                for sx in range(SS):
                    x = (px_x * SS + sx + 0.5) / n
                    if not in_rect(x, y):
                        continue
                    if in_bar(x, y):
                        r, g, b = BAR
                    else:
                        t = y
                        r = TOP[0] + (BOT[0] - TOP[0]) * t
                        g = TOP[1] + (BOT[1] - TOP[1]) * t
                        b = TOP[2] + (BOT[2] - TOP[2]) * t
                    rsum += r
                    gsum += g
                    bsum += b
                    asum += 255
            k = py * size + px_x
            cnt = SS * SS
            px[k * 4] = int(rsum / cnt)
            px[k * 4 + 1] = int(gsum / cnt)
            px[k * 4 + 2] = int(bsum / cnt)
            px[k * 4 + 3] = int(asum / cnt)
    return px


def ico_image(px, size):
    # BMP bottom-up BGRA + AND mask
    rows = []
    for y in range(size - 1, -1, -1):
        row = bytearray()
        for x in range(size):
            k = (y * size + x) * 4
            row += bytes((px[k + 2], px[k + 1], px[k], px[k + 3]))
        rows.append(bytes(row))
    pix = b''.join(rows)
    mask = b'\x00' * (size * 4)
    hdr = struct.pack('<IiiHHIIiiII', 40, size, size * 2, 1, 32, 0, len(pix) + len(mask), 0, 0, 0, 0)
    return hdr + pix + mask


def png(px, size, path):
    raw = b''
    for y in range(size):
        raw += b'\x00'
        for x in range(size):
            k = (y * size + x) * 4
            raw += bytes((px[k], px[k + 1], px[k + 2], px[k + 3]))
    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    out = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    io.open(path, 'wb').write(out)


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    images = []
    renders = {}
    for s in SIZES:
        renders[s] = render(s)
        images.append((s, ico_image(renders[s], s)))
    ico = struct.pack('<HHH', 0, 1, len(images))
    offset = 6 + 16 * len(images)
    for s, img in images:
        ico += struct.pack('<BBBBHHII', s % 256, s % 256, 0, 0, 1, 32, len(img), offset)
        offset += len(img)
    for s, img in images:
        ico += img
    # 文件名带版本号：Explorer 图标缓存按路径键控，同路径换内容不刷新；
    # 每次重设计 bump 版本号（v2/v3...）并同步 install-shortcut.ps1 的 $ico
    ico_path = os.path.join(root, 'desktop', 'token-ledger-v2.ico')
    os.makedirs(os.path.dirname(ico_path), exist_ok=True)
    io.open(ico_path, 'wb').write(ico)
    png(renders[256], 256, os.path.join(root, 'docs', 'icon-preview.png'))
    # 多尺寸 PNG 供 HTML link sizes 声明：Edge app 窗口取高分辨率光栅，任务栏缩放不糊
    icons_dir = os.path.join(root, 'src', 'web', 'icons')
    os.makedirs(icons_dir, exist_ok=True)
    for s in SIZES:
        png(renders[s], s, os.path.join(icons_dir, 'icon-%d.png' % s))
    print('ico:', ico_path, len(ico), 'bytes,', len(images), 'sizes; pngs:', icons_dir)


if __name__ == '__main__':
    main()