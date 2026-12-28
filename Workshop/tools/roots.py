"""Models the roots of the trees: each grows out of a trunk along +x, tapers, forks, and dips in and out of the
ground.
Used by pack.py.
"""

import numpy as np


def unit(vectors):
    return vectors / np.maximum(np.linalg.norm(vectors, axis=-1, keepdims=True), 1e-9)


def wave(random, along, frequency, waves=3):
    """A smooth random line between -1 and 1."""
    return (
        sum(
            (
                np.sin(
                    along * frequency * (1.0 + 0.83 * wave) * random.uniform(0.8, 1.2)
                    + random.uniform(0, 6.28)
                ) / (1 + 0.7 * wave) for wave in range(waves)
            )
        ) / 1.9
    )


def limb(random, length, thick, thin, start, direction, start_height, dive):
    """The centre line and the thickness of one root, finely sampled."""
    along = np.linspace(0, length, 160)
    # It wanders to the left and right
    heading = (
        direction + 0.55 * wave(random, along, 1.7 / max(length, 1.0) * 1.6) * np.clip(along / 0.5, 0, 1)
        + 0.10 * wave(random, along, 6.0) * np.clip(along / 0.3, 0, 1)
    )
    # Walk along the heading
    steps = np.stack([np.cos(heading), np.sin(heading)], 1)
    path = np.r_[[[0, 0]], np.cumsum(steps[1:] * np.diff(along)[:, None], 0)] + start
    radius = (
        (thin + (thick - thin) * (1 - along / length) ** 0.85)
        * (1 + 0.10 * wave(random, along, 5.0) + 0.05 * wave(random, along, 14.0))
    )
    share = along / length
    # How far the back of the root stands out of the ground
    # How far the back of the root stands out of the ground
    back = (
        radius * (0.72 + 0.50 * wave(random, along, 2.6))
        - dive * np.clip((share - 0.72) / 0.28, 0, 1) ** 1.3 * (thick + 0.05)
    )
    return along, path, radius, back + start_height * np.exp(-along / 0.30)


def skin(
    places, normals, picture_places, colors, triangles, along, path, radius, back, around, rings, random,
    seed, picture_start
):
    """Adds the bark of one root to the lists: rings of points round its centre line, joined by triangles."""
    chosen = np.unique(np.linspace(0, len(along) - 1, rings).round().astype(int))
    along, path, radius, back = along[chosen], path[chosen], radius[chosen].copy(), back[chosen]
    ends = np.ones(len(chosen))
    # Closed at both ends
    ends[0] = ends[-1] = 0.02
    middle = np.column_stack([path, back - radius * 1.12])
    direction = unit(np.gradient(middle, axis=0))
    side = unit(np.cross(np.array([0, 0, 1.0]), direction))
    up = np.cross(direction, side)
    angle = np.linspace(0, 2 * np.pi, around + 1)
    first_point = sum((len(surface) for surface in places))
    rng = np.random.default_rng(seed)
    phases = rng.uniform(0, 6.28, 3)
    # Not a pipe: ridged and a little taller than wide
    ridges = (
        1 + 0.07 * np.sin(3 * angle[None] + phases[0] + along[:, None] * 2.1)
        + 0.05 * np.sin(5 * angle[None] + phases[1] - along[:, None] * 3.7)
    )
    surface = (
        middle[:, None]
        + (
            side[:, None] * np.cos(angle)[None, :, None] + up[:, None] * np.sin(angle)[None, :, None] * 1.12
        ) * (radius * ends)[:, None, None] * ridges[:, :, None]
    )
    step_along = np.gradient(surface, axis=0)
    step_around = np.stack([np.roll(surface[:, :-1], -1, 1) - np.roll(surface[:, :-1], 1, 1)], 0)[0]
    step_around = np.concatenate([step_around, step_around[:, :1]], 1)
    normal = np.cross(step_along, step_around)
    # Outwards
    normal *= np.sign((normal * (surface - middle[:, None])).sum())
    normal[0] = -direction[0]
    normal[-1] = direction[-1]
    places.append(surface.reshape(-1, 3))
    normals.append(unit(normal).reshape(-1, 3))
    picture_places.append(
        np.stack(
            [
                np.broadcast_to(picture_start + angle / (2 * np.pi) * 0.42, surface.shape[:2]),
                np.broadcast_to((along / 0.80)[:, None], surface.shape[:2])
            ],
            -1
        ).reshape(-1, 2)
    )
    color = np.zeros((surface.shape[0] * surface.shape[1], 4), np.uint8)
    # Darker close to the ground
    color[:, 0] = (
        np.clip(0.45 + 0.55 * np.clip((surface[:, :, 2] + 0.005) / 0.05, 0, 1), 0, 1).reshape(-1) * 255
    )
    colors.append(color)
    per_ring = around + 1
    new_triangles = [
        (
            first_point + ring * per_ring + number, first_point + ring * per_ring + number + 1,
            first_point + (ring + 1) * per_ring + number + 1, first_point + ring * per_ring + number,
            first_point + (ring + 1) * per_ring + number + 1, first_point + (ring + 1) * per_ring + number
        ) for ring in range(len(along) - 1) for number in range(around)
    ]
    triangles.append(np.array(new_triangles).reshape(-1, 3))


def root(seed):
    """One whole root with its forks, in three levels of detail."""
    random = np.random.default_rng(900 + seed)
    length = random.uniform(2.3, 3.3)
    thick = random.uniform(0.062, 0.085)
    main = limb(random, length, thick, 0.010, np.zeros(2), 0.0, 0.13, 1.2)
    arms = [main]
    for branch in range(2 + seed % 3):
        at = int(random.uniform(0.16, 0.72) * 159)
        along, path, radius, back = main
        step = path[min(at + 3, 159)] - path[at - 3]
        direction = (
            np.arctan2(step[1], step[0]) + (1 if (branch + seed) % 2 else -1) * random.uniform(0.45, 0.85)
        )
        side_root = limb(
            random, (length - along[at]) * random.uniform(0.55, 0.95),
            radius[at] * random.uniform(0.55, 0.75), 0.006, path[at], direction, 0.0, 1.3
        )
        # A side root starts inside the thicker one
        near_fork = np.exp(-side_root[0] / 0.16)
        arms.append(
            (
                side_root[0], side_root[1], side_root[2],
                side_root[3] * (1 - near_fork) + (back[at] - radius[at] * 0.25) * near_fork
            )
        )
    levels = []

    # --- The same root with fewer and fewer points, for farther away
    for at, rings in ((14, 74), (9, 36), (6, 16)):
        places, normals, picture_places, colors, triangles = [], [], [], [], []
        for number, arm in enumerate(arms):
            skin(
                places, normals, picture_places, colors, triangles, *arm,
                at if not number else max(5, at - 3),
                rings if not number else max(8, int(rings * arm[0][-1] / length * 1.05)), random,
                seed * 10 + number, 0.37 * number
            )
        places, normals, picture_places, colors, triangles = map(
            np.concatenate, (places, normals, picture_places, colors, triangles)
        )
        # Make sure every triangle faces outwards
        face = np.cross(
            places[triangles[:, 1]] - places[triangles[:, 0]],
            places[triangles[:, 2]] - places[triangles[:, 0]]
        )
        wrong_way = (face * normals[triangles].sum(1)).sum(1) < 0
        triangles[wrong_way] = triangles[wrong_way][:, ::-1]
        levels.append(dict(p=places, n=normals, u=picture_places, c=colors, i=triangles.reshape(-1)))
    return levels
