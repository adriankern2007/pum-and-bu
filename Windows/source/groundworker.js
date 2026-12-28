// Does the slow work with the ground on a thread of its own, so that the picture never stutters: it works out what is
// solid around the toys before they get there, and finds the way to food for the scent.

'use strict';

importScripts('kit.js', 'assets.js', 'solids.js', 'way.js');

let solids;

onmessage = ({ data }) => {
  if (data.kind === 'start') {
    const assets = Object.assign(Object.create(Assets.prototype), data.assets);
    assets.land = new GroundShape(data.heights, data.shore);
    solids = new Solids(assets);
  } else if (data.kind === 'square') {
    const { column, row } = data;
    const { ground, underside, top } = solids.square(column, row);
    postMessage({ kind: 'square', column, row, square: { ground, underside, top } });
  } else if (data.kind === 'nose') {
    postMessage({ kind: 'nose', number: data.number, found: followNose(solids, data.nose, data.candidates) });
  }
};
