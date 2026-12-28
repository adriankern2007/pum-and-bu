"""Models the wild food Pum and Bu forage for: eight kinds that really grow on the Washington coast, each made of
a plant
that stays and the pieces that get eaten. Everything is computed here, nothing is scanned.

  python3 -I Workshop/tools/food.py        writes Game/Assets/food/food.verts, .idx and .json

A corner is 40 bytes: place, direction, place in the picture, colour (sRGB) and shade, then the kind of stuff,
how
rough it is, how much light it lets through, and the number of the berry. shaders/45_food.metal draws it.

The functions that make a plant or a piece take `is_far`: then they use far fewer triangles. Sizes are in
metres.
"""

import site
import sys
sys.path.append(site.getusersitepackages())
import json
import os
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = HERE + '/../../Game/Assets/food/'
os.makedirs(OUT, exist_ok=True)
# Numpy's Mac matrix code warns for nothing; every number is checked before writing
np.seterr(all='ignore')
pi = np.pi
random = np.random.default_rng(7)
# What a surface is made of; the shader treats each differently
FLESH, BERRY, LEAF, STEM, SHEET, JUICY, STRAW, STONE, GILL = range(9)


def smooth(low, high, x):
    share = np.clip((x - low) / (high - low), 0, 1)
    return share * share * (3 - 2 * share)


def mix(a, b, share):
    return a + (b - a) * share


def unit(vectors):
    return vectors / np.maximum(np.linalg.norm(vectors, axis=-1, keepdims=True), 1e-12)


def vec(*numbers):
    return np.array(numbers, float)


def noise(places, seed=0):
    """Soft noise in space, from 0 to 1."""
    cell = np.floor(places).astype(np.int64)
    share = places - cell
    share = share * share * (3 - 2 * share)
    sum_ = 0

    def h(corner):
        bits = (
            (corner[..., 0] * 73856093 ^ corner[..., 1] * 19349663 ^ corner[..., 2] * 83492791 ^ seed * 7919)
            & 0xffffffff
        )
        bits = (bits ^ bits >> 16) * 0x7feb352d & 0xffffffff
        bits = (bits ^ bits >> 15) * 0x846ca68b & 0xffffffff
        return ((bits ^ bits >> 16) >> 8) / 16777216

    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                sum_ = (
                    sum_
                    + h(cell + np.array([dx, dy, dz])) * np.where(
                        dx, share[..., 0], 1 - share[..., 0]
                    ) * np.where(
                        dy, share[..., 1], 1 - share[..., 1]
                    ) * np.where(dz, share[..., 2], 1 - share[..., 2])
                )
    return sum_


class Mesh:
    """A mesh that grows piece by piece."""
    def __init__(self):
        self.places = []
        self.normals = []
        self.picture_places = []
        self.colors = []
        self.stuff = []
        self.triangles = []
        self.count = 0

    def add(
        self, places, triangles, picture_places, color, shade=1.0, stuff=(FLESH, 0.6, 0.3, 0), normals=None
    ):
        """Adds points and triangles. `stuff` is the kind, roughness, light let through, and berry number."""
        places = np.asarray(places, float).reshape(-1, 3)
        count = len(places)
        triangles = np.asarray(triangles).reshape(-1, 3)
        # Faces lend their direction to every point at the same place, so seams don't show
        if normals is None:
            spots, spot_of = np.unique(np.round(places / 2e-6).astype(np.int64), axis=0, return_inverse=True)
            spot_of = spot_of.reshape(-1)
            faces = np.cross(
                places[triangles[:, 1]] - places[triangles[:, 0]],
                places[triangles[:, 2]] - places[triangles[:, 0]]
            )
            sums = np.zeros((len(spots), 3))
            for corner in range(3):
                np.add.at(sums, spot_of[triangles[:, corner]], faces)
            normals = unit(sums)[spot_of]
        self.places.append(places)
        self.normals.append(np.asarray(normals).reshape(-1, 3))
        self.picture_places.append(
            np.broadcast_to(np.asarray(picture_places, float).reshape(-1, 2), (count, 2))
        )
        self.colors.append(
            np.concatenate(
                [
                    np.broadcast_to(np.asarray(color, float).reshape(-1, 3), (count, 3)),
                    np.broadcast_to(np.asarray(shade, float).reshape(-1, 1), (count, 1))
                ],
                1
            )
        )
        self.stuff.append(
            np.broadcast_to(np.asarray([stuff[0] / 255, stuff[1], stuff[2], stuff[3] / 255]), (count, 4))
        )
        self.triangles.append(triangles + self.count)
        self.count += count
        return self

    def place_mesh(self, other, turn=np.eye(3), at=(0, 0, 0), size=1.0):
        """Adds another mesh, turned, sized and placed."""
        for places, normals, picture_places, colors, stuff, triangles in zip(
            other.places, other.normals, other.picture_places, other.colors, other.stuff, other.triangles
        ):
            self.places.append(places * size @ turn.T + np.asarray(at))
            self.normals.append(normals @ turn.T)
            self.picture_places.append(picture_places)
            self.colors.append(colors)
            self.stuff.append(stuff)
        self.triangles += [triangles + self.count for triangles in other.triangles]
        self.count += other.count
        return self


def quads(rows, columns):
    """The triangles of a grid of points."""
    first = (np.arange(rows - 1)[:, None] * columns + np.arange(columns - 1)).ravel()
    return np.stack(
        [first, first + 1, first + columns + 1, first, first + columns + 1, first + columns], 1
    ).reshape(-1, 3)


def turn(axis, angle):
    """The matrix that turns round an axis."""
    axis = unit(np.asarray(axis, float))
    cross_ = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
    return np.eye(3) + np.sin(angle) * cross_ + (1 - np.cos(angle)) * cross_ @ cross_


def toward(direction, hint=(1, 0.13, 0.02)):
    """A matrix that makes z point in this direction."""
    direction = unit(np.asarray(direction, float))
    sideways = np.cross(direction, hint)
    sideways = np.cross(direction, (0, 1, 0)) if np.linalg.norm(sideways) < 1e-3 else sideways
    sideways = unit(sideways)
    return np.stack([np.cross(sideways, direction), sideways, direction], 1)


def lathe(radii, heights, around):
    """A turned shape: rows of radius and height. Returns points, angles, and how far down the rows each
    is.
    """
    angles = np.linspace(0, 2 * pi, around)
    radii = np.asarray(radii, float)
    heights = np.asarray(heights, float)
    radii = radii[:, None] * np.ones(around) if radii.ndim == 1 else radii
    heights = heights[:, None] * np.ones(around) if heights.ndim == 1 else heights
    return np.stack(
        [radii * np.cos(angles), radii * np.sin(angles), heights], -1
    ), np.broadcast_to(angles, radii.shape), np.broadcast_to(
        np.linspace(0, 1, len(radii))[:, None], radii.shape
    )


def curve(points, count):
    """A smooth line through points."""
    points = np.asarray(points, float)
    at = np.linspace(0, len(points) - 1, count)
    piece = np.clip(at.astype(int), 0, len(points) - 2)
    share = (at - piece)[:, None]

    def point(number):
        return points[np.clip(number, 0, len(points) - 1)]

    p0, p1, p2, p3 = point(piece - 1), point(piece), point(piece + 1), point(piece + 2)
    return (
        p1
        + 0.5 * share * (
            p2 - p0 + share * (2 * p0 - 5 * p1 + 4 * p2 - p3 + share * (3 * (p1 - p2) + p3 - p0))
        )
    )


def tube(line, radius, around=8, closed=True):
    """A round stalk along a line."""
    line = np.asarray(line, float)
    radius = np.broadcast_to(np.asarray(radius, float), (len(line),)).copy()
    if closed:
        line = np.concatenate([line[:1], line, line[-1:]])
        radius = np.concatenate([[0], radius, [0]])
    direction = unit(np.gradient(line, axis=0) + 1e-12)
    direction[0] = direction[min(2, len(direction) - 1)]
    direction[-1] = direction[max(-3, -len(direction))]
    side = np.zeros_like(direction)
    side[0] = toward(direction[0])[:, 0]
    for number in range(1, len(direction)):
        side[number] = unit(side[number - 1] - direction[number] * (side[number - 1] @ direction[number]))
    other_side = np.cross(direction, side)
    angles = np.linspace(0, 2 * pi, around + 1)
    return (
        line[:, None] + radius[:, None, None] * (
            side[:, None] * np.cos(angles)[:, None] + other_side[:, None] * np.sin(angles)[:, None]
        ),
        quads(len(line), around + 1),
        np.stack(np.meshgrid(angles / (2 * pi), np.linspace(0, 1, len(line))), -1)
    )


def leaflet(
    mesh, length, width, at, turn, color, rows=22, columns=9, teeth=11, tooth_depth=0.13, fold=0.35,
    droop=0.5, seed=0, lets_through=0.55, rough=0.42, widest=0.45
):
    """One leaf: `peak` is where along its length it is widest, `teeth` and `cut` shape its edge."""
    along = np.linspace(0, 1, rows)[:, None]
    across = np.linspace(-1, 1, columns)[None]
    outline = (
        np.power(np.sin(pi * np.power(along, np.log(0.5) / np.log(widest))), 0.8) * (1 - 0.25 * along) + 0.012
    )
    saw = 1 + tooth_depth * (along * teeth % 1 - 0.6) * smooth(0, 0.12, along) * (np.abs(across) > 0.98)
    x, y = np.broadcast_arrays(across * outline * width * saw, along * length)
    z = (
        np.abs(x) * fold + -droop * length * along * along * 0.5
        + 0.0008 * np.sin(
            along * pi * teeth * 0.9 + np.abs(across) * 2
        ) * (1 - np.abs(across)) * length / 0.03
        + (noise(np.stack([x * 160 + seed, y * 160, x * 0 + seed], -1)) - 0.5) * length * 0.05
    )
    x, y, z = np.broadcast_arrays(x, y, z)
    places = np.stack([x, y, z], -1) @ np.asarray(turn).T + np.asarray(at)
    picture_places = np.stack(np.broadcast_arrays(along, across), -1)
    mottled = noise(places * 220, 3)[..., None]
    colors = np.asarray(color) * (0.82 + 0.36 * mottled) * (1 - 0.10 * np.abs(across)[..., None])
    mesh.add(
        places, quads(rows, columns), picture_places, np.clip(colors, 0, 1),
        np.broadcast_to(0.75 + 0.25 * np.abs(across), x.shape), (LEAF, rough, lets_through, 0)
    )


def trefoil(mesh, at, direction, up, length, width, color, **options):
    """Three leaflets on one stalk."""
    direction = unit(direction)
    up = unit(up - direction * (up @ direction))
    side = np.cross(direction, up)
    for angle, size in ((0, 1.0), (1.25, 0.9), (-1.25, 0.9)):
        along = unit(direction * np.cos(angle) + side * np.sin(angle))
        across = np.cross(along, up)
        leaflet(
            mesh, length * size, width * size, np.asarray(at) + along * 0.002,
            np.stack([across, along, up], 1), color, seed=random.random() * 50, **options
        )


# --- Mushrooms
def chanterelle(is_far, seed, size=1.0):
    """A wavy golden funnel with folds running down its outside."""
    around, rows = (33, 20) if is_far else (193, 84)
    edge_angles = np.linspace(0, 2 * pi, around)
    phase = seed * 1.7
    lobes = (
        0.10 * np.sin(3 * edge_angles + phase) + 0.06 * np.sin(5 * edge_angles + phase * 2)
        + 0.035 * np.sin(9 * edge_angles + phase * 3)
    )
    waves = (
        0.0042 * np.sin(3 * edge_angles + phase + 0.7) + 0.0030 * np.sin(5 * edge_angles + phase * 2 + 1)
        + 0.0014 * np.sin(11 * edge_angles + phase)
    )
    along = np.linspace(0, 1, rows)
    up = along / 0.62
    # Up the outside to the rim, then down into the funnel
    outside = along <= 0.62
    rim_radius = 0.033 * (1 + lobes)
    rim_height = 0.052 + waves
    up_ = np.clip(up, 0, 1)[:, None]
    inwards = np.clip((along - 0.62) / 0.38, 0, 1)[:, None]
    radii = np.where(
        outside[:, None],
        mix(
            0.0062 + 0.0030 * np.exp(-((up_ - 0.05) / 0.12) ** 2), rim_radius,
            np.power(up_, 2.7) * 0.93 + 0.07 * smooth(0.5, 1, up_)
        ),
        rim_radius * np.power(np.clip(1 - inwards, 0, 1), 0.85)
    )
    heights = np.where(
        outside[:, None], mix(-0.014, rim_height, 1 - np.power(1 - up_, 1.25)),
        mix(
            rim_height, 0.036, np.power(smooth(0, 1, inwards), 0.7)
        ) + 0.0022 * np.sin(pi * np.clip(inwards * 7, 0, 1))
    )
    angles = np.linspace(0, 2 * pi, around)[None]
    ridges = 0
    if not is_far:
        folds = np.abs(np.sin(angles * 13 + 0.8 * np.sin(up_ * 6 + angles * 2)))
        fine_folds = np.abs(np.sin(angles * 26 + 0.8 * np.sin(up_ * 6 + angles * 2) + 0.4))
        ridges = np.where(
            outside[:, None],
            (
                mix(folds, np.maximum(folds * 0.8, fine_folds), smooth(0.5, 0.8, up_)) ** 1.6 - 0.35
            ) * 0.00165 * smooth(0.28, 0.62, up_) * smooth(1.0, 0.93, up_),
            0
        )
    places, angle, _ = lathe(radii, heights, around)
    outwards = unit(np.stack([np.cos(angle), np.sin(angle), np.full_like(angle, -0.7)], -1))
    places = places + outwards * np.broadcast_to(ridges, angle.shape)[..., None]
    places[..., 0] += 0.006 * np.sin(np.clip(places[..., 2], 0, 0.06) * 32 + seed)
    places *= 1 + (noise(places * 55, seed) - 0.5)[..., None] * 0.09
    mottled = noise(places * 90, seed + 4)[..., None]
    up3 = np.broadcast_to(up_, angle.shape)[..., None]
    is_outside = np.broadcast_to(outside[:, None], angle.shape)[..., None]
    inwards3 = np.broadcast_to(inwards, angle.shape)[..., None]
    color = (
        np.where(
            is_outside, mix(vec(0.95, 0.80, 0.50), vec(0.96, 0.66, 0.20), smooth(0.1, 0.6, up3)),
            mix(vec(0.97, 0.70, 0.22), vec(0.93, 0.52, 0.07), smooth(0.05, 0.7, inwards3))
        ) * (0.88 + 0.2 * mottled)
    )
    color = np.where(is_outside, color * (1 + np.broadcast_to(ridges, angle.shape)[..., None] * 180), color)
    color = mix(color, vec(0.30, 0.20, 0.12), (smooth(0.008, -0.004, places[..., 2]) * 0.75)[..., None])
    shade = np.where(
        is_outside, mix(0.55, 1.0, smooth(0.0, 0.5, up3) * 0.4 + smooth(0.9, 1.0, up3) * 0.6),
        mix(1.0, 0.62, smooth(0.2, 1.0, inwards3))
    )[..., 0]
    places *= size
    return Mesh().add(
        places, quads(rows, around),
        np.stack([angle / (2 * pi), np.broadcast_to(along[:, None], angle.shape)], -1), np.clip(color, 0, 1),
        shade, (FLESH, 0.55, 0.42, 0)
    )


def cap_mushroom(is_far, seed, cap, stem, gills, capc, size=1.0):
    """A mushroom with a cap and a stem. `cap`: radius, height, dome, flatness, dip in the middle. `stem`:
    radius at the foot and the top, its outline, its colour and the colour of its net. `cap_color`
    paints the cap.
    """
    mesh = Mesh()
    around, rows = (29, 14) if is_far else (161, 60)
    angles = np.linspace(0, 2 * pi, around)[None]
    cap_radius, cap_height, dome, flatness, dip = cap
    # Cap: from the middle of the top, over the edge, back under to the stem
    along = np.linspace(0, 1, rows)[:, None]
    over = along * pi * 0.5 / 0.62
    is_top = along <= 0.62
    under = np.clip((along - 0.62) / 0.38, 0, 1)
    wobble = 1 + 0.028 * np.sin(3 * angles + seed) + 0.018 * np.sin(5 * angles + seed * 2)
    radii = (
        np.where(
            is_top, np.power(np.clip(np.sin(np.minimum(over, pi / 2)), 0, 1), flatness),
            mix(1, stem[0] * 0.55 / cap_radius, np.power(under, 0.9))
        ) * cap_radius * wobble
    )
    heights = np.where(
        is_top,
        cap_height + dome * np.power(
            np.clip(np.cos(np.minimum(over, pi / 2)), 0, 1), 0.80
        ) - dip * np.exp(-np.power(radii / (cap_radius * 0.42), 2)),
        cap_height - 0.0045 * np.sin(
            pi * np.power(under, 0.5)
        ) * (dome / 0.02) * (1 if not gills else 0.5) + under * 0.004
    )
    if gills and (not is_far):
        gill = np.abs(np.sin(angles * 38 + 0.15 * np.sin(angles * 7))) ** 0.8
        heights = (
            heights
            - np.where(is_top, 0, (gill - 0.4) * 0.0030 * smooth(0, 0.12, under) * smooth(1.0, 0.9, under))
        )
    places, angle, _ = lathe(
        np.broadcast_to(radii, (rows, around)), np.broadcast_to(heights, (rows, around)), around
    )
    places = places * (1 + (noise(places * 48, seed) - 0.5)[..., None] * 0.07 * np.array([1, 1, 0.6]))
    is_top3 = np.broadcast_to(is_top, angle.shape)[..., None]
    under3 = np.broadcast_to(under, angle.shape)[..., None]
    from_middle = np.hypot(places[..., 0], places[..., 1])[..., None] / cap_radius
    color = np.where(
        is_top3, capc(places, from_middle, seed),
        (
            vec(0.93, 0.88, 0.74) if gills else vec(0.88, 0.82, 0.55)
        ) * (0.90 + 0.16 * noise(places * 300, seed + 1)[..., None])
    )
    if gills and (not is_far):
        color = np.where(
            is_top3, color, color * (1 - 0.42 * (1 - np.broadcast_to(gill, angle.shape)[..., None]))
        )
    shade = np.where(is_top3, 1.0, mix(0.72, 0.42, under3))[..., 0]
    mesh.add(
        places, quads(rows, around)[:, ::-1],
        np.stack([angle / (2 * pi), np.broadcast_to(along, angle.shape)], -1), np.clip(color, 0, 1), shade,
        (FLESH, 0.56 if not gills else 0.46, 0.26, 0)
    )
    stem_rows = 8 if is_far else 30
    along = np.linspace(0, 1, stem_rows)
    stem_radii = stem[0] * (1 - along) * 1.0 + stem[1] * along
    stem_radii = np.interp(along, np.linspace(0, 1, len(stem[2])), stem[2]) * stem[0]
    heights = mix(-0.012, cap_height + 0.002, along)
    places, angle, _ = lathe(
        np.concatenate([[0], stem_radii, [0]]), np.concatenate([heights[:1], heights, heights[-1:]]),
        21 if is_far else 57
    )
    places[..., 0] += 0.0035 * np.sin(places[..., 2] * 40 + seed)
    places *= 1 + (noise(places * 70, seed + 9) - 0.5)[..., None] * np.array([0.12, 0.12, 0])
    mottled = noise(places * vec(260, 260, 60), seed + 2)[..., None]
    color = stem[3] * (0.90 + 0.18 * mottled)
    net = (
        np.abs(np.sin(angle * 17 + places[..., 2] * 260)) * np.abs(np.sin(angle * 17 - places[..., 2] * 260))
    )
    color = mix(
        color, stem[4],
        ((1 - smooth(0.05, 0.35, net)) * 0.35 * smooth(0.2, 0.9, places[..., 2] / cap_height))[..., None]
    )
    color = mix(color, vec(0.30, 0.21, 0.13), (smooth(0.009, -0.003, places[..., 2]) * 0.8)[..., None])
    mesh.add(
        places, quads(stem_rows + 2, places.shape[1]), np.stack([angle / (2 * pi), places[..., 2] * 20], -1),
        np.clip(color, 0, 1), mix(0.8, 0.62, smooth(cap_height * 0.55, cap_height, places[..., 2])),
        (FLESH, 0.62, 0.30, 0)
    )
    for part in mesh.places:
        part *= size
    return mesh


def bolete_color(places, from_middle, seed):
    mottled = noise(places * 70, seed)[..., None]
    return mix(
        mix(vec(0.60, 0.36, 0.17), vec(0.42, 0.22, 0.09), mottled), vec(0.80, 0.62, 0.40),
        smooth(0.90, 1.02, from_middle) * 0.75
    )


def russula_color(places, from_middle, seed):
    mottled = noise(places * 60, seed)[..., None]
    spots = noise(places * 150, seed + 3)[..., None]
    return mix(
        mix(vec(0.72, 0.17, 0.20), vec(0.55, 0.08, 0.14), mottled), vec(0.80, 0.55, 0.30),
        smooth(0.55, 0.0, from_middle) * 0.55 * smooth(0.3, 0.7, spots)
    )


def bolete(is_far, seed, size=1.0):
    return cap_mushroom(
        is_far, seed, (0.034, 0.043, 0.026, 0.80, 0.0),
        (
            0.0185, 0.012, [0.75, 1.0, 1.02, 0.92, 0.78, 0.68, 0.64, 0.62], vec(0.90, 0.83, 0.68),
            vec(0.97, 0.94, 0.86)
        ),
        False, bolete_color, size
    )


def russula(is_far, seed, size=1.0):
    return cap_mushroom(
        is_far, seed, (0.036, 0.043, 0.015, 0.62, 0.006),
        (
            0.0105, 0.010, [0.9, 1.05, 1.0, 0.96, 0.94, 0.96, 1.05], vec(0.96, 0.92, 0.88),
            vec(0.95, 0.80, 0.78)
        ),
        True, russula_color, size
    )


# --- Berries
def ball(rows, columns):
    """A ball of radius 1 as a grid of points."""
    down = np.linspace(0, pi, rows)[:, None]
    round_about = np.linspace(0, 2 * pi, columns)[None]
    return np.stack(
        np.broadcast_arrays(
            np.sin(down) * np.cos(round_about), np.sin(down) * np.sin(round_about), np.cos(down)
        ),
        -1
    )


def salmonberry(is_far, seed):
    """Many small beads round a core. It hangs from its top; the tip points away from the stalk, up along z
    here.
    """
    mesh = Mesh()
    half_length, radius = 0.015, 0.0125
    bead = ball(5, 7) if is_far else ball(9, 13)
    bead_triangles = quads(bead.shape[0], bead.shape[1])[:, ::-1]
    dice = np.random.default_rng(seed)
    ripe = 0.35 + 0.65 * dice.random()
    core = ball(6, 9) if is_far else ball(12, 17)
    mesh.add(
        core * vec(radius * 0.86, radius * 0.86, half_length * 0.9) + vec(0, 0, half_length),
        quads(core.shape[0], core.shape[1])[:, ::-1], (0, 0), vec(0.80, 0.24, 0.08), 0.35,
        (BERRY, 0.35, 0.4, 0)
    )
    row = 0
    for level in np.linspace(-0.80, 0.97, 8):
        ring_radius = np.sqrt(max(0, 1 - level * level))
        beads_here = max(1, int(round(ring_radius * 2 * pi * radius / 0.0046)))
        row += 1
        for number in range(beads_here):
            angle = (number + 0.5 * (row % 2) + 0.12 * dice.random()) / beads_here * 2 * pi
            direction = vec(ring_radius * np.cos(angle), ring_radius * np.sin(angle), level)
            color = mix(
                vec(0.98, 0.42, 0.05), vec(0.82, 0.06, 0.04),
                np.clip(ripe * 0.9 + 0.25 * (dice.random() - 0.5) - 0.22 * level, 0, 1)
            )
            bead_size = 0.00275 * (0.90 + 0.2 * dice.random())
            middle = direction * vec(radius, radius, half_length) * 0.93 + vec(0, 0, half_length)
            normals = bead
            places = bead * bead_size + middle
            shade = (
                0.35
                + 0.65 * np.clip(
                    normals @ unit(direction / vec(radius, radius, half_length)) * 0.75 + 0.45, 0, 1
                )
            )
            mesh.add(places, bead_triangles, (0, 0), color, shade, (BERRY, 0.16, 0.20, 0), normals=normals)
    return mesh


def huckleberries(is_far, seed):
    """Three small round berries on one twig."""
    mesh = Mesh()
    dice = np.random.default_rng(seed)
    places, triangles, picture_places = tube(
        curve([(0, 0, 0), (0.002, 0.001, 0.010), (-0.001, 0.002, 0.020)], 4 if is_far else 9),
        [0.0011] * (4 if is_far else 9), 5 if is_far else 7
    )
    mesh.add(places, triangles, picture_places, vec(0.55, 0.60, 0.25), 0.8, (STEM, 0.5, 0.3, 0))
    berry = ball(8, 12) if is_far else ball(20, 29)
    for number, (at, size) in enumerate(
        (((0.0095, 0.001, 0.019), 1.0), ((-0.0085, 0.0055, 0.0215), 0.92), ((0.0005, -0.0075, 0.0275), 1.05))
    ):
        size *= 0.0082
        at = vec(*at)
        direction = unit(at - vec(0, 0.002, 0.012))
        turn_ = toward(direction)
        points = berry.copy()
        up = berry[..., 2]
        points = points * (1 - 0.12 * np.exp(-((1 - up) / 0.05) ** 1.0))[..., None]
        points = points @ turn_.T * size + at
        crown = smooth(0.955, 0.985, up) * smooth(1.001, 0.992, up)
        color = mix(
            vec(0.80, 0.04, 0.04), vec(0.93, 0.13, 0.07), noise(points * 180, seed + number)[..., None] * 0.6
        )
        color = mix(color, vec(0.35, 0.05, 0.04), (crown * 0.9)[..., None])
        mesh.add(
            points, quads(berry.shape[0], berry.shape[1])[:, ::-1], np.stack([up * 0 + number, up], -1),
            color, 0.72 + 0.28 * smooth(-1, 0.4, up), (BERRY, 0.13, 0.12, number + 1)
        )
        stalk, stalk_triangles, stalk_picture = tube(
            [vec(0, 0.002, 0.012), at - direction * size * 0.9], 0.0006, 5
        )
        mesh.add(
            stalk, stalk_triangles, stalk_picture, vec(0.55, 0.60, 0.25), 0.7, (STEM, 0.5, 0.3, number + 1)
        )
    leaflet(
        mesh, 0.013, 0.0052, vec(0, 0.002, 0.016), toward((0.2, 0.3, 1)) @ turn((0, 0, 1), seed),
        vec(0.42, 0.60, 0.22), rows=8 if is_far else 14, columns=5, teeth=0, tooth_depth=0, widest=0.5
    )
    return mesh


def strawberry(is_far, seed):
    """It sits on its leafy cap, tip up along z."""
    mesh = Mesh()
    around, rows = (25, 16) if is_far else (97, 64)
    along = np.linspace(0, 1, rows)
    radius = 0.0158
    outline = np.power(np.sin(pi * np.power(along, 0.60)), 0.72) * (1 - 0.24 * along)
    outline /= outline.max()
    heights = 0.001 + along * 0.031
    places, angle, along_ = lathe(outline * radius, heights, around)
    places[..., :2] *= (1 + 0.05 * np.sin(angle * 3 + seed) + 0.03 * np.sin(angle * 5 + seed * 2))[..., None]
    places *= 1 + (noise(places * 70, seed) - 0.5)[..., None] * 0.08
    mottled = noise(places * 120, seed)[..., None]
    color = mix(vec(0.86, 0.06, 0.05), vec(0.72, 0.02, 0.04), mottled)
    color = mix(color, vec(0.97, 0.80, 0.60), (smooth(0.16, 0.0, along_) * 0.85)[..., None])
    mesh.add(
        places, quads(rows, around), np.stack([angle / (2 * pi), along_], -1), color,
        mix(0.7, 1.0, smooth(0, 0.3, along_)), (STRAW, 0.20, 0.55, 0)
    )
    for number in range(9):
        angle_ = number / 9 * 2 * pi + 0.2 * random.random()
        direction = vec(np.cos(angle_), np.sin(angle_), 0)
        up = vec(0, 0, 1)
        leaf_along = unit(direction + up * (0.30 if number % 2 else -0.05))
        leaf_across = np.cross(leaf_along, up)
        leaflet(
            mesh, 0.0125, 0.0034, direction * 0.002 + vec(0, 0, 0.0015),
            np.stack([leaf_across, leaf_along, np.cross(leaf_across, leaf_along)], 1), vec(0.40, 0.58, 0.20),
            rows=7 if is_far else 12, columns=5, teeth=0, tooth_depth=0, widest=0.35, droop=0.3
        )
    stalk, stalk_triangles, stalk_picture = tube(
        [(0, 0, 0.002), (0, 0, -0.006), (0.001, 0, -0.013)], 0.0012, 6
    )
    mesh.add(stalk, stalk_triangles, stalk_picture, vec(0.50, 0.58, 0.25), 0.8, (STEM, 0.5, 0.3, 0))
    return mesh


# --- Beach greens
def sealettuce(is_far, seed):
    """A soft broad sheet, thin enough for the light to come through, with a gently crumpled rim."""
    rows, columns = (40, 13) if is_far else (120, 45)
    along = np.linspace(0, 1, rows)[:, None]
    across = np.linspace(-1, 1, columns)[None]
    phase = seed * 2.1
    side = np.sign(across)
    width = (
        0.005
        + 0.037 * np.power(np.clip(np.sin(pi * np.power(np.clip(along * 0.99, 0, 1), 1.12)), 0, 1), 0.55)
    )
    width = (
        width
        * (1 + 0.10 * np.sin(along * 7 + phase + side * 1.4) + 0.04 * np.sin(along * 15 + phase * 2 + side))
    )
    from_middle = np.abs(across)
    rim = from_middle ** 2.2
    free = smooth(0.05, 0.35, along) * smooth(1.04, 0.86, along)
    wave_phase = along * 13 + phase * 1.7 + side * 1.2 + 1.1 * np.sin(along * 4 + phase)
    wave = np.sin(wave_phase) * 0.8 + 0.2 * np.sin(wave_phase * 1.9 + 1.0)
    x = across * width * (1 - 0.06 * rim)
    y = (
        0.012 * np.sin(along * 4.2 + phase) * along + rim * 0.0052 * wave * free
        + 0.0060 * (across * across) * free + 0.024 * along * along
        + 0.0016 * np.sin(across * 5 + along * 9 + phase) * free
    )
    z = along * 0.078 + 0.007 * (1 - across * across) * smooth(0.80, 1, along)
    x, y, z = np.broadcast_arrays(x, y, z)
    places = np.stack([x, y, z], -1)
    mottled = noise(places * 90, seed)[..., None]
    color = mix(vec(0.27, 0.42, 0.11), vec(0.15, 0.30, 0.07), mottled)
    color = mix(color, vec(0.40, 0.52, 0.20), (np.broadcast_to(rim, x.shape) * 0.40)[..., None])
    return Mesh().add(
        places, quads(rows, columns), np.stack(np.broadcast_arrays(along, across), -1), color,
        mix(0.55, 1.0, smooth(0, 0.4, np.broadcast_to(along, x.shape))), (SHEET, 0.24, 0.42, 0)
    )


def beans(mesh, points_, radius, is_far, color, tip_color, beads=6):
    """A jointed stem: little plump beads."""
    count = beads * (3 if is_far else 9) + 1
    line_ = curve(points_, count)
    along = np.linspace(0, 1, count)
    plump = np.abs(np.sin(pi * along * beads)) ** 0.34
    radii = radius * (0.62 + 0.38 * plump) * (1 - 0.32 * along)
    radii[-1] = radius * 0.12
    places, triangles, picture_places = tube(line_, radii, 6 if is_far else 13)
    mottled = noise(places * 260, 2)[..., None]
    near_tip = smooth(0.62, 1.0, picture_places[..., 1])[..., None]
    colors = mix(color, tip_color, near_tip) * (0.86 + 0.24 * mottled)
    plump_here = np.interp(picture_places[..., 1], along, plump)
    mesh.add(
        places, triangles, picture_places * vec(1, beads), np.clip(colors, 0, 1), 0.70 + 0.3 * plump_here,
        (JUICY, 0.24, 0.75, 0)
    )
    return line_


def seabean(is_far, seed):
    """A jointed stem with side branches, red at the tips."""
    mesh = Mesh()
    dice = np.random.default_rng(seed)
    green = vec(0.45, 0.66, 0.20)
    tip_color = mix(vec(0.60, 0.72, 0.22), vec(0.82, 0.32, 0.22), 0.25 + 0.75 * dice.random())
    stem = beans(
        mesh, [(0, 0, -0.006), (0.002, 0.001, 0.022), (-0.002, 0.002, 0.048), (0.001, 0.003, 0.074)], 0.0040,
        is_far, green, tip_color, 7
    )
    last = len(stem) - 1
    for number, share in enumerate((0.22, 0.36, 0.36, 0.50, 0.50, 0.64)):
        start = stem[int(share * last)]
        angle = number * pi * 0.93 + seed + 0.4 * dice.random()
        direction = vec(np.cos(angle), np.sin(angle), 0)
        height = (0.034 - 0.020 * share) * (0.9 + 0.3 * dice.random())
        beans(
            mesh,
            [
                start, start + direction * height * 0.32 + vec(0, 0, height * 0.35),
                start + direction * height * 0.46 + vec(0, 0, height)
            ],
            0.0031, is_far, green, tip_color, 4
        )
    return mesh


# --- The plants that stay
def young_patch(make):
    """Three small young ones that stay in the ground."""
    def f(is_far):
        mesh = Mesh()
        for angle, away, size, seed in (
            (0.6, 0.050, 0.34, 11), (2.9, 0.042, 0.26, 12), (4.4, 0.055, 0.30, 13)
        ):
            mesh.place_mesh(
                make(1, seed), turn((np.sin(angle), np.cos(angle), 0), 0.22) @ turn((0, 0, 1), angle * 3),
                (away * np.cos(angle), away * np.sin(angle), -0.001), size
            )
        return mesh

    return f


def salmonberry_canes(is_far):
    """Salmonberry: thorny little canes with toothed leaves in threes."""
    mesh = Mesh()
    slots = []
    green = vec(0.36, 0.52, 0.17)
    for angle, height, length in ((0.3, 0.17, 0.10), (2.5, 0.15, 0.11), (4.5, 0.135, 0.09)):
        direction = vec(np.cos(angle), np.sin(angle), 0)
        line_ = curve(
            [
                (0, 0, -0.01), direction * length * 0.22 + vec(0, 0, height * 0.62),
                direction * length * 0.62 + vec(0, 0, height),
                direction * length * 1.15 + vec(0, 0, height * 0.88)
            ],
            9 if is_far else 26
        )
        places, triangles, picture_places = tube(
            line_, np.linspace(0.0030, 0.0014, len(line_)), 5 if is_far else 9
        )
        mesh.add(
            places, triangles, picture_places,
            mix(vec(0.42, 0.27, 0.14), vec(0.46, 0.50, 0.22), picture_places[..., 1:2]), 0.8,
            (STEM, 0.6, 0.15, 0)
        )
        last = len(line_) - 1
        for share, side in ((0.52, 1), (0.74, -1), (1.0, 0)):
            start = line_[int(share * last)]
            sideways = np.cross(direction, (0, 0, 1)) * side
            way = unit(direction * (0.35 if side else 1) + sideways * 1.0 + vec(0, 0, 0.30 if side else -0.1))
            end = start + way * 0.018
            places, triangles, picture_places = tube([start, end], 0.0008, 5)
            mesh.add(places, triangles, picture_places, green, 0.8, (STEM, 0.5, 0.3, 0))
            trefoil(
                mesh, end, way, vec(0, 0, 1), 0.040 if side else 0.046, 0.0145, green, rows=9 if is_far else 20,
                columns=5 if is_far else 9, droop=0.7
            )
        start = line_[int(0.86 * last)]
        end = start + vec(direction[1] * 0.012, -direction[0] * 0.012, -0.022)
        places, triangles, picture_places = tube(
            curve([start, start + vec(direction[1] * 0.012, -direction[0] * 0.012, 0.002), end], 7), 0.0009, 5
        )
        mesh.add(places, triangles, picture_places, vec(0.50, 0.58, 0.26), 0.8, (STEM, 0.5, 0.3, 0))
        for number in range(5):
            petal_angle = number / 5 * 2 * pi
            leaf_along = unit(vec(np.cos(petal_angle), np.sin(petal_angle), 0.25))
            leaf_across = np.cross(leaf_along, (0, 0, 1))
            leaflet(
                mesh, 0.0095, 0.0030, end,
                np.stack([leaf_across, leaf_along, np.cross(leaf_across, leaf_along)], 1),
                vec(0.50, 0.62, 0.28), rows=6, columns=3 if is_far else 5, teeth=0, tooth_depth=0, widest=0.4
            )
        slots.append((end, turn((np.cos(angle), np.sin(angle), 0), pi - 0.12), 1.0 + 0.12 * random.random()))
    return mesh, slots


def huckleberry_twigs(is_far):
    """Red huckleberry: green angled twigs with small oval leaves."""
    mesh = Mesh()
    slots = []
    for angle, height in ((0.2, 0.165), (2.2, 0.140), (4.1, 0.155)):
        direction = vec(np.cos(angle), np.sin(angle), 0)
        points_ = [vec(0, 0, -0.01)]
        unused = 0
        for number in range(6):
            points_.append(
                points_[-1] + direction * (0.006 + 0.013 * number / 5)
                + np.cross(direction, (0, 0, 1)) * (0.012 if number % 2 else -0.012) * 0.7
                + vec(0, 0, height / 6 * (1.25 - 0.4 * number / 5))
            )
        for piece in range(6):
            places, triangles, picture_places = tube(
                np.array(points_[piece:piece + 2]), [0.0021 - 0.0002 * piece, 0.0019 - 0.0002 * piece],
                5 if is_far else 8
            )
            mesh.add(places, triangles, picture_places, vec(0.44, 0.56, 0.20), 0.85, (STEM, 0.5, 0.2, 0))
        for number in range(1, 7):
            start = points_[number]
            for side in (1, -1) if number > 1 else (1,):
                leaf_along = unit(
                    direction * 0.6 + np.cross(direction, (0, 0, 1)) * side * (1 if number % 2 else 0.7)
                    + vec(0, 0, 0.25 + 0.2 * random.random())
                )
                leaf_across = unit(np.cross(leaf_along, (0, 0, 1)))
                leaflet(
                    mesh, 0.023, 0.0076, start + leaf_along * 0.002,
                    np.stack([leaf_across, leaf_along, np.cross(leaf_across, leaf_along)], 1),
                    vec(0.38, 0.58, 0.20), rows=8 if is_far else 14, columns=5, teeth=0, tooth_depth=0,
                    widest=0.5, droop=0.35, seed=random.random() * 40
                )
        start = points_[4]
        slots.append(
            (
                start + vec(0, 0, -0.001),
                turn(np.cross((0, 0, 1), direction + vec(0.01, 0, 0)), 2.35) @ turn((0, 0, 1), angle), 1.05
            )
        )
    return mesh, slots


def strawberry_plant(is_far):
    """Beach strawberry: thick glossy leaves in threes on low stalks."""
    mesh = Mesh()
    slots = []
    green = vec(0.23, 0.45, 0.13)
    for number in range(7):
        angle = number * 2.4 + 0.3
        height = 0.035 + 0.040 * (number * 37 % 10) / 10
        length = 0.045 + 0.018 * (number * 53 % 10) / 10
        direction = vec(np.cos(angle), np.sin(angle), 0)
        line_ = curve(
            [
                (0, 0, -0.006), direction * length * 0.45 + vec(0, 0, height * 0.75),
                direction * length + vec(0, 0, height)
            ],
            5 if is_far else 12
        )
        places, triangles, picture_places = tube(line_, 0.0011, 5 if is_far else 7)
        mesh.add(places, triangles, picture_places, vec(0.52, 0.36, 0.22), 0.75, (STEM, 0.6, 0.2, 0))
        trefoil(
            mesh, line_[-1], unit(direction + vec(0, 0, 0.15)), vec(0, 0, 1) - direction * 0.1, 0.030, 0.0125,
            green * (1 + 0.25 * random.random()), rows=9 if is_far else 18, columns=5 if is_far else 9, teeth=6,
            tooth_depth=0.22, widest=0.62, rough=0.30, lets_through=0.40, fold=0.28, droop=0.35
        )
    for angle, length in ((0.9, 0.088), (3.1, 0.080), (5.2, 0.092)):
        direction = vec(np.cos(angle), np.sin(angle), 0)
        line_ = curve(
            [
                (0, 0, 0), direction * length * 0.4 + vec(0, 0, 0.040),
                direction * length * 0.85 + vec(0, 0, 0.036), direction * length + vec(0, 0, 0.030)
            ],
            6 if is_far else 14
        )
        places, triangles, picture_places = tube(line_, 0.0010, 5 if is_far else 7)
        mesh.add(places, triangles, picture_places, vec(0.52, 0.50, 0.24), 0.8, (STEM, 0.6, 0.2, 0))
        slots.append(
            (
                line_[-1], turn(np.cross((0, 0, 1), direction), 2.35 + 0.2 * random.random()),
                1.0 + 0.15 * random.random()
            )
        )
    # One white flower
    flower = vec(-0.030, 0.030, 0.062)
    places, triangles, picture_places = tube(
        curve([(0, 0, 0), flower * vec(0.6, 0.6, 0.8), flower], 8), 0.0009, 5
    )
    mesh.add(places, triangles, picture_places, vec(0.52, 0.50, 0.24), 0.8, (STEM, 0.6, 0.2, 0))
    for number in range(5):
        petal_angle = number / 5 * 2 * pi
        leaf_along = unit(vec(np.cos(petal_angle), np.sin(petal_angle), 0.22))
        leaf_across = np.cross(leaf_along, (0, 0, 1))
        leaflet(
            mesh, 0.0110, 0.0056, flower,
            np.stack([leaf_across, leaf_along, np.cross(leaf_across, leaf_along)], 1), vec(0.97, 0.97, 0.94),
            rows=8, columns=5, teeth=0, tooth_depth=0, widest=0.6, droop=0.1, rough=0.6, lets_through=0.6
        )
    heart = ball(6, 9)
    mesh.add(
        heart * vec(0.0030, 0.0030, 0.0022) + flower + vec(0, 0, 0.001), quads(6, 9)[:, ::-1], (0, 0),
        vec(0.93, 0.76, 0.18), 0.9, (STEM, 0.7, 0.3, 0)
    )
    return mesh, slots


def stone_with_holdfasts(is_far):
    """A half-buried stone that the sea lettuce holds on to."""
    mesh = Mesh()
    ball_ = ball(14, 21) if is_far else ball(48, 73)
    places = ball_ * vec(0.052, 0.040, 0.024)
    places = (
        places
        * (1 + 0.30 * (noise(ball_ * 1.6 + 3, 5) - 0.5) + 0.06 * (noise(ball_ * 6, 6) - 0.5))[..., None]
    )
    places[..., 2] += 0.002
    mottled = noise(places * 160, 8)[..., None]
    fine = noise(places * 700, 9)[..., None]
    color = mix(vec(0.33, 0.34, 0.35), vec(0.50, 0.48, 0.45), mottled) * (0.85 + 0.3 * fine)
    color = mix(color, vec(0.30, 0.42, 0.12), smooth(0.5, 0.75, noise(places * 70, 12))[..., None] * 0.6)
    mesh.add(
        places, quads(ball_.shape[0], ball_.shape[1])[:, ::-1], np.stack([ball_[..., 0], ball_[..., 1]], -1),
        color, 0.95, (STONE, 0.42, 0.0, 0)
    )
    return mesh, [
        (vec(0.012, 0.004, 0.020), turn((1, 0.3, 0), -0.45), 1.0),
        (vec(-0.020, 0.010, 0.018), turn((0.4, 1, 0), -0.70) @ turn((0, 0, 1), 2.0), 0.92),
        (vec(0.004, -0.018, 0.017), turn((1, -0.2, 0), 0.80) @ turn((0, 0, 1), 3.6), 1.04)
    ]


def seabean_clump(is_far):
    """Sea beans: a low bushy patch."""
    mesh = Mesh()
    for number in range(6):
        angle = number * 2.4
        away = 0.022 + 0.030 * (number * 37 % 10) / 10
        mesh.place_mesh(
            seabean(is_far, 20 + number),
            turn(
                (np.sin(angle), -np.cos(angle), 0), -0.25 - 0.4 * random.random()
            ) @ turn((0, 0, 1), angle * 1.7),
            (away * np.cos(angle), away * np.sin(angle), -0.002), 0.50 + 0.25 * random.random()
        )
    return mesh, [
        (vec(0.030, 0.008, -0.001), turn((0, 1, 0), 0.18), 1.0),
        (vec(-0.018, 0.032, -0.001), turn((1, 0, 0), -0.2) @ turn((0, 0, 1), 2), 0.92),
        (vec(-0.008, -0.036, -0.001), turn((1, 0.4, 0), 0.2) @ turn((0, 0, 1), 4), 1.06)
    ]


def with_young(make):
    """The young ones, and where the three pieces to eat stand among them."""
    return lambda is_far: (
        young_patch(make)(is_far),
        [
            (vec(0.020, 0.012, 0), turn((0.4, 1, 0), 0.10), 1.06),
            (vec(-0.052, 0.036, 0), turn((-1, 0.2, 0), 0.16) @ turn((0, 0, 1), 2.0), 0.86),
            (vec(-0.010, -0.058, 0), turn((1, 0.3, 0), 0.15) @ turn((0, 0, 1), 4.0), 0.95)
        ]
    )


# --- What each kind is: how it is eaten, which bit goes in first, and the colour inside
def points(*list_):
    return [list(map(float, point)) for point in list_]


def bites_round(radius, height, top, *stem):
    """A cap is nibbled all the way round its rim, turned like a hamster would, and then the stem goes."""
    return points(
        *[(-radius * np.cos(i * pi / 3), -radius * np.sin(i * pi / 3), height) for i in range(6)],
        (0, 0, top), *stem
    )


KINDS = [
    dict(
        name='Chanterelle', key='chanterelle', plant=with_young(chanterelle), piece=chanterelle, way='nibble',
        flesh=[0.98, 0.86, 0.58], juice=[0.90, 0.60, 0.22], rb=0.0205,
        bite=bites_round(0.029, 0.050, 0.042, (0, 0, 0.026), (0, 0, 0.010), (0, 0, 0.0)), lean=0.25
    ),
    dict(
        name='King bolete', key='bolete', plant=with_young(bolete), piece=bolete, way='nibble',
        flesh=[0.97, 0.94, 0.84], juice=[0.80, 0.66, 0.44], rb=0.0215,
        bite=bites_round(0.027, 0.054, 0.055, (-0.005, 0, 0.034), (0.004, 0, 0.017), (-0.003, 0, 0.002)),
        lean=0.25
    ),
    dict(
        name='Shrimp russula', key='russula', plant=with_young(russula), piece=russula, way='nibble',
        flesh=[0.98, 0.95, 0.92], juice=[0.85, 0.50, 0.50], rb=0.0205,
        bite=bites_round(0.028, 0.048, 0.046, (0, 0, 0.030), (0, 0, 0.014), (0, 0, 0.0)), lean=0.25
    ),
    dict(
        name='Salmonberry', key='salmonberry', plant=salmonberry_canes, piece=salmonberry, way='pop',
        flesh=[0.99, 0.62, 0.30], juice=[0.95, 0.30, 0.08], rb=0.012,
        bite=points((0, 0, 0.030), (0, 0, 0.015), (0, 0, 0.0)), lean=0.0
    ),
    dict(
        name='Red huckleberries', key='huckleberry', plant=huckleberry_twigs, piece=huckleberries, way='pops',
        flesh=[0.98, 0.60, 0.50], juice=[0.88, 0.08, 0.06], rb=0.009,
        bite=points((0.0095, 0.001, 0.019), (-0.0085, 0.0055, 0.0215), (0.0005, -0.0075, 0.0275)), lean=0.0
    ),
    dict(
        name='Beach strawberry', key='strawberry', plant=strawberry_plant, piece=strawberry, way='nibble',
        flesh=[0.98, 0.62, 0.55], juice=[0.90, 0.10, 0.10], rb=0.0115,
        bite=points(
            (0, 0, 0.034), (0.004, 0.002, 0.026), (-0.005, -0.001, 0.021), (0.004, -0.002, 0.013),
            (0, 0, 0.006), (0, 0, 0.0)
        ),
        lean=1.5
    ),
    dict(
        name='Sea lettuce', key='sealettuce', plant=stone_with_holdfasts, piece=sealettuce, way='slurp',
        flesh=[0.55, 0.78, 0.25], juice=[0.40, 0.66, 0.18], rb=0.010,
        bite=points((0, 0.012, 0.088), (0, 0.008, 0.060), (0, 0.003, 0.030), (0, 0, 0.0)), lean=1.2
    ),
    dict(
        name='Sea beans', key='seabean', plant=seabean_clump, piece=seabean, way='crunch',
        flesh=[0.80, 0.90, 0.60], juice=[0.55, 0.72, 0.25], rb=0.0125,
        bite=points(
            (0.001, 0.003, 0.076), (0, 0.002, 0.062), (0, 0.002, 0.048), (0, 0.001, 0.034), (0, 0, 0.020),
            (0, 0, 0.006)
        ),
        lean=1.25
    )
]
vertex_parts = []
index_parts = []
kinds = []
vertex_count = index_count = 0


def write_mesh(mesh):
    """Appends a mesh to the files. Returns where its triangles lie, and its places."""
    global vertex_count, index_count
    places, normals, picture_places, colors, stuff = [
        np.concatenate(lists)
        for lists in (mesh.places, mesh.normals, mesh.picture_places, mesh.colors, mesh.stuff)
    ]
    triangles = np.concatenate(mesh.triangles)
    bytes_ = np.zeros((len(places), 40), np.uint8)
    bytes_[:, :12] = places.astype('<f4').view(np.uint8).reshape(-1, 12)
    bytes_[:, 12:24] = normals.astype('<f4').view(np.uint8).reshape(-1, 12)
    bytes_[:, 24:32] = picture_places.astype('<f4').copy().view(np.uint8).reshape(-1, 8)
    bytes_[:, 32:36] = (np.clip(colors, 0, 1) * 255 + 0.5).astype(np.uint8)
    bytes_[:, 36:40] = (np.clip(stuff, 0, 1) * 255 + 0.5).astype(np.uint8)
    assert np.isfinite(places).all() and np.isfinite(normals).all()
    vertex_parts.append(bytes_)
    index_parts.append((triangles + vertex_count).astype('<u4').ravel())
    range_ = [index_count, triangles.size]
    vertex_count += len(places)
    index_count += triangles.size
    return range_, places


# --- Build everything and write it down
for kind in KINDS:
    entry = {name_: value for (name_, value) in kind.items() if name_ not in ('plant', 'piece')}
    dice = random.bit_generator.state
    mesh, slots = kind['plant'](0)
    random.bit_generator.state = dice
    far_mesh, _ = kind['plant'](1)
    entry['plant'], places = write_mesh(mesh)
    entry['plantLo'], _ = write_mesh(far_mesh)
    entry['size'] = float(np.linalg.norm(places, axis=1).max())
    entry['slots'] = [
        dict(p=[float(x) for x in place], m=[float(x) for x in np.asarray(turn_).T.ravel()], s=float(size))
        for (place, turn_, size) in slots
    ]
    entry['pieces'] = []
    entry['piecesLo'] = []
    for variant in range(3):
        range_, places = write_mesh(kind['piece'](0, variant + 1))
        entry['pieces'].append(range_)
        entry['piecesLo'].append(write_mesh(kind['piece'](1, variant + 1))[0])
    entry['h'] = float(places[:, 2].max())
    entry['r'] = float(np.hypot(places[:, 0], places[:, 1]).max())
    kinds.append(entry)
    print(
        '%-18s plant %6d triangles (far %5d), piece %6d (far %5d), %.1f cm tall %.1f cm wide, plant reaches %.1f cm'
        % (
            entry['name'], entry['plant'][1] // 3, entry['plantLo'][1] // 3, entry['pieces'][0][1] // 3,
            entry['piecesLo'][0][1] // 3, entry['h'] * 100, entry['r'] * 200, entry['size'] * 100
        )
    )
np.concatenate(vertex_parts).tofile(OUT + 'food.verts')
np.concatenate(index_parts).tofile(OUT + 'food.idx')
json.dump(dict(kinds=kinds), open(OUT + 'food.json', 'w'))
print(vertex_count, 'points', index_count // 3, 'triangles')
