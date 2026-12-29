"""Writes Pum and Bu as ordinary still 3D models: Models/Bu.obj and Models/Pum.obj, with their colours baked into
pictures. The shapes and the way the colours are worked out are the same as in the game
(shaders/40_toys.metal).

There is no picture for the wrinkles: Blender reads one named in an .mtl as a colour picture and shades it
wrongly.
Metres, y up, facing +z, standing on y = 0.

  python3 -I Workshop/tools/obj.py [Pum|Bu]
"""

import site
import sys
sys.path.append(site.getusersitepackages())
import json
import os
import numpy as np
from PIL import Image
HERE = os.path.dirname(os.path.abspath(__file__))
TOYS = HERE + '/../../Game/Assets/toys/'
OUT = HERE + '/../../Models/'
os.makedirs(OUT, exist_ok=True)
u32 = np.uint32
# Numpy's Mac matrix code warns for nothing; the numbers are checked before writing
np.seterr(all='ignore')


def scramble(bits):
    """The same random numbers as in the shaders (00_common.metal)."""
    bits = bits ^ bits >> u32(16)
    bits = bits * u32(0x7feb352d)
    bits = bits ^ bits >> u32(15)
    bits = bits * u32(0x846ca68b)
    return bits ^ bits >> u32(16)


def random_at(cells):
    bits = cells.astype(np.int64).astype(np.uint64).astype(u32)
    return (
        (
            scramble(
                bits[..., 0] * u32(73856093) ^ bits[..., 1] * u32(19349663) ^ bits[..., 2] * u32(83492791)
            ) >> u32(8)
        ).astype(np.float32) / 16777216
    )


def noise(places):
    """Soft noise, as in 00_common.metal."""
    cell = np.floor(places)
    share = places - cell
    share = share * share * (3 - 2 * share)
    cell = cell.astype(np.int64)
    sum_ = 0
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                sum_ = (
                    sum_
                    + random_at(cell + np.array([dx, dy, dz])) * np.where(
                        dx, share[..., 0], 1 - share[..., 0]
                    ) * np.where(
                        dy, share[..., 1], 1 - share[..., 1]
                    ) * np.where(dz, share[..., 2], 1 - share[..., 2])
                )
    return sum_


def clamp01(value):
    return np.clip(value, 0, 1)


def smooth(low, high, value):
    share = clamp01((value - low) / (high - low))
    return share * share * (3 - 2 * share)


def mix(a, b, share):
    return a + (b - a) * share


def vec(*numbers):
    return np.array(numbers, np.float32)


def to_linear(color):
    return np.where(color <= 0.04045, color / 12.92, ((color + 0.055) / 1.055) ** 2.4)


def to_srgb(color):
    return np.where(color <= 0.0031308, color * 12.92, 1.055 * np.maximum(color, 1e-6) ** (1 / 2.4) - 0.055)


def unit(vectors):
    return vectors / np.maximum(np.linalg.norm(vectors, axis=-1, keepdims=True), 1e-9)


def read_picture(name):
    """One of the toys' pictures: width, height, then the pixels."""
    data = open(TOYS + name + '.rgba', 'rb').read()
    width, height = np.frombuffer(data, '<u4', 2)
    start = len(data) - width * height * 4 if len(data) < width * height * 5 else 8
    return (
        np.frombuffer(data, np.uint8, width * height * 4, start).reshape(height, width, 4).astype(np.float32)
        / 255
    )


def sample(picture, u, v):
    """Reads a picture between its pixels."""
    height, width = picture.shape[:2]
    x = np.clip(u * width - 0.5, 0, width - 1.001)
    y = np.clip(v * height - 0.5, 0, height - 1.001)
    column = x.astype(int)
    row = y.astype(int)
    right = (x - column)[..., None]
    down = (y - row)[..., None]
    return (
        (picture[row, column] * (1 - right) + picture[row, column + 1] * right) * (1 - down)
        + (picture[row + 1, column] * (1 - right) + picture[row + 1, column + 1] * right) * down
    )


def between(values, x, y):
    """A value stored at the points of a grid, read anywhere between them."""
    rows, columns = values.shape[:2]
    x = np.clip(x, 0, columns - 1.0001)
    y = np.clip(y, 0, rows - 1.0001)
    column = x.astype(int)
    row = y.astype(int)
    right = x - column
    down = y - row
    if values.ndim == 3:
        right = right[..., None]
        down = down[..., None]
    return (
        (values[row, column] * (1 - right) + values[row, column + 1] * right) * (1 - down)
        + (values[row + 1, column] * (1 - right) + values[row + 1, column + 1] * right) * down
    )


def save_picture(pixels, name, quality=93):
    picture = Image.fromarray((clamp01(pixels) * 255 + 0.5).astype(np.uint8))
    picture.save(
        OUT + name, quality=quality, subsampling=0
    ) if name.endswith('jpg') else picture.save(OUT + name)


def write_toy(source, name):
    """Writes one toy with its pictures."""
    info = json.load(open(TOYS + source + '.json'))
    is_pum = source == 'axolotl'
    face = info['face']
    raw = np.frombuffer(open(TOYS + source + '.verts', 'rb').read(), np.uint8).reshape(-1, 112)

    def floats(start, count):
        return raw[:, start:start + 4 * count].copy().view('<f4')

    places, normals, offsets, picture_places = floats(0, 3), floats(12, 3), floats(24, 3), floats(36, 2)
    cavity_at, shade, extra, yarn_colors = floats(
        76, 1
    )[:, 0], floats(80, 1)[:, 0], floats(84, 3), floats(96, 3)
    indices = np.frombuffer(open(TOYS + source + '.idx', 'rb').read(), '<u4')

    def triangles_of(name_):
        return indices[info['ranges'][name_][0]:sum(info['ranges'][name_])].reshape(-1, 3).astype(np.int64)

    places = places + offsets
    side_points = int(round((triangles_of('body').max() + 1) / 6) ** 0.5 + 0.5)
    body_points = 6 * side_points * side_points
    assert side_points * side_points * 6 == triangles_of('body').max() + 1
    face_right, face_up, face_front = (vec(*face[axis]) for axis in 'RUF')
    face_width, face_height = face['W'], face['H']
    face_middle = face['cen']
    brightness = 0.72 if is_pum else 0.75
    tint = vec(1, 1.08, 1.16) if is_pum else vec(1.02, 1, 0.99)
    face_colors = read_picture(source + '-faceC')
    markings = read_picture(source + '-map')

    # --- Body: six squares of a cube, three across and two down

    # --- The body: six squares of a cube, three across and two down in one picture
    SIZE = 1536
    body_picture = np.zeros((2 * SIZE, 3 * SIZE, 3), np.float32)
    margin = 0.5 / 384
    for side in range(6):
        column, row = side % 3, side // 3
        ramp = (np.arange(SIZE, dtype=np.float32) + 0.5) / SIZE
        across, down = np.meshgrid(ramp, ramp)
        grid_x = (across - margin) / (1 - 2 * margin) * (side_points - 1)
        grid_y = (down - margin) / (1 - 2 * margin) * (side_points - 1)
        range_ = slice(side * side_points * side_points, (side + 1) * side_points * side_points)

        def square(values):
            return values[range_].reshape((side_points, side_points) + values.shape[1:])

        place = between(square(places), grid_x, grid_y).astype(np.float32)
        normal = unit(between(square(normals), grid_x, grid_y)).astype(np.float32)
        cavity_here = between(square(cavity_at), grid_x, grid_y)
        u, v = (column + across) / 3, (row + down) / 2
        patches, mottled = noise(place * 62), noise(place * 190 + 7)
        nap = smooth(0.35, 0.65, noise(place * vec(48, 48, 70) + 2 * patches[..., None]))
        color = (
            vec(0.90, 0.282, 0.262)
            * (
                0.88 + 0.10 * patches + 0.07 * mottled + 0.07 * nap
            )[..., None] if is_pum else vec(0.515, 0.462, 0.392)
            * (0.87 + 0.10 * patches + 0.09 * mottled + 0.09 * nap)[..., None]
        )
        cavity = mix(0.74, 1.04, smooth(0, 0.72, cavity_here))
        # The white tummy: red is how far its edge is, blue how far the nearest seam is
        marks = sample(markings, u, v)
        edge = (marks[..., 0] - 0.5) * 16 + (mottled - 0.5) * 0.5
        stitch = (1 - marks[..., 2]) * 5
        if is_pum:
            color = mix(
                color, vec(0.66, 0.675, 0.645) * (0.92 + 0.08 * patches + 0.08 * mottled)[..., None],
                smooth(-0.4, 0.4, edge)[..., None]
            )
            color = mix(color, color * 1.10 + 0.012, ((1 - smooth(1, 3.2, stitch)) * 0.5)[..., None])
            cavity = cavity * (1 - 0.36 * (1 - smooth(0.15, 1.2, stitch)))
            color = mix(
                color, vec(0.92, 0.39, 0.33), (0.45 * (1 - smooth(-0.156, -0.128, place[..., 0])))[..., None]
            )
            color = mix(
                color, vec(0.33, 0.115, 0.045) * (0.7 + 0.6 * mottled)[..., None],
                (smooth(0.15, 0.8, marks[..., 1]) * 0.85)[..., None]
            )
        else:
            # Bu's is older, so it has some grubby patches. (The game uses a cleaner white: its forest is dim.)
            grubby = smooth(0.45, 0.8, noise(place * 24 + 3))
            white = (
                vec(0.85, 0.80, 0.715)
                * ((0.87 + 0.09 * patches + 0.07 * mottled + 0.09 * nap) * (1 - 0.10 * grubby))[..., None]
            )
            color = mix(color, white, smooth(-0.4, 0.4, edge)[..., None])
            color = mix(color, color * 1.06 + 0.008, ((1 - smooth(1, 3.2, stitch)) * 0.5)[..., None])
            cavity = cavity * (1 - 0.36 * (1 - smooth(0.15, 1.2, stitch)))
        x, y = place @ face_right - face_middle[0], place @ face_up - face_middle[1]
        face_u, face_v = x / face_width + 0.5, 0.5 - y / face_height
        on_face = (
            ((place - (vec(0, 0, 0.062) if is_pum else vec(-0.005, 0.03, 0.055))) @ face_front > 0.02)
            & (normal @ face_front > -0.12) & (face_u > 0) & (face_u < 1) & (face_v > 0) & (face_v < 1)
        )
        stitched = sample(face_colors, face_u, face_v)
        covered = np.where(on_face, stitched[..., 3], 0)[..., None]
        color = mix(color, to_linear(stitched[..., :3]), covered)
        color = (
            color * mix(brightness, 1, covered * 0.55) * mix(tint, vec(1, 1, 1), covered * 0.6)
            * mix(cavity, 1, 0.35)[..., None]
            * mix(0.86, 1, between(square(shade), grid_x, grid_y))[..., None]
        )
        body_picture[row * SIZE:(row + 1) * SIZE, column * SIZE:(column + 1) * SIZE] = to_srgb(color)
    save_picture(body_picture, name + '-body.jpg')

    # --- Ears (and gills and arms): two sheets each, side by side in one picture
    ear_triangles = triangles_of('ears')
    last = ear_triangles.max() + 1
    starts = [
        i for i in range(body_points, last)
        if picture_places[i, 0] == 0 and picture_places[i, 1] == 0 and (
            i == body_points or (extra[i, 1] == 1 and extra[i - 1, 1] == 0)
        )
    ]
    starts.append(last)
    sheet_count = len(starts) - 1
    EAR_SIZE = 512
    ear_picture = np.zeros((2 * EAR_SIZE, sheet_count * EAR_SIZE, 3), np.float32)
    new_places = picture_places.copy()
    sheet_side = np.zeros(len(places), int)
    margin = 3 / EAR_SIZE
    for sheet in range(sheet_count):
        first, count = starts[sheet], (starts[sheet + 1] - starts[sheet]) // 2
        columns = int(round(picture_places[first:first + count, 1].max() / 0.07)) + 1
        rows = count // columns
        assert rows * columns == count, (sheet, rows, columns, count)
        ramp = (np.arange(EAR_SIZE, dtype=np.float32) + 0.5) / EAR_SIZE
        across, down = np.meshgrid(ramp, ramp)
        grid_x = (across - margin) / (1 - 2 * margin) * (columns - 1)
        grid_y = (down - margin) / (1 - 2 * margin) * (rows - 1)
        for sheet_face in (0, 1):
            range_ = slice(first + sheet_face * count, first + (sheet_face + 1) * count)

            def square(values):
                return values[range_].reshape((rows, columns) + values.shape[1:])

            place = between(square(places), grid_x, grid_y)
            from_edge = between(square(extra[:, 0]), grid_x, grid_y)
            is_inner = float(extra[first + sheet_face * count, 1])
            is_arm = extra[first, 2] > 0.5
            patches, mottled = noise(place * 62), noise(place * 190 + 7)
            nap = smooth(0.35, 0.65, noise(place * vec(48, 48, 70) + 2 * patches[..., None]))
            color = (
                vec(0.90, 0.282, 0.262)
                * (
                    0.88 + 0.10 * patches + 0.07 * mottled + 0.07 * nap
                )[..., None] if is_pum else vec(0.515, 0.462, 0.392)
                * (0.87 + 0.10 * patches + 0.09 * mottled + 0.09 * nap)[..., None]
            )
            if is_pum and (not is_arm):
                inside = smooth(0.6, 3.4, from_edge + mottled * 1.6 - 0.8)
                wear = smooth(0.30, 0.62, patches * 0.6 + mottled * 0.5)
                worn = vec(0.76, 0.44, 0.35) * (0.84 + 0.22 * mottled)[..., None]
                net = (
                    vec(0.80, 0.40, 0.30)
                    * (
                        0.78
                        + 0.36 * smooth(
                            -0.2, 0.7,
                            np.sin(place[..., 2] * 4200) * np.sin((place[..., 0] + place[..., 1]) * 3600)
                        )
                    )[..., None]
                )
                color = mix(color, net, (0.35 + 0.6 * inside)[..., None]) if not is_inner else mix(
                    color * 0.96, worn, (inside * (0.35 + 0.6 * wear))[..., None]
                )
            elif is_pum:
                color = color * (1 - 0.22 * (1 - smooth(-1, 2.5, from_edge)))[..., None]
            elif is_inner:
                color = (
                    mix(
                        color, vec(0.63, 0.45, 0.385) * (0.92 + 0.14 * patches)[..., None],
                        smooth(3.2, 4.6, from_edge + mottled * 1.2 - 0.6)[..., None]
                    ) * (1 - 0.25 * smooth(1, 4, from_edge) * (1 - smooth(4, 7, from_edge)))[..., None]
                )
            ear_picture[
                sheet_face * EAR_SIZE:(sheet_face + 1) * EAR_SIZE, sheet * EAR_SIZE:(sheet + 1) * EAR_SIZE
            ] = to_srgb(
                color * brightness * tint * mix(0.8, 1, between(square(shade), grid_x, grid_y))[..., None]
            )
            numbers = np.arange(count)
            new_places[range_, 0] = (
                (sheet + margin + (1 - 2 * margin) * (numbers % columns) / (columns - 1)) / sheet_count
            )
            new_places[range_, 1] = (
                (sheet_face + margin + (1 - 2 * margin) * (numbers // columns) / (rows - 1)) / 2
            )
            sheet_side[range_] = sheet_face
    save_picture(ear_picture, name + '-ears.jpg')
    parts = [
        ('body', 'body', triangles_of('body'), None),
        ('ears' if not is_pum else 'gills_and_arms', 'ears', ear_triangles, None)
    ]
    # The rim that joins the two sheets takes its colour from the edge of the first one
    ear_corners = ear_triangles.copy()
    is_rim = sheet_side[ear_triangles].min(1) != sheet_side[ear_triangles].max(1)
    opposite = ear_corners.copy()
    for sheet in range(sheet_count):
        half = (starts[sheet + 1] - starts[sheet]) // 2
        beyond = (ear_corners >= starts[sheet] + half) & (ear_corners < starts[sheet + 1])
        opposite[beyond] -= half
    picture_corners = np.where(is_rim[:, None], opposite, ear_corners)
    parts[1] = (parts[1][0], 'ears', ear_corners, picture_corners)
    if info['ranges']['yarn'][1]:
        yarn = triangles_of('yarn')
        is_label = extra[yarn[:, 0], 2] > 2.5
        yarn_corners = yarn[~is_label]
        used = np.unique(yarn_corners)
        colors = np.round(yarn_colors[used], 5)
        unique, color_of = np.unique(colors, axis=0, return_inverse=True)
        palette_width = 64
        palette_height = -(-len(unique) // palette_width)
        palette = np.zeros((palette_height, palette_width, 3), np.float32)
        palette[np.arange(len(unique)) // palette_width, np.arange(len(unique)) % palette_width] = unique
        color_of = color_of.reshape(-1)
        new_places[used, 0] = (color_of % palette_width + 0.5) / palette_width
        new_places[used, 1] = (color_of // palette_width + 0.5) / palette_height
        save_picture(np.repeat(np.repeat(to_srgb(palette * 0.9), 8, 0), 8, 1), name + '-fuzz.png')
        parts += [('gill_fuzz', 'fuzz', yarn_corners, None), ('labels', 'labels', yarn[is_label], None)]

    # --- Turn to face +z, stand on the floor, y up
    facing = np.arctan2(face_front[1], face_front[0])
    angle = -np.pi / 2 - facing
    turn = np.array([[np.cos(angle), -np.sin(angle), 0], [np.sin(angle), np.cos(angle), 0], [0, 0, 1]])
    turned = places @ turn.T
    used = np.unique(triangles_of('body'))
    low, high = turned[used].min(0), turned[used].max(0)
    turned = (
        turned
        - [
            (low[0] + high[0]) / 2, (low[1] + high[1]) / 2,
            turned[np.unique(np.concatenate([part_[2].ravel() for part_ in parts]))][:, 2].min()
        ]
    )
    turned_normals = normals @ turn.T

    def y_up(vectors):
        return np.stack([vectors[:, 0], vectors[:, 2], -vectors[:, 1]], -1)

    turned, turned_normals = y_up(turned), unit(y_up(turned_normals))
    report = []
    lines = [
        f'# {name}, a still model from the game Pum and Bu. Units: metres. Y is up, the face looks along +Z.',
        f'mtllib {name}.mtl'
    ]
    written = [0, 0, 0]
    for part_name, material, corners, picture_from in parts:
        used, corner_of = np.unique(corners, return_inverse=True)
        corner_of = corner_of.reshape(-1, 3)
        positions = np.round(turned[used], 6)
        keys = np.round(positions / 2e-6).astype(np.int64)
        # The six squares share their edges: sew them into one closed skin
        if part_name == 'body':
            group = np.full(len(used), -1)
            spots, spot_of = np.unique(
                np.round(turned[used] / 5e-5).astype(np.int64), axis=0, return_inverse=True
            )
            spot_of = spot_of.reshape(-1)
            sums = np.zeros((len(spots), 3))
            counts = np.bincount(spot_of)
            for axis in range(3):
                np.add.at(sums[:, axis], spot_of, turned[used][:, axis])
            out_places = sums / counts[:, None]
            out_normals = np.zeros((len(spots), 3))
            for axis in range(3):
                np.add.at(out_normals[:, axis], spot_of, turned_normals[used][:, axis])
            out_normals = unit(out_normals)
        else:
            out_places, out_normals, spot_of = turned[used], turned_normals[used], np.arange(len(used))
        triangles = spot_of[corner_of]
        real = (
            (triangles[:, 0] != triangles[:, 1]) & (triangles[:, 1] != triangles[:, 2])
            & (triangles[:, 0] != triangles[:, 2])
        )
        picture_used = (picture_from if picture_from is not None else corners)[real]
        triangles = triangles[real]
        picture_ids, picture_triangles = np.unique(picture_used, return_inverse=True)
        picture_triangles = picture_triangles.reshape(-1, 3)
        volume = (
            np.einsum(
                'ij,ij->i', out_places[triangles[:, 0]],
                np.cross(out_places[triangles[:, 1]], out_places[triangles[:, 2]])
            ).sum() / 6
        )
        face_normals = np.cross(
            out_places[triangles[:, 1]] - out_places[triangles[:, 0]],
            out_places[triangles[:, 2]] - out_places[triangles[:, 0]]
        )
        agree = ((face_normals * out_normals[triangles].sum(1)).sum(1) > 0).mean()
        if agree < 0.5:
            triangles = triangles[:, ::-1]
            picture_triangles = picture_triangles[:, ::-1]
            volume = -volume
            agree = 1 - agree
        edges = np.sort(np.concatenate([triangles[:, [0, 1]], triangles[:, [1, 2]], triangles[:, [2, 0]]]), 1)
        edge_counts = np.unique(edges, axis=0, return_counts=True)[1]
        assert np.isfinite(out_places).all() and np.isfinite(out_normals).all() and np.isfinite(
            new_places[picture_ids]
        ).all(), part_name
        lines.append(f'o {name}_{part_name}')
        lines += ['v %.6f %.6f %.6f' % tuple(row_) for row_ in out_places]
        lines += ['vt %.6f %.6f' % (row_[0], 1 - row_[1]) for row_ in new_places[picture_ids]]
        lines += ['vn %.4f %.4f %.4f' % tuple(row_) for row_ in out_normals]
        lines += [f'usemtl {name}_{material}', 's 1']
        places_before, pictures_before, normals_before = written
        lines += [
            'f ' + ' '.join(
                (
                    f'{corner + places_before + 1}/{picture_corner + pictures_before + 1}/{corner + normals_before + 1}'
                    for (corner, picture_corner) in zip(row_, picture_row)
                )
            ) for (row_, picture_row) in zip(triangles.tolist(), picture_triangles.tolist())
        ]
        written = [
            places_before + len(out_places), pictures_before + len(picture_ids),
            normals_before + len(out_normals)
        ]
        report.append(
            f'{part_name}: {len(out_places)} points, {len(triangles)} triangles, '
            f'facings agree {agree * 100:.1f}%, open edges {(edge_counts != 2).sum()}, volume {volume * 1000:.2f} l'
        )
    open(OUT + name + '.obj', 'w').write('\n'.join(lines) + '\n')
    material_lines = []
    for material, picture in {
        'body': name + '-body.jpg', 'ears': name + '-ears.jpg', 'fuzz': name + '-fuzz.png', 'labels': None
    }.items():
        if any((part_[1] == material for part_ in parts)):
            material_lines += (
                [
                    f'newmtl {name}_{material}', 'Ka 1 1 1', 'Kd 1 1 1' if picture else 'Kd 0.87 0.86 0.83',
                    'Ks 0.02 0.02 0.02', 'Ns 10', 'd 1', 'illum 2'
                ] + ([f'map_Kd {picture}'] if picture else []) + ['']
            )
    open(OUT + name + '.mtl', 'w').write('\n'.join(material_lines))
    standing = turned[used]
    print(
        name,
        'size %.1f x %.1f x %.1f cm (wide, high, deep)' % tuple((standing.max(0) - standing.min(0)) * 100),
        '|', ' | '.join(report)
    )


for source, name in (('mouse', 'Bu'), ('axolotl', 'Pum')):
    if len(sys.argv) < 2 or sys.argv[1] == name:
        write_toy(source, name)
