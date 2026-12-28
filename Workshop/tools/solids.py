"""Slims the scanned solids (rocks, trunks, stumps, roots, cliffs) down to a few levels of detail, with Blender's
"decimate". Z is up, metres. Every scan becomes Workshop/work/<name>.npz, which pack.py reads.

  Blender -b -P Workshop/tools/solids.py -- boulder_01 single_root ...
"""

import bpy
import sys
import os
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from gltf import Gltf
OUT = os.path.join(HERE, '..', 'work')
os.makedirs(OUT, exist_ok=True)
# How many triangles each scan keeps: close by, farther away, far away
TRIANGLES = dict(
    boulder_01=(9000, 1800, 300), rock_moss_set_01=(5000, 1100, 200), rock_moss_set_02=(5000, 1100, 200),
    rock_face_02=(9000, 2000, 350), coastal_cliff_02=(90000, 18000, 3000),
    coastal_cliff_04=(110000, 20000, 3500), coast_land_rocks_02=(60000, 12000, 2000),
    sand_rocks_small_01=(40000, 8000, 1200), dead_tree_trunk=(14000, 2600, 400),
    dead_tree_trunk_02=(16000, 3000, 450), tree_stump_01=(16000, 3000, 450), tree_stump_02=(16000, 3000, 450),
    pine_roots=(14000, 2600, 400), root_cluster_01=(40000, 8000, 1200), root_cluster_02=(6000, 1200, 240),
    single_root=(8000, 1600, 260), dry_branches_medium_01=(2600, 600, 120)
)
wanted = sys.argv[sys.argv.index('--') + 1:]
for scan in wanted:
    file = Gltf(os.path.join(HERE, '..', 'scans', scan, scan + '.gltf'))
    arrays = {}
    unused = 0
    for node in file.description['nodes']:
        if 'mesh' not in node:
            continue
        piece = file.description['meshes'][node['mesh']]['primitives'][0]
        places = (
            file.numbers(piece['attributes']['POSITION']).astype(np.float64)
            * np.array(node.get('scale', [1, 1, 1]))
        )
        picture_places = file.numbers(piece['attributes']['TEXCOORD_0']).astype(np.float64)
        corners = file.numbers(piece['indices'])[:, 0].astype(np.int64)
        # The files have y up, we want z up
        places = np.stack([places[:, 0], -places[:, 2], places[:, 1]], 1)
        # Corners that sit in the same place become one, or the surface would tear when it is slimmed
        welded, welded_at = np.unique(np.round(places / 2e-5).astype(np.int64), axis=0, return_inverse=True)
        welded = welded * 2e-5
        triangles = welded_at.reshape(-1)[corners].reshape(-1, 3)
        real = (
            (triangles[:, 0] != triangles[:, 1]) & (triangles[:, 1] != triangles[:, 2])
            & (triangles[:, 0] != triangles[:, 2])
        )
        triangles = triangles[real]
        corner_of = corners.reshape(-1, 3)[real].reshape(-1)

        # --- Hand it to Blender
        mesh = bpy.data.meshes.new(node['name'])
        mesh.vertices.add(len(welded))
        mesh.vertices.foreach_set('co', welded.ravel())
        mesh.loops.add(len(triangles) * 3)
        mesh.loops.foreach_set('vertex_index', triangles.ravel().astype(np.int32))
        mesh.polygons.add(len(triangles))
        mesh.polygons.foreach_set('loop_start', np.arange(0, len(triangles) * 3, 3, dtype=np.int32))
        layer = mesh.uv_layers.new(name='u')
        layer.data.foreach_set('uv', picture_places[corner_of].ravel())
        mesh.update()
        mesh.validate()
        thing = bpy.data.objects.new(node['name'], mesh)
        bpy.context.collection.objects.link(thing)

        # --- Slim it and read the result back
        for level, target in enumerate(TRIANGLES[scan]):
            ratio = min(1, target / max(1, len(triangles)))
            thing.modifiers.clear()
            slimmer = thing.modifiers.new('d', 'DECIMATE')
            slimmer.ratio = ratio
            slimmer.use_collapse_triangulate = True
            slimmed = thing.evaluated_get(bpy.context.evaluated_depsgraph_get())
            result = slimmed.to_mesh()
            result.calc_loop_triangles()
            count = len(result.loop_triangles)
            result_corners = np.empty(count * 3, np.int32)
            result.loop_triangles.foreach_get('loops', result_corners)
            point_of = np.empty(len(result.loops), np.int32)
            result.loops.foreach_get('vertex_index', point_of)
            result_places = np.empty(len(result.vertices) * 3, np.float32)
            result.vertices.foreach_get('co', result_places)
            result_places = result_places.reshape(-1, 3)
            result_normals = np.empty(len(result.vertices) * 3, np.float32)
            result.vertices.foreach_get('normal', result_normals)
            result_normals = result_normals.reshape(-1, 3)
            result_uv = np.empty(len(result.loops) * 2, np.float32)
            result.uv_layers[0].data.foreach_get('uv', result_uv)
            result_uv = result_uv.reshape(-1, 2)
            # Corners with the same point and the same place in the picture can be shared
            point = point_of[result_corners]
            key = np.concatenate(
                [point[:, None].astype(np.float64), np.round(result_uv[result_corners] * 16384)], 1
            )
            _, first, place_of = np.unique(key, axis=0, return_index=True, return_inverse=True)
            arrays['%s|%d|p' % (node['name'], level)] = result_places[point[first]]
            arrays['%s|%d|n' % (node['name'], level)] = result_normals[point[first]]
            arrays['%s|%d|u' % (node['name'], level)] = result_uv[result_corners][first]
            arrays['%s|%d|i' % (node['name'], level)] = place_of.reshape(-1).astype(np.uint32)
            slimmed.to_mesh_clear()
            print('done', node['name'], level, len(triangles), '->', count, flush=True)
        bpy.data.objects.remove(thing)
        bpy.data.meshes.remove(mesh)
    np.savez(os.path.join(OUT, scan + '.npz'), **arrays)
