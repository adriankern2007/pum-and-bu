"""Joins every plant, rock, log and sea stack into the files the game loads: verts.bin, index.bin and
meshes.json.

A mesh is a dict of arrays: p places, n directions the surface faces, u places in its picture, c colours, i
triangles.
Every thing comes in several levels of detail, the finest first.

  python3 -I Workshop/tools/pack.py       (after plants.py and solids.py, before world.py)
"""

import site
import sys
import os
import json
import pickle
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.append(site.getusersitepackages())
sys.path.insert(0, HERE)
import numpy as np
import mend
import roots
WORK = os.path.join(HERE, '..', 'work')
OUT = os.path.join(HERE, '..', '..', 'Game', 'Assets')
# What each surface is; solids carry their own picture
# What each surface is; the shaders know these by number. "solid" things carry their own picture
MATERIALS = 'bark0 bark1 bark2 fir fern salal berry huckle sorrel moss grass solid cliff root'.split()
PICTURES = []
vertex_parts = []
index_parts = []
vertex_count = index_count = 0
TYPES = []


def picture_number(name):
    """The number of a picture in the list, which grows as pictures are asked for."""
    if name not in PICTURES:
        PICTURES.append(name)
    return PICTURES.index(name)


# One corner as the game reads it, 28 bytes: place, direction, place in the picture, colour
VERTEX = np.dtype([('p', '<f4', 3), ('n', '<i2', 2), ('u', '<f4', 2), ('c', 'u1', 4)])


def pack_direction(direction):
    """Packs a direction into two 16-bit numbers. shaders/00_common.metal unpacks it."""
    direction = direction / np.maximum(np.abs(direction).sum(1, keepdims=True), 1e-9)
    packed = direction[:, :2].copy()
    below = direction[:, 2] < 0
    sign = np.where(packed >= 0, 1, -1)
    packed[below] = ((1 - np.abs(packed[:, ::-1])) * sign)[below]
    return np.round(np.clip(packed, -1, 1) * 32767).astype(np.int16)


def in_drawing_order(corners, count):
    """Orders the triangles so that neighbours are drawn together, which is faster."""
    triangles = corners.reshape(-1, 3)
    return triangles[np.argsort(triangles.min(1), kind='stable')].reshape(-1)


def add_level(mesh):
    """Appends one level of detail. Returns where it ended up: first index, how many, first vertex."""
    global vertex_count, index_count
    count = len(mesh['p'])
    vertices = np.zeros(count, VERTEX)
    vertices['p'] = mesh['p']
    vertices['n'] = pack_direction(np.nan_to_num(mesh['n']))
    vertices['u'] = mesh['u']
    vertices['c'] = mesh['c'] if 'c' in mesh else [255, 0, 0, 0]
    vertex_parts.append(vertices)
    corners = in_drawing_order(np.asarray(mesh['i']), count).astype(np.uint32)
    index_parts.append(corners)
    result = dict(i=index_count, n=len(corners), v=vertex_count)
    vertex_count += count
    index_count += len(corners)
    return result


def add_type(name, parts, distances, farthest, solid=0):
    """Appends one type of thing with all its parts, and notes how large it is."""
    packed = []
    low = np.full(3, 9e9)
    high = -low
    for material, picture, levels in parts:
        places = np.concatenate([level['p'] for level in levels])
        low = np.minimum(low, places.min(0))
        high = np.maximum(high, places.max(0))
        packed.append(
            dict(
                mat=MATERIALS.index('fir' if material == 'bough' else material), tex=picture_number(picture),
                lods=[add_level(level) for level in levels]
            )
        )
    middle = (low + high) / 2
    radius = float(np.linalg.norm(high - low) / 2)
    TYPES.append(
        dict(
            name=name, parts=packed, lo=low.round(4).tolist(), hi=high.round(4).tolist(),
            c=middle.round(4).tolist(), r=round(radius, 4), dist=distances, cull=farthest, solid=solid
        )
    )


PLANTS = pickle.load(open(WORK + '/plants.pkl', 'rb'))
# For every plant: at which distances it changes to a coarser level, and where it disappears
DISTANCES = dict(
    fern=([2.6, 7, 20], 95), deerfern=([2, 6], 40), salal=([3, 11], 85), berry=([3.5, 13], 95),
    huckle=([3, 10], 70), spruce=([11, 34, 95], 600), hemlock=([11, 34, 95], 600), edge=([11, 34, 95], 600),
    young0=([2.2, 7], 60), young1=([3.5, 11], 110), young2=([6, 20], 200), young3=([9, 28], 400),
    moss=([0.9, 2.6], 7), sorrel=([1.0, 3.2], 14), grass=([1.8, 6], 45), blade=([1.2, 3.5], 10)
)
PLANT_PICTURES = dict(
    fern='fern', salal='salal', berry='berry', huckle='salal', fir='fir', bough='bough', moss='mossleaf',
    sorrel='sorrel', grass='grass'
)
BARKS = dict(
    spruceA='bark0', spruceB='bark1', hemlockA='bark0', hemlockB='bark1', edgeA='bark1', edgeB='bark1'
)

# --- The plants
for name, parts in PLANTS.items():
    if name.startswith('limb'):
        continue  # they came later, so they go last, see below
    key = name if name in DISTANCES else next((detail for detail in DISTANCES if name.startswith(detail)))
    distances, farthest = DISTANCES[key]
    add_type(
        name,
        [
            (
                BARKS[name] if material == 'bark' else material,
                BARKS[name] if material == 'bark' else PLANT_PICTURES[material], levels
            ) for (material, levels) in parts
        ],
        distances, farthest
    )


def solid(file, key, name, picture, size=1.0, sink=0.0, farthest=260, repair=None):
    """Appends a scanned solid, set on its foot and repaired by a function from mend.py."""
    arrays = np.load(WORK + '/' + file + '.npz')
    levels = []
    for level in range(3):
        places = arrays['%s|%d|p' % (key, level)].astype(float)
        normals = arrays['%s|%d|n' % (key, level)].astype(float)
        foot = first_foot if level else (places.min(0) + places.max(0)) / 2
        if level == 0:
            first_foot = np.array([foot[0], foot[1], places[:, 2].min() + sink])
            foot = first_foot
        levels.append(
            dict(
                p=(places - foot) * size, n=normals, u=arrays['%s|%d|u' % (key, level)],
                i=arrays['%s|%d|i' % (key, level)]
            )
        )
    if repair:
        levels = [repair(mesh) for mesh in levels]
    radius = np.linalg.norm(np.ptp(levels[0]['p'], axis=0)) / 2
    add_type(
        name, [('solid', picture, levels)], [round(7 * radius ** 0.8, 2), round(28 * radius ** 0.8, 2)],
        farthest, 1
    )


def parts_of(file):
    """The names of the separate things in one scan."""
    return sorted({key.split('|')[0] for key in np.load(WORK + '/' + file + '.npz').files})


# --- Stones, logs, stumps and roots
solid('boulder_01', 'boulder_01', 'boulder', 'boulder_01')
for scan, short_name in (('rock_moss_set_01', 'rockA'), ('rock_moss_set_02', 'rockB')):
    for number, key in enumerate(parts_of(scan)):
        solid(scan, key, short_name + str(number), scan, sink=0.05, repair=mend.fill)
solid(
    'coast_land_rocks_02', 'coast_land_rocks_02', 'shorerocks', 'coast_land_rocks_02', sink=0.12,
    repair=lambda mesh: mend.tuck(mesh, 0.6, 0.2)
)
solid(
    'sand_rocks_small_01', 'sand_rocks_small_01_LOD0', 'sandrocks', 'sand_rocks_small_01', sink=0.09,
    repair=lambda mesh: mend.tuck(mesh, 0.45, 0.16)
)
solid('dead_tree_trunk', 'dead_tree_trunk', 'logA', 'dead_tree_trunk')
solid('dead_tree_trunk_02', 'dead_tree_trunk_02', 'logB', 'dead_tree_trunk_02')
solid(
    'tree_stump_01', 'tree_stump_01', 'stumpA', 'tree_stump_01', sink=0.03,
    repair=lambda mesh: mend.tuck(mend.sit(mesh), 0.16, 0.16)
)
solid(
    'tree_stump_02', 'tree_stump_02', 'stumpB', 'tree_stump_02', sink=0.04,
    repair=lambda mesh: mend.tuck(mend.sit(mesh), 0.16, 0.16)
)
solid('pine_roots', 'pine_roots_a', 'rootsA', 'roots_a', sink=0.03, repair=mend.roots)
solid('pine_roots', 'pine_roots_b', 'rootsB', 'roots_b', sink=0.03, repair=mend.roots)
solid('root_cluster_01', 'root_cluster_01', 'rootwad', 'root_cluster_01', sink=0.1, repair=mend.bury)
solid('single_root', 'single_root', 'rootC', 'single_root', sink=0.05, repair=mend.roots)
for number, key in enumerate(parts_of('root_cluster_02')):
    if key[-1] in 'abdfg':
        solid('root_cluster_02', key, 'rootD' + key[-1], 'root_cluster_02', sink=0.02, repair=mend.roots)
CLIFF_PLACES = []


def bend_cliff(mesh, number):
    """Bends a cliff to its place and remembers where that is, for world.py."""
    mesh, origin = mend.cliff(mesh, number)
    CLIFF_PLACES.append((number, origin.round(4).tolist()))
    return mesh


# --- The cliffs behind the beach
for number in range(len(mend.CLIFFS)):
    solid(
        'coastal_cliff_02', 'coastal_cliff_02_LOD0', 'cliff%d' % number, 'coastal_cliff_02', farthest=900,
        repair=lambda mesh: bend_cliff(mesh, number)
    )
json.dump(dict(CLIFF_PLACES), open(WORK + '/cliffs.json', 'w'))
for number, key in enumerate(parts_of('dry_branches_medium_01')):
    solid(
        'dry_branches_medium_01', key, 'twig%d' % number, 'dry_branches_medium_01', farthest=30,
        repair=mend.fill
    )


# --- Sea stacks: weathered layered rock, wider at the foot, with a shelf on top for trees
def noise(places, seed):
    """Soft noise in space, between -1 and 1."""
    random = np.random.default_rng(seed)
    table = random.random((32, 32, 32)).astype(np.float32)
    cell = np.floor(places).astype(int)
    share = places - cell
    share = share * share * (3 - 2 * share)
    sum_ = 0
    for corner in range(8):
        dx, dy, dz = corner & 1, corner >> 1 & 1, corner >> 2
        sum_ = (
            sum_
            + table[
                cell[:, 0] + dx & 31, cell[:, 1] + dy & 31, cell[:, 2] + dz & 31
            ] * (
                share[:, 0] if dx else 1 - share[:, 0]
            ) * (share[:, 1] if dy else 1 - share[:, 1]) * (share[:, 2] if dz else 1 - share[:, 2])
        )
    return sum_ * 2 - 1


def sea_stack(seed, radius, height, around, rings, lean):
    """A sea stack: weathered layered rock, wider at the foot, with a shelf on top for trees."""
    random = np.random.default_rng(seed)
    angles = np.linspace(0, 2 * np.pi, around + 1)
    levels = np.linspace(0, 1.32, rings)
    level, angle = np.meshgrid(levels, angles, indexing='ij')
    height_at = np.where(level < 1, level, 1) * (height + 4) - 4
    on_top = np.clip((level - 1) / 0.32, 0, 1)
    share = np.clip(height_at / height, 0, 1)
    outwards = np.stack([np.cos(angle), np.sin(angle)], -1)
    phases = random.random(6) * 6.28
    outline = (
        1 + 0.16 * np.sin(2 * angle + phases[0]) + 0.10 * np.sin(3 * angle + phases[1])
        + 0.07 * np.sin(5 * angle + phases[2])
    )
    profile = 1.12 - 0.42 * share ** 1.25 + 0.22 * np.exp(-np.maximum(height_at, 0) / 2.2)
    radius_at = radius * outline * profile * (1 - on_top ** 1.0)
    places = np.stack(
        [
            outwards[..., 0] * radius_at + lean[0] * share * radius,
            outwards[..., 1] * radius_at + lean[1] * share * radius,
            height_at + on_top * (0.10 * height * (1 - (1 - on_top) ** 2) * 0 + 0.05 * radius)
        ],
        -1
    ).reshape(-1, 3)
    normal = np.concatenate([outwards.reshape(-1, 2), np.zeros((len(places), 1))], 1)
    side = (1 - on_top * 0.8).reshape(-1, 1)
    layers = places[:, 2] + 0.28 * places[:, 0] + 0.1 * places[:, 1]

    # --- Rough it up: big lumps, dents, layers of rock, small grain, and then cracks from top to bottom
    push = (
        0.20 * radius * noise(places * np.array([0.8, 0.8, 0.35]) / radius * 1.6 + 7, seed)
        + 0.12 * radius * np.abs(noise(places * np.array([1, 1, 0.45]) / radius * 4 + 3, seed + 1)) * -1
        + 0.05 * radius * noise(places / radius * 9, seed + 2)
        + 0.16 * np.sin(layers * 2.6 + 2 * noise(places * 0.25, seed + 5))
        + 0.10 * noise(places * 1.7, seed + 3) + 0.05 * noise(places * 4.1, seed + 4)
    )
    cracks = np.maximum(
        0, 1 - np.abs(noise(places * np.array([1, 1, 0.22]) / radius * 2.6 + 20, seed + 6)) * 7
    )
    push -= cracks * 0.16 * radius
    places = (
        places + normal * push[:, None] * side
        + np.array([0, 0, 1.0]) * (
            noise(places / radius * 3, seed + 8) * 0.09 * radius + noise(places * 1.1, seed + 9) * 0.12
        )[:, None] * (1 - side)
    )
    grid = places.reshape(rings, around + 1, 3)

    # --- Which way it faces, from its neighbours on the grid
    normals = np.cross(np.gradient(grid, axis=1), np.gradient(grid, axis=0))
    normals[:, 0] = normals[:, -1] = normals[:, 0] + normals[:, -1]
    normals /= np.linalg.norm(normals, axis=2, keepdims=True) + 1e-9
    normals[-1] = [0, 0, 1]
    triangles = [
        (
            ring * (around + 1) + side_number, ring * (around + 1) + side_number + 1,
            (ring + 1) * (around + 1) + side_number + 1, ring * (around + 1) + side_number,
            (ring + 1) * (around + 1) + side_number + 1, (ring + 1) * (around + 1) + side_number
        ) for ring in range(rings - 1) for side_number in range(around)
    ]
    shade = np.clip(1 - cracks * 0.6 + 0.25 * np.clip(push / radius * 4, -1, 0.2), 0.25, 1)
    colors = np.zeros((len(places), 4), np.uint8)
    colors[:, 0] = shade * 255
    return dict(
        p=places, n=normals.reshape(-1, 3), u=np.stack([angle.ravel(), height_at.ravel() / 4], 1), c=colors,
        i=np.array(triangles)
    )


for number, (radius, height, lean) in enumerate(
    [
        (9, 21, (0.1, 0.05)), (5.2, 17, (-0.1, 0.1)), (3.2, 11, (0.12, 0)), (1.9, 5.5, (0.05, -0.1)),
        (16, 24, (0, 0.05))
    ]
):
    levels = [
        sea_stack(40 + number, radius, height, *detail, lean) for detail in ((300, 170), (130, 74), (50, 28))
    ]
    if number == 0:
        print('stack normals out', float((levels[0]['n'][:, :2] * levels[0]['p'][:, :2]).sum(1).mean()))
    add_type('stack%d' % number, [('cliff', 'g_rock', levels)], [60 if radius > 4 else 25, 200], 1200, 1)

# --- Roots of living trees. New types go last: the layout on disk knows them by number
for number in range(6):
    # New types go last: the layout on disk knows them by number
    add_type('root%d' % number, [('root', 'bark%d' % (number & 1), roots.root(number))], [7, 24], 150, 1)

# --- Mossy limbs on the trunks, to sit on. The first three wear the bark of the big trees
for number in range(6):
    wood, sprigs, boughs = [levels for material, levels in PLANTS['limb%d' % number]]
    bark = 'bark0' if number < 3 else 'bark1'
    add_type(
        'limb%d' % number, [(bark, bark, wood), ('moss', 'mossleaf', sprigs), ('fir', 'fir', boughs)], [4, 14], 170
    )

# --- Write it all
np.concatenate(vertex_parts).tofile(OUT + '/verts.bin')
np.concatenate(index_parts).tofile(OUT + '/index.bin')
for name in 'g_litter mosscarpet g_trail g_mud g_sand g_shingle g_pebble g_rock g_lichen g_sand2'.split():
    picture_number(name)
json.dump(dict(mats=MATERIALS, tex=PICTURES, types=TYPES), open(OUT + '/meshes.json', 'w'))
print(
    len(TYPES), 'types', vertex_count, 'verts', index_count // 3, 'tris', len(PICTURES), 'textures', PICTURES
)
for kind in TYPES[-34:]:
    print(kind['name'], kind['lo'], kind['hi'], kind['dist'])
