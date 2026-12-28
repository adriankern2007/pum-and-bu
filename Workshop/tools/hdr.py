"""Reads Radiance .hdr pictures, which can hold the full brightness of a sky."""

import numpy as np


def load(path):
    """Returns the picture as rows of red, green and blue numbers."""
    data = open(path, 'rb').read()
    header_end = data.index(b'\n\n') + 2
    size_end = data.index(b'\n', header_end)
    size = data[header_end:size_end].split()
    height, width = int(size[1]), int(size[3])
    at = size_end + 1
    pixels = np.empty((height, width, 4), np.uint8)
    data = np.frombuffer(data, np.uint8)
    # Every row is packed channel by channel: runs of one value, or stretches of different ones
    for row in range(height):
        assert data[at] == 2 and data[at + 1] == 2
        at += 4
        for channel in range(4):
            x = 0
            while x < width:
                count = int(data[at])
                at += 1
                if count > 128:
                    pixels[row, x:x + count - 128, channel] = data[at]
                    at += 1
                    x += count - 128
                else:
                    pixels[row, x:x + count, channel] = data[at:at + count]
                    at += count
                    x += count
    return (
        pixels[..., :3].astype(np.float32)
        * np.ldexp(1.0, pixels[..., 3].astype(int) - 136)[..., None].astype(np.float32)
    )
