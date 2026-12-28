"""Lays out the coast: the shape of the land, trails, creek and beach, what the ground is made of, and where
every tree,
fern, rock and log stands. x is east, y north, z up, in metres.

The land is a map of 2048 by 2048 cells over 512 metres. Most variables here are such maps: one number for
every cell.
Everything placed is a row of an array, the same 32 bytes the game reads: p place, s size, q turn (a
quaternion times
32767), t type, f flags (1 forest thing, 2 plant on a log or stump, 4 driftwood, 8 shore rock), r a random
number.

  python3 -I Workshop/tools/world.py [map.png]       (after pack.py; the picture is a map of the result)
"""

import site
import sys
import os
import json
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.append(site.getusersitepackages())
sys.path.insert(0, HERE)
import numpy as np
from scipy import ndimage as ndimage
from scipy.interpolate import splprep, splev
OUT = os.path.join(HERE, '..', '..', 'Game', 'Assets')
MESHES = json.load(open(OUT + '/meshes.json'))
TYPE_NUMBER = {kind['name']: number for (number, kind) in enumerate(MESHES['types'])}
TYPES = MESHES['types']
GRID = 2048
SIZE = 512.0
CELL = SIZE / GRID
AXIS = (np.arange(GRID) + 0.5) * CELL - SIZE / 2
EAST, NORTH = np.meshgrid(AXIS, AXIS)
EAST = EAST.astype(np.float32)
NORTH = NORTH.astype(np.float32)
# The same dice every time, so that the world always comes out the same
random = np.random.default_rng(11)


def smooth(low, high, value):
    """0 up to `low`, 1 from `high` on, and a soft change between them."""
    share = np.clip((value - low) / (high - low), 0, 1)
    return share * share * (3 - 2 * share)


def noise(cell, seed, octaves=1, rough=0.5):
    """A map of soft random hills about `cell` metres wide, with finer ones on top."""
    sum_ = np.zeros((GRID, GRID), np.float32)
    strength = 1
    total = 0
    for octave in range(octaves):
        grid = np.random.default_rng(seed * 97 + octave).standard_normal(
            (int(np.ceil(SIZE / cell)) + 5,) * 2
        ).astype(np.float32)
        at = np.arange(GRID) * CELL / cell + 2
        sum_ += (
            strength
            * ndimage.map_coordinates(grid, np.meshgrid(at, at, indexing='ij'), order=3, mode='nearest')
        )
        total += strength * strength
        strength *= rough
        cell /= 2.03
    return sum_ / np.sqrt(total) * 1.15


def path(points, step=0.25):
    """A smooth line through a few points, as one point every `step` metres."""
    points = np.array(points, float)
    curve, _ = splprep(points.T, s=0, k=3)
    fine = np.array(splev(np.linspace(0, 1, 4000), curve)).T
    length = np.r_[0, np.cumsum(np.hypot(*np.diff(fine, axis=0).T))]
    along = np.arange(0, length[-1], step)
    return np.stack([np.interp(along, length, fine[:, 0]), np.interp(along, length, fine[:, 1])], 1), along


def nearest_on(line):
    """For every cell: the distance to a line, and which point of it is closest."""
    free = np.ones((GRID, GRID), bool)
    cells = ((line + SIZE / 2) / CELL).astype(int).clip(0, GRID - 1)
    free[cells[:, 1], cells[:, 0]] = False
    owner = np.zeros((GRID, GRID), np.int32)
    owner[cells[:, 1], cells[:, 0]] = np.arange(len(line))
    unused, nearest = ndimage.distance_transform_edt(free, return_indices=True)
    point = owner[nearest[0], nearest[1]]
    return np.hypot(EAST - line[point, 0], NORTH - line[point, 1]).astype(np.float32), point


def value_at(map_, x, y):
    """Reads a map at any place."""
    result = ndimage.map_coordinates(
        map_,
        [
            (np.atleast_1d(np.asarray(y, float)) + SIZE / 2) / CELL - 0.5,
            (np.atleast_1d(np.asarray(x, float)) + SIZE / 2) / CELL - 0.5
        ],
        order=1, mode='nearest'
    )
    return result if np.ndim(x) else result[0]


# --- Land
shoreline = (
    -60 + 7 * np.sin(NORTH / 52 + 0.8) + 3.5 * np.sin(NORTH / 21 + 2) - 105 * smooth(120, 215, NORTH)
    - 70 * smooth(150, 235, -NORTH)
)
hills40 = noise(40, 1, 3)
lumps9 = noise(9, 2, 3)
bumps2 = noise(2.2, 3, 3)
hills120 = noise(120, 4, 2)
inland = EAST - shoreline
beach = (
    np.where(inland < 0, np.maximum(-9, inland * 0.030), inland * 0.026) + 0.55 * smooth(34, 46, inland)
    + 0.05 * noise(7, 5, 2) * smooth(-5, 5, inland)
    + 0.035 * np.sin(inland * 1.1 + 2 * noise(14, 6)) * smooth(-20, 2, inland) * (1 - smooth(22, 34, inland))
)

# --- The bluff: where it begins, how steeply it rises, and the forest floor on top
bluff_foot = 50 + 5 * hills40 + 1.5 * lumps9
rise = smooth(0, 1, (inland - bluff_foot) / (21 + 5 * noise(60, 7)))
plateau = (
    14.5 + 1.5 * hills40 + 0.35 * lumps9 + 1.6 * hills120 + 0.032 * np.maximum(0, EAST - 10)
    + 6 * smooth(150, 250, EAST)
)
land = beach * (1 - rise) + plateau * rise

# --- The creek runs from the hills in the east down to the sea, and cuts its valley
creek, creek_along = path(
    [
        (255, 96), (205, 70), (168, 66), (136, 44), (112, 46), (88, 36), (66, 30), (46, 18), (28, 12),
        (12, 2), (-2, -6), (-16, -8), (-30, -14), (-46, -15), (-66, -20), (-90, -24)
    ]
)
to_creek, creek_point = nearest_on(creek)
bed_line = np.interp(
    creek_along, [0, 60, 130, 170, 200, 225, 245, 262, 290, 400],
    [19, 16.3, 13.4, 10.6, 7.6, 4.7, 3.0, 1.95, 1.2, -1.6]
)
bed_line = np.minimum.accumulate(
    bed_line + 0.10 * np.sin(creek_along * 0.9) * np.exp(-((creek_along - 150) / 90) ** 2)
)
bed = bed_line[creek_point].astype(np.float32)
bank_line = 0.75 + 0.35 * np.sin(creek_along * 0.21) + 0.25 * np.sin(creek_along * 0.53 + 1)
half_width = bank_line[creek_point].astype(np.float32)
beside = np.maximum(0, to_creek - half_width - 1.2)
valley = (
    bed + 0.42 * np.clip(to_creek - half_width, 0, 1.2) * (0.6 + 0.4 * smooth(0, 1, rise))
    + beside * (0.34 + 0.30 * rise) + beside ** 2 * 0.006
)
valley += 0.35 * lumps9 * smooth(1, 6, to_creek)
softness = 2.2 * rise + 0.25
share = np.clip(0.5 + 0.5 * (land - valley) / softness, 0, 1)
land = land * (1 - share) + valley * share - softness * share * (1 - share)
smoothed = ndimage.gaussian_filter(land, 1.6 / CELL)
weight = smooth(1.0, 4.5, to_creek - half_width) * smooth(0, 0.4, share)
land = land * (1 - weight) + smoothed * weight
smoothed = ndimage.gaussian_filter(land, 3.2 / CELL)
weight = smooth(5, 11, to_creek - half_width) * smooth(0, 0.4, share)
land = land * (1 - weight) + smoothed * weight
land += (0.10 * bumps2 + 0.16 * noise(4.5, 8, 2) * smooth(1.5, 4, to_creek)) * rise

# --- Two trails, given by a few points each. They are cut into the slopes and trodden down
TRAIL_POINTS = [
    [
        (152, -34), (137, -22), (124, -27), (112, -39), (98, -36), (87, -22), (80, -6), (73, 8), (64, 19),
        (56, 28), (50, 38), (40, 42), (30, 36), (22, 27), (12, 23), (3, 16), (-6, 11), (-16, 8), (-24, 3)
    ],
    [
        (98, -36), (88, -46), (74, -54), (58, -61), (42, -62), (28, -54), (18, -46), (10, -40), (16, -30),
        (30, -23), (44, -20), (58, -16), (70, -10), (80, -6)
    ]
]
trails = [path(points) for points in TRAIL_POINTS]
smooth_land = ndimage.gaussian_filter(land, 3 / CELL)
to_trail = np.full((GRID, GRID), 1e3, np.float32)
trail_height = land.copy()
unused = np.zeros((GRID, GRID), np.float32)
for number, (line, along) in enumerate(trails):
    height = value_at(smooth_land, line[:, 0], line[:, 1])
    if number == 0:
        low = value_at(ndimage.gaussian_filter(land, 0.8 / CELL), line[:, 0], line[:, 1])
        near_end = smooth(along[-1] - 16, along[-1] - 4, along)
        height = height * (1 - near_end) + low * near_end
    height = ndimage.gaussian_filter1d(height, 14)
    limit = 0.21 * 0.25
    # Keep it walkable: no steeper than about 1 in 5
    for _ in range(3):
        for i in range(1, len(height)):
            height[i] = np.clip(height[i], height[i - 1] - limit, height[i - 1] + limit)
        for i in range(len(height) - 2, -1, -1):
            height[i] = np.clip(height[i], height[i + 1] - limit, height[i + 1] + limit)
    if number == 1:
        height = (
            height
            + (
                np.interp(0, along, value_at(trail_height, line[:, 0], line[:, 1])) - height[0]
            ) * np.exp(-along / 6)
            + (
                value_at(trail_height, line[-1:, 0], line[-1:, 1])[0] - height[-1]
            ) * np.exp(-(along[-1] - along) / 6)
        )
    # Come down to the creek gently on both sides, instead of along the top of its banks
    if number == 0:
        ford_at = int(np.argmin(value_at(to_creek, line[:, 0], line[:, 1])))
        ford_height = (
            bed_line[int(np.argmin(np.hypot(creek[:, 0] - line[ford_at, 0], creek[:, 1] - line[ford_at, 1])))]
            + 0.10
        )
        height = np.minimum(height, ford_height + 0.33 * np.maximum(0, np.abs(along - along[ford_at]) - 1.5))
    height = ndimage.gaussian_filter1d(height, 5)
    distance, point = nearest_on(line)
    closer = distance < to_trail
    trail_height = np.where(closer, height[point], trail_height)
    to_trail = np.where(closer, distance, to_trail)
ford = smooth(3.2, 0.9, to_creek)
cut = np.clip(land - trail_height, 0, 6)
weight = 1 - smooth(0.75 + 0.10 * cut, 3.4 + 1.2 * np.abs(lumps9) + 1.35 * cut, to_trail)
weight *= (1 - 0.9 * ford) * smooth(-11, 1.5, inland - bluff_foot)
land = land * (1 - weight) + trail_height * weight
trail_width = 0.50 + 0.13 * noise(3, 9, 2)
land -= 0.055 * (1 - smooth(trail_width * 0.5, trail_width + 0.25, to_trail)) * rise * (1 - ford)
land += 0.05 * np.exp(-((to_trail - trail_width - 0.35) / 0.22) ** 2) * rise * (1 - ford)
# Where something may stand (kept for later)
can_stand = ~((to_trail < 1.2) | (to_creek < 1.6))
slope_y, slope_x = np.gradient(land, CELL)
slope = np.hypot(slope_x, slope_y)
# Creek water: sits a little above its bed, falls in small steps
water_line = ndimage.gaussian_filter1d(
    np.minimum(
        bed_line + 0.09, value_at(ndimage.gaussian_filter(land, 0.3 / CELL), creek[:, 0], creek[:, 1]) + 0.10
    ),
    2
)
water_line = np.minimum.accumulate(water_line)
downstream = np.gradient(creek, axis=0)
downstream /= np.linalg.norm(downstream, axis=1, keepdims=True)
across = np.stack([-downstream[:, 1], downstream[:, 0]], 1)
first = np.argmin(np.hypot(creek[:, 0] - 190, creek[:, 1] - 68))
last = np.argmin(np.abs(value_at(shoreline, creek[:, 0], creek[:, 1]) - creek[:, 0] - 1))
creek_points = []
for number in range(first, last, 2):
    widening = smooth(262, 285, creek_along[number])
    half = bank_line[number] + 0.35 + 1.1 * widening
    for a in np.linspace(-1, 1, 9):
        place = creek[number] + across[number] * a * half
        creek_points.append(
            (
                place[0], place[1], water_line[number], a * half, creek_along[number],
                np.hypot(*np.gradient(water_line, creek_along)[number:number + 1], 0), downstream[number, 0],
                downstream[number, 1]
            )
        )
np.array(creek_points, np.float32).tofile(OUT + '/creek.bin')

# --- What the ground is made of
moist = np.clip(
    0.5 + 0.32 * noise(17, 12, 3) + 0.35 * (1 - smooth(2, 14, to_creek)) - 0.15 * smooth(0.25, 0.7, slope), 0,
    1
)
is_land = smooth(-3, 4, inland - bluff_foot + 1.2 * bumps2)
is_trail = 1 - smooth(trail_width * 0.75, trail_width + 0.22 + 0.12 * bumps2, to_trail)
past_foot = inland - bluff_foot
moss = (
    is_land
    * smooth(
        0.42, 0.66,
        moist + 0.10 * bumps2 + 0.10 * smooth(0.3, 0.8, slope) + 0.35 * smooth(1, 4, past_foot) * (
            1 - smooth(14, 20, past_foot)
        )
    ) * (1 - is_trail)
)
litter = is_land * (1 - is_trail) * (1 - moss)
trail = is_trail * is_land
mud = is_land * np.clip(smooth(2.6, 1.0, to_creek - half_width) * 0.8, 0, 1)
cobble = smooth(1.25, 0.4, to_creek - half_width + 0.2 * bumps2) * (1 - 0.75 * (1 - smooth(4, 10, inland)))
sand = (1 - is_land) * (1 - cobble)
shingle = (
    (1 - is_land)
    * np.clip(
        smooth(37, 43, inland + 2 * lumps9) * smooth(0.2, 1, lumps9 + 0.6) + smooth(
            0.9, 1.6, hills40 + 0.4 * lumps9
        ) * smooth(8, 16, inland) * (1 - smooth(26, 33, inland)) * 0.9,
        0, 1
    )
)
sand = sand * (1 - shingle)
rocky = np.clip(is_land * smooth(1.15, 1.8, slope + 0.25 * lumps9), 0, 1)
GROUNDS = [
    litter * (1 - rocky), moss * (1 - 0.75 * rocky), trail * (1 - mud), mud * (1 - cobble), sand,
    shingle * (1 - cobble), cobble, rocky * 0.95
]
total = sum(GROUNDS) + 1e-6
GROUNDS = [np.clip(ground / total * 255, 0, 255).astype(np.uint8) for ground in GROUNDS]
np.dstack(GROUNDS[:4]).tofile(OUT + '/splat0.bin')
np.dstack(GROUNDS[4:]).tofile(OUT + '/splat1.bin')

# --- Planting
placed = []
trunks = []
# Where trunks, logs and rocks already stand
taken = np.zeros((GRID, GRID), bool)


def ground_normal(x, y):
    """Which way is up from the ground here."""
    return np.stack([-value_at(slope_x, x, y), -value_at(slope_y, x, y), np.ones(len(np.atleast_1d(x)))], 1)


def turn_to(yaw, normal, follow):
    """Turns by `yaw`, then leans with the ground as much as `follow` says. As quaternions."""
    up = normal * np.array([follow, follow, 1])
    up /= np.linalg.norm(up, axis=1, keepdims=True)
    height = up[:, 2]
    tilt = np.stack([-up[:, 1], up[:, 0], np.zeros(len(up)), 1 + height], 1)
    tilt /= np.linalg.norm(tilt, axis=1, keepdims=True)
    spin = np.stack([np.zeros(len(up)), np.zeros(len(up)), np.sin(yaw / 2), np.cos(yaw / 2)], 1)
    x1, y1, z1, w1 = tilt.T
    x2, y2, z2, w2 = spin.T
    return np.stack(
        [
            w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2, w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
            w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2, w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2
        ],
        1
    )


def add(name, x, y, size, yaw=None, follow=0.6, sink=0.0, height=None, tint=None, flag=0, turn=None):
    """Places things of one or several kinds."""
    x = np.atleast_1d(np.asarray(x, float))
    y = np.atleast_1d(np.asarray(y, float))
    count = len(x)
    if not count:
        return
    size = np.broadcast_to(size, count).astype(float)
    yaw = random.uniform(0, 6.283, count) if yaw is None else np.broadcast_to(yaw, count)
    heights = (value_at(land, x, y) if height is None else np.broadcast_to(height, count)) - sink * size
    turn = turn_to(yaw, ground_normal(x, y), follow) if turn is None else turn
    names = np.broadcast_to(name, count)
    rows = np.zeros(
        count,
        dtype=[('p', '<f4', 3), ('s', '<f4'), ('q', '<i2', 4), ('t', '<u2'), ('f', '<u2'), ('r', '<f4')]
    )
    rows['p'] = np.stack([x, y, heights], 1)
    rows['s'] = size
    rows['q'] = np.round(turn * 32767)
    rows['t'] = [TYPE_NUMBER[name] for name in names]
    rows['f'] = flag
    rows['r'] = random.random(count) if tint is None else tint
    placed.append(rows)
    return rows


def scatter(cell, chance, jitter=0.95):
    """One try in every cell, kept with a chance read from a map."""
    grid = np.arange(-SIZE / 2 + 1, SIZE / 2 - 1, cell)
    at_x, at_y = np.meshgrid(grid, grid)
    at_x = at_x.ravel() + random.random(at_x.size) * cell * jitter
    at_y = at_y.ravel() + random.random(at_y.size) * cell * jitter
    chosen = random.random(at_x.size) < value_at(chance.astype(np.float32), at_x, at_y)
    return at_x[chosen], at_y[chosen]


def block(x, y, radius):
    """Marks round spots as taken."""
    for at_x, at_y, reach in zip(
        np.atleast_1d(x), np.atleast_1d(y), np.broadcast_to(radius, np.atleast_1d(x).shape)
    ):
        column, row = int((at_x + SIZE / 2) / CELL), int((at_y + SIZE / 2) / CELL)
        span = int(reach / CELL) + 1
        y0, y1, x0, x1 = max(0, row - span), min(GRID, row + span + 1), max(0, column - span), min(
            GRID, column + span + 1
        )
        taken[y0:y1, x0:x1] |= (EAST[y0:y1, x0:x1] - at_x) ** 2 + (
            NORTH[y0:y1, x0:x1] - at_y
        ) ** 2 < reach * reach


def keep_apart(x, y, radius, clear):
    """Drops those that stand too close together, the smaller ones first. Returns the numbers of the rest."""
    from scipy.spatial import cKDTree
    keep = []
    tree = cKDTree(np.c_[x, y])
    dropped = np.zeros(len(x), bool)
    for number in np.argsort(-radius):
        if dropped[number]:
            continue
        keep.append(number)
        close = tree.query_ball_point((x[number], y[number]), radius[number] + clear)
        dropped[[other for other in close if other != number]] = True
    return np.array(keep, int)


# --- Where there is forest, its windy edge, and the face of the bluff
forest = smooth(13, 20, past_foot) * (slope < 1.1)
forest_edge = smooth(4.5, 8, past_foot) * (1 - smooth(24, 33, past_foot))
bluff_face = smooth(1.0, 3.5, past_foot) * (1 - smooth(15, 21, past_foot))
# Giants, ordinary trees, young ones
tree_x, tree_y = scatter(
    3.1,
    np.where(
        (to_trail > 1.45) & (to_creek - half_width > 1.3) & (past_foot > 6.5), 0.62 + 0.3 * forest_edge, 0
    )
)
is_edge = value_at(forest_edge, tree_x, tree_y)
coastal = value_at(smooth(90, 20, EAST) + 0.25 * hills40, tree_x, tree_y)
dice = random.random(len(tree_x))
kinds = np.where(
    dice < 0.16, 'spruceA',
    np.where(
        dice < 0.46, np.where(random.random(len(tree_x)) < coastal, 'spruceB', 'hemlockA'),
        np.where(dice < 0.74, 'hemlockA', 'hemlockB')
    )
)
kinds = np.where(random.random(len(tree_x)) < is_edge * 0.85, np.where(dice < 0.45, 'edgeA', 'edgeB'), kinds)
trunk_radius = dict(spruceA=0.92, spruceB=0.58, hemlockA=0.44, hemlockB=0.25, edgeA=0.40, edgeB=0.27)
radii = np.array([trunk_radius[kind] for kind in kinds])
room = dict(spruceA=5.2, spruceB=3.3, hemlockA=2.7, hemlockB=1.8, edgeA=2.7, edgeB=1.9)
kept = keep_apart(tree_x, tree_y, np.array([room[kind] for kind in kinds]), 0)
trail_away = value_at(to_trail, tree_x, tree_y)
kept = kept[trail_away[kept] > radii[kept] * 1.9 + 0.75]
x, y, kinds, radii = tree_x[kept], tree_y[kept], kinds[kept], radii[kept]
sizes = random.uniform(0.82, 1.18, len(kept))
unused_lean = np.where(np.char.startswith(kinds.astype(str), 'edge'), 0.0, 1)
yaws = np.where(
    np.char.startswith(kinds.astype(str), 'edge'), random.uniform(-0.5, 0.5, len(kept)),
    random.uniform(0, 6.283, len(kept))
)
add(kinds, x, y, sizes, yaws, 0.06, 0.10)
block(x, y, radii * sizes * 1.35 + 0.05)
trunks = np.stack([x, y, value_at(land, x, y), radii * sizes], 1)
np.savez(os.path.join(HERE, '..', 'work', 'trunks.npz'), x=x, y=y, n=kinds, s=sizes)
print('trees', len(x))

# --- Young trees, from tall to tiny
for name, cell, chance, clear in (
    ('young3', 7, 0.30, 2.4), ('young2', 4.6, 0.42, 1.5), ('young1', 3.2, 0.34, 1.0),
    ('young0', 2.0, 0.22, 0.8)
):
    likely = (
        forest * (
            0.25 + 0.9 * smooth(0.1, 0.9, noise(24, 20) + 0.5)
        ) * ~taken * (to_trail > clear) * (to_creek - half_width > 0.8)
        + (forest_edge * 0.7 + bluff_face * 0.6) * ~taken * (to_trail > clear)
    )
    x, y = scatter(cell, chance * likely)
    add(name, x, y, random.uniform(0.7, 1.25, len(x)), follow=0.1)


# Fallen logs, stumps, roots, stones
def lay_down(name, x, y, size, yaw, sink, flag=0, tint=None):
    """Lays a log on the ground so that both its ends touch."""
    kind = TYPES[TYPE_NUMBER[name]]
    half = (kind['hi'][0] - kind['lo'][0]) * size / 2 * 0.8
    cos_, sin_ = np.cos(yaw), np.sin(yaw)
    height_a, height_b = value_at(
        soft_land, x - cos_ * half, y - sin_ * half
    ), value_at(soft_land, x + cos_ * half, y + sin_ * half)
    pitch = np.arctan2(height_b - height_a, 2 * half)
    height = max((height_a + height_b) / 2, float(value_at(soft_land, x, y)))
    half_pitch = -pitch / 2
    turn = np.array([0, 0, np.sin(yaw / 2), np.cos(yaw / 2)])
    tilt = np.array([0, np.sin(half_pitch), 0, np.cos(half_pitch)])
    x1, y1, z1, w1 = turn
    x2, y2, z2, w2 = tilt
    both = np.array(
        [
            [
                w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2, w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
                w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2, w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2
            ]
        ]
    )
    add(name, x, y, size, height=float(height) - sink * size, turn=both, flag=flag, tint=tint)
    for share in np.linspace(-1, 1, 9):
        block(
            x + cos_ * half * share * 1.15, y + sin_ * half * share * 1.15,
            (kind['hi'][1] - kind['lo'][1]) * size * 0.42
        )
    return height, pitch


soft_land = ndimage.gaussian_filter(land, 0.35 / CELL)
x, y = scatter(
    9, np.where((to_trail > 2.6) & (to_creek - half_width > 0.6) & (past_foot > 14) & (slope < 0.6), 0.55, 0)
)
logs = []
for at_x, at_y in zip(x, y):
    is_big = random.random() < 0.55
    name = 'logB' if is_big else 'logA'
    size = random.uniform(0.9, 1.9) if is_big else random.uniform(1.6, 3.4)
    yaw = random.uniform(0, 6.283)
    height, pitch = lay_down(name, at_x, at_y, size, yaw, 0.12 if is_big else 0.05, 1)
    logs.append((at_x, at_y, yaw, size, is_big))
for at_x, at_y, yaw, size in [
    (91.5, -19.6, 0.6, 1.5), (76.2, 1.6, 2.2, 1.25), (118, -29.6, 1.9, 1.6), (33.6, 40.4, 0.4, 1.7),
    (49, -65, 0.2, 1.8), (24.8, -25.4, 2.5, 1.4), (64.5, -62.3, 2.9, 1.5)
]:
    lay_down('logB', at_x, at_y, size, yaw, 0.14, 1)
    logs.append((at_x, at_y, yaw, size, True))
x, y = scatter(
    11, np.where((to_trail > 1.7) & (to_creek - half_width > 0.7) & (past_foot > 14) & ~taken, 0.5, 0)
)
sizes = random.uniform(1.1, 2.3, len(x))
add(np.where(random.random(len(x)) < 0.5, 'stumpA', 'stumpB'), x, y, sizes, follow=0.5, flag=1)
block(x, y, 0.5 * sizes)
stumps = np.stack([x, y, sizes], 1)
near_trail = smooth(2.6, 0.6, to_trail) * rise
x, y = scatter(1.5, np.where(~taken, 0.09 * near_trail * (1 - ford), 0))
add(
    random.choice(['rootsA', 'rootsB', 'rootC', 'rootDa', 'rootDf', 'rootDd'], len(x)), x, y,
    random.uniform(0.7, 1.4, len(x)), follow=1, sink=0.02, flag=1
)
thick = trunks[(trunks[:, 3] > 0.36) & (value_at(to_trail, trunks[:, 0], trunks[:, 1]) < 14)]
for at_x, at_y, height, radius in thick:
    for number in range(int(random.integers(1, 4))):
        yaw = random.uniform(0, 6.283)
        add(
            random.choice(['rootsA', 'rootsB', 'rootC', 'rootDa']),
            at_x + np.cos(yaw) * (radius * 1.5 + 0.45), at_y + np.sin(yaw) * (radius * 1.5 + 0.45),
            random.uniform(0.8, 1.5), yaw=yaw, follow=1, sink=0.035, flag=1
        )

# --- Stones in and along the creek, and a few in the forest
STONES = ['rockB%d' % i for i in range(7)]
ROCKS = ['rockA%d' % i for i in range(6)]
x, y = scatter(
    1.15,
    np.where(
        to_creek < half_width + 1.5,
        0.42 * smooth(
            1.6, 0.1, np.abs(to_creek - half_width - 0.15)
        ) * (inland > 6) + 0.16 * (to_creek < half_width) * (inland > 10),
        0
    ) * (to_trail > 0.9)
)
add(
    random.choice(STONES, len(x)), x, y, random.uniform(0.22, 0.85, len(x)) ** 1.2, follow=0.7, sink=0.12,
    flag=1
)
block(x, y, 0.3)
x, y = scatter(
    8, np.where((past_foot > 8) & ~taken & (to_trail > 1.5) & (to_creek - half_width > 1), 0.32, 0)
)
sizes = random.uniform(0.4, 1.15, len(x))
add(random.choice(ROCKS + STONES, len(x)), x, y, sizes, follow=0.7, sink=0.14, flag=1)
block(x, y, 0.8 * sizes)
# Stepping stones where the trail meets the creek
ford_x, ford_y = creek[np.argmin(np.hypot(creek[:, 0] - 59, creek[:, 1] - 25))]
line = trails[0][0]
wet_part = line[value_at(to_creek, line[:, 0], line[:, 1]) < 1.9]
for number in range(0, len(wet_part), 3):
    add(
        'rockB%d' % (number % 7), wet_part[number, 0] + random.uniform(-0.1, 0.1),
        wet_part[number, 1] + random.uniform(-0.1, 0.1), random.uniform(0.27, 0.36),
        height=value_at(soft_land, wet_part[number:number + 1, 0], wet_part[number:number + 1, 1]) + 0.0,
        follow=0, sink=0.10, flag=1
    )
# Understory
free = ~taken
patches = noise(13, 31, 3)
small_patches = noise(6, 32, 2)
off_trail = smooth(0.95, 1.35, to_trail - trail_width + 0.12 * bumps2)
trail_bank = smooth(1.0, 2.2, to_trail) * (1 - smooth(3.5, 8, to_trail))
near_water = 1 - smooth(1.5, 9, to_creek)
fern_chance = (
    free * off_trail * forest * (to_creek - half_width > 0.35)
    * np.clip(
        0.20 + 0.55 * smooth(
            -0.2, 0.9, patches
        ) + 0.45 * trail_bank + 0.5 * near_water + 0.35 * (slope > 0.45),
        0, 0.92
    )
)
x, y = scatter(1.02, fern_chance)
dice = random.random(len(x))
add(
    np.where(dice < 0.36, 'fern0', np.where(dice < 0.62, 'fern1', np.where(dice < 0.84, 'fern3', 'fern2'))),
    x, y, random.uniform(0.78, 1.38, len(x)), follow=0.55
)
has_fern = np.zeros_like(taken)
cells = ((np.c_[x, y] + SIZE / 2) / CELL).astype(int)
has_fern[cells[:, 1], cells[:, 0]] = True
has_fern = ndimage.binary_dilation(has_fern, iterations=2)
print('ferns', len(x))
bush_ground = ~taken & (to_trail - trail_width > 0.55) & (to_creek - half_width > 0.6)
salal_chance = (
    bush_ground
    * np.clip(
        forest * (
            0.10 + 0.75 * smooth(0.25, 1.1, -patches + 0.35 * small_patches)
        ) + forest_edge * 0.95 + bluff_face * 1.1 + 0.35 * trail_bank * smooth(-0.4, 0.6, small_patches),
        0, 0.97
    ) * (slope < 2.2)
)
x, y = scatter(0.74, salal_chance * ~has_fern)
dice = random.random(len(x))
add(
    np.where(dice < 0.42, 'salal0', np.where(dice < 0.72, 'salal1', 'salal2')), x, y,
    random.uniform(0.75, 1.3, len(x)), follow=0.4
)
print('salal', len(x))
huckle_chance = bush_ground * forest * np.clip(0.06 + 0.35 * smooth(0.4, 1.2, small_patches), 0, 1)
x, y = scatter(2.1, huckle_chance)
add(
    np.where(random.random(len(x)) < 0.6, 'huckle0', 'huckle1'), x, y, random.uniform(0.7, 1.4, len(x)),
    follow=0.2
)
berry_chance = (
    bush_ground
    * np.clip(0.55 * near_water * smooth(4, 10, past_foot) + 0.65 * bluff_face + 0.08 * forest, 0, 1)
    * (to_trail > 1.5)
)
x, y = scatter(1.35, berry_chance)
add(
    np.where(random.random(len(x)) < 0.6, 'berry0', 'berry1'), x, y, random.uniform(0.75, 1.3, len(x)),
    follow=0.2
)
deerfern_chance = (
    free * off_trail * smooth(6, 12, past_foot) * np.clip(0.12 + 0.5 * near_water + 0.3 * trail_bank, 0, 1)
    * (to_creek - half_width > 0.2)
)
x, y = scatter(0.95, deerfern_chance * 0.55)
add(
    np.where(random.random(len(x)) < 0.5, 'deerfern0', 'deerfern1'), x, y, random.uniform(0.7, 1.25, len(x)),
    follow=0.6
)


# Little gardens on stumps and logs
def land_at(at_x, at_y):
    """The height of the land at one place."""
    return value_at(land, [at_x], [at_y])[0]


for at_x, at_y, size in stumps:
    for number in range(int(random.integers(2, 5))):
        yaw = random.uniform(0, 6.283)
        away = random.uniform(0, 0.35) * size
        add(
            random.choice(['huckle0', 'salal2', 'deerfern1', 'young0', 'deerfern0', 'fern3']),
            at_x + np.cos(yaw) * away, at_y + np.sin(yaw) * away, random.uniform(0.55, 0.95), follow=0,
            height=land_at(at_x, at_y) + 0.20 * size, flag=2
        )
for at_x, at_y, yaw, size, is_big in logs:
    for number in range(int(random.integers(2, 6) * size)):
        off = random.uniform(-1.3, 1.3) * size
        add(
            random.choice(['deerfern0', 'young0', 'deerfern1', 'huckle0', 'fern3']), at_x + np.cos(yaw) * off,
            at_y + np.sin(yaw) * off, random.uniform(0.5, 0.85), follow=0,
            height=land_at(
                at_x + np.cos(yaw) * off, at_y + np.sin(yaw) * off
            ) + (0.42 if is_big else 0.16) * size,
            flag=2
        )


# Beach: a tangle of bleached drift logs along the top, root wads, stones, cliffs, stacks
def shore_x(y):
    """How far east the waterline is, at this y."""
    return float(np.interp(y, AXIS, shoreline[:, 0]))


for attempt in range(400):
    at_y = random.uniform(-150, 150)
    up_beach = random.normal(43.5, 3.0) if attempt < 290 else random.uniform(24, 42)
    at_x = shore_x(at_y) + up_beach
    if np.interp(0, [0], [0]) + value_at(
        to_creek, [at_x], [at_y]
    )[0] < 3.4 or value_at(to_trail, [at_x], [at_y])[0] < 1.7 or value_at(
        past_foot, [at_x], [at_y]
    )[0] > 7:
        continue
    is_big = random.random() < 0.62
    size = random.uniform(1.0, 2.1) if is_big else random.uniform(1.8, 4.4)
    yaw = np.pi / 2 + random.normal(0, 0.42) if random.random() < 0.78 else random.uniform(0, 3.14)
    lay_down('logB' if is_big else 'logA', at_x, at_y, size, yaw, 0.10 if is_big else 0.02, 4)
for at_y in random.uniform(-140, 140, 30):
    at_x = shore_x(at_y) + random.uniform(30, 46)
    if value_at(to_creek, [at_x], [at_y])[0] > 4 and value_at(to_trail, [at_x], [at_y])[0] > 2.5:
        size = random.uniform(0.7, 1.35)
        add('rootwad', at_x, at_y, size, follow=0.5, sink=0.1, flag=4)
        block(at_x, at_y, 1.3 * size)
x, y = scatter(1.7, np.where((inland > 30) & (past_foot < 3) & (to_creek > 2.5) & (to_trail > 0.8), 0.16, 0))
add(
    random.choice(['twig0', 'twig1', 'twig2', 'rootC'], len(x)), x, y, random.uniform(0.7, 1.9, len(x)),
    follow=1, flag=4
)
for at_y in (-88, -61, 38, 71, 96, -118, 122):
    at_x = shore_x(at_y) + random.uniform(4, 20)
    add(
        'shorerocks' if random.random() < 0.6 else 'sandrocks', at_x, at_y, random.uniform(0.9, 1.35),
        follow=1, sink=0.03, flag=8
    )
x, y = scatter(
    6,
    np.where(
        (inland > -12) & (inland < 26) & (np.abs(to_creek) > 4) & (to_trail > 4),
        0.10 * smooth(0.2, 1.2, hills40 + 0.5 * lumps9), 0
    )
)
sizes = random.uniform(0.35, 1.5, len(x)) ** 1.3
add(random.choice(ROCKS + ['boulder'] + STONES, len(x)), x, y, sizes, follow=0.4, sink=0.2, flag=8)
for number, place in json.load(open(os.path.join(HERE, '..', 'work', 'cliffs.json'))).items():
    add('cliff' + number, place[0], place[1], 1.0, yaw=0.0, follow=0, height=place[2], flag=8)
SEA_STACKS = [
    ('stack0', -134, 46, 1.0), ('stack1', -119, 64, 1.0), ('stack2', -106, 57, 1.05),
    ('stack1', -162, -24, 1.25), ('stack2', -150, -12, 1.3), ('stack3', -101, 71, 1.2),
    ('stack4', -205, 98, 1.15), ('stack3', -88, -66, 1.25), ('stack2', -97, -74, 1.2),
    ('stack0', -176, -96, 1.1), ('stack3', -71, -59, 0.8), ('stack3', -144, -32, 1.0),
    ('stack1', -188, 72, 0.9), ('stack4', -238, -170, 1.3), ('stack3', -79, 84, 0.9)
]
for name, at_x, at_y, size in SEA_STACKS:
    foot = min(0.0, float(land_at(at_x, at_y)))
    kind = TYPES[TYPE_NUMBER[name]]
    add(name, at_x, at_y, size, height=foot * 0.5, follow=0, flag=8)
    top = (kind['hi'][2] - 1.2) * size + foot * 0.5
    radius = min(kind['hi'][0], kind['hi'][1]) * size * 0.42
    if name == 'stack3':
        continue
    for number in range({'stack0': 17, 'stack1': 8, 'stack2': 3, 'stack4': 44}[name]):
        yaw = random.uniform(0, 6.283)
        away = radius * np.sqrt(random.random()) * 0.85
        add(
            random.choice(['edgeB', 'edgeA', 'young3', 'young2', 'young3']), at_x + np.cos(yaw) * away,
            at_y + np.sin(yaw) * away,
            random.uniform(0.38, 0.62) if name != 'stack4' else random.uniform(0.5, 0.8),
            yaw=random.uniform(-0.5, 0.5), height=top - 1.3 * size - 0.7 * (away / radius) ** 2, follow=0
        )
    for number in range({'stack0': 60, 'stack1': 26, 'stack2': 12, 'stack4': 130}[name]):
        yaw = random.uniform(0, 6.283)
        away = radius * np.sqrt(random.random()) * 1.05
        add(
            random.choice(['salal1', 'berry0', 'huckle1']), at_x + np.cos(yaw) * away,
            at_y + np.sin(yaw) * away, random.uniform(1.2, 2.2),
            height=top - 1.35 * size - 0.9 * (away / radius) ** 2, follow=0
        )

# --- Let everything come to rest, then write it down
import settle
np.save(os.path.join(HERE, '..', 'work', 'Z.npy'), land)
things = np.concatenate(placed)
np.save(os.path.join(HERE, '..', 'work', 'laid.npy'), things)
np.save(os.path.join(HERE, '..', 'work', 'td.npy'), to_trail)
things = settle.run(things, land, OUT, to_trail)
order = np.argsort(things['p'][:, 1] // 16 * 64 + things['p'][:, 0] // 16, kind='stable')
things = things[order]
things.tofile(OUT + '/instances.bin')
np.save(os.path.join(HERE, '..', 'work', 'Z.npy'), land)
land.astype('<f4').tofile(OUT + '/height.bin')

# --- How thick the leaves are everywhere (for light under the trees)
LEAF_CELL = 2.0
grid_x, grid_y, grid_z = -160.0, -160.0, -4.0
grid_count = (160, 160, 40)
leaves = np.zeros(grid_count, np.float32)
crowns = dict(
    spruceA=(50, 15, 5.6, 0.9), spruceB=(44, 12.5, 4.7, 0.9), hemlockA=(39, 10, 4.7, 0.95),
    hemlockB=(27, 7.5, 3.4, 0.9), edgeA=(21, 1.8, 5.2, 1.3), edgeB=(14, 0.9, 3.9, 1.3),
    young3=(6.2, 0.4, 2.1, 1.1), young2=(3.6, 0.3, 1.35, 1.0)
)
cell_z = grid_z + (np.arange(grid_count[2]) + 0.5) * LEAF_CELL
for name, (height, crown_start, reach, density) in crowns.items():
    these = things[things['t'] == TYPE_NUMBER[name]]
    for place, size in zip(these['p'], these['s']):
        column, row = (place[0] - grid_x) / LEAF_CELL, (place[1] - grid_y) / LEAF_CELL
        span = int(reach * size / LEAF_CELL) + 2
        x0, x1, y0, y1 = int(max(0, column - span)), int(
            min(grid_count[0], column + span + 1)
        ), int(max(0, row - span)), int(min(grid_count[1], row + span + 1))
        if x0 >= x1 or y0 >= y1:
            continue
        off_x = grid_x + (np.arange(x0, x1) + 0.5) * LEAF_CELL - place[0]
        off_y = grid_y + (np.arange(y0, y1) + 0.5) * LEAF_CELL - place[1]
        distance = np.hypot(*np.meshgrid(off_x, off_y, indexing='ij'))[..., None]
        share = np.clip(((cell_z - place[2]) / size - crown_start) / (height - crown_start), -0.2, 1.2)
        crown_radius = (
            (
                reach * (1 - np.clip(share, 0, 1)) ** 0.72 * (
                    0.55 + 0.45 * np.minimum(1, np.clip(share, 0, 1) * 5)
                ) + 0.3
            ) * size
        )
        leaves[x0:x1, y0:y1] += (
            density * np.clip((crown_radius - distance) / LEAF_CELL + 0.5, 0, 1)
            * np.clip((share + 0.03) * 12, 0, 1) * np.clip((1.02 - share) * 12, 0, 1) * 0.11
        )
for name, height, density in (
    ('salal0', 0.6, 0.10), ('salal1', 0.9, 0.16), ('fern0', 0.6, 0.10), ('fern2', 0.8, 0.14),
    ('berry0', 1.4, 0.12)
):
    these = things[things['t'] == TYPE_NUMBER[name]]
    cells = np.floor((these['p'] - [grid_x, grid_y, grid_z]) / LEAF_CELL).astype(int)
    inside = ((cells >= 0) & (cells < np.array(grid_count))).all(1)
    np.add.at(leaves, tuple(cells[inside].T), density * 0.8)

# --- And everything the game must know besides
np.clip(leaves * 400, 0, 255).astype(np.uint8).transpose(2, 1, 0).tofile(OUT + '/leaves.bin')
json.dump(
    dict(
        n=GRID, size=SIZE, count=len(things),
        trunks=trunks[(np.abs(trunks[:, 0]) < 170) & (np.abs(trunks[:, 1]) < 170)].round(3).tolist(),
        trails=[
            np.c_[line, value_at(land, line[:, 0], line[:, 1])][::4].round(3).tolist() for (line, _) in trails
        ],
        creek=len(creek_points) // 9, shore=shoreline[:, 0][::16].round(2).tolist(),
        grid=[grid_x, grid_y, grid_z, LEAF_CELL, *grid_count]
    ),
    open(OUT + '/world.json', 'w')
)
print(
    len(things), 'things',
    {
        MESHES['types'][number]['name']: int(count)
        for (number, count) in enumerate(np.bincount(things['t'], minlength=len(TYPES))) if count
    }
)
if __name__ == '__main__' and len(sys.argv) > 1:
    # --- A map of the result, to look at
    from PIL import Image
    light = np.clip(
        0.55 + (-slope_x * 0.6 + slope_y * 0.35) / np.sqrt(1 + slope_x ** 2 + slope_y ** 2), 0.1, 1.2
    )
    ground_colors = np.array(
        [
            [0.42, 0.27, 0.14], [0.32, 0.40, 0.12], [0.62, 0.47, 0.3], [0.2, 0.13, 0.07], [0.72, 0.66, 0.52],
            [0.5, 0.45, 0.36], [0.55, 0.52, 0.5], [0.3, 0.28, 0.25]
        ]
    )
    picture = (
        sum((ground[..., None] / 255.0 * color for (ground, color) in zip(GROUNDS, ground_colors)))
        * light[..., None]
    )
    picture = np.where(
        (land < 0)[..., None], np.array([0.25, 0.38, 0.45]) * (1 + land[..., None] * 0.05), picture
    )
    picture = picture.copy()
    shown = things[things['s'] > 0]
    for name, color in (
        ('spruceA', (0.05, 0.2, 0.08)), ('spruceB', (0.05, 0.25, 0.1)), ('hemlockA', (0.1, 0.3, 0.1)),
        ('hemlockB', (0.15, 0.35, 0.1)), ('edgeA', (0.0, 0.3, 0.25)), ('edgeB', (0, 0.35, 0.3)),
        ('logB', (0.9, 0.85, 0.7)), ('logA', (0.9, 0.85, 0.7)), ('stack0', (1, 0, 0)), ('stack1', (1, 0, 0)),
        ('stack4', (1, 0, 0)), ('stack2', (1, 0, 0)), ('stack3', (1, 0.4, 0)), ('rootwad', (1, 1, 1))
    ):
        these = shown[shown['t'] == TYPE_NUMBER[name]]
        cells = ((these['p'][:, :2] + SIZE / 2) / CELL).astype(int)
        for dx in range(-2, 3):
            for dy in range(-2, 3):
                picture[(cells[:, 1] + dy).clip(0, GRID - 1), (cells[:, 0] + dx).clip(0, GRID - 1)] = color
    Image.fromarray((np.clip(picture[::-1], 0, 1) ** (1 / 1.6) * 255).astype(np.uint8)).save(sys.argv[1])
    line = trails[0][0]
    print('z on trail', [round(float(height), 1) for height in value_at(land, line[:, 0], line[:, 1])[::60]])
