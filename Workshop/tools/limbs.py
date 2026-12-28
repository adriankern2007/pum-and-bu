"""Hangs mossy limbs on the trees along the trails, and writes down everything the toys need for climbing:
the exact shape of every trunk, and where each limb runs.

Reads what world.py laid out and adds the limbs behind it (limbs from an earlier run are taken out first).
Writes instances.bin and climb.json in Game/Assets.

  python3 -I Workshop/tools/limbs.py       (after world.py)
"""

import site
import sys
import os
import json
import pickle
sys.path.append(site.getusersitepackages())
import numpy as np
from scipy.spatial import cKDTree
HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.join(HERE, '..', 'work')
ASSETS = os.path.join(HERE, '..', '..', 'Game', 'Assets')
random = np.random.default_rng(77)

# One placed thing as the game reads it (PlacedObject in Kit.swift)
THING = np.dtype([('p', '<f4', 3), ('s', '<f4'), ('q', '<i2', 4), ('t', '<u2'), ('f', '<u2'), ('r', '<f4')])
FOREST_LIMB = 1 + 128  # flags: a forest thing, and its moss grows on top
BIG_BARK = ('spruceA', 'hemlockA')  # these get limbs 0-2, the others 3-5, so the bark matches

# How high a toy may climb each kind of tree (metres, for a tree of size 1): just below where the crown gets thick
CLIMB_TO = dict(spruceA=13.2, spruceB=11.0, hemlockA=8.8, hemlockB=6.6, edgeA=5.4, edgeB=4.4)
# How many limbs each kind gets, and how high above the ground the first one is
LIMBS_EACH = dict(spruceA=5, spruceB=4, hemlockA=3, hemlockB=2, edgeA=2, edgeB=2)
FIRST_LIMB = 2.1
NEAR_TRAIL = 26  # only trees this close to a trail get limbs

LIMB_ROOT = 0.15  # so far a limb reaches into the trunk, the same as in plants.py
ANGLES = 48  # so many directions round a trunk its thickness is noted for

PLANTS = pickle.load(open(WORK + '/plants.pkl', 'rb'))
TYPES = [kind['name'] for kind in json.load(open(ASSETS + '/meshes.json'))['types']]
WORLD = json.load(open(ASSETS + '/world.json'))


# --- The trunks: rings of 73 points in plants.py, noted here as a middle and a thickness in 48 directions
def trunk_shape(name):
    rings = PLANTS[name][0][1][0]['p'][:63 * 73].reshape(63, 73, 3).astype(float)[:, :-1]
    rings = rings[(rings[:, 0, 2] > -0.8) & (rings[:, 0, 2] < CLIMB_TO[name] + 3)]
    middle = rings[:, :, :2].mean(1)
    wanted = np.arange(ANGLES) / ANGLES * 2 * np.pi
    radius = []
    for ring, center in zip(rings, middle):
        away = ring[:, :2] - center
        angle = np.arctan2(away[:, 1], away[:, 0]) % (2 * np.pi)
        order = np.argsort(angle)
        radius.append(np.interp(wanted, angle[order], np.hypot(*away.T)[order], period=2 * np.pi))
    return dict(name=name, heights=rings[:, 0, 2], middle=middle, radius=np.array(radius), top=CLIMB_TO[name])


TRUNKS = [trunk_shape(name) for name in CLIMB_TO]
TRUNK_NUMBER = {trunk['name']: number for number, trunk in enumerate(TRUNKS)}


def trunk_at(trunk, height, angle):
    """Middle and thickness of a trunk of size 1, at a height and in a direction."""
    row = np.clip(np.interp(height, trunk['heights'], np.arange(len(trunk['heights']))), 0, None)
    low = min(int(row), len(trunk['heights']) - 2)
    share = row - low
    middle = trunk['middle'][low] * (1 - share) + trunk['middle'][low + 1] * share
    steps = np.arange(ANGLES) / ANGLES * 2 * np.pi
    radius = trunk['radius'][low] * (1 - share) + trunk['radius'][low + 1] * share
    return middle, float(np.interp(angle % (2 * np.pi), steps, radius, period=2 * np.pi))


# --- The limbs: where the middle of each runs, and how thick it is there, read off its finished mesh
def limb_line(number):
    rings = PLANTS['limb%d' % number][0][1][0]['p'][:34 * 17].reshape(34, 17, 3).astype(float)[:, :-1]
    middle = rings.mean(1)
    thickness = np.linalg.norm(rings - middle[:, None], axis=2).mean(1)
    kept = [0, 5, 8, 11, 14, 17, 20, 23, 26, 29, 33]
    return middle[kept], thickness[kept]


LIMB_LINES = [limb_line(number) for number in range(6)]


def rotation(q):
    """A quaternion (x, y, z, w) as a matrix."""
    x, y, z, w = q
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]
        ]
    )


# --- The trees
things = np.fromfile(ASSETS + '/instances.bin', THING)
is_limb = np.isin(things['t'], [number for number, name in enumerate(TYPES) if name.startswith('limb')])
things = things[~is_limb]
# the small trees on the sea stacks are left out: nobody gets there
names = np.array(TYPES)[things['t']]
trees = things[np.isin(names, list(CLIMB_TO)) & (things['s'] > 0.8)]
tree_names = np.array(TYPES)[trees['t']]
trail = cKDTree(np.concatenate([np.array(line)[:, :2] for line in WORLD['trails']]))
to_trail, nearest_step = trail.query(trees['p'][:, :2])
neighbours = cKDTree(trees['p'][:, :2])

limbs = []  # for the game: which tree, and the points of its middle with their thickness
placed = []
limb_points = np.zeros((0, 3))  # points of all limbs so far, so that two never grow through each other
for number in np.argsort(to_trail):
    if to_trail[number] > NEAR_TRAIL:
        break
    tree = trees[number]
    name = tree_names[number]
    trunk = TRUNKS[TRUNK_NUMBER[name]]
    size = float(tree['s'])
    matrix = rotation(tree['q'] / 32767.0)
    foot = tree['p'].astype(float)
    count = LIMBS_EACH[name]
    lowest, highest = FIRST_LIMB / size, trunk['top'] - 0.7
    near = [other for other in neighbours.query_ball_point(foot[:2], 6.5) if other != number]
    before = None  # the direction of the limb below
    for step in range(count):
        height = lowest + (highest - lowest) * (step + random.uniform(-0.18, 0.18) * (step > 0)) / max(1, count - 1)
        if step == 0:
            height = lowest + random.uniform(0, 0.5)
        shape = int(random.integers(3)) + (0 if name in BIG_BARK else 3)
        best = None
        for angle in random.uniform(0, 2 * np.pi) + np.arange(20) / 20 * 2 * np.pi:
            middle, radius = trunk_at(trunk, height, angle)
            thin = np.clip(radius * size / 0.42, 0.66, 1.0)  # a thin trunk carries smaller limbs
            limb_size = float(thin * random.uniform(0.9, 1.06))
            root = np.array(
                [
                    middle[0] + np.cos(angle) * radius, middle[1] + np.sin(angle) * radius, height
                ]
            ) * size
            outwards = matrix @ np.array([np.cos(angle), np.sin(angle), 0])
            yaw = np.arctan2(outwards[1], outwards[0])
            place = foot + matrix @ root - outwards * (LIMB_ROOT + 0.03) * limb_size
            line, thickness = LIMB_LINES[shape]
            turned = np.array([[np.cos(yaw), -np.sin(yaw), 0], [np.sin(yaw), np.cos(yaw), 0], [0, 0, 1]])
            points = place + line @ turned.T * limb_size
            # room between the neighbours' trunks and their limbs?
            room = 9.0
            for other in near:
                other_radius = 0.75 * TRUNKS[TRUNK_NUMBER[tree_names[other]]]['radius'][20].mean() * trees['s'][other]
                away = np.hypot(*(points[3:, :2] - trees['p'][other][:2]).T).min() - other_radius
                room = min(room, away)
            if len(limb_points):
                room = min(room, np.linalg.norm(limb_points[:, None] - points[None, 3:], axis=2).min() - 0.35)
            if room < 0.25:
                continue
            liking = min(room, 1.2)
            if before is not None:
                turn = abs((yaw - before + np.pi) % (2 * np.pi) - np.pi)
                liking += min(turn, 1.9) * 0.8  # not right above the one below
            if step == 0:
                to_path = trail.data[nearest_step[number]] - foot[:2]
                liking += 0.8 * np.cos(yaw - np.arctan2(to_path[1], to_path[0]))  # you should see the first one
            if best is None or liking > best[0]:
                best = (liking, yaw, limb_size, place, points, thickness * limb_size)
        if best is None:
            continue
        _, before, limb_size, place, points, thickness = best
        thing = np.zeros(1, THING)
        thing['p'] = place
        thing['s'] = limb_size
        thing['q'] = np.round(np.array([0, 0, np.sin(before / 2), np.cos(before / 2)]) * 32767)
        thing['t'] = TYPES.index('limb%d' % shape)
        thing['f'] = FOREST_LIMB
        thing['r'] = random.random()
        placed.append(thing)
        limbs.append([int(number), *np.c_[points, thickness].round(3).ravel().tolist()])
        limb_points = np.concatenate([limb_points[-600:], points[3:]])

np.concatenate([things, *placed]).tofile(ASSETS + '/instances.bin')
json.dump(
    dict(
        trunks=[
            dict(
                name=trunk['name'], top=trunk['top'], heights=trunk['heights'].round(3).tolist(),
                middle=trunk['middle'].round(4).tolist(), radius=trunk['radius'].round(4).tolist()
            ) for trunk in TRUNKS
        ],
        # each tree: which trunk, its foot, its size, how it is turned (a quaternion), whether its foot follows the slope
        trees=[
            [
                TRUNK_NUMBER[name], *[round(float(v), 3) for v in tree['p']], round(float(tree['s']), 4),
                *[round(float(v) / 32767, 5) for v in tree['q']], int(tree['f']) >> 4 & 1
            ] for name, tree in zip(tree_names, trees)
        ],
        # each limb: which tree, then x, y, z and thickness of the points along its middle
        limbs=limbs
    ),
    open(ASSETS + '/climb.json', 'w'), separators=(',', ':')
)
print(len(trees), 'trees to climb,', len(limbs), 'limbs on', len({limb[0] for limb in limbs}), 'of them')
