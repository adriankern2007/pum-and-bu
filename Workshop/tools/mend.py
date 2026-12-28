"""Repairs for scanned solids, used by pack.py.

Scans are sheets: they stop at a cut edge and have no back. Here the cut edges are tucked into the ground,
root plates
get a back, and the cliffs are wrapped onto the bluff so that nobody can ever walk behind one.

A mesh is a dict of arrays: p places, n directions the surface faces, u places in its picture, c colours, i
triangles.
"""

import os
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra
from scipy import ndimage as ndimage
HERE = os.path.dirname(os.path.abspath(__file__))
# The height map: 2048 by 2048 cells over 512 metres
GRID = 2048
SIZE = 512.0
CELL = SIZE / GRID


def smooth(low, high, value):
    """0 up to `low`, 1 from `high` on, and a soft change between them."""
    share = np.clip((np.asarray(value, float) - low) / (high - low), 0, 1)
    return share * share * (3 - 2 * share)


def weld(points, corners, same=1e-4):
    """Corners that sit in the same place count as one. Returns places, triangles, and which place each
    corner has.
    """
    _, first, place_of = np.unique(
        np.round(points / same).astype(np.int64), axis=0, return_index=True, return_inverse=True
    )
    place_of = place_of.reshape(-1)
    triangles = place_of[np.asarray(corners).reshape(-1, 3).astype(int)]
    real = (
        (triangles[:, 0] != triangles[:, 1]) & (triangles[:, 1] != triangles[:, 2])
        & (triangles[:, 0] != triangles[:, 2])
    )
    return points[first], triangles[real], place_of


def cut_edge(triangles):
    """The sides that belong to one triangle only."""
    sides = np.concatenate([triangles[:, [0, 1]], triangles[:, [1, 2]], triangles[:, [2, 0]]])
    unique, count = np.unique(np.sort(sides, 1), axis=0, return_counts=True)
    return unique[count == 1]


def way_from(places, triangles, start):
    """How far every place is from the starting ones, along the surface."""
    sides = np.concatenate([triangles[:, [0, 1]], triangles[:, [1, 2]], triangles[:, [2, 0]]])
    length = np.linalg.norm(places[sides[:, 0]] - places[sides[:, 1]], axis=1) + 1e-6
    graph = coo_matrix((length, (sides[:, 0], sides[:, 1])), shape=(len(places),) * 2).tocsr()
    return np.minimum(dijkstra(graph, directed=False, indices=np.unique(start), min_only=True), 1e3)


def normals(places, triangles, place_of):
    """Smooth directions: the average of the triangles round each place, weighted by their angle there."""
    sums = np.zeros_like(places)
    for corner in range(3):
        side1 = places[triangles[:, (corner + 1) % 3]] - places[triangles[:, corner]]
        side2 = places[triangles[:, (corner + 2) % 3]] - places[triangles[:, corner]]
        normal = np.cross(side1, side2)
        size = np.linalg.norm(normal, axis=1, keepdims=True) + 1e-12
        angle = np.arctan2(size[:, 0], (side1 * side2).sum(1))
        np.add.at(sums, triangles[:, corner], normal / size * angle[:, None])
    return (sums / (np.linalg.norm(sums, axis=1, keepdims=True) + 1e-12))[place_of]


def keep_facing(normals, old):
    """Keeps them facing the way the scan did."""
    return normals * np.sign((normals * old).sum(1).mean() + 1e-9)


def tuck(mesh, width, down):
    """The cut edge goes `down` below the ground, and the rest rises out of it within `width`."""
    points = mesh['p']
    places, triangles, place_of = weld(points, mesh['i'])
    edge = cut_edge(triangles)
    if not len(edge):
        return mesh
    distance = way_from(places, triangles, edge.ravel())
    share = smooth(0, width, distance)
    moved = places.copy()
    moved[:, 2] = np.maximum(places[:, 2], 0) * share - down * (1 - share)
    result = dict(mesh)
    result['p'] = moved[place_of]
    result['n'] = keep_facing(normals(moved, triangles, place_of), mesh['n'])
    return result


def sit(mesh, drop=0.13, inner=0.26, outer=0.46):
    """The stump scans stand on a heap of forest floor with a cut rim: the heap goes down into our ground,
    so that only the wood stands out of it.
    """
    points = mesh['p']
    places, triangles, place_of = weld(points, mesh['i'])
    radius = np.hypot(places[:, 0], places[:, 1])
    moved = places.copy()
    moved[:, 2] = places[:, 2] - drop * smooth(inner, outer, radius) * np.clip(places[:, 2] / 0.08, 0, 1)
    return dict(mesh, p=moved[place_of], n=keep_facing(normals(moved, triangles, place_of), mesh['n']))


def roots(mesh, radius=0.17, sink=0.034, gain=1.35):
    """The scans of roots come with the slab of soil they lay in: the soil goes under ours, only the roots
    themselves stay in the open.
    """
    from scipy.spatial import cKDTree
    points = mesh['p']
    places, triangles, place_of = weld(points, mesh['i'])
    distance = way_from(places, triangles, cut_edge(triangles).ravel())
    tree = cKDTree(places[:, :2])
    around = tree.query_ball_point(places[:, :2], radius)
    # The soil is what lies low in the neighbourhood
    soil = np.array([np.percentile(places[near, 2], 12) for near in around])
    soil = np.array([soil[near].mean() for near in around])
    height = np.maximum(places[:, 2] - soil, 0) * gain
    share = smooth(0, 0.16, distance)
    moved = places.copy()
    moved[:, 2] = (height - sink) * share - 0.12 * (1 - share)
    return dict(mesh, p=moved[place_of], n=keep_facing(normals(moved, triangles, place_of), mesh['n']))


def fill(mesh):
    """Closes small holes in an otherwise closed scan: walks round every loop of open sides and puts a lid
    on it.
    """
    points = mesh['p']
    places, triangles, place_of = weld(points, mesh['i'])
    edge = cut_edge(triangles)
    if not len(edge):
        return mesh
    sides = set(
        map(
            tuple, np.concatenate([triangles[:, [0, 1]], triangles[:, [1, 2]], triangles[:, [2, 0]]]).tolist()
        )
    )
    next_place = {}
    for start, end in edge.tolist():
        if (start, end) in sides:
            # The lid runs the other way round
            start, end = end, start
        next_place.setdefault(start, []).append(end)
    corner_of = np.zeros(len(places), int)
    corner_of[place_of] = np.arange(len(place_of))
    lids = []
    while next_place:
        start = next(iter(next_place))
        loop = [start]
        while loop[-1] in next_place:
            end = next_place[loop[-1]].pop()
            if not next_place[loop[-1]]:
                del next_place[loop[-1]]
            if end == start:
                break
            loop.append(end)
        lids += [(loop[0], loop[number], loop[number + 1]) for number in range(1, len(loop) - 1)]
    return dict(
        mesh,
        i=np.concatenate([np.asarray(mesh['i']).reshape(-1), corner_of[np.array(lids, int).reshape(-1)]])
    ) if lids else mesh


def bury(mesh, lift=0.16, width=0.55, down=0.22):
    """A root plate is a flat slab cut out of the ground: lay it down so that its cut edge is level, and
    let the sand cover that edge.
    """
    points = mesh['p']
    places, triangles, place_of = weld(points, mesh['i'])
    edge = np.unique(cut_edge(triangles))
    edge_places = places[edge]
    middle = edge_places.mean(0)
    # The direction in which the edge is flattest is up
    up = np.linalg.svd(edge_places - middle)[2][2]
    up = up * np.sign((mesh['n'] @ up).mean())
    right = np.cross(up, [0, 0, 1.0])
    right /= np.linalg.norm(right)
    turn = np.stack([right, np.cross(up, right), up])
    turned = (places - middle) @ turn.T
    # The outline was cut square: round it off, unevenly
    distance = way_from(places, triangles, edge)
    angle = np.arctan2(turned[:, 1], turned[:, 0])
    radius = np.hypot(turned[:, 0], turned[:, 1]) + 1e-9
    order = np.argsort(angle[edge])
    edge_radius = np.interp(angle, angle[edge][order], radius[edge][order], period=2 * np.pi)
    half = np.ptp(turned[edge], axis=0) / 2
    wanted = (
        0.93 / np.sqrt((np.cos(angle) / half[0]) ** 2 + (np.sin(angle) / half[1]) ** 2)
        * (1 + 0.07 * np.sin(3 * angle + 1) + 0.05 * np.sin(5 * angle + 4) + 0.03 * np.sin(9 * angle))
    )
    factor = 1 + (np.minimum(wanted / edge_radius, 1) - 1) * np.clip(radius / edge_radius, 0, 1) ** 2
    turned[:, :2] *= factor[:, None]
    height = turned[:, 2] + lift
    share = smooth(0, width, distance)
    turned[:, 2] = height * share - down * (1 - share) - 0.10 * (1 - smooth(0.0, 0.12, height)) * share
    return dict(
        mesh, p=turned[place_of], n=keep_facing(normals(turned, triangles, place_of), mesh['n'] @ turn.T)
    )


# --- The bluff behind the beach
_land = None


def land():
    """The height map that world.py wrote, read when it is first needed."""
    global _land
    if _land is None:
        _land = np.load(os.path.join(HERE, '..', 'work', 'Z.npy'))
    return _land


def land_at(x, y):
    """Height of the land at these places."""
    return ndimage.map_coordinates(
        land(),
        [(np.asarray(y, float) + SIZE / 2) / CELL - 0.5, (np.asarray(x, float) + SIZE / 2) / CELL - 0.5],
        order=1, mode='nearest'
    )


# How far north, how big
CLIFFS = [(112, 0.86), (139, 0.92), (-104, 0.88), (-142, 0.95), (66, 0.68), (-56, 0.62)]


def foot(north, length, level=3.4):
    """The line along the bluff where the slope begins, as a smooth path with its inland direction."""
    ys = np.arange(north - length / 2 - 26, north + length / 2 + 26, 0.5)
    xs = np.arange(-75, 45, 0.25)
    heights = land_at(np.repeat(xs[None], len(ys), 0), np.repeat(ys[:, None], len(xs), 1))
    heights = ndimage.gaussian_filter(heights, (4, 3))
    is_foot = (heights > level) & (np.roll(heights, -20, 1) > level + 2.2)
    line = np.where(is_foot.any(1), xs[is_foot.argmax(1)], np.nan)
    line = np.interp(ys, ys[~np.isnan(line)], line[~np.isnan(line)])
    line = ndimage.gaussian_filter1d(ndimage.median_filter(line, 21), 11)
    path = np.stack([line, ys], 1)
    direction = np.gradient(path, axis=0)
    along = np.r_[0, np.cumsum(np.hypot(*np.diff(path, axis=0).T))]
    direction /= np.linalg.norm(direction, axis=1, keepdims=True)
    along -= np.interp(north, ys, along)
    return path, along, np.stack([direction[:, 1], -direction[:, 0]], 1)


def cliff(mesh, number):
    """Bends a straight piece of cliff along the foot of the bluff, then pushes its ends and its upper edge
    back into the slope. Returns the mesh round its own origin, and where that is.
    """
    north, size = CLIFFS[number]
    places, triangles, place_of = weld(mesh['p'] * size, mesh['i'])
    foot_line, line_at, inland = foot(north, 41.0 * size)
    along = -places[:, 0]
    # The point of the foot line that belongs to each place, and the way inland there
    base, inwards = [
        np.stack([np.interp(along, line_at, line[:, axis]) for axis in (0, 1)], 1)
        for line in (foot_line, inland)
    ]
    inwards /= np.linalg.norm(inwards, axis=1, keepdims=True)
    depth = places[:, 1] + 3.0 * size - 1.2
    sand = ndimage.gaussian_filter1d(
        land_at(foot_line[:, 0] - 1.5 * inland[:, 0], foot_line[:, 1] - 1.5 * inland[:, 1]), 9
    )
    height = places[:, 2] + np.interp(along, line_at, sand) - 0.5 * size
    edge = cut_edge(triangles)
    edge = np.unique(edge[(places[edge][:, :, 2] > 1.2 * size).any(1)])
    distance = way_from(places, triangles, edge)

    # --- How far the upper edge must go back until it is under the ground
    buried = np.full(len(places), 24.0)
    open_ = np.ones(len(places), bool)
    for step in np.arange(0, 24, 0.25):
        spot = base + inwards * (depth + step)[:, None]
        inside = open_ & (land_at(spot[:, 0], spot[:, 1]) > height + 0.45)
        buried[inside] = step
        open_ &= ~inside
    # Only the part near the edge goes all the way
    near_edge = (1 - smooth(0, 7.0 * size, distance)) ** 1.2
    spot = base + inwards * (depth + buried * near_edge)[:, None]
    low_part = smooth(1.0 * size, 0, places[:, 2])
    height = (
        np.minimum(height, height * (1 - low_part) + (land_at(spot[:, 0], spot[:, 1]) - 0.5) * low_part)
        - 0.3 * (1 - smooth(0, 1.0, distance))
    )
    depth_now = depth + buried * near_edge
    column = ((along - along.min()) / 0.5).astype(int)
    layer = np.clip((height - height.min()) / 0.25, 0, None).astype(int)

    # --- Nothing may hang back behind the rock below it: each layer stays at least as deep as those under it
    front = np.full((column.max() + 1, layer.max() + 2), -99.0)
    np.maximum.at(front, (column, layer + 1), depth_now)
    front = np.maximum.accumulate(ndimage.grey_opening(front, (1, 3)), 1)
    front = ndimage.gaussian_filter1d(np.maximum(front, -9), 1.0, axis=0)
    least = front[column, np.maximum(layer - 1, 0)] - 0.12
    depth_now = np.where(
        least > depth_now, depth_now + (least - depth_now) * smooth(0.05, 0.35, near_edge), depth_now
    )
    spot = base + inwards * depth_now[:, None]
    # Folds left where the rock was pushed back are drawn smooth, so nothing hangs over like cloth
    from scipy.sparse import coo_matrix
    points = np.column_stack([spot, height])
    sides = np.concatenate([triangles[:, [0, 1]], triangles[:, [1, 2]], triangles[:, [2, 0]]])
    count = len(points)
    neighbours = coo_matrix(
        (np.ones(2 * len(sides)), (np.r_[sides[:, 0], sides[:, 1]], np.r_[sides[:, 1], sides[:, 0]])),
        (count, count)
    ).tocsr()
    neighbours.data[:] = 1
    neighbour_count = np.maximum(np.asarray(neighbours.sum(1)).ravel(), 1)
    for _ in range(4):
        corner1, corner2, corner3 = points[triangles[:, 0]], points[triangles[:, 1]], points[triangles[:, 2]]
        face = np.cross(corner2 - corner1, corner3 - corner1)
        facing = np.zeros((count, 3))
        for corner in range(3):
            np.add.at(facing, triangles[:, corner], face)
        facing /= np.linalg.norm(facing, axis=1, keepdims=True) + 1e-12
        facing *= np.sign(face[:, 2].sum())
        overhang = (
            smooth(-0.05, -0.45, facing[:, 2]) * smooth(0.04, 0.25, near_edge) * (places[:, 2] > 1.0 * size)
        )
        for _ in range(12):
            overhang = np.maximum(overhang, 0.93 * (neighbours @ overhang) / neighbour_count)
        overhang = (np.clip(overhang * 1.6, 0, 1) * smooth(0.4, 1.8, distance))[:, None]
        for _ in range(60):
            points += 0.6 * overhang * (neighbours @ points / neighbour_count[:, None] - points)
    spot, height = points[:, :2], points[:, 2]

    # --- Everything relative to one point, and the scan's own directions turned along
    origin = np.array(
        [
            np.interp(0, line_at, foot_line[:, 0]), np.interp(0, line_at, foot_line[:, 1]),
            np.interp(0, line_at, sand)
        ]
    )
    points = np.column_stack([spot, height]) - origin
    old_normals = mesh['n']
    facing = inwards[place_of]
    wanted = np.column_stack(
        [
            old_normals[:, 1] * facing[:, 0] + old_normals[:, 0] * facing[:, 1],
            old_normals[:, 1] * facing[:, 1] - old_normals[:, 0] * facing[:, 0], old_normals[:, 2]
        ]
    )
    return dict(mesh, p=points[place_of], n=keep_facing(normals(points, triangles, place_of), wanted)), origin
