"""Packs the photographed sky for the game: Game/Assets/sky.bin holds its upper half, 32 bits for each pixel,
with nine
bits each for red, green and blue and a shared exponent.
"""

import site
import sys
import os
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.append(site.getusersitepackages())
sys.path.insert(0, HERE)
import numpy as np
from hdr import load
sky = load(HERE + '/../scans/kloppenheim_06_puresky/kloppenheim_06_puresky.hdr')[:1024]
sky = np.clip(sky, 0, 6e4)
brightest = np.maximum(sky.max(2), 1e-8)
# The exponent that just fits the brightest of the three colours
exponent = np.maximum(-16, np.floor(np.log2(brightest))) + 1 + 15
exponent = np.clip(exponent, 0, 31)
step = 2.0 ** (exponent - 15 - 9)
# Rounding can push a colour over the edge: then take the next exponent
overflows = np.floor(brightest / step + 0.5) == 512
exponent = np.where(overflows, exponent + 1, exponent)
step = 2.0 ** (exponent - 15 - 9)
packed = np.clip(np.floor(sky / step[..., None] + 0.5), 0, 511).astype(np.uint32)
(
    packed[..., 0] | packed[..., 1] << 9 | packed[..., 2] << 18 | exponent.astype(np.uint32) << 27
).tofile(HERE + '/../../Game/Assets/sky.bin')
