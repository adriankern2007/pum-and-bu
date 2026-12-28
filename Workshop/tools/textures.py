"""Packs the scanned pictures for the game: colour with a mask or height, which way the surface faces, and
roughness with
shade. They are compressed with the Mac's own ASTC encoder. Also makes two pictures itself: a carpet of moss,
and
whole conifer branches put together from single twigs.

  python3 -I Workshop/tools/textures.py [name ...]

A .tex file: "PBTX", the number of pictures, then for each its width, height, number of sizes, whether it is a
colour
picture, and the compressed data from the full size down to 4 by 4 pixels.
"""

import site
import sys
import os
import glob
import struct
import subprocess
import tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.append(site.getusersitepackages())
sys.path.insert(0, HERE)
import numpy as np
from PIL import Image
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
SCANS = os.path.join(HERE, '..', 'scans')
OUT = os.path.join(HERE, '..', '..', 'Game', 'Assets', 'tex')
WORK = os.path.join(HERE, '..', 'work')


def scan(folder, prefix=''):
    """The folder of a scan, and what the names of the wanted files in it contain."""
    return folder, prefix


# Which scan every picture of the game comes from
SOURCES = dict(
    fern=scan('fern_02'), salal=scan('shrub_04'), berry=scan('shrub_01'),
    fir=scan('fir_tree_01', 'fir_tree_01_twig'), sorrel=scan('shrub_sorrel_01'),
    grass=scan('grass_medium_01'), mossleaf=scan('moss_01'), bark0=scan('bark_brown_02'),
    bark1=scan('bark_willow_02'), bark2=scan('japanese_cedar_bark'), g_litter=scan('forest_leaves_04'),
    g_moss=scan('forest_leaves_02'), g_trail=scan('forest_ground_04'), g_mud=scan('mud_forest'),
    g_sand=scan('damp_beach_sand'), g_sand2=scan('damp_beach_sand_02'), g_shingle=scan('coast_sand_04'),
    g_pebble=scan('ganges_river_pebbles'), g_rock=scan('rock_wall_02'), g_lichen=scan('lichen_rock'),
    roots_a=scan('pine_roots', 'pine_roots_a'), roots_b=scan('pine_roots', 'pine_roots_b'),
    # These are called the same as their scans
    **{
        name: scan(name)
        for name in [
            'boulder_01', 'rock_moss_set_01', 'rock_moss_set_02', 'rock_face_02', 'coastal_cliff_02',
            'coastal_cliff_04', 'coast_land_rocks_02', 'sand_rocks_small_01', 'dead_tree_trunk',
            'dead_tree_trunk_02', 'tree_stump_01', 'tree_stump_02', 'root_cluster_01', 'root_cluster_02',
            'single_root', 'dry_branches_medium_01'
        ]
    }
)


def to_linear(color):
    """From the numbers in a picture to amounts of light."""
    return np.where(color <= 0.04045, color / 12.92, ((color + 0.055) / 1.055) ** 2.4)


def to_srgb(color):
    """From amounts of light back to the numbers in a picture."""
    return np.where(color <= 0.0031308, color * 12.92, 1.055 * np.maximum(color, 1e-9) ** (1 / 2.4) - 0.055)


def read_grey(path, size):
    """Reads a picture as brightness from 0 to 1, in the wanted size."""
    picture = Image.open(path)
    if picture.mode.startswith('I'):
        pixels = np.asarray(picture, np.float32)
        pixels = pixels / (65535.0 if pixels.max() > 255 else 255.0)
        picture = Image.fromarray(pixels)
    else:
        picture = Image.fromarray(np.asarray(picture.convert('L'), np.float32) / 255.0)
    return np.asarray(picture.resize((size, size), Image.BOX), np.float32)


def half_size(pixels):
    """Half the size: the average of every four pixels."""
    return 0.25 * (pixels[0::2, 0::2] + pixels[1::2, 0::2] + pixels[0::2, 1::2] + pixels[1::2, 1::2])


def compress(pixels, folder, number):
    """Compresses one picture. The Mac's encoder stores rows bottom-up, so they are handed over flipped."""
    path = os.path.join(folder, 'm%d.png' % number)
    packed_path = path[:-3] + 'astc'
    Image.fromarray(pixels[::-1].copy()).save(path, compress_level=1)
    subprocess.run(
        ['sips', '-s', 'format', 'astc', path, '--out', packed_path], check=True, capture_output=True
    )
    data = open(packed_path, 'rb').read()
    assert data[4] == 4 and data[5] == 4
    return data[16:]


def all_sizes(pixels, kind, cover=None):
    """The picture in all its sizes, each half as large as the one before. `kind`: c colour, n directions,
    l plain numbers. `cover`: how much of a leaf's picture is leaf, and at which size. Smaller sizes
    keep that share, or leaves would thin out in the distance.
    """
    result = []
    while True:
        size = pixels.shape[0]
        ready = pixels
        if kind == 'c':
            mask = pixels[..., 3]
            if cover is not None and size < cover[1]:
                low, high = 0.2, 6.0
                for _ in range(14):
                    middle = (low + high) / 2
                    if (mask * middle > 0.5).mean() < cover[0]:
                        low = middle
                    else:
                        high = middle
                mask = np.clip(mask * (low + high) / 2, 0, 1)
            ready = np.dstack([to_srgb(np.clip(pixels[..., :3], 0, 1)), mask])
        elif kind == 'n':
            direction = pixels / np.maximum(np.linalg.norm(pixels, axis=2, keepdims=True), 1e-6)
            ready = np.dstack([direction[..., 0]] * 3 + [direction[..., 1]]) * 0.5 + 0.5
        result.append((np.clip(ready, 0, 1) * 255 + 0.5).astype(np.uint8))
        if size <= 4:
            return result
        pixels = half_size(pixels)


def write_tex(name, maps):
    """Writes one .tex file."""
    with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(3) as workers:
        parts = [struct.pack('<4sI', b'PBTX', len(maps))]
        for number, (srgb, sizes) in enumerate(maps):
            blocks = list(
                workers.map(
                    lambda size_number: compress(sizes[size_number], folder, number * 100 + size_number),
                    range(len(sizes))
                )
            )
            parts.append(struct.pack('<IIII', sizes[0].shape[0], sizes[0].shape[0], len(sizes), srgb))
            parts += blocks
        open(os.path.join(OUT, name + '.tex'), 'wb').write(b''.join(parts))


def pack_scan(name):
    """One scanned surface. Returns its name, average colour and roughness, to print."""
    folder, prefix = SOURCES[name]
    files = [
        file for file in glob.glob(os.path.join(SCANS, folder, '**', '*.*'), recursive=True)
        if file.endswith(('jpg', 'png')) and (not prefix or prefix in file)
    ]

    def find(*words):
        return next((file for file in files if any((word in os.path.basename(file) for word in words))), None)

    # --- Colour, with a mask (leaves) or the height of the surface in the fourth channel
    is_small = name in ('sorrel', 'grass', 'mossleaf')
    SIZE = 1024 if is_small else 2048
    color = to_linear(
        np.asarray(Image.open(find('diff')).convert('RGB').resize((SIZE, SIZE), Image.LANCZOS), np.float32)
        / 255.0
    )
    mask_file = find('alpha', 'Alpha')
    height_file = find('displacement')
    cover = None
    if mask_file:
        alpha = read_grey(mask_file, SIZE)
        cover = ((alpha > 0.5).mean(), SIZE)
    elif height_file:
        alpha = read_grey(height_file, SIZE)
        low, high = np.percentile(alpha, [0.5, 99.5])
        alpha = np.clip((alpha - low) / (high - low), 0, 1)
    else:
        alpha = np.ones((SIZE, SIZE), np.float32)

    # --- Which way it faces, then shade, roughness and metal
    normals = (
        np.asarray(
            Image.open(find('nor_gl')).convert('RGB').resize((SIZE, SIZE), Image.BOX), np.float32
        ) / 127.5 - 1
    )
    rough_file = find('arm') or find('rough')
    surface = (
        np.asarray(
            Image.open(rough_file).convert('RGB').resize((SIZE // 2, SIZE // 2), Image.BOX), np.float32
        ) / 255.0
    )
    if find('arm') and surface[..., 0].max() < 0.2:
        # Some scans ship an empty shading channel
        surface = np.dstack([surface[..., 0] * 0 + 1, surface[..., 1], surface[..., 2]])
    if not find('arm'):
        surface = np.dstack([surface[..., 0] * 0 + 1, surface[..., 0], surface[..., 0] * 0])
    write_tex(
        name,
        [
            (1, all_sizes(np.dstack([color, alpha]).astype(np.float32), 'c', cover)),
            (0, all_sizes(normals, 'n')),
            (
                0,
                all_sizes(
                    np.dstack(
                        [surface[..., 1], surface[..., 0], surface[..., 1] * 0, surface[..., 1] * 0 + 1]
                    ),
                    'l'
                )
            )
        ]
    )
    average = color[alpha > 0.5].mean(0) if mask_file else color.mean((0, 1))
    return name, [round(float(file), 3) for file in average], round(float(surface[..., 1].mean()), 2)


def make_moss(unused):
    """A carpet of scanned moss sprigs, seen from straight above, that repeats every 40 cm."""
    # A carpet of scanned moss sprigs, seen from straight above, that repeats every 40 cm
    from gltf import Gltf
    random = np.random.default_rng(3)
    SIZE = 2048
    WIDTH = 0.40
    file = Gltf(os.path.join(SCANS, 'moss_01', 'moss_01.gltf'))
    colors = to_linear(
        np.asarray(Image.open(glob.glob(SCANS + '/moss_01/textures/*diff*')[0]).convert('RGB'), np.float32)
        / 255.0
    )
    mask = read_grey(glob.glob(SCANS + '/moss_01/textures/*alpha*')[0], 2048)
    sprigs = []
    for node in file.description['nodes']:
        piece = file.description['meshes'][node['mesh']]['primitives'][0]
        places = file.numbers(piece['attributes']['POSITION']).astype(np.float32)
        places = np.stack([places[:, 0], -places[:, 2], places[:, 1]], 1)
        picture_places = file.numbers(piece['attributes']['TEXCOORD_0'])
        triangles = file.numbers(piece['indices'])[:, 0].reshape(-1, 3)
        corners = places[triangles]

        # --- Cover every sprig evenly with points
        areas = np.linalg.norm(np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0]), axis=1)
        count = int(areas.sum() / 2 / (WIDTH / SIZE) ** 2 * 5)
        chosen = random.choice(len(triangles), count, p=areas / areas.sum())
        dice = random.random((count, 2))
        root = np.sqrt(dice[:, :1])
        weights = np.concatenate([1 - root, root * (1 - dice[:, 1:]), root * dice[:, 1:]], 1)
        points = (corners[chosen] * weights[..., None]).sum(1)
        at = (picture_places[triangles[chosen]] * weights[..., None]).sum(1)
        normals_ = np.cross(corners[chosen, 1] - corners[chosen, 0], corners[chosen, 2] - corners[chosen, 0])
        normals_ /= np.linalg.norm(normals_, axis=1, keepdims=True) + 1e-9
        pixel = (np.clip(at % 1, 0, 0.9999) * 2048).astype(int)
        visible = mask[pixel[:, 1], pixel[:, 0]] > 0.5
        points = points[visible]
        foot = points[points[:, 2] < 0.004].mean(0) if (points[:, 2] < 0.004).any() else points.mean(0)
        sprigs.append(
            (points - [foot[0], foot[1], 0], colors[pixel[visible, 1], pixel[visible, 0]], normals_[visible])
        )

    # --- Throw 14400 sprigs on the ground and keep the highest point in every pixel
    height = np.full(SIZE * SIZE, -1.0, np.float32)
    color = np.zeros((SIZE * SIZE, 3), np.float32)
    normals = np.zeros((SIZE * SIZE, 3), np.float32)
    normals[:, 2] = 1
    y_, x_ = np.mgrid[0:SIZE, 0:SIZE] / SIZE * 2 * np.pi
    hills = (
        (np.sin(x_ * 2 + 1.3 * np.sin(y_)) * 0.5 + np.sin(y_ * 3 + x_) * 0.3 + np.sin(x_ * 5 - y_ * 2) * 0.2)
        * 0.004
    )
    waiting = []
    for number in range(14400):
        points, point_colors, point_normals = sprigs[int(random.integers(len(sprigs)))]
        turn_angle = random.random() * 6.283
        size = random.uniform(0.7, 1.25)
        lean = random.uniform(0, 0.75)
        lean_direction = random.random() * 6.283
        cos_turn, sin_turn = np.cos(turn_angle), np.sin(turn_angle)
        turn = np.array([[cos_turn, -sin_turn, 0], [sin_turn, cos_turn, 0], [0, 0, 1]])
        cos_dir, sin_dir, cos_lean, sin_lean = np.cos(
            lean_direction
        ), np.sin(lean_direction), np.cos(lean), np.sin(lean)
        both = (
            np.array([[cos_dir, -sin_dir, 0], [sin_dir, cos_dir, 0], [0, 0, 1]])
            @ np.array([[1, 0, 0], [0, cos_lean, -sin_lean], [0, sin_lean, cos_lean]])
            @ np.array([[cos_dir, sin_dir, 0], [-sin_dir, cos_dir, 0], [0, 0, 1]]) @ turn
        )
        place = random.random(2) * WIDTH
        turned = points @ both.T.astype(np.float32) * size
        column = ((turned[:, 0] + place[0]) / WIDTH * SIZE).astype(int) % SIZE
        row = ((turned[:, 1] + place[1]) / WIDTH * SIZE).astype(int) % SIZE
        point_height = (
            turned[:, 2] + hills[int(place[1] / WIDTH * SIZE) % SIZE, int(place[0] / WIDTH * SIZE) % SIZE]
        )
        waiting.append(
            (
                (SIZE - 1 - row) * SIZE + column, point_height.astype(np.float32),
                point_colors * random.uniform(0.75, 1.2), (point_normals @ both.T).astype(np.float32)
            )
        )
        if len(waiting) == 400 or number == 14399:
            cells = np.concatenate([batch[0] for batch in waiting])
            point_height = np.concatenate([batch[1] for batch in waiting])
            point_colors = np.concatenate([batch[2] for batch in waiting])
            point_normals = np.concatenate([batch[3] for batch in waiting])
            order = np.argsort(point_height)
            cells, point_height, point_colors, point_normals = cells[
                order
            ], point_height[order], point_colors[order], point_normals[order]
            last_at = np.full(SIZE * SIZE, -1)
            last_at[cells] = np.arange(len(cells))
            seen = np.nonzero(last_at >= 0)[0]
            seen = seen[point_height[last_at[seen]] > height[seen]]
            height[seen] = point_height[last_at[seen]]
            color[seen] = point_colors[last_at[seen]]
            normals[seen] = (
                point_normals[last_at[seen]] * np.where(point_normals[last_at[seen], 2:] < 0, -1, 1)
            )
            waiting = []
    height = height.reshape(SIZE, SIZE)

    # --- Fill the holes, and work out shade from how deep a place lies
    holes = height < 0
    print('moss holes', holes.mean())
    low, high = np.percentile(height[~holes], [1, 99.7])
    level = np.clip((height - low) / (high - low), 0, 1)
    from scipy import ndimage as nd
    if holes.any():
        unused, nearest = nd.distance_transform_edt(holes, return_indices=True)
        color = color.reshape(SIZE, SIZE, 3)[nearest[0], nearest[1]]
        normals = normals.reshape(SIZE, SIZE, 3)[nearest[0], nearest[1]]
    color = color.reshape(SIZE, SIZE, 3)
    normals = normals.reshape(SIZE, SIZE, 3)
    normals = nd.gaussian_filter(normals, (0.7, 0.7, 0), mode='wrap')
    smoothed = nd.gaussian_filter(level, 14, mode='wrap')
    shade = np.clip(0.35 + 0.65 * level + 0.5 * (level - smoothed), 0.12, 1)
    roughness = np.full_like(level, 0.78)

    def half_plain(pixels):
        return half_size(pixels[..., None])[..., 0]

    write_tex(
        'mosscarpet',
        [
            (1, all_sizes(np.dstack([color, level]).astype(np.float32), 'c')), (0, all_sizes(normals, 'n')),
            (
                0,
                all_sizes(
                    np.dstack(
                        [
                            half_plain(roughness), half_plain(shade), half_plain(roughness) * 0,
                            half_plain(roughness) * 0 + 1
                        ]
                    ),
                    'l'
                )
            )
        ]
    )
    Image.fromarray(
        (np.clip(to_srgb(color * shade[..., None]), 0, 1) * 255).astype(np.uint8)
    ).save(os.path.join(WORK, 'mosscarpet.png'))
    return 'mosscarpet', color.mean((0, 1)).round(3).tolist(), 0.78


def make_boughs(unused):
    """Whole conifer branches, put together from the scanned twigs and seen from above: four different ones
    on a sheet.
    """
    # Whole conifer branches, put together from the scanned twigs, seen from above: four different ones on a
    # sheet
    random = np.random.default_rng(5)
    SIZE = 2048
    HALF = 1024
    FOLDER = os.path.join(SCANS, 'fir_tree_01', 'textures', 'fir_tree_01_twig_')
    TWIGS = 512
    mask = read_grey(FOLDER + 'alpha.png', TWIGS)
    source = to_linear(np.asarray(Image.open(FOLDER + 'diff_2k.jpg').convert('RGB'), np.float32) / 255.0)
    large_mask = read_grey(FOLDER + 'alpha.png', 2048)
    premultiplied = half_size(half_size(np.dstack([source * large_mask[..., None], large_mask])))
    colors = premultiplied[..., :3] / np.maximum(premultiplied[..., 3:], 1e-3)
    twig_normals = (
        np.asarray(
            Image.open(FOLDER + 'nor_gl_2k.jpg').convert('RGB').resize((TWIGS, TWIGS), Image.BOX), np.float32
        ) / 127.5 - 1
    )
    TWIG_ENDS = [
        ((452, 206), (469, 24)), ((171, 174), (162, 26)), ((270, 433), (280, 224)), ((443, 463), (472, 254))
    ]
    color = np.zeros((SIZE, SIZE, 3), np.float32)
    color[:] = [0.035, 0.045, 0.018]
    alpha = np.zeros((SIZE, SIZE), np.float32)
    normals = np.zeros((SIZE, SIZE, 3), np.float32)
    normals[..., 2] = 1
    shade = np.ones((SIZE, SIZE), np.float32)
    from scipy import ndimage as nd
    label, unused = nd.label(nd.binary_dilation(mask > 0.2, iterations=1))
    own_label = []
    for foot, tip in TWIG_ENDS:
        middle = (np.array(foot) * 0.6 + np.array(tip) * 0.4) / 560 * TWIGS
        row, column = int(middle[1]), int(middle[0])
        around = label[row - 20:row + 20, column - 20:column + 20]
        own_label.append(np.bincount(around[around > 0]).argmax())

    def draw_twig(at_x, at_y, angle, size, brightness, left, top):
        """One twig, laid on top of what is there."""
        which = int(random.integers(4))
        foot, tip = TWIG_ENDS[which]
        foot = np.array(foot) / 560 * TWIGS
        tip = np.array(tip) / 560 * TWIGS
        axis = tip - foot
        length = np.hypot(*axis)
        side = np.array([-axis[1], axis[0]]) / length
        cos_, sin_ = np.cos(angle), np.sin(angle)
        reach = int(size * 1.05) + 2
        x0, x1, y0, y1 = max(left + 2, int(at_x - reach)), min(
            left + HALF - 2, int(at_x + reach)
        ), max(top + 2, int(at_y - reach)), min(top + HALF - 2, int(at_y + reach))
        if x0 >= x1 or y0 >= y1:
            return
        rows, columns = np.mgrid[y0:y1, x0:x1]
        off_x = columns - at_x
        off_y = rows - at_y
        along = (off_x * cos_ + off_y * sin_) / size
        aside = (-off_x * sin_ + off_y * cos_) / size
        inside = (along > -0.05) & (along < 1.12) & (np.abs(aside) < 0.62)
        from_x = foot[0] + axis[0] * along + side[0] * aside * length
        from_y = foot[1] + axis[1] * along + side[1] * aside * length
        column = np.clip(from_x, 0, TWIGS - 1).astype(int)
        row = np.clip(from_y, 0, TWIGS - 1).astype(int)
        alpha_here = np.where(inside & (label[row, column] == own_label[which]), mask[row, column], 0)
        solid = alpha_here > 0.38
        # Shade what lies underneath, then draw
        shade[y0:y1, x0:x1] *= np.where(inside & (np.abs(aside) < 0.30), 0.90, 1)
        window = (slice(y0, y1), slice(x0, x1))
        brightness_here = brightness * (0.80 + 0.42 * np.clip(along, 0, 1))
        color[window] = np.where(
            solid[..., None], colors[row, column] * brightness_here[..., None], color[window]
        )
        alpha[window] = np.maximum(alpha[window], alpha_here)
        shade[window] = np.where(solid, 1, shade[window])
        direction = twig_normals[row, column]
        turned = np.arctan2(sin_, cos_) - np.arctan2(axis[1], axis[0])
        nx, ny = direction[..., 0], -direction[..., 1]
        new_direction = np.dstack(
            [
                nx * np.cos(turned) - ny * np.sin(turned), -(nx * np.sin(turned) + ny * np.cos(turned)),
                direction[..., 2]
            ]
        )
        normals[window] = np.where(solid[..., None], new_direction, normals[window])

    def draw_stick(start, end, width0, width1, left, top):
        """A piece of wood."""
        count = int(np.hypot(*end - start)) + 2
        for share in np.linspace(0, 1, count):
            place = start + (end - start) * share
            width_here = width0 + (width1 - width0) * share
            x0, x1, y0, y1 = [
                int(value)
                for value in (
                    place[0] - width_here - 1, place[0] + width_here + 2, place[1] - width_here - 1,
                    place[1] + width_here + 2
                )
            ]
            if x0 < left or y0 < top or x1 > left + HALF or (y1 > top + HALF):
                continue
            rows, columns = np.mgrid[y0:y1, x0:x1]
            inside = np.hypot(columns - place[0], rows - place[1]) < width_here
            color[y0:y1, x0:x1][inside] = [0.060, 0.042, 0.026]
            alpha[y0:y1, x0:x1][inside] = 1

    for sheet in range(4):
        left, top = sheet % 2 * HALF, sheet // 2 * HALF
        width = [0.40, 0.44, 0.36, 0.42][sheet] * HALF
        length = 0.93 * HALF
        bend = random.uniform(-0.05, 0.05)

        def spine(share_):
            """A point on the slightly bent middle line of the branch."""
            return np.array(
                [left + 18 + length * share_, top + HALF / 2 + bend * HALF * np.sin(share_ * 2.6)]
            )

        side_branches = []
        is_hemlock = sheet % 2
        for number in range(9 if not is_hemlock else 11):
            share = 0.05 + 0.90 * (number / 8.0 if not is_hemlock else number / 10.0) ** 0.95
            for side in (-1, 1):
                if random.random() < 0.07:
                    continue
                here = min(0.985, share + random.uniform(-0.02, 0.03))
                reach = (
                    width * np.clip(here / 0.22, 0.25, 1) * (1 - here) ** 0.62 * random.uniform(0.75, 1.12)
                    + 0.03 * HALF
                )
                angle = side * (random.uniform(0.85, 1.1) - 0.35 * here)
                side_branches.append((spine(here), angle, reach))
        for start, angle, reach in side_branches:
            end = start + np.array([np.cos(angle), np.sin(angle)]) * reach * 0.95
            draw_stick(start, end, 2.1, 0.8, left, top)
        draw_stick(spine(0), spine(0.5), 7, 4.4, left, top)
        draw_stick(spine(0.5), spine(0.97), 4.4, 1.2, left, top)
        twigs = []
        for start, angle, reach in side_branches:
            size = [118, 96][is_hemlock] * random.uniform(0.9, 1.15)
            count = max(1, int(reach / (size * 0.46)))
            for number_ in range(count + 1):
                along = number_ / count
                place = start + np.array([np.cos(angle), np.sin(angle)]) * reach * (0.06 + 0.90 * along)
                twigs.append(
                    (
                        place[0], place[1],
                        angle + (
                            0 if number_ == count else (1 if number_ % 2 else -1) * random.uniform(0.35, 0.7)
                        ),
                        size * (1.06 - 0.30 * along), along
                    )
                )
        for number_ in range(9):
            share = 0.16 + 0.80 * number_ / 8
            place = spine(share)
            twigs.append(
                (
                    place[0], place[1],
                    (1 if number_ % 2 else -1) * random.uniform(0.25, 0.6) * (share < 0.97),
                    [112, 92][is_hemlock] * (1.05 - 0.30 * share), share
                )
            )
        random.shuffle(twigs)
        for at_x, at_y, angle, size, along in twigs:
            draw_twig(at_x, at_y, angle, size, random.uniform(0.70, 1.08) * (0.85 + 0.3 * along), left, top)
    print('bough cover', (alpha > 0.5).mean())

    def half_plain(pixels):
        return half_size(pixels[..., None])[..., 0]

    soft_shade = np.clip(shade, 0.35, 1)
    from scipy import ndimage as nd
    empty = alpha < 0.3
    unused, nearest = nd.distance_transform_edt(empty, return_indices=True)
    color = color[nearest[0], nearest[1]]
    write_tex(
        'bough',
        [
            (1, all_sizes(np.dstack([color, alpha]).astype(np.float32), 'c', ((alpha > 0.5).mean(), SIZE))),
            (0, all_sizes(normals, 'n')),
            (
                0,
                all_sizes(
                    np.dstack(
                        [
                            half_plain(soft_shade) * 0 + 0.62, half_plain(soft_shade),
                            half_plain(soft_shade) * 0, half_plain(soft_shade) * 0 + 1
                        ]
                    ),
                    'l'
                )
            )
        ]
    )
    Image.fromarray(
        (
            to_srgb(
                np.clip(
                    color * soft_shade[..., None] * (alpha > 0.5)[..., None] * 1.6 + 0.6 * (
                        alpha <= 0.5
                    )[..., None],
                    0, 1
                )
            )[::2, ::2] * 255
        ).clip(0, 255).astype(np.uint8)
    ).save(os.path.join(WORK, 'bough.png'))
    return 'bough', color.mean((0, 1)).round(3).tolist(), 0.62


if __name__ == '__main__':
    wanted = sys.argv[1:] or list(SOURCES) + ['mosscarpet', 'bough']
    with ProcessPoolExecutor(6) as workers:
        for result in [
            workers.submit(make_moss, 0) if name == 'mosscarpet' else workers.submit(make_boughs, 0)
            if name == 'bough' else workers.submit(pack_scan, name) for name in wanted
        ]:
            print(*result.result(), flush=True)
