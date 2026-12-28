"""Makes everything rest on something: the last step of laying out the world, called by world.py.

Logs and root plates are dropped and come to lie on the sand, on rocks and on each other. Plants on logs move
along
with them. Stumps and roots hug the soil, trees stand deep enough, and nothing is left inside a cliff.

Every thing in the world is one row of the array `things`, the same 32 bytes the game reads (instances.bin):
p place, s size, q which way it is turned (a quaternion times 32767), t type, f flags, r a random number.
`land` is the height map, `to_path` the distance to the nearest path.

  python3 -I Workshop/tools/settle.py       settles again without laying out the whole world
"""

import site
import sys
import os
import json
sys.path.append(site.getusersitepackages())
import numpy as np
from scipy import ndimage as ndimage
from scipy.spatial import cKDTree, ConvexHull
# The height map: 2048 by 2048 cells over 512 metres
GRID = 2048
SIZE = 512.0
CELL = SIZE / GRID

# --- Flags of a thing: 16 its foot follows the soil, 32 a root worn bare by the path
HUG = 16
BARE = 32
TREES = ('spruce', 'hemlock', 'edge')


def rotate(turn, vectors):
    """Turns vectors by quaternions (x, y, z, w)."""
    axis = turn[..., :3]
    real = turn[..., 3:]
    twist = 2 * np.cross(axis, vectors)
    return vectors + real * twist + np.cross(axis, twist)


def combine(second, first):
    """One turn after another, as a single quaternion."""
    x1, y1, z1, w1 = np.moveaxis(second, -1, 0)
    x2, y2, z2, w2 = np.moveaxis(first, -1, 0)
    return np.stack(
        [
            w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2, w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
            w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2, w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2
        ],
        -1
    )


def value_at(map_, x, y, order=1):
    """Reads a map of the land at these places, softly between its cells."""
    return ndimage.map_coordinates(
        map_,
        [(np.asarray(y, float) + SIZE / 2) / CELL - 0.5, (np.asarray(x, float) + SIZE / 2) / CELL - 0.5],
        order=order, mode='nearest'
    )


def layers(*maps):
    """Several maps in one, so that read_layers can read them together."""
    return np.stack(maps, -1).astype(np.float32)


def read_layers(stacked, x, y):
    """Reads several maps at once."""
    column = np.clip((x + SIZE / 2) / CELL - 0.5, 0, GRID - 1.01).astype(np.float32)
    row = np.clip((y + SIZE / 2) / CELL - 0.5, 0, GRID - 1.01).astype(np.float32)
    left = column.astype(np.int32)
    low = row.astype(np.int32)
    right_share = (column - left)[..., None]
    upper_share = (row - low)[..., None]
    cell = low * GRID + left
    flat = stacked.reshape(GRID * GRID, -1)
    return (
        (flat[cell] * (1 - right_share) + flat[cell + 1] * right_share) * (1 - upper_share)
        + (flat[cell + GRID] * (1 - right_share) + flat[cell + GRID + 1] * right_share) * upper_share
    )


class Meshes:
    """The shapes of all types, read from the files pack.py wrote."""
    def __init__(self, folder):
        self.types = json.load(open(folder + '/meshes.json'))['types']
        self.vertices = np.memmap(folder + '/verts.bin', np.uint8, 'r').reshape(-1, 28)
        self.indices = np.memmap(folder + '/index.bin', '<u4', 'r')
        self.known = {}

    def get(self, kind, level=1):
        """The places and triangles of a type. Corners in the same place are joined."""
        if (kind, level) not in self.known:
            lod = self.types[kind]['parts'][0]['lods']
            lod = lod[min(level, len(lod) - 1)]
            corners = np.array(self.indices[lod['i']:lod['i'] + lod['n']]).astype(int)
            used, used_at = np.unique(corners, return_inverse=True)
            places = self.vertices[lod['v'] + used][:, :12].copy().view('<f4').reshape(-1, 3).astype(float)
            _, first, place_of = np.unique(
                np.round(places / 1e-4).astype(np.int64), axis=0, return_index=True, return_inverse=True
            )
            triangles = place_of.reshape(-1)[used_at.reshape(-1)].reshape(-1, 3)
            self.known[kind, level] = (places[first], triangles)
        return self.known[kind, level]


def follow_soil(places, on_thing, thing, land, reach=(0.55, 0.20)):
    """The same bend the shader gives stumps and roots: their feet follow the soil, their tops stay stiff."""
    turn = thing['q'] / 32767.0
    up = rotate(turn[None], np.array([[0, 0, 1.0]]))[0]
    up[2] = max(up[2], 0.2)
    off = places[:, :2] - thing['p'][:2]
    share = np.clip((reach[0] - on_thing[:, 2]) / (reach[0] - reach[1]), 0, 1)
    share = share * share * (3 - 2 * share)
    places = places.copy()
    places[:, 2] += (
        (value_at(land, places[:, 0], places[:, 1]) - (thing['p'][2] - off @ up[:2] / up[2])) * share
    )
    return places


def place_mesh(meshes, thing, land, level=1):
    """The mesh of a thing where it stands in the world."""
    on_thing, triangles = meshes.get(int(thing['t']), level)
    places = rotate((thing['q'] / 32767.0)[None], on_thing * thing['s']) + thing['p']
    return follow_soil(places, on_thing, thing, land) if thing['f'] & HUG else places, triangles


def draw_heights(places, triangles, cell, left, low, width, height, highest, level=None, lowest=None):
    """Draws triangles into a map of heights: the highest surface over each point. `level` gets how level
    it is there, `lowest` the lowest surface.
    """
    corner1, corner2, corner3 = places[triangles[:, 0]], places[triangles[:, 1]], places[triangles[:, 2]]
    normal = np.cross(corner2 - corner1, corner3 - corner1)
    area = normal[:, 2]
    steepness = np.abs(area) / (np.linalg.norm(normal, axis=1) + 1e-12)
    first_x = np.ceil(
        (np.minimum(np.minimum(corner1[:, 0], corner2[:, 0]), corner3[:, 0]) - left) / cell
    ).astype(int).clip(0)
    last_x = np.floor(
        (np.maximum(np.maximum(corner1[:, 0], corner2[:, 0]), corner3[:, 0]) - left) / cell
    ).astype(int).clip(max=width - 1)
    first_y = np.ceil(
        (np.minimum(np.minimum(corner1[:, 1], corner2[:, 1]), corner3[:, 1]) - low) / cell
    ).astype(int).clip(0)
    last_y = np.floor(
        (np.maximum(np.maximum(corner1[:, 1], corner2[:, 1]), corner3[:, 1]) - low) / cell
    ).astype(int).clip(max=height - 1)
    for number in np.flatnonzero((first_x <= last_x) & (first_y <= last_y) & (np.abs(area) > 1e-10)):
        grid_x, grid_y = np.meshgrid(
            left + np.arange(first_x[number], last_x[number] + 1) * cell,
            low + np.arange(first_y[number], last_y[number] + 1) * cell
        )
        a, b, c = corner1[number], corner2[number], corner3[number]
        share2 = ((grid_x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (grid_y - a[1])) / area[number]
        share3 = ((b[0] - a[0]) * (grid_y - a[1]) - (grid_x - a[0]) * (b[1] - a[1])) / area[number]
        inside = (share2 > -1e-3) & (share3 > -1e-3) & (share2 + share3 < 1.001)
        if not inside.any():
            continue
        z = a[2] + share2 * (b[2] - a[2]) + share3 * (c[2] - a[2])
        window = (slice(first_y[number], last_y[number] + 1), slice(first_x[number], last_x[number] + 1))
        better = inside & (z > highest[window])
        highest[window][better] = z[better]
        if level is not None:
            level[window][better] = steepness[number]
        if lowest is not None:
            better = inside & (z < lowest[window])
            lowest[window][better] = z[better]


def height_map(meshes, thing, land, cell=0.1, mesh_level=1):
    """The height map of one thing: where it begins, the size of its cells, then highest, level, lowest."""
    places, triangles = place_mesh(meshes, thing, land, mesh_level)
    left, low = np.floor(places[:, :2].min(0) / cell) * cell
    width, height = (np.ceil((places[:, :2].max(0) - [left, low]) / cell) + 1).astype(int)
    highest = np.full((height, width), -1e9)
    lowest = np.full((height, width), 1e9)
    level = np.zeros((height, width))
    draw_heights(places, triangles, cell, left, low, width, height, highest, level, lowest)
    return left, low, cell, highest, level, lowest


def look_up(map_, x, y, which=3):
    """Reads a height map: which 3 is the highest surface, 4 how level it is, 5 the lowest."""
    left, low, cell = map_[:3]
    values = map_[which]
    column = np.round((np.asarray(x) - left) / cell).astype(int)
    row = np.round((np.asarray(y) - low) / cell).astype(int)
    inside = (column >= 0) & (row >= 0) & (column < values.shape[1]) & (row < values.shape[0])
    result = np.full(np.shape(column), {3: -1e9, 4: 0.0, 5: 1e9}[which])
    result[inside] = values[row[inside], column[inside]]
    return result


def body(meshes, kind):
    """What the simulation needs to know about a type: its centre of gravity, how hard it is to turn,
    points to touch with, and balls that fill it.
    """
    places, triangles = meshes.get(kind, 1)
    corner1, corner2, corner3 = places[triangles[:, 0]], places[triangles[:, 1]], places[triangles[:, 2]]
    volumes = np.einsum('ij,ij->i', corner1, np.cross(corner2, corner3)) / 6
    volume = volumes.sum()
    center = ((corner1 + corner2 + corner3) / 4 * volumes[:, None]).sum(0) / volume
    spread = np.zeros((3, 3))
    for x, y in (
        (corner1, corner1), (corner2, corner2), (corner3, corner3),
        (corner1 + corner2 + corner3, corner1 + corner2 + corner3)
    ):
        spread += np.einsum('i,ij,ik->jk', volumes, x, y) / 20
    spread = spread / volume - np.outer(center, center)
    inertia = np.trace(spread) * np.eye(3) - spread
    hull = places[ConvexHull(places).vertices]
    # The points to touch with are spread as far apart as possible
    touch = [int(np.argmin(hull[:, 2]))]
    distance = np.linalg.norm(hull - hull[touch[0]], axis=1)
    while len(touch) < min(44, len(hull)):
        touch.append(int(distance.argmax()))
        distance = np.minimum(distance, np.linalg.norm(hull - hull[touch[-1]], axis=1))
    long_axis = int(np.argmax(np.ptp(places, axis=0)))
    balls = []
    # A log is a row of 13 balls, a root plate a heap of 13
    if 'log' in meshes.types[kind]['name']:
        cuts = np.linspace(places[:, long_axis].min(), places[:, long_axis].max(), 14)
        for number in range(13):
            slice_ = places[
                (places[:, long_axis] >= cuts[number] - 0.05)
                & (places[:, long_axis] <= cuts[number + 1] + 0.05)
            ]
            across = [axis for axis in range(3) if axis != long_axis]
            middle = np.median(slice_[:, across], 0)
            radius = np.median(np.linalg.norm(slice_[:, across] - middle, axis=1))
            place = np.zeros(3)
            place[long_axis] = (cuts[number] + cuts[number + 1]) / 2
            place[across] = middle
            balls.append((*place, radius))
    else:
        from scipy.cluster.vq import kmeans2
        middles, group = kmeans2(places, 13, seed=3, minit='++')
        for number in range(13):
            place = middles[number] + (center - middles[number]) * 0.25
            balls.append(
                (
                    *place,
                    max(0.12, float(np.median(np.linalg.norm(places[group == number] - place, axis=1))) * 0.8)
                )
            )
    return center, inertia, hull[touch], np.array(balls)


def middle_of(meshes, kind, known={}):
    """The centre of gravity of a type, worked out once."""
    if kind not in known:
        known[kind] = body(meshes, kind)[0]
    return known[kind]


def drop(meshes, things, falling, land, ground, to_path, trunks, log=print):
    """A small, slow simulation of heavy things coming to rest. `ground` is the land with the stones and
    stumps on it.
    """
    count = len(falling)
    these = things[falling]
    sizes = these['s'].astype(float)
    bodies = {int(kind): body(meshes, int(kind)) for kind in np.unique(these['t'])}
    center = np.stack([bodies[int(kind)][0] for kind in these['t']]) * sizes[:, None]
    inertia = (
        np.stack([np.linalg.inv(bodies[int(kind)][1]) for kind in these['t']])
        / (sizes * sizes)[:, None, None]
    )
    touch = np.zeros((count, 44, 3))
    touch_used = np.zeros((count, 44))
    balls = np.zeros((count, 13, 3))
    ball_radius = np.zeros((count, 13))
    for thing, kind in enumerate(these['t']):
        points = bodies[int(kind)][2]
        touch[thing, :len(points)] = points * sizes[thing] - center[thing]
        touch_used[thing, :len(points)] = 1
        ball = bodies[int(kind)][3]
        balls[thing] = ball[:, :3] * sizes[thing] - center[thing]
        ball_radius[thing] = ball[:, 3] * sizes[thing]
    turns = these['q'] / 32767.0
    turns /= np.linalg.norm(turns, axis=1, keepdims=True)
    places = these['p'].astype(float) + rotate(turns, center)
    balls_at = places[:, None] + rotate(turns[:, None], balls)
    reach = np.linalg.norm(balls, axis=2).max(1) + ball_radius.max(1)
    pairs = np.array(sorted(cKDTree(places[:, :2]).query_pairs(2 * reach.max())))
    speeds = np.zeros(count)
    pairs = pairs[
        np.linalg.norm(places[pairs[:, 0], :2] - places[pairs[:, 1], :2], axis=1)
        < reach[pairs[:, 0]] + reach[pairs[:, 1]] + 0.5
    ]
    # Those that cross start in layers, one above the other, and fall into a pile
    near = [[] for _ in range(count)]
    for thing, other in pairs:
        if (
            np.linalg.norm(balls_at[thing, :, None, :2] - balls_at[other, None, :, :2], axis=2)
            < (ball_radius[thing][:, None] + ball_radius[other][None]) * 1.0
        ).any():
            near[thing].append(other)
            near[other].append(thing)
    layer = np.full(count, -1)
    order = np.argsort(-ball_radius.max(1))
    for thing in order:
        taken = {layer[other] for other in near[thing]}
        free = 0
        while free in taken:
            free += 1
        layer[thing] = free
    places[:, 2] += layer * np.minimum(ball_radius.max(1) * 2.2, 1.1) + 0.05
    places_before = places.copy()
    ground_map = layers(ground, *[-0.8 * np.gradient(land, CELL, axis=number) for number in (1, 0)])
    path_map = layers(to_path, *[np.gradient(to_path, CELL, axis=number) for number in (1, 0)])
    # Groups that can't touch one another run side by side
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    close = cKDTree(places[:, :2]).query_pairs(2 * reach.max() + 5, output_type='ndarray')
    close = close[
        np.linalg.norm(places[close[:, 0], :2] - places[close[:, 1], :2], axis=1)
        < reach[close[:, 0]] + reach[close[:, 1]] + 2.2
    ]
    _, group = connected_components(
        coo_matrix((np.ones(len(close)), (close[:, 0], close[:, 1])), shape=(count, count)), directed=False
    )
    group_size = np.bincount(group)
    work = np.zeros(5)
    worker = np.zeros(len(group_size), int)
    for group_number in np.argsort(-group_size):
        number = int(work.argmin())
        worker[group_number] = number
        work[number] += group_size[group_number]
    import hashlib
    import inspect
    # The result is kept, and used again while nothing has changed: neither the things nor the simulation
    # itself
    key = hashlib.sha1(
        b''.join(
            (
                np.ascontiguousarray(number).tobytes()
                for number in (places, turns, touch, balls, ball_radius, ground_map, path_map, trunks)
            )
        ) + inspect.getsource(rest).encode()
    ).hexdigest()
    saved_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'work', 'drop.npz')
    import multiprocessing
    global JOB
    JOB = dict(
        x=places, q=turns, H=touch, hw=touch_used, B=balls, br=ball_radius, J=inertia, pr=pairs,
        land=ground_map, way=path_map, trunks=trunks
    )
    sets = [np.flatnonzero(worker[group] == number) for number in range(5)]
    if os.path.exists(saved_file) and str(np.load(saved_file)['key']) == key:
        saved = np.load(saved_file)
        # Nothing changed since last time
        places, turns, speeds = saved['x'], saved['q'], saved['V']
    else:
        with multiprocessing.get_context('fork').Pool(5) as pool:
            for number, (new_places, new_turns, new_speeds) in zip(sets, pool.map(rest, sets)):
                places[number], turns[number], speeds[number] = new_places, new_turns, new_speeds
        np.savez(saved_file, x=places, q=turns, V=speeds, key=key)
    log(
        'settled %d in groups of %s: still moving faster than 5 cm/s %d, moved sideways %.2f m on average, most %.1f m'
        % (
            count, [len(number) for number in sets], (speeds > 0.05).sum(),
            np.linalg.norm((places - places_before)[:, :2], axis=1).mean(),
            np.linalg.norm((places - places_before)[:, :2], axis=1).max()
        )
    )
    these = these.copy()
    these['q'] = np.round(turns * 32767)
    these['p'] = places - rotate(turns, center)
    things[falling] = these


def rest(mine, steps=3600):
    """The simulation itself, for the things numbered `mine`: small time steps of 1/300 s, each with the
    forces from the ground, from each other, from trees and from the path.
    """
    job = JOB
    places, turns, touch, touch_used, balls, ball_radius, inertia = [
        job[key][mine].copy() for key in ('x', 'q', 'H', 'hw', 'B', 'br', 'J')
    ]
    new_number = np.full(len(job['x']), -1)
    new_number[mine] = np.arange(len(mine))
    pairs = new_number[job['pr']]
    pairs = pairs[(pairs >= 0).all(1)]
    ground_map, path_map, trunks = job['land'], job['way'], job['trunks']
    count = len(mine)
    speed = np.zeros((count, 3))
    spin = np.zeros((count, 3))
    STEP = 1 / 300.0
    trunk_tree = cKDTree(trunks[:, :2])
    STIFF = 2600.0
    for step in range(steps):
        # Towards the end everything comes to rest
        calm = 1 + 8 * max(0, step / steps - 0.55)

        # --- The ground pushes back, and rubbing slows the sliding down
        arm = rotate(turns[:, None], touch)
        touch_at = places[:, None] + arm
        touch_speed = speed[:, None] + np.cross(spin[:, None], arm)
        ground_here = read_layers(ground_map, touch_at[..., 0], touch_at[..., 1])
        depth = np.maximum(ground_here[..., 0] - touch_at[..., 2], 0) * touch_used
        touching = depth > 0
        normal = np.concatenate([ground_here[..., 1:], np.ones(depth.shape + (1,))], -1)
        normal /= np.sqrt((normal * normal).sum(-1, keepdims=True))
        speed_in = (touch_speed * normal).sum(-1)
        push = np.maximum(0, STIFF * np.minimum(depth, 0.06) - 26 * speed_in * touching) * touching
        slide = touch_speed - speed_in[..., None] * normal
        slide_speed = np.sqrt((slide * slide).sum(-1)) + 1e-6
        force = (
            normal * push[..., None]
            - slide * (np.minimum(30.0, 0.95 * push / slide_speed) * touching)[..., None]
        )
        force_sum = force.sum(1)
        twist = np.cross(arm, force).sum(1)
        held = touching.any(1)
        ball_arm = rotate(turns[:, None], balls)
        ball_at = places[:, None] + ball_arm
        ball_force = np.zeros_like(ball_at)

        # --- They push each other
        if len(pairs):
            if step % 6 == 0:
                low = (ball_at - ball_radius[..., None]).min(1) - 0.05
                high = (ball_at + ball_radius[..., None]).max(1) + 0.05
                active = pairs[
                    ((low[pairs[:, 0]] < high[pairs[:, 1]]) & (low[pairs[:, 1]] < high[pairs[:, 0]])).all(1)
                ]
            first, second = active[:, 0], active[:, 1]
            between = ball_at[first][:, :, None] - ball_at[second][:, None]
            distance = np.sqrt((between * between).sum(-1)) + 1e-9
            overlap = np.minimum(
                ball_radius[first][:, :, None] + ball_radius[second][:, None] - distance, 0.08
            )
            hits = np.argwhere(overlap > 0)
            if len(hits):
                pair, ball1, ball2 = hits.T
                direction = between[pair, ball1, ball2] / distance[pair, ball1, ball2][:, None]
                direction[:, 2] += 0.25 * np.sign(direction[:, 2] + 1e-9)
                direction /= np.linalg.norm(direction, axis=1, keepdims=True)
                thing1, thing2 = first[pair], second[pair]
                relative = (
                    speed[thing1] + np.cross(spin[thing1], ball_arm[thing1, ball1]) - speed[thing2]
                    - np.cross(spin[thing2], ball_arm[thing2, ball2])
                )
                closing = (relative * direction).sum(1)
                strength = np.maximum(0, 900 * overlap[pair, ball1, ball2] - 9 * closing)
                push_force = (
                    direction * strength[:, None]
                    - (relative - closing[:, None] * direction) * np.minimum(
                        7.0, 0.8 * strength / (np.linalg.norm(relative, axis=1) + 1e-6)
                    )[:, None]
                )
                np.add.at(ball_force, (thing1, ball1), push_force)
                np.add.at(ball_force, (thing2, ball2), -push_force)
                held[thing1] = True
                held[thing2] = True
        if step % 15 == 0:
            trunk_near = trunks[trunk_tree.query(ball_at[..., :2])[1]]
        off = ball_at[..., :2] - trunk_near[..., :2]
        length = np.sqrt((off * off).sum(-1)) + 1e-6
        overlap = np.clip(trunk_near[..., 3] * 1.15 + ball_radius * 0.8 - length, 0, 0.15)
        # Against trees
        ball_force[..., :2] += off / length[..., None] * (overlap * 500)[..., None]
        path_here = read_layers(path_map, ball_at[..., 0], ball_at[..., 1])
        overlap = np.clip(1.05 + ball_radius - path_here[..., 0], 0, 0.5)
        # Off the path
        ball_force[..., :2] += path_here[..., 1:] * (overlap * 60)[..., None]
        force_sum += ball_force.sum(1)
        twist += np.cross(ball_arm, ball_force).sum(1)
        force_sum[:, 2] -= 9.81

        # --- Move
        speed = (speed + force_sum * STEP) * (1 - np.where(held, 3.0, 0.3) * calm * STEP)[:, None]
        spin = (
            (
                spin
                + rotate(
                    turns, np.einsum('nij,nj->ni', inertia, rotate(turns * np.array([-1, -1, -1, 1]), twist))
                ) * STEP
            ) * (1 - np.where(held, 6.0, 1.0) * calm * STEP)[:, None]
        )
        length = np.linalg.norm(speed, axis=1, keepdims=True)
        speed *= np.minimum(1, 3 / np.maximum(length, 1e-6))
        length = np.linalg.norm(spin, axis=1, keepdims=True)
        spin *= np.minimum(1, 4 / np.maximum(length, 1e-6))
        places = places + speed * STEP
        turns = turns + 0.5 * STEP * combine(np.concatenate([spin, np.zeros((count, 1))], 1), turns)
        turns /= np.linalg.norm(turns, axis=1, keepdims=True)
    return places, turns, np.linalg.norm(speed, axis=1)


def run(things, land, folder, to_path, log=print):
    """Settles everything. Returns the things that are left."""
    meshes = Meshes(folder)
    type_names = np.array([t['name'] for t in meshes.types])
    name = type_names[things['t']]

    def isin(*starts):
        return np.array([name.startswith(starts) for name in type_names])[things['t']]

    keep = np.ones(len(things), bool)
    things = things.copy()
    plant = isin('fern', 'deerfern', 'salal', 'berry', 'huckle', 'young')
    # Cliffs: what stood where they are now goes up onto the ledge, or away
    cliffs = [height_map(meshes, cliff, land, 0.25, 1) for cliff in things[isin('cliff')]]
    ledge = np.full(len(things), -1e9)
    ledge_level = np.zeros(len(things))
    for cliff_map in cliffs:
        height = look_up(cliff_map, things['p'][:, 0], things['p'][:, 1])
        ledge_level = np.where(
            height > ledge, look_up(cliff_map, things['p'][:, 0], things['p'][:, 1], 4), ledge_level
        )
        ledge = np.maximum(ledge, height)
    inside = (ledge > value_at(land, things['p'][:, 0], things['p'][:, 1]) + 0.25) & ~isin('cliff', 'stack')
    tree = isin(*TREES)
    lift = inside & (plant | tree) & (ledge_level > 0.62)
    things['p'][lift, 2] = ledge[lift] - np.where(tree[lift], 0.25, 0.04)
    keep &= ~(inside & ~lift)
    log('cliffs: %d lifted onto the ledge, %d taken away' % (lift.sum(), (inside & ~lift).sum()))
    # Drift wood a cliff now touches moves down the beach
    drift = np.flatnonzero(isin('log', 'rootwad') & keep)
    for number in drift:
        for attempt in range(24):
            places, _ = place_mesh(meshes, things[number], land, 2)
            if max([look_up(cliff_map, places[:, 0], places[:, 1]).max() for cliff_map in cliffs]) < -1e8:
                break
            things['p'][number, 0] -= 0.5
    twigs = isin('twig')
    things['p'][twigs, 2] -= 0.03 * things['s'][twigs]
    # Each one lies on the ground over some of its length, not on one tip
    for number in np.flatnonzero(twigs & keep):
        places, _ = place_mesh(meshes, things[number], land, 1)
        things['p'][number, 2] -= np.clip(
            np.percentile(places[:, 2] - value_at(land, places[:, 0], places[:, 1]), 15), 0, 0.3
        )
    # Stumps, roots and rock beds follow the soil
    # Forest roots grow out of the nearest trunk; by the path their backs are worn bare
    forest_roots = np.flatnonzero(isin('rootsA', 'rootsB', 'rootC', 'rootD') & (things['f'] & 4 == 0))
    trunks_near = np.flatnonzero(tree & keep & ~lift & (things['p'][:, 0] > -60))
    tree_map = cKDTree(things['p'][trunks_near][:, :2])
    distances, nearest = tree_map.query(things['p'][forest_roots][:, :2])
    girth = {}
    for kind in np.unique(things['t'][trunks_near]):
        on_thing, _ = meshes.get(int(kind), 1)
        foot = (on_thing[:, 2] > 0.05) & (on_thing[:, 2] < 0.7)
        girth[kind] = float(np.percentile(np.linalg.norm(on_thing[foot][:, :2], axis=1), 45))
    used = {}
    root_types = [int(np.flatnonzero(type_names == 'root%d' % k)[0]) for k in range(6)]
    random = np.random.default_rng(77)
    grown = worn = 0
    for number, distance, which in zip(forest_roots, distances, nearest):
        trunk = things[trunks_near[which]]
        trunk_radius = girth[trunk['t']] * trunk['s']
        offset = things['p'][number, :2] - trunk['p'][:2]
        direction = float(np.arctan2(offset[1], offset[0]))
        taken = used.setdefault(int(which), [])
        if distance > 4.5 + trunk_radius or len(taken) >= (
            5 if trunk_radius > 0.55 else 3 if trunk_radius > 0.3 else 2
        ):
            keep[number] = False
            continue
        # Room between neighbours, and not up or down a steep bank
        for turn in (0, 0.5, -0.5, 1.0, -1.0, 1.6, -1.6, 2.3, -2.3):
            heading = direction + turn
            along = np.array([np.cos(heading), np.sin(heading)])
            scale = np.clip(trunk_radius / 0.62, 0.55, 1.5) * random.uniform(0.9, 1.1)
            line = trunk['p'][:2] + along * (trunk_radius * 0.50 + np.linspace(0, 2.9 * scale, 7)[:, None])
            heights = value_at(land, line[:, 0], line[:, 1])
            if all(
                (abs((heading - other + np.pi) % (2 * np.pi) - np.pi) > 0.62 for other in taken)
            ) and np.abs(np.diff(heights)).max() < 0.42 * scale:
                break
        else:
            keep[number] = False
            continue
        taken.append(heading)
        things['t'][number] = root_types[(int(which) + len(taken)) % 6]
        things['s'][number] = scale
        things['p'][number] = [*line[0], heights[0]]
        things['q'][number] = [0, 0, int(np.sin(heading / 2) * 32767), int(np.cos(heading / 2) * 32767)]
        bare = value_at(to_path, line[:, 0], line[:, 1]).min() < 1.9
        things['f'][number] = HUG | (BARE if bare else 0)
        grown += 1
        worn += bare
    log('roots grown from trunks: %d, by the path %d' % (grown, worn))
    stumps_or_logs = isin('stump')
    things['f'][stumps_or_logs] = things['f'][stumps_or_logs] & 0xfffe | 64
    stumps_or_logs = isin('log') & (things['f'] & 1 > 0)
    # 128: moss of fallen logs, unlike that of the floor
    things['f'][stumps_or_logs] |= 128
    huggers = isin('stump', 'rootwad', 'rootsA', 'rootsB', 'rootC', 'rootD', 'shorerocks', 'sandrocks')
    things['f'][huggers] |= HUG
    things['p'][huggers, 2] = value_at(land, things['p'][huggers, 0], things['p'][huggers, 1])
    # Trees: the flare of the trunk follows the slope, and the cut foot stays in the soil on the low side
    things['f'][tree & keep & ~lift & (things['p'][:, 0] > -60)] |= HUG
    moved = 0
    for number in np.flatnonzero(tree & keep & ~lift):
        tree_ = things[number]
        if tree_['p'][0] < -60:
            continue
        radius = 0.9 * tree_['s']
        around = np.linspace(0, 6.283, 13)
        lowest = value_at(
            land, tree_['p'][0] + np.cos(around) * radius, tree_['p'][1] + np.sin(around) * radius
        ).min()
        too_high = tree_['p'][2] - 2.2 * tree_['s'] - lowest
        if too_high > 0:
            things['p'][number, 2] -= too_high
            moved += 1
    log('trees set deeper: %d' % moved)
    # Stones: deep enough to be steady
    moved = 0
    for number in np.flatnonzero(isin('rockA', 'rockB', 'boulder') & keep):
        on_thing, triangles = meshes.get(int(things['t'][number]), 2)
        center = on_thing[triangles].mean(1)
        areas = np.linalg.norm(
            np.cross(
                on_thing[triangles[:, 1]] - on_thing[triangles[:, 0]],
                on_thing[triangles[:, 2]] - on_thing[triangles[:, 0]]
            ),
            axis=1
        )
        center = (center * areas[:, None]).sum(0) / areas.sum()
        rock_height = np.ptp(on_thing[:, 2]) * things['s'][number]
        sunk = 0
        while sunk < 0.45 * rock_height:
            places = (
                rotate(
                    (things['q'][number] / 32767.0)[None], np.vstack([on_thing, center]) * things['s'][number]
                ) + things['p'][number]
            )
            touching = places[:-1][
                places[:-1, 2] < value_at(land, places[:-1, 0], places[:-1, 1]) + 0.01
            ][:, :2]
            if len(touching) > 3:
                try:
                    foot_hull = ConvexHull(touching)
                    if (
                        foot_hull.equations[:, :2] @ places[-1, :2] + foot_hull.equations[:, 2]
                    ).max() < -0.06 * things['s'][number] and foot_hull.volume > 0.30 * ConvexHull(
                        places[:-1, :2]
                    ).volume:
                        break
                except Exception:
                    pass
            things['p'][number, 2] -= 0.04 * rock_height
            sunk += 0.04 * rock_height
        moved += sunk > 0
    log('stones set deeper: %d' % moved)
    # Which log or stump each little garden plant belongs to, and where on it
    falling = np.flatnonzero(isin('log') & keep)
    garden = np.flatnonzero((things['f'] & 2 > 0) & keep)
    hosts = np.flatnonzero(isin('log', 'stump') & keep)
    before = things.copy()
    homes = []
    for number in garden:
        off = things['p'][number] - things['p'][hosts]
        closest = np.argsort(np.linalg.norm(off[:, :2], axis=1))[:6]
        home = None
        for host in hosts[closest]:
            on_host = (
                rotate(
                    things['q'][host] / 32767.0 * np.array([-1, -1, -1, 1]),
                    things['p'][number] - things['p'][host]
                ) / things['s'][host]
            )
            host_type = meshes.types[things['t'][host]]
            outside = (
                max(
                    np.maximum(
                        np.array(host_type['lo'][:2]) - on_host[:2],
                        on_host[:2] - np.array(host_type['hi'][:2])
                    ).max(),
                    0
                ) * things['s'][host]
            )
            if home is None or outside < home[0]:
                home = (outside, host, on_host)
        homes.append(home)
    ground = land.astype(np.float64).copy()
    for number in np.flatnonzero(isin('rockA', 'rockB', 'boulder', 'stump', 'rootwad', 'shorerocks') & keep):
        places, triangles = place_mesh(meshes, things[number], land, 2)
        x0, y0 = [int(value) for value in np.floor((places[:, :2].min(0) + SIZE / 2) / CELL - 0.5)]
        x1, y1 = [int(value) + 2 for value in np.ceil((places[:, :2].max(0) + SIZE / 2) / CELL - 0.5)]
        x0, y0 = max(x0, 0), max(y0, 0)
        window = ground[y0:y1, x0:x1]
        if window.size:
            draw_heights(
                places, triangles, CELL, (x0 + 0.5) * CELL - SIZE / 2, (y0 + 0.5) * CELL - SIZE / 2,
                window.shape[1], window.shape[0], window
            )
    standing = things[tree & keep]
    trunk_radii = dict(spruceA=0.92, spruceB=0.58, hemlockA=0.44, hemlockB=0.25, edgeA=0.40, edgeB=0.27)
    trunks = np.column_stack(
        [
            standing['p'],
            [
                trunk_radii[kind_name] * size
                for (kind_name, size) in zip(type_names[standing['t']], standing['s'])
            ]
        ]
    )
    drop(meshes, things, falling, land, ground, to_path, trunks, log)
    things['p'][falling, 2] -= 0.035 + 0.012 * things['s'][falling]
    # Whatever still balances on two points sinks in a little; what can't be steadied or lies across the path
    # goes
    is_solid = (
        np.array(
            [
                kind['solid'] and (not kind['name'].startswith(('stack', 'cliff', 'twig')))
                for kind in meshes.types
            ]
        )[things['t']] & keep
    )
    every = np.flatnonzero(is_solid)
    places_of = {number: place_mesh(meshes, things[number], land, 2)[0] for number in every}
    place_tree = cKDTree(np.concatenate([places_of[number] for number in every]))
    owner = np.concatenate([np.full(len(places_of[number]), number) for number in every])
    pressed = gone = 0
    for number in falling:
        places = places_of[number]
        center = (
            rotate(
                things['q'][number] / 32767.0,
                middle_of(meshes, int(things['t'][number])) * things['s'][number]
            ) + things['p'][number]
        )[:2]
        above = places[:, 2] - value_at(land, places[:, 0], places[:, 1])
        near_ = place_tree.query(places, k=24, distance_upper_bound=0.2)
        neighbour = np.where(near_[1] < len(owner), owner[np.minimum(near_[1], len(owner) - 1)], number)
        beside = ((neighbour != number) & np.isfinite(near_[0])).any(1)
        steady = False
        for down in np.arange(0, 0.32, 0.04):
            supports = places[(above - down < 0.025) | beside][:, :2]
            if len(supports) > 3:
                try:
                    hull = ConvexHull(supports)
                    steady = (hull.equations[:, :2] @ center + hull.equations[:, 2]).max() < 0.02
                except Exception:
                    pass
            if steady:
                break
        on_path = ((value_at(to_path, places[:, 0], places[:, 1]) < 0.85) & (above < 1.7)).any()
        if steady and (not on_path):
            things['p'][number, 2] -= down
            pressed += down > 0
        else:
            keep[number] = False
            gone += 1
    log('logs pressed in a little: %d, taken away: %d' % (pressed, gone))
    lost = 0
    maps = {}
    for number, home in zip(garden, homes):
        if home is None or home[0] > 0.6:
            keep[number] = False
            lost += 1
            continue
        host = home[1]
        if not keep[host]:
            keep[number] = False
            lost += 1
            continue
        if host not in maps:
            maps[host] = height_map(meshes, things[host], land, 0.06, 2)
        on_host = home[2].copy()
        host_type = meshes.types[things['t'][host]]
        on_host[2] = (host_type['lo'][2] + host_type['hi'][2]) / 2
        unused = 0
        if 'log' in host_type['name']:
            on_host[1] = (host_type['lo'][1] + host_type['hi'][1]) / 2 * 0
        spot = rotate(things['q'][host] / 32767.0, on_host * things['s'][host]) + things['p'][host]
        best = None
        for away in (0, 0.06, 0.12, 0.2, 0.3):
            for angle in np.arange(0, 6.28, 0.8) if away else [0]:
                x, y = spot[0] + np.cos(angle) * away, spot[1] + np.sin(angle) * away
                top = float(look_up(maps[host], np.array([x]), np.array([y]))[0])
                level = float(look_up(maps[host], np.array([x]), np.array([y]), 4)[0])
                if top > -1e8 and level > 0.6 and (best is None or top > best[2] + 0.03):
                    best = (x, y, top)
            if best:
                break
        if not best:
            keep[number] = False
            lost += 1
            continue
        things['p'][number] = (best[0], best[1], best[2] - 0.03)
    log('garden plants: %d kept, %d without a place removed' % (len(garden) - lost, lost))
    # Trees and bushes on the sea stacks stand on their tops
    stacks = [height_map(meshes, stack_, land, 0.25, 0) for stack_ in things[isin('stack')]]
    offshore = np.flatnonzero((plant | tree) & (things['p'][:, 0] < -60) & keep)
    top = np.max(
        [look_up(stack_map, things['p'][offshore, 0], things['p'][offshore, 1]) for stack_map in stacks], 0
    )
    level = np.zeros(len(offshore))
    for stack_map in stacks:
        height = look_up(stack_map, things['p'][offshore, 0], things['p'][offshore, 1])
        level = np.where(
            height >= top - 1e-6, look_up(stack_map, things['p'][offshore, 0], things['p'][offshore, 1], 4),
            level
        )
    on_stack = top > -1e8
    on_shore = value_at(land, things['p'][offshore, 0], things['p'][offshore, 1]) > 1.5
    good = on_stack & (level > 0.45) & (np.abs(things['p'][offshore, 2] - top) < 3.5)
    bad = ~good & ~(on_shore & ~on_stack)
    log(
        'sea stacks: %d plants, moved by up to %.2f m, %d off the edge or on the side removed'
        % (on_stack.sum(), np.abs(things['p'][offshore[good], 2] - top[good]).max(), bad.sum())
    )
    things['p'][offshore[good], 2] = top[good] - np.where(tree[offshore[good]], 0.3, 0.06)
    keep[offshore[bad]] = False
    # Small plants that ended up inside a log or stone give way
    small = np.flatnonzero(plant & (things['f'] & 2 == 0) & keep & (things['p'][:, 0] > -60) & ~lift)
    small_tree = cKDTree(things['p'][small][:, :2])
    gone = 0
    for host in np.flatnonzero(isin('log', 'rootwad', 'stump', 'rockA') & keep):
        near_by = small_tree.query_ball_point(
            things['p'][host, :2], float(meshes.types[things['t'][host]]['r'] * things['s'][host]) + 0.3
        )
        if not near_by:
            continue
        map_ = maps.get(host) or height_map(meshes, things[host], land, 0.06, 2)
        nearby = small[near_by]
        top = look_up(map_, things['p'][nearby, 0], things['p'][nearby, 1])
        bottom = look_up(map_, things['p'][nearby, 0], things['p'][nearby, 1], 5)
        inside_it = (top > things['p'][nearby, 2] + 0.10) & (bottom < things['p'][nearby, 2] + 0.35)
        keep[nearby[inside_it]] = False
        gone += int(inside_it.sum())
    log('plants inside wood or stone removed: %d' % gone)
    return things[keep]


def save(things, out):
    """Writes the things in squares of 16 metres, so that neighbours lie together in the file."""
    order = np.argsort(things['p'][:, 1] // 16 * 64 + things['p'][:, 0] // 16, kind='stable')
    things = things[order]
    things.tofile(out + '/instances.bin')
    return things


# Settle again without laying out the whole world
if __name__ == '__main__':
    import sys
    import site
    here = os.path.dirname(os.path.abspath(__file__))
    WORK = os.path.join(here, '..', 'work')
    out = os.path.join(here, '..', '..', 'Game', 'Assets')
    things = save(
        run(np.load(WORK + '/laid.npy'), np.load(WORK + '/Z.npy'), out, np.load(WORK + '/td.npy')), out
    )
    info = json.load(open(out + '/world.json'))
    info['count'] = len(things)
    json.dump(info, open(out + '/world.json', 'w'))
    print(len(things), 'things')
