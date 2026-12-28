"""Unpacks the toys' own pictures (faces, folds, Pum's markings) for the game, and draws the fibres of their fur.
Every .rgba file is the width and the height, then the raw pixels.
"""

import site
import sys
import glob
import os
import struct
sys.path.append(site.getusersitepackages())
from PIL import Image
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = HERE + '/../../Game/Assets/toys/'
for path in sorted(glob.glob(HERE + '/../work/toys/*.webp')):
    picture = Image.open(path)
    mode = picture.mode
    picture = picture.convert('RGBA')
    name = os.path.basename(path)[:-5]
    open(OUT + name + '.rgba', 'wb').write(struct.pack('<II', *picture.size) + picture.tobytes())
    print(name, picture.size, mode)
# Short fibres for the velvet, the same recipe the page used
import numpy as np

# --- The fibres: 5200 little hairs, seen from above. Red is how tall, green a random shade.
SIZE = 256
pixels = np.zeros((SIZE, SIZE, 4), np.uint8)
tallest = np.zeros((SIZE, SIZE))
seed = 7


def random_number():
    """The same random numbers every time (and the same as in the web page the toys came from)."""
    global seed
    seed = seed * 16807 % 2147483647
    return seed / 2147483647


for fibre in range(5200):
    x = random_number() * SIZE
    y = random_number() * SIZE
    height = 0.35 + 0.65 * random_number()
    shade = random_number()
    for row in range(-2, 3):
        for column in range(-2, 3):
            at_x = (int(x) + column + SIZE) % SIZE
            at_y = (int(y) + row + SIZE) % SIZE
            off_x = int(x) + column + 0.5 - x
            off_y = int(y) + row + 0.5 - y
            # The tallest hair wins each pixel
            here_height = height * np.exp(-(off_x * off_x + off_y * off_y) / 1.3)
            if here_height > tallest[at_y, at_x]:
                tallest[at_y, at_x] = here_height
                pixels[at_y, at_x, 0] = int(here_height * 255)
                pixels[at_y, at_x, 1] = int(shade * 255)
pixels[..., 3] = 255
open(OUT + 'fibre.rgba', 'wb').write(struct.pack('<II', SIZE, SIZE) + pixels.tobytes())
