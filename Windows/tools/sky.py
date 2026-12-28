"""Adds the smaller versions of the sky to sky.bin.

  python3 sky.py <sky.bin of the Mac version> <output>

The sky is 4096 x 1024 pixels in a format for very bright pictures: 9 bits each for red, green and blue, and an exponent of 5
bits that all three share. The Mac works out the smaller versions when it starts; graphics cards under Windows cannot draw
into this format, so they are made here: each pixel is the average of four from the size before.
"""
import sys

import numpy

WIDTH, HEIGHT, LEVELS = 4096, 1024, 11


def unpack(packed):
    step = numpy.exp2((packed >> 27).astype(numpy.float64) - 24)
    return numpy.stack([((packed >> shift) & 511) * step for shift in (0, 9, 18)], -1)


def pack(color):
    color = numpy.clip(color, 0, 65408)
    brightest = color.max(-1)
    exponent = numpy.maximum(-16, numpy.floor(numpy.log2(numpy.maximum(brightest, 1e-9)))) + 16
    step = numpy.exp2(exponent - 24)
    # rounding up may not fit into 9 bits any more
    exponent += numpy.floor(brightest / step + .5) >= 512
    step = numpy.exp2(exponent - 24)
    red, green, blue = (numpy.floor(color[..., i] / step + .5).astype(numpy.uint32) for i in range(3))
    return red | green << 9 | blue << 18 | exponent.astype(numpy.uint32) << 27


original = numpy.fromfile(sys.argv[1], numpy.uint32).reshape(HEIGHT, WIDTH)
sizes = [original]
color = unpack(original)
for level in range(1, LEVELS):
    rows = color.shape[0]
    if rows > 1:
        color = (color[0::2] + color[1::2]) / 2
    color = (color[:, 0::2] + color[:, 1::2]) / 2
    sizes.append(pack(color))
with open(sys.argv[2], 'wb') as output:
    for size in sizes:
        output.write(size.astype(numpy.uint32).tobytes())
print('sky with', len(sizes), 'sizes')
