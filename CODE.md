# How the code works

The world is measured in metres: x points east (inland), y north, z up. The sea is towards −x.
"Toy" always means Pum (the axolotl, number 1) or Bu (the mouse, number 0).

## The big picture

```
Workshop/   scripts that make the world, run by hand      ──►  Game/Assets/   ──►  Game/Sources/   the game
            (scans, trees, food, layout)                       models, pictures,       (Swift, reads the assets)
                                                               map, shaders, toys
```

The Windows version is a second program that uses the same assets, see [The Windows version](#the-windows-version).

Four languages, each for one job:

| Language | Where | What for |
| --- | --- | --- |
| Swift | `Game/Sources/PumAndBu` | the game itself: window, keys, camera, food, sound, telling the graphics chip what to draw |
| Metal | `Game/Assets/shaders` | small programs that run on the graphics chip: light, water, fur |
| JavaScript | `Game/Assets/toys` | the toys: their soft bodies, moods, hopping, climbing, gliding, sniffing and eating. On Windows also the game itself, in `Windows/source` |
| Python | `Workshop/tools` | not part of the running game: it builds the world beforehand |

Shaders and toys are plain text that is read when the game starts. After changing one of those, `Game/build.sh app` puts it into the app; for a quick try, run `Game/.build/release/PumAndBu --assets Game/Assets`.

## What happens in one frame

1. **`App.swift`** reads keys, mouse and controller into an `Input`.
2. **`Game.swift`**, function `frame`, decides what it means: where the camera goes, who is steered, whether somebody sniffs or bites. The result is a `Shot`: everything the renderer needs to know.
3. **`ToySim.swift`** hands the ground, the water and your wishes to the JavaScript, which moves both toys on its own thread:
   - `play.js`, function `frame` at the very bottom: decides where to hop and what the meal does next
   - `climb.js`: takes over while a toy is in a tree or in the air
   - `brain.js`: the mood, the face and the little ideas they have
   - `plush.js`: the physics of the stuffing, 12 small steps per frame (up to 24 when the game runs slowly)
4. **`Engine.swift`**, function `render`, draws the `Shot`. The nine steps are listed at the top of that file.
5. **`Sound.swift`** makes the sound that fits. There are no recordings.

## The files

### The game (`Game/Sources/PumAndBu`)

| File | What it does |
| --- | --- |
| `main.swift` | the start: opens the window, or runs one of the tools |
| `App.swift` | window, keys, mouse, controller, the words on screen |
| `Game.swift` | the rules: steering, camera, swapping, sniffing, eating, bits that fly up |
| `Food.swift` | where food grows, how it gets eaten, how the scent finds a way to it |
| `Solids.swift` | what toys can stand on and bump into, and the waves and the creek they float in |
| `Forest.swift` | the shape of the trunks, so that the camera stays out of them |
| `ToySim.swift` | the bridge to the toys' JavaScript |
| `ToyArt.swift` | prepares the toys and the flying bits for drawing |
| `Engine.swift` | the renderer |
| `Assets.swift` | loads models, pictures and the map |
| `Sound.swift` | all sound |
| `Kit.swift` | small shared tools: easing, random numbers, the height of the ground |
| `Options.swift`, `Tests.swift`, `Pictures.swift` | command line options, tests, and pictures without a window |

### The shaders (`Game/Assets/shaders`)

They are joined in the order of their numbers.

| File | What it draws |
| --- | --- |
| `00_common` | shared by all: noise, wind, shadows, sky, mist |
| `05_sea` | how every wave moves and breaks |
| `10_scene` | plants, trunks, rocks and ground, still without light |
| `20_compute` | light, shade in creases, mist, footprints, ripples, blending of frames |
| `30_water` | how water looks: sea, creek, spray |
| `40_toys` | Pum and Bu: fabric, fur, faces |
| `45_food` | the food, with real bites, and the scent |
| `50_post` | the lens: exposure, glow, soft background |

### The toys (`Game/Assets/toys`)

A toy is a bag of a few hundred points ("nodes"), joined into small tetrahedra ("tets") that behave like stuffing. You never see these. The visible skin (`mouse.verts`, `axolotl.verts`) hangs on them, every point on its eight closest nodes.

Their colours are worked out in `40_toys.metal`. Each toy has a picture of its markings for that (`mouse-map.rgba`, `axolotl-map.rgba`): red is how far a point is from the edge of the white tummy, green the stains (Pum only), blue how far it is to the nearest seam.

| File | What it does |
| --- | --- |
| `plush.js` | the soft body: squashing, bouncing, rolling, two toys leaning on each other |
| `brain.js` | voices, faces, moods, tricks |
| `climb.js` | climbing, sitting on a branch, gliding. Its top explains the five poses |
| `trees.js` | the exact shape of every trunk and branch, as the toys feel it |
| `play.js` | hopping, falling over and getting up, following, sniffing, eating. The top lists the numbers it shares with the game |

They started as the toy-box page in `../squish-mouse/playground`, but the files here are now the originals. Change them here.

### The workshop (`Workshop/tools`)

| Script | What it makes |
| --- | --- |
| `fetch.py` | downloads the scans |
| `textures.py`, `sky.py` | pictures of bark, leaves, ground, and the sky |
| `solids.py`, `mend.py`, `roots.py` | rocks, logs, cliffs and roots, made light enough for a game |
| `plants.py` | ferns, bushes and trees, grown from scanned leaves |
| `pack.py` | puts all models into one file |
| `world.py` | **the map**: the land, trails, creek, beach, and where everything stands |
| `limbs.py` | hangs the mossy branches on the trees and writes `climb.json`, the shapes that toys can climb. Runs after `world.py` |
| `settle.py` | drops the driftwood until it lies still, and makes everything stand properly |
| `food.py` | models the food |
| `toys.mjs`, `toypics.py` | takes the toys out of the toy-box page |
| `obj.py` | writes the still 3D models in `Models/` |
| `toytest.mjs` | tests the toys without the game |
| `gltf.py`, `hdr.py` | read scan files and skies for the others |

## The Windows version

Swift and Metal only exist on Apple's computers. On Windows the game runs in a plain window of Microsoft Edge, which is part of Windows and can use the graphics card directly (through "WebGPU"). Nothing is installed, and it needs no internet.

```
Game/Assets/shaders  ──►  translated by metal2wgsl.py  ──┐
Game/Assets/toys     ──►  used as they are             ──┼──►  Windows/Pum and Bu/   copy this folder to a PC
Game/Assets/tex, sky ──►  converted for Windows cards  ──┤
Windows/source       ──►  used as it is                ──┘
```

**Shaders, toys, food and map are shared.** Change them once, then run `Game/build.sh app` and `Windows/build.sh`. **The game itself exists twice**: a change in a Swift file has to be made in its JavaScript twin too. The twins have the same names, and mostly the same functions in the same order:

| Swift | JavaScript (`Windows/source`) |
| --- | --- |
| `App.swift` | `app.js`, and `index.html` for the words on screen |
| `Game.swift` | `game.js` |
| `Food.swift` | `food.js`, and `way.js` (finds the way for the scent) |
| `Solids.swift` | `solids.js`, and `groundworker.js` (the slow part, on its own thread) |
| `Forest.swift` | `forest.js` |
| `ToySim.swift` | `toysim.js`, and `toyworker.js` (the toys' own thread) |
| `ToyArt.swift` | `toyart.js` |
| `Engine.swift` | `engine.js`, and `gpu.js` (makes WebGPU work like Metal) |
| `Assets.swift` | `assets.js` |
| `Sound.swift` | `sound.js`, and `soundmixer.js` (the sound thread) |
| `Kit.swift`, `Options.swift` | `kit.js` |

`metal2wgsl.py` understands the Metal that these shaders use, not all of Metal. If a new shader uses something it doesn't know, the build or the tests say so.

One thing works differently: the Windows version adjusts by itself how many pixels it draws, from a few up to every pixel of a 4K screen, until it runs smoothly (`Sharpness` in `app.js`). The browser often reports pictures late, so the card seems busier than it is; that is why the rule also simply tries a sharper picture now and then. P shows on screen what it is doing.

## Where do I change …?

| I want to change | Look for |
| --- | --- |
| how fast they hop | `pace` in the function `frame` of `play.js` |
| how they hop up a tree: how far, how high, how fast | `CLIMB_HOP` and `CLIMB_HOP_FAST` in `climb.js` |
| how often a paw slips | `slips` in the function `#touchDown` of `climb.js` |
| how they hop along a branch | `LIMB_HOP` and `LIMB_HOP_FAST` in `climb.js` |
| what they get up to on a branch, how often and how long | the table `PLAYS` in `climb.js`; how each one looks is in `#start`, `#playOn` and `#shapeOfPlay` |
| how restless they are up there | `nextAntic` in `#start`, and `#lookAbout`, in `climb.js` |
| how the friend behaves on your branch | `#keepCompany` in `climb.js` |
| from where the camera watches a climb | `followIntoTheTrees` in `Game.swift` (and `game.js`) |
| how far and how fast they glide | `GLIDE` in `climb.js` |
| how wide they spread when gliding, and how they hug a tree | `shape` and `stretchCorners` in `climb.js` |
| which trees have branches, and where | `LIMBS_EACH`, `FIRST_LIMB` and `NEAR_TRAIL` in `limbs.py`, then run it again |
| how soft and squishy they are | `DEFAULT_STUFFING` in `plush.js` (Bu); Pum's own numbers are `stuff` in `axolotl.json` |
| their faces | `FACES` in `brain.js` |
| the little ideas they have, and how often | `IDEAS` in `brain.js` |
| what each of them likes best | `love` in `Food.swift` |
| length and thickness of the fur | `coat` in `ToyArt.swift` |
| how close the camera is | `distance` in `Game.swift` |
| blur in the background, brightness, sharpness | `depthOfField`, `exposureBias`, `sharpness` at the end of `Engine.swift` (and in the constructor of `engine.js`) |
| colours of the picture | `50_post.metal` |
| the trails | `TRAIL_POINTS` in `world.py`, then rebuild the world (see the README) |
| the kinds of trees | `TREES` in `plants.py`, then rebuild the world |
| the food | `KINDS` in `food.py` |

## Checking a change

```
Game/build.sh
Game/.build/release/PumAndBu --assets Game/Assets --test toys      walks both toys along a trail, without a window
Game/.build/release/PumAndBu --assets Game/Assets --test forage    lets them look for food and eat
Game/.build/release/PumAndBu --assets Game/Assets --test climb     sends them up trees, onto branches, and gliding down
node Workshop/tools/toytest.mjs                                    the toys alone, on made-up ground

Windows/build.sh
node Windows/tests/run.mjs "Windows/Pum and Bu" <folder for pictures>    the Windows version, in Chrome or Edge without a window:
                                                                         walks, eats, climbs, listens, presses every key, saves pictures
```
