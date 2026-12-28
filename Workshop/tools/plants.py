"""Grows the game's plants from scanned leaves, fronds and twigs. Z is up, metres. Writes
Workshop/work/plants.pkl.

Every plant is made of flat strips that carry a picture of a leaf (`strip`), and of thin tubes for stems
(`tube`).
Each comes in levels of detail: level 0 is for close by, 3 for far away, with fewer and larger leaves.
The colour of a corner is not a colour: it holds how much light reaches it, how far it sways, which phase of
the wind
it follows, and how much it is a leaf.

  python3 Workshop/tools/plants.py
"""

import sys
import os
import json
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from gltf import Gltf
WORK = os.path.join(HERE, '..', 'work')
ATLAS = json.load(open(WORK + '/atlas.json'))
random = np.random.default_rng(7)


def between(a, b):
    """A random number between two others."""
    return random.uniform(a, b)


def unit(vectors):
    return vectors / (np.linalg.norm(vectors, axis=-1, keepdims=True) + 1e-12)


def frame(foot, tip, left, right):
    """Where a twig lies in the picture: its foot, the way to its tip, and how far it reaches to the left
    and right. The numbers were read off a 560 pixel wide print of it.
    """
    foot = np.array(foot) / 560
    tip = np.array(tip) / 560
    return foot, tip - foot, -left / 560, right / 560


FIR_TWIGS = [
    frame((452, 206), (469, 24), 86, 72), frame((171, 174), (162, 26), 60, 64),
    frame((270, 433), (280, 224), 100, 84), frame((443, 463), (472, 254), 92, 84)
]
SMALL_FIR_TWIGS = [frame((312, 126), (316, 55), 14, 14), frame((303, 222), (326, 120), 40, 30)]


def piece_frame(picture, number):
    """The same for the pieces that were measured automatically (atlas.json)."""
    return np.array(ATLAS[picture][number]['b']), np.array(
        ATLAS[picture][number]['ax']
    ), ATLAS[picture][number]['lo'], ATLAS[picture][number]['hi']


BOUGHS = [
    (np.array([0.008 + 0.5 * (i % 2), 0.25 + 0.5 * (i // 2)]), np.array([0.470, 0.0]), -0.225, 0.225)
    for i in range(4)
]
FRONDS = [piece_frame('fern', i) for i in (0, 2, 3)]
SHORT_FRONDS = [piece_frame('fern', i) for i in (1, 4)]
OVAL_LEAVES = [piece_frame('shrub4', i) for i in (1, 2, 5, 7, 8, 9, 10)]
TOOTHED_LEAVES = [piece_frame('shrub1', i) for i in (3, 4, 7, 8)]


class Mesh:
    """A mesh that grows piece by piece."""
    def __init__(self):
        self.places = []
        self.normals = []
        self.picture_places = []
        self.colors = []
        self.triangles = []
        self.count = 0

    def add(self, places, normals, picture_places, colors, triangles):
        places = np.asarray(places, float).reshape(-1, 3)
        count = len(places)
        self.places.append(places)
        self.normals.append(np.broadcast_to(normals, (count, 3)))
        self.picture_places.append(np.asarray(picture_places, float).reshape(-1, 2))
        self.colors.append(np.broadcast_to(colors, (count, 4)))
        self.triangles.append(np.asarray(triangles).reshape(-1) + self.count)
        self.count += count

    def arrays(self):
        """The finished mesh as a dict of arrays, as pack.py reads it."""
        if not self.places:
            self.add(np.zeros((3, 3)), (0, 0, 1.0), np.zeros((3, 2)), (1, 0, 0, 0), (0, 1, 2))
        return dict(
            p=np.concatenate(self.places).astype(np.float32),
            n=unit(np.concatenate(self.normals)).astype(np.float32),
            u=np.concatenate(self.picture_places).astype(np.float32),
            c=np.clip(np.concatenate(self.colors) * 255, 0, 255).astype(np.uint8),
            i=np.concatenate(self.triangles).astype(np.uint32)
        )


def grid(rows, columns):
    """The triangles of a grid of points."""
    triangles = []
    [
        triangles.extend(
            (
                row * columns + column, row * columns + column + 1, (row + 1) * columns + column + 1,
                row * columns + column, (row + 1) * columns + column + 1, (row + 1) * columns + column
            )
        ) for row in range(rows - 1) for column in range(columns - 1)
    ]
    return triangles


def strip(
    mesh, line, up, frame_, size, fold=0.25, light=(0.5, 1), sway=(0, 1), phase=None, leaf=1.0, across=3,
    wide=1.0
):
    """A leaf, frond or spray laid along a line of points. `frame_` is its place in the picture, `fold` how
    much it is folded along its middle.
    """
    foot, axis, left, right = frame_
    length = np.linalg.norm(axis)
    side = np.array([-axis[1], axis[0]]) / length
    count = len(line)
    share = np.linspace(0, 1, count)
    direction = unit(np.gradient(line, axis=0))
    up = np.broadcast_to(up, direction.shape)
    across_ = unit(np.cross(direction, up))
    face = unit(np.cross(across_, direction))
    positions = np.linspace(0, 1, across)
    scale = size / length * wide
    phase = between(0, 1) if phase is None else phase
    places = []
    normals = []
    picture_places = []
    colors = []
    for row in range(count):
        for position in positions:
            offset = left + (right - left) * position
            places.append(line[row] + across_[row] * offset * scale - face[row] * abs(offset) * scale * fold)
            normals.append(face[row] + across_[row] * np.sign(offset) * fold * 0.8)
            picture_places.append(foot + axis * share[row] + side * offset)
            colors.append(
                (
                    light[0] + (light[1] - light[0]) * share[row],
                    sway[0] + (sway[1] - sway[0]) * share[row] ** 1.3, phase, leaf
                )
            )
    mesh.add(places, normals, picture_places, colors, grid(count, across))


def tube(
    mesh, line, radius0, radius1, sides=5, picture_size=(1.0, 1.0), light=1.0, sway=(0, 0), phase=0.0,
    leaf=0.0, picture_start=(0, 0)
):
    """A stem along a line of points, thinner towards its end."""
    count = len(line)
    direction = unit(np.gradient(line, axis=0))
    anything = np.array([0.31, 0.17, 0.94])
    side = unit(np.cross(direction, anything))
    other_side = np.cross(side, direction)
    length = np.r_[0, np.cumsum(np.linalg.norm(np.diff(line, axis=0), axis=1))]
    places = []
    normals = []
    picture_places = []
    colors = []
    for ring in range(count):
        radius = radius0 + (radius1 - radius0) * ring / (count - 1)
        for corner in range(sides + 1):
            angle = 2 * np.pi * corner / sides
            outwards = side[ring] * np.cos(angle) + other_side[ring] * np.sin(angle)
            places.append(line[ring] + outwards * radius)
            normals.append(outwards)
            picture_places.append(
                (
                    picture_start[0] + picture_size[0] * corner / sides,
                    picture_start[1] + picture_size[1] * length[ring]
                )
            )
            colors.append((light, sway[0] + (sway[1] - sway[0]) * ring / (count - 1), phase, leaf))
    mesh.add(places, normals, picture_places, colors, grid(count, sides + 1))


def arc(start, direction, length, rise0, rise1, count, twist=0.0):
    """A curved line that starts at an angle of rise0 and ends at rise1."""
    share = np.linspace(0, 1, count)
    rise = rise0 + (rise1 - rise0) * share
    heading = direction + twist * share
    directions = np.stack([np.cos(heading) * np.cos(rise), np.sin(heading) * np.cos(rise), np.sin(rise)], 1)
    step = length / (count - 1)
    return (
        np.asarray(start)
        + np.r_[np.zeros((1, 3)), np.cumsum((directions[1:] + directions[:-1]) / 2 * step, axis=0)]
    )


UP = np.array([0, 0, 1.0])

# --- Every plant with its levels of detail: PLANTS[name] is a list of (material, meshes)
PLANTS = {}


def keep(name, material, lods):
    """Adds one part of a plant, in all its levels of detail."""
    PLANTS.setdefault(name, []).append(
        (material, [lod.arrays() if isinstance(lod, Mesh) else lod for lod in lods])
    )


def seeded(seed):
    """Rolls the dice from a known start, so that all levels of a plant grow the same way."""
    global random
    random = np.random.default_rng(seed)


def levels(seed, grow, wanted):
    """Grows the same plant once for each level of detail."""
    result = []
    for level in wanted:
        seeded(seed)
        mesh = Mesh()
        grow(mesh, level)
        result.append(mesh)
    return result


# --- Sword fern: a vase of long straight fronds, old ones lying flat and brown at the bottom
def fern(mesh, level, count, length, frames, flat):
    """Sword fern: a vase of long straight fronds, old ones lying flat and brown at the bottom."""
    share_kept = [1, 1, 0.6, 0.36][level]
    pieces_ = [9, 5, 4, 3][level]
    for number in range(count):
        order = number / count
        direction = number * 2.39996 + between(-0.25, 0.25)
        size = length * between(0.78, 1.1) * (1 - 0.25 * (order < 0.2))
        rise0 = 1.28 - 0.95 * (1 - order) * between(0.7, 1) - 0.12
        rise1 = rise0 - between(0.95, 1.45)
        frame_ = frames[int(between(0, len(frames) - 1e-6))]
        away = between(0.0, 0.035)
        twist = between(-0.25, 0.25)
        phase = between(0, 1)
        skip = between(0, 1) > share_kept
        if skip:
            continue
        line = arc(
            (np.cos(direction) * away, np.sin(direction) * away, -0.01), direction, size, rise0, rise1,
            pieces_, twist
        )
        strip(
            mesh, line, UP + np.array([np.cos(direction), np.sin(direction), 0]) * -0.2, frame_, size, 0.30,
            (0.28 + 0.2 * order, 1), (0, 1), phase, 1, 3 if level < 3 else 2, [1.18, 1.18, 1.45, 1.9][level]
        )
    for number in range(flat if level < 2 else 0):
        direction = between(0, 6.28)
        size = length * between(0.6, 0.85)
        line = arc(
            (0, 0, 0.03), direction, size, between(0.1, 0.3), between(-0.35, -0.15), max(3, pieces_ - 3)
        )
        strip(
            mesh, line, UP, frames[int(between(0, len(frames) - 1e-6))], size, 0.12, (0.2, 0.6), (0, 0.3),
            2 / 255, 0.35, 3, 1.1
        )


for number, (count, length, lay_piece) in enumerate(
    [(34, 0.92, 7), (24, 0.78, 5), (42, 1.12, 9), (15, 0.55, 3)]
):
    keep(
        'fern%d' % number, 'fern',
        levels(
            100 + number, lambda mesh, level: fern(mesh, level, count, length, FRONDS, lay_piece),
            (0, 1, 2, 3)
        )
    )
for number in range(2):
    keep(
        'deerfern%d' % number, 'fern',
        levels(
            120 + number, lambda mesh,
            level: fern(mesh, level, 13 + 4 * number, 0.34 + 0.08 * number, SHORT_FRONDS, 2), (0, 1, 2)
        )
    )


# --- Leafy shrubs
def shrub(mesh, level, count, height, leaf_size, frames, gap, in_threes, lean):
    """A leafy shrub with leaves all along its stems."""
    for number in range(count):
        direction = number * 2.39996 + between(-0.4, 0.4)
        away = between(0.02, 0.16) * height
        length = height * between(0.6, 1.08)
        rise = between(1.05, 1.5) - lean * number / count
        line = arc(
            (np.cos(direction) * away, np.sin(direction) * away, -0.02), direction, length, rise,
            rise - between(0.4, 1.0), 7, between(-0.5, 0.5)
        )
        skip = [0, 0, 0.35][level]
        if between(0, 1) >= skip:
            if level < 2:
                tube(
                    mesh, line if level == 0 else line[::3], 0.0026 * height + 0.0010, 0.0009,
                    4 if level == 0 else 3, (0.05, 0.4), 0.55, (0, 0.8), number / count, 0, (0.90, 0.1)
                )
        count_leaves = int(length * 0.86 / gap)
        unused = np.gradient(line, axis=0)
        for leaf in range(count_leaves):
            share = 0.08 + 0.92 * (leaf + 0.5) / count_leaves
            at = share * (len(line) - 1)
            piece = min(int(at), len(line) - 2)
            place = line[piece] + (line[piece + 1] - line[piece]) * (at - piece)
            along = unit(line[piece + 1] - line[piece])
            side = unit(np.cross(along, UP)) * (1 if leaf % 2 else -1)
            for which in range(3 if in_threes else 1):
                size = (
                    leaf_size * between(0.75, 1.15)
                    * (1 - 0.35 * max(0, share - 0.75) * 4 * (1 - 0.3 * in_threes))
                    * (1 if which == 0 or not in_threes else 0.85)
                )
                leaf_direction = unit(
                    side * (0.95 if which == 0 else 0.5)
                    + along * (between(0.2, 0.7) + (0 if which < 1 else 0.6 if which == 1 else -0.55))
                    + UP * between(-0.15, 0.35)
                )
                frame_ = frames[int(between(0, len(frames) - 1e-6))]
                phase = between(0, 1)
                droop = between(0.3, 0.8)
                if level == 2 and (leaf + which) % 3:
                    continue
                if level == 1 and which and leaf % 2:
                    continue
                larger = [1, 1.12, 1.9][level]
                points = [3, 2, 2][level]
                steps = np.linspace(0, 1, points)[:, None]
                size *= larger
                start = place + leaf_direction * (0.012 if not in_threes else 0.03)
                line_ = start + leaf_direction * size * steps - UP * size * droop * 0.5 * steps ** 2
                strip(
                    mesh, line_, UP + leaf_direction * 0.2, frame_, size, 0.22,
                    (0.35 + 0.6 * share * between(0.8, 1), 0.45 + 0.55 * share),
                    (share * 0.6, share * 0.6 + 0.4), phase, 1, 3 if level == 0 else 2, 1
                )


def bush(
    mesh, level, count, height, leaf_size, frames, twigs, leaves_per_twig, in_threes, spread, bare, radius
):
    """Stems that are bare below and fork above into leafy twigs, whose blades turn their faces up and
    outwards, the way salal grows.
    """
    def leaf1(place, along, outwards, light, phase, side):
        for which in range(3 if in_threes else 1):
            if level == 2 and in_threes and which:
                continue
            size = leaf_size * between(0.72, 1.18) * [1, 1.10, 1.75][level]
            sideways = unit(np.cross(along, UP) + 1e-5)
            leaf_direction = unit(
                sideways * side * (1.0 if which == 0 else 0.45)
                + along * (between(0.25, 0.7) + (0 if which == 0 else 0.7 if which == 1 else -0.6))
                + outwards * 0.25 + UP * between(-0.25, 0.30)
            )
            up = unit(
                UP * between(0.55, 1.0) + outwards * between(0.35, 0.95)
                + np.array([between(-0.4, 0.4), between(-0.4, 0.4), 0])
            )
            points = [3, 2, 2][level]
            steps = np.linspace(0, 1, points)[:, None]
            start = place + leaf_direction * (0.008 if not in_threes else 0.022)
            strip(
                mesh,
                start + leaf_direction * size * steps - UP * size * between(
                    0.10, 0.45
                ) * steps ** 2 + up * size * 0.10 * np.sin(
                    steps * np.pi
                ),
                up, frames[int(between(0, len(frames) - 1e-6))], size, 0.20,
                (0.40 + 0.50 * light, 0.55 + 0.45 * light), (light * 0.6, light * 0.6 + 0.4), phase, 1,
                3 if level == 0 else 2, 1
            )

    for number in range(count):
        direction = number * 2.39996 + between(-0.4, 0.4)
        outside = np.sqrt((number + 0.5) / count)
        away = outside * radius * 0.45
        length = height * between(0.78, 1.12) * (1.05 - 0.22 * outside)
        rise = 1.45 - spread * outside * between(0.7, 1.2)
        line = arc(
            (np.cos(direction) * away, np.sin(direction) * away, -0.02), direction, length, rise,
            rise - between(0.15, 0.55), 7, between(-0.4, 0.4)
        )
        phase = number / count
        if level < 2 or number % 3 == 0:
            tube(
                mesh, line if level == 0 else line[::3], 0.0021 * height + 0.0010, 0.0011,
                4 if level == 0 else 3, (0.05, 0.4), 0.55, (0, 0.55), phase, 0, (0.90, 0.1)
            )
        for twig in range(twigs):
            if level == 2 and twig % 2:
                continue
            share = bare + (1 - bare) * (twig + between(0.1, 0.9)) / twigs
            at = share * (len(line) - 1)
            piece = min(int(at), len(line) - 2)
            place = line[piece] + (line[piece + 1] - line[piece]) * (at - piece)
            is_last = twig == twigs - 1
            twig_direction = direction + between(-1.7, 1.7)
            twig_length = height * between(0.24, 0.42) * (1.15 - 0.35 * share)
            twig_line = arc(
                place, twig_direction, twig_length, between(0.35, 1.0), between(-0.15, 0.5), 4,
                between(-0.6, 0.6)
            )
            if level == 0:
                tube(mesh, twig_line, 0.0013, 0.0007, 3, (0.05, 0.4), 0.7, (0.5, 0.8), phase, 0, (0.92, 0.06))
            count_leaves = max(2, int(leaves_per_twig * [1, 0.72, 0.42][level] * between(0.8, 1.2)))
            unused = unit(twig_line[-1] - twig_line[0])
            outwards = unit(
                np.array([np.cos(direction), np.sin(direction), 0]) * outside
                + np.array([np.cos(twig_direction), np.sin(twig_direction), 0]) * 0.6
            )
            for leaf in range(count_leaves):
                along = (leaf + 0.6) / count_leaves
                at = along * (len(twig_line) - 1)
                piece = min(int(at), len(twig_line) - 2)
                side = 1 if leaf % 2 else -1
                leaf1(
                    twig_line[piece] + (twig_line[piece + 1] - twig_line[piece]) * (at - piece),
                    unit(twig_line[piece + 1] - twig_line[piece]), outwards,
                    min(1, 0.35 + 0.65 * (share * 0.6 + along * 0.4)), between(0, 1), side
                )


for number, (count, height, radius) in enumerate([(15, 0.56, 0.42), (19, 0.84, 0.55), (10, 0.36, 0.36)]):
    keep(
        'salal%d' % number, 'salal',
        levels(
            200 + number, lambda mesh,
            level: bush(mesh, level, count, height, 0.082, OVAL_LEAVES, 4, 6, False, 0.75, 0.34, radius),
            (0, 1, 2)
        )
    )
for number, (count, height, radius) in enumerate([(9, 1.35, 0.6), (6, 0.95, 0.4)]):
    keep(
        'berry%d' % number, 'berry',
        levels(
            220 + number, lambda mesh,
            level: bush(mesh, level, count, height, 0.078, TOOTHED_LEAVES, 5, 4, True, 0.6, 0.36, radius),
            (0, 1, 2)
        )
    )
for number in range(2):
    keep(
        'huckle%d' % number, 'huckle',
        levels(
            230 + number, lambda mesh,
            level: bush(
                mesh, level, 9 + 4 * number, 0.72 + 0.42 * number, 0.030, OVAL_LEAVES, 7, 11, False, 0.6,
                0.24, 0.35 + 0.15 * number
            ),
            (0, 1, 2)
        )
    )


# --- Conifers
def spray(mesh, start, direction, up, size, level, unused=False, light=1.0, sway=(0.4, 1), frames=None):
    """One twig full of needles."""
    frame_ = (frames or FIR_TWIGS)[int(between(0, len(frames or FIR_TWIGS) - 1e-6))]
    points = [3, 2, 2][min(level, 2)]
    steps = np.linspace(0, 1, points)[:, None]
    line = start + direction * size * steps - UP * size * between(0.05, 0.28) * steps ** 2
    strip(
        mesh, line, up, frame_, size, 0.10 if level < 2 else 0, (light * 0.62, light), sway, None, 1,
        3 if level < 2 else 2, 1.05
    )


def bough(mesh, start, direction, length, rise, droop, size, level, light, wood, density=1.0, sway=0.6):
    """A branch with single twigs, for the lowest branches that you can walk up to."""
    line = arc(start, direction, length, rise, rise - droop, 6, between(-0.25, 0.25))
    if wood and level < 2:
        tube(
            mesh, line[::1 if level == 0 else 2], 0.0085 * length + 0.0022, 0.002, 5 if level == 0 else 3,
            (0.12, 0.5), light * 0.6, (0, sway * 0.8), 0, 0, (0.02, 0.1)
        )
    count = max(3, int(length * density / size * [3.6, 2.0, 1.1, 0.6][level]))
    larger = [1, 1.25, 1.75, 2.4][level]
    for number in range(count + 1):
        share = 0.12 + 0.88 * number / count
        at = share * (len(line) - 1)
        piece = min(int(at), len(line) - 2)
        place = line[piece] + (line[piece + 1] - line[piece]) * (at - piece)
        along = unit(line[piece + 1] - line[piece])
        for side in (1, -1) if level < 2 and number < count else (1 if number % 2 else -1,):
            sideways = unit(np.cross(along, UP)) * side
            twig_direction = along if number == count else unit(
                along * between(0.45, 0.95) + sideways * between(0.7, 1.05) + UP * between(-0.32, 0.08)
            )
            twig_size = size * larger * between(0.8, 1.15) * (1.10 - 0.45 * share)
            spray(
                mesh, place, twig_direction,
                unit(UP + sideways * between(-0.25, 0.25) + along * between(-0.2, 0.2)), twig_size, level,
                False, light * (0.55 + 0.45 * share), (sway * share * 0.7, sway * (0.5 + 0.5 * share))
            )


def fan(mesh, start, direction, length, rise, droop, level, light, sway=0.6, wide=1.0, roll=0.0):
    """A whole branch as one picture on a bent sheet (textures.py makes the pictures)."""
    points = [5, 4, 3, 2][level]
    line = arc(start, direction, length, rise, rise - droop, points, between(-0.2, 0.2))
    frame_ = BOUGHS[int(between(0, 3.999))]
    side = np.array([-np.sin(direction), np.cos(direction), 0])
    strip(
        mesh, line, unit(UP + side * roll), frame_, length, 0.24 if level < 3 else 0, (light * 0.45, light),
        (0, sway), None, 1, 3 if level < 2 else 2, wide
    )


def crown(
    mesh, twigs, level, height, start, reach, droop, twig_size, count, flatness, shear=0.0, trunk_radius=0.5,
    low=0.0
):
    """All branches of a tree. Baked branches go into `mesh`, loose twigs for the lowest branches into
    `twigs`.
    """
    count_here = int(count * [1.35, 1.25, 1.05, 0.85][level])
    wider = [1.0, 1.08, 1.35, 1.75][level]
    for number in range(count_here):
        share = (number + between(0, 0.8)) / count_here
        at_height = start + (height * 0.985 - start) * share ** 0.90
        direction = number * 2.39996 + between(-0.3, 0.3)
        length = reach * (1 - share) ** 0.70 * (0.58 + 0.42 * min(1, share * 5)) * between(0.75, 1.12) + 0.35
        length *= 1 + shear * np.cos(direction)
        away = trunk_radius * (1 - at_height / height) * 0.8
        trunk_x, trunk_y, trunk_thick = trunk_at(at_height)
        away = min(away, trunk_thick * 0.7)
        place = (trunk_x + np.cos(direction) * away, trunk_y + np.sin(direction) * away, at_height)
        rise = between(0.02, 0.32) - flatness * (1 - share) + 0.55 * share * share
        droop_here = droop * between(0.7, 1.2) * (1 - 0.45 * share)
        light = 0.42 + 0.58 * share if share < 0.5 else 0.72 + 0.28 * share
        if at_height < low and level == 0:
            bough(
                twigs, place, direction, length, rise, droop_here, 0.42 * length ** 0.5, 0, light, True, 1.0,
                0.5
            )
            continue
        fan(mesh, place, direction, length, rise, droop_here, level, light, 0.5, wider, between(-0.3, 0.3))
        # Smaller branches hanging under and beside it
        if level < 2 and length > 1.2:
            for extra in range(2 if level == 0 else 1):
                along = between(0.25, 0.6)
                place2 = (
                    np.array(place)
                    + np.array(
                        [
                            np.cos(direction) * np.cos(rise - droop_here * along * 0.5),
                            np.sin(direction) * np.cos(rise - droop_here * along * 0.5),
                            np.sin(rise - droop_here * along * 0.5)
                        ]
                    ) * length * along
                )
                fan(
                    mesh, place2, direction + between(-0.9, 0.9), length * between(0.42, 0.6),
                    rise - between(0.5, 1.0), between(0.3, 0.8), level + 1, light * 0.8, 0.6, 1.0,
                    between(-0.5, 0.5)
                )
    for number in range([5, 4, 3, 3][level]):
        trunk_x, trunk_y, _ = trunk_at(height * 0.955)
        fan(
            mesh, (trunk_x, trunk_y, height * 0.955), number * 2.1, height * 0.045 + 0.3, 1.15, 0.3,
            min(3, level + 1), 1, 0.6, 1.2
        )


# --- Name, radius of the trunk, height, where the crown starts, its reach, droop, size of a twig, branches,
# flatness, shear by the wind
TREES = [
    ('spruceA', 0.92, 50, 15, 5.6, 0.55, 1.25, 120, 0.10, 0),
    ('spruceB', 0.58, 44, 12.5, 4.7, 0.60, 1.15, 115, 0.12, 0),
    ('hemlockA', 0.44, 39, 10, 4.7, 0.95, 1.05, 120, 0.20, 0),
    ('hemlockB', 0.25, 27, 7.5, 3.4, 0.95, 0.9, 90, 0.15, 0),
    ('edgeA', 0.40, 21, 1.8, 5.2, 0.45, 0.95, 120, 0.0, 0.38),
    ('edgeB', 0.27, 14, 0.9, 3.9, 0.45, 0.8, 100, -0.05, 0.45)
]


def trunk(mesh, level, radius, height, seed, burls, snags, crown_start):
    """The trunk: rings of points, with flares where roots begin, burls, and dead snags of old branches."""
    sides = [72, 30, 14, 8][level]
    heights = np.r_[
        np.linspace(-2.4, 0.0, [4, 2, 2, 2][level]),
        np.linspace(0, 1, [60, 24, 9, 5][level])[1:] ** 1.9 * height
    ]
    root_flares = [
        (between(0, 6.28), between(0.5, 1.25), between(0.16, 0.32)) for _ in range(int(between(6, 9)))
    ]
    burl_list = [
        (between(0, 6.28), between(0.8, 9), between(0.18, 0.42) * radius / 0.6, between(0.5, 1.1))
        for _ in range(burls)
    ]
    lean = (between(-0.012, 0.012), between(-0.012, 0.012))
    phase = between(0, 6)
    global trunk_at

    def trunk_at(at_height_):
        """The middle and the thickness of the trunk at this height; crown() hangs the branches on it."""
        return (
            lean[0] * at_height_ + 0.10 * radius * np.sin(at_height_ * 0.13 + phase),
            lean[1] * at_height_ + 0.10 * radius * np.cos(at_height_ * 0.11),
            radius * (max(0, 1 - at_height_ / height) ** 0.72 * 0.86 + 0.14 * np.exp(-at_height_ / 6))
        )

    angles = np.linspace(0, 2 * np.pi, sides + 1)
    places = []
    picture_places = []
    colors = []
    repeats = max(1, round(2 * np.pi * radius / 1.05))
    for ring_height in heights:
        above = max(ring_height, 0)
        thickness = (
            radius * (1 - 0.0 * above) * (
                (1 - above / height) ** 0.72 * 0.86 + 0.14 * np.exp(-above / 6)
            ) if above < height else 0.02
        )
        ring = np.full(sides + 1, max(thickness, 0.012))
        for flare, strength, width in root_flares:
            off = np.abs((angles - flare + np.pi) % (2 * np.pi) - np.pi)
            ring += radius * strength * np.exp(-(off / width) ** 2) * np.exp(-above / (radius * 0.95)) * 0.95
        ring += radius * 0.26 * np.exp(-above / (radius * 2.2))
        ring *= (
            1 + 0.035 * np.sin(3 * angles + above * 0.6 + phase) * np.exp(-above / 8)
            + 0.02 * np.sin(5 * angles - above * 1.1)
        )
        for burl, burl_height, burl_size, bulge in burl_list:
            off = np.abs((angles - burl + np.pi) % (2 * np.pi) - np.pi) * thickness
            ring += (
                burl_size * bulge
                * np.sqrt(
                    np.maximum(
                        0, 1 - (off / burl_size / 1.3) ** 2 - ((above - burl_height) / burl_size / 1.2) ** 2
                    )
                )
            )
        middle = np.array(
            [
                lean[0] * above + 0.10 * radius * np.sin(above * 0.13 + phase),
                lean[1] * above + 0.10 * radius * np.cos(above * 0.11), ring_height
            ]
        )
        places.append(
            np.stack(
                [
                    middle[0] + ring * np.cos(angles), middle[1] + ring * np.sin(angles),
                    np.full(sides + 1, ring_height)
                ],
                1
            )
        )
        picture_places.append(
            np.stack([angles / (2 * np.pi) * repeats, np.full(sides + 1, ring_height / 1.05)], 1)
        )
        colors.append(
            np.stack(
                [
                    np.full(sides + 1, 1 - 0.35 * np.exp(-above / 0.25)),
                    np.full(sides + 1, (above / height) ** 2 * 0.25), np.zeros(sides + 1), np.zeros(sides + 1)
                ],
                1
            )
        )
    places = np.array(places)
    normals = np.cross(np.gradient(places, axis=1), np.gradient(places, axis=0))
    normals[:, 0] = normals[:, -1] = normals[:, 0] + normals[:, -1]
    mesh.add(
        places.reshape(-1, 3), unit(normals.reshape(-1, 3)), np.array(picture_places).reshape(-1, 2),
        np.array(colors).reshape(-1, 4), grid(len(heights), sides + 1)
    )
    if level < 3:
        for number in range(snags):
            at_height = between(0.9, 1) * crown_start * between(0.10, 1.05) + 0.8
            direction = between(0, 6.28)
            length = between(0.18, 1.5) * (radius / 0.5) ** 0.4 * (0.4 + 0.6 * at_height / crown_start)
            dice = between(0, 1)
            start_radius = radius * (1 - at_height / height) ** 0.72 * 0.84
            if level == 2 and dice > 0.45:
                continue
            trunk_x, trunk_y, _ = trunk_at(at_height)
            line = arc(
                (
                    trunk_x + np.cos(direction) * start_radius, trunk_y + np.sin(direction) * start_radius,
                    at_height
                ),
                direction, length, between(-0.25, 0.35), between(-0.6, 0.5), 5 if level == 0 else 3,
                between(-0.7, 0.7)
            )
            tube(mesh, line, 0.012 + 0.013 * length, 0.004, 6 if level == 0 else 3, (0.3, 0.8), 0.9)


for number, (
    name, trunk_radius, tree_height, crown_start, reach, droop, twig_size, count, flat, shear
) in enumerate(TREES):
    keep(
        name, 'bark',
        levels(
            300 + number, lambda mesh,
            level: trunk(
                mesh, level, trunk_radius, tree_height, number, [3, 1, 0, 0, 2, 1][number],
                [34, 30, 34, 22, 16, 8][number], crown_start
            ),
            (0, 1, 2, 3)
        )
    )
    levels_ = []
    loose = []
    for level in range(4):
        seeded(330 + number)
        mesh, twigs = Mesh(), Mesh()
        crown(
            mesh, twigs, level, tree_height, crown_start, reach, droop, twig_size, count, flat, shear,
            trunk_radius, 4.5 if name[0] == 'e' else 0
        )
        levels_.append(mesh)
        loose.append(twigs)
    keep(name, 'bough', levels_)
    if name[0] == 'e':
        keep(name, 'fir', loose)


def young(mesh, cards_mesh, level, height, reach, twig_size, count, cards):
    """A young tree. The taller ones use pictures of whole branches when they are farther away."""
    stem = arc((0, 0, -0.05), between(0, 6), height, 1.55, 1.45, 8)

    def on_stem(height_):
        """The place on the stem at this height."""
        return np.array(
            [np.interp(height_, stem[:, 2], stem[:, 0]), np.interp(height_, stem[:, 2], stem[:, 1]), height_]
        )

    tube(
        mesh, stem, 0.0105 * height + 0.003, 0.002, 6 if level == 0 else 4, (0.2, 0.5), 0.7, (0, 0.7), 0, 0,
        (0.02, 0.1)
    )
    count_here = int(count * [1, 0.9, 0.75][level])
    for number in range(count_here):
        share = (number + between(0, 0.8)) / count_here
        at_height = 0.10 * height + (height * 0.97 - 0.10 * height) * share
        direction = number * 2.39996 + between(-0.3, 0.3)
        length = reach * (1 - share) ** 0.8 * between(0.7, 1.15) + 0.05
        rise = between(0.1, 0.45) + 0.3 * share
        droop = between(0.5, 1.1)
        light = 0.45 + 0.55 * share
        if cards and level:
            fan(
                cards_mesh, on_stem(at_height), direction, length * 1.05, rise, droop, level + 1, light,
                0.3 + 0.7 * share, 1.05 * [1, 1.05, 1.3][level], between(-0.2, 0.2)
            )
        else:
            bough(
                mesh, on_stem(at_height), direction, length, rise, droop, twig_size * (1 - 0.35 * share),
                level, light, True, 1.05, 0.3 + 0.7 * share
            )
    for number in range(4):
        spray(
            mesh, on_stem(height * 0.95),
            unit(np.array([np.cos(number * 1.6) * 0.5, np.sin(number * 1.6) * 0.5, 1.0])),
            np.array([np.cos(number * 1.6), np.sin(number * 1.6), 0.1]), twig_size * 0.8, level
        )


for number, (tree_height, reach, twig_size, count, has_cards) in enumerate(
    [(0.75, 0.34, 0.15, 24, 0), (1.7, 0.75, 0.21, 38, 0), (3.6, 1.35, 0.30, 60, 1), (6.2, 2.1, 0.42, 78, 1)]
):
    levels_ = []
    loose = []
    for level in range(3):
        seeded(400 + number)
        mesh, twigs = Mesh(), Mesh()
        young(mesh, twigs, level, tree_height, reach, twig_size, count, has_cards)
        levels_.append(mesh)
        loose.append(twigs)
    keep('young%d' % number, 'fir', levels_)
    if has_cards:
        keep('young%d' % number, 'bough', loose)


# --- Patches of small things, set out from the scanned pieces
def scan_pieces(scan, unused=None):
    """The single sprigs of a scan: for each its places, directions, picture places and triangles."""
    file = Gltf(os.path.join(HERE, '..', 'scans', scan, scan + '.gltf'))
    result = {}
    for node in file.description['nodes']:
        if 'mesh' in node:
            piece = file.description['meshes'][node['mesh']]['primitives'][0]
            places = file.numbers(piece['attributes']['POSITION'])
            normals = file.numbers(piece['attributes']['NORMAL'])

            def z_up(vectors):
                return np.stack([vectors[:, 0], -vectors[:, 2], vectors[:, 1]], 1)

            result[node['name'].replace(scan + '_', '').replace('_LOD0', '')] = (
                z_up(places).astype(float), z_up(normals).astype(float),
                file.numbers(piece['attributes']['TEXCOORD_0']), file.numbers(piece['indices'])[:, 0]
            )
    return result


def lay_piece(mesh, sprig, x, y, size, turn_angle, tilt, height, light=0.45, leaf=1.0, ground=0.0):
    """Sets one sprig down, turned and leaning a little."""
    points, normals, picture_places, triangles = sprig
    cos_, sin_ = np.cos(turn_angle), np.sin(turn_angle)
    turn = np.array([[cos_, -sin_, 0], [sin_, cos_, 0], [0, 0, 1]])
    lean_direction = between(0, 6.28)
    lean = tilt
    lean_by = np.array([[1, 0, 0], [0, np.cos(lean), -np.sin(lean)], [0, np.sin(lean), np.cos(lean)]])
    around = np.array(
        [
            [np.cos(lean_direction), -np.sin(lean_direction), 0],
            [np.sin(lean_direction), np.cos(lean_direction), 0], [0, 0, 1]
        ]
    )
    both = around @ lean_by @ around.T @ turn
    foot = points[points[:, 2] < points[:, 2].min() + 0.004].mean(0)
    places = (points - foot) @ both.T * size + [x, y, ground]
    up_share = np.clip(places[:, 2] / height, 0, 1)
    colors = np.stack(
        [
            light + (1 - light) * up_share, up_share, np.full(len(places), between(0, 1)),
            np.full(len(places), leaf)
        ],
        1
    )
    mesh.add(places, normals @ both.T, picture_places, colors, triangles)


def patch(mesh, level, sprigs, names, radius, count, smallest, largest, tilt, height, light=0.45, unused=1.0):
    """A round patch of sprigs."""
    count_here = int(count * [1, 0.42, 0.2][level])
    larger = [1, 1.45, 1.9][level]
    for number in range(count_here):
        away = radius * np.sqrt((number + 0.5) / count_here) * between(0.85, 1.1)
        angle = number * 2.39996
        lay_piece(
            mesh, sprigs[names[int(between(0, len(names) - 1e-6))]], away * np.cos(angle),
            away * np.sin(angle), between(smallest, largest) * larger, between(0, 6.28),
            between(0, tilt) * (0.4 + away / radius), height * larger, light, ground=-0.002
        )


moss = scan_pieces('moss_01')
sorrel = scan_pieces('shrub_sorrel_01')
grass = scan_pieces('grass_medium_01')
for number in range(3):
    keep(
        'moss%d' % number, 'moss',
        levels(
            500 + number, lambda mesh,
            level: patch(
                mesh, level, moss, ['a', 'c', 'd', 'e', 'f', 'g', 'tall_a', 'tall_b'], 0.13, 58, 0.8, 1.35,
                0.5, 0.035, 0.3
            ),
            (0, 1, 2)
        )
    )
for number in range(3):
    keep(
        'sorrel%d' % number, 'sorrel',
        levels(
            520 + number, lambda mesh,
            level: patch(
                mesh, level, sorrel, ['a', 'b', 'c', 'd', 'e', 'f'] if level == 0 else ['a', 'c', 'f'], 0.20,
                15 + 3 * number, 1.0, 1.7, 0.35, 0.08, 0.35
            ),
            (0, 1, 2)
        )
    )
for number in range(3):
    keep(
        'grass%d' % number, 'grass',
        levels(
            540 + number, lambda mesh,
            level: patch(
                mesh, level, grass, ['tall_a', 'tall_b', 'tall_c', 'small_b'], 0.10 + 0.05 * number,
                7 + 4 * number, 1.7, 2.9, 0.45, 0.6, 0.25
            ),
            (0, 1, 2)
        )
    )
for number in range(2):
    keep(
        'blade%d' % number, 'grass',
        levels(
            560 + number, lambda mesh,
            level: patch(
                mesh, level, grass, ['tiny_a', 'tiny_b', 'tiny_d', 'tiny_e', 'tiny_f'], 0.14, 22, 1.0, 1.9,
                0.4, 0.12, 0.3
            ),
            (0, 1, 2)
        )
    )
# --- Limbs: thick mossy branches low on the trunks, strong enough for Pum and Bu to sit on.
# They grow along +x out of the trunk; its bark is at x = LIMB_ROOT, what lies before that is hidden inside the wood.
# The first metre or so is left clear, that is where they sit. limbs.py hangs them on the trees and tells the game
# where they are. The first three wear the bark of the big spruces and hemlocks, the others that of the smaller trees.
LIMB_ROOT = 0.15
# length, thickness at the trunk (radius), how steeply it leaves the trunk, how steeply it ends, bend to the side
LIMBS = [
    (2.7, 0.100, 0.20, -0.10, 0.25), (3.2, 0.115, 0.05, 0.22, -0.30), (3.6, 0.125, -0.06, 0.30, 0.20),
    (2.2, 0.085, 0.34, -0.22, 0.15), (2.8, 0.100, 0.10, 0.12, -0.25), (2.5, 0.092, 0.24, 0.02, 0.35)
]
LIMB_RINGS = 34


def limb_line(number, points=15):
    """The middle of a limb and its thickness, from the trunk to the tip, with more points close to the trunk."""
    length, thickness, rise0, rise1, bend = LIMBS[number]
    fine = arc((0, 0, 0), 0, length + LIMB_ROOT, rise0, rise1, 240, bend)
    along = np.linspace(0, 1, 240)
    # grown, not turned on a lathe: small bends, none where it leaves the trunk
    fine[:, 1] += 0.035 * np.sin(along * 9 + number) * np.minimum(1, along * 4)
    fine[:, 2] += 0.022 * np.sin(along * 13 + number * 2) * np.minimum(1, along * 4)
    wanted = np.linspace(0, 1, points) ** 1.6
    line = np.stack([np.interp(wanted, along, fine[:, axis]) for axis in range(3)], 1)
    radius = thickness * (1 - 0.80 * wanted ** 1.15) * (1 + 0.05 * np.sin(wanted * 21 + number))
    return line, radius


def limb_wood(mesh, level, number):
    """The wood: a tube whose thickness follows limb_line, a collar where it grows out of the trunk, dead stubs."""
    line, radius = limb_line(number, [LIMB_RINGS, 17, 9][level])
    sides = [16, 10, 6][level]
    direction = unit(np.gradient(line, axis=0))
    side = unit(np.cross(direction, UP))
    top = np.cross(side, direction)
    length = np.r_[0, np.cumsum(np.linalg.norm(np.diff(line, axis=0), axis=1))]
    places, picture_places, colors = [], [], []
    for ring in range(len(line)):
        out = max(0.0, length[ring] - LIMB_ROOT)  # how far from the bark of the trunk
        collar = np.exp(-(out / 0.17) ** 1.2)
        for corner in range(sides + 1):
            angle = 2 * np.pi * corner / sides
            # the collar reaches farther down than up, like a tree's arm bracing itself
            below = max(0.0, -np.sin(angle))
            swell = 1 + collar * (0.32 + 0.62 * below + 0.12 * abs(np.sin(angle)))
            knobs = 1 + 0.06 * np.sin(3 * angle + length[ring] * 5) + 0.04 * np.sin(5 * angle - length[ring] * 9)
            outwards = side[ring] * np.cos(angle) + top[ring] * np.sin(angle)
            places.append(line[ring] + outwards * radius[ring] * knobs * swell)
            picture_places.append((corner / sides, length[ring] / 1.05))
            # darker in the fold where it meets the trunk
            colors.append((0.42 + 0.58 * min(1.0, out / 0.22) ** 0.7, 0, 0, 0))
    # normals off the finished shape, so the collar leans into the trunk
    shape = np.array(places).reshape(len(line), sides + 1, 3)
    around = np.gradient(shape, axis=1)
    around[:, 0] = around[:, -1] = shape[:, 1] - shape[:, -2]
    normals = unit(np.cross(around, np.gradient(shape, axis=0)))
    outwards = shape - line[:, None]
    normals *= np.sign((normals * outwards).sum(2, keepdims=True))
    mesh.add(places, normals.reshape(-1, 3), picture_places, colors, grid(len(line), sides + 1))
    for stub in range([4, 3, 0][level]):
        at = int(len(line) * (0.55 + 0.11 * stub))
        turn_angle = between(-1.4, 1.4) + (0 if stub % 2 else np.pi)
        outwards = side[at] * np.cos(turn_angle) + top[at] * np.sin(turn_angle) * 0.5 + direction[at] * 0.5
        steps = np.linspace(0, 1, 3)[:, None]
        tube(
            mesh, line[at] + unit(outwards) * between(0.10, 0.28) * steps, 0.011, 0.004, 5, (0.3, 0.8), 0.9
        )


def limb_moss(mesh, level, number):
    """Sprigs of moss along its top."""
    line, radius = limb_line(number, 60)
    names = ['a', 'c', 'd', 'e', 'f', 'g', 'tall_a', 'tall_b']
    for sprig in range([150, 60, 0][level]):
        at = int(between(16, 54) * between(0.8, 1.0))
        across = between(-0.92, 0.92)
        height = line[at, 2] + radius[at] * np.sqrt(1 - across ** 2) - 0.004
        lay_piece(
            mesh, moss[names[int(between(0, len(names) - 1e-6))]], line[at, 0], line[at, 1] + radius[at] * across,
            between(0.75, 1.3) * [1, 1.4][min(level, 1)], between(0, 6.28), abs(across) * 0.9, 0.035, 0.35,
            ground=height
        )


def limb_twigs(mesh, level, number):
    """Green boughs on its outer half."""
    line, radius = limb_line(number, 60)
    length = LIMBS[number][0]
    count = 7
    for twig in range(count):
        share = 0.50 + 0.48 * twig / (count - 1)
        at = int(share ** (1 / 1.6) * 59)
        heading = np.arctan2(line[at, 1] - line[at - 3, 1], line[at, 0] - line[at - 3, 0])
        aside = 0 if twig == count - 1 else (1 if twig % 2 else -1) * between(0.6, 1.1)
        bough(
            mesh, line[at], heading + aside, length * between(0.24, 0.36) * (1.15 - 0.4 * share),
            between(0.0, 0.25), between(0.35, 0.75), 0.30, level, 0.85, True, 1.0, 0.45
        )


for number in range(len(LIMBS)):
    keep(
        'limb%d' % number, 'log',
        levels(600 + number, lambda mesh, level: limb_wood(mesh, level, number), (0, 1, 2))
    )
    keep(
        'limb%d' % number, 'moss',
        levels(620 + number, lambda mesh, level: limb_moss(mesh, level, number), (0, 1, 2))
    )
    keep(
        'limb%d' % number, 'fir',
        levels(640 + number, lambda mesh, level: limb_twigs(mesh, level, number), (0, 1, 2))
    )
import pickle
pickle.dump(PLANTS, open(WORK + '/plants.pkl', 'wb'))
for count, parts in PLANTS.items():
    print(
        count,
        ' '.join(
            (
                '%s:%s' % (material, '/'.join((str(len(lod['i']) // 3) for lod in levels_)))
                for (material, levels_) in parts
            )
        )
    )
