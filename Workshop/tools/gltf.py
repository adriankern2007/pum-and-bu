"""Reads .gltf files, the format the scans come in.

  python3 Workshop/tools/gltf.py Workshop/scans      lists what is in them
"""

import json
import struct
import os
import sys
import numpy as np
NUMBER_TYPES = {
    5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32
}
NUMBERS_PER_ITEM = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}


class Gltf:
    """One opened file. Its numbers stay on disk and are read when they are needed."""
    def __init__(self, path):
        self.folder = os.path.dirname(path)
        self.description = json.load(open(path))
        self.buffers = [
            np.memmap(os.path.join(self.folder, buffer['uri']), dtype=np.uint8, mode='r')
            for buffer in self.description['buffers']
        ]

    def numbers(self, number):
        """The numbers behind an accessor, one row for each point: places, directions, picture places or
        triangles.
        """
        accessor = self.description['accessors'][number]
        view = self.description['bufferViews'][accessor['bufferView']]
        kind = NUMBER_TYPES[accessor['componentType']]
        per_item = NUMBERS_PER_ITEM[accessor['type']]
        start = view.get('byteOffset', 0) + accessor.get('byteOffset', 0)
        stride = view.get('byteStride', 0)
        width = np.dtype(kind).itemsize * per_item
        # The rows may be interleaved with other things
        if stride and stride != width:
            numbers = np.lib.stride_tricks.as_strided(
                self.buffers[view['buffer']][start:], (accessor['count'], width), (stride, 1)
            ).copy().view(kind)
        else:
            numbers = np.frombuffer(
                self.buffers[view['buffer']][start:start + width * accessor['count']].tobytes(), kind
            )
        numbers = numbers.reshape(-1, per_item)
        if accessor.get('normalized'):
            numbers = numbers.astype(np.float32) / np.iinfo(kind).max
        return numbers

    def picture(self, material, kind):
        """The path of one of a material's pictures, or None."""
        material = self.description['materials'][material]
        surface = material.get('pbrMetallicRoughness', {})
        texture = surface.get(kind) if kind != 'normalTexture' else material.get(kind)
        return os.path.join(
            self.folder,
            self.description['images'][self.description['textures'][texture['index']]['source']]['uri']
        ) if texture else None


if __name__ == '__main__':
    folder = sys.argv[1]
    for scan in sorted(os.listdir(folder)):
        path = os.path.join(folder, scan, scan + '.gltf')
        if not os.path.exists(path):
            continue
        try:
            file = Gltf(path)
        except Exception as error:
            print(scan, 'not ready')
            continue
        print('==', scan)
        for node in file.description['nodes']:
            if 'mesh' not in node:
                continue
            parts = []
            for piece in file.description['meshes'][node['mesh']]['primitives']:
                accessors = file.description['accessors']
                places = accessors[piece['attributes']['POSITION']]
                parts.append(
                    '%s %dk tris [%s]'
                    % (
                        file.description['materials'][piece['material']]['name'],
                        accessors[piece['indices']]['count'] // 3000,
                        ' '.join(
                            ('%.2f..%.2f' % (low, high) for (low, high) in zip(places['min'], places['max']))
                        )
                    )
                )
            print(
                '  ', node['name'],
                {key: node[key] for key in ('translation', 'rotation', 'scale') if key in node} or '', '|',
                ' ; '.join(parts)
            )
