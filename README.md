# Pum and Bu

A small third-person game: Pum the axolotl and Bu the mouse on a forest trail above a beach on the Washington coast.
- **Mac:** open `Pum and Bu.app` (Apple silicon, macOS 15 or later).
- **Windows:** copy the whole folder `Windows/Pum and Bu` to the PC and open `Play Pum and Bu` in it (Windows 10 or 11 with Microsoft Edge and a real graphics card). Its `How to play.txt` says the rest.

| Key | What it does |
| --- | --- |
| W A S D or arrows | hop around |
| Shift | scamper |
| Space | jump, climb, or jump off a tree; hold it in the air to glide; when one of them has toppled over, get up again |
| Mouse, scroll wheel | look around, zoom |
| Tab or Q | swap between Pum and Bu; the other one follows you |
| R | sniff the air; a scent trail shows the way to the nearest food |
| E | eat, when something tasty is right there; otherwise do something cute |
| F | full screen |
| M | sound on or off |
| Esc | let go of the mouse pointer |

A game controller works too (left trigger or left shoulder button to sniff).

## Climbing and gliding

Go up to a tree or a steep rock until "Space climb" appears, and press Space: Pum or Bu hops onto the bark and goes up it like a squirrel, tummy to the tree and nose first: bunch up, spring, squish, bunch up, spring, squish. W climbs up, S goes down headfirst, A and D go round the trunk, Shift hurries. Once in a while a paw slips. Any tree can be climbed, and 478 of them along the trails have thick mossy branches. Climb up to one and your toy swings itself onto it and sits down. There it can't roll off; W and S (or A and D, depending on where you look from) hop along the branch: Bu bounces, Pum waddles. The friend climbs after you and sits down next to you.

Then leave them alone for a moment. They look round, lean out to see how high up they are, lose their balance and catch it again, sing to each other, shove each other, cuddle, nod off, or bounce until the other one gets thrown up. Once in a while one slips and hangs upside down, and the other one leans over to see where it went. The friend has its own ideas: it strolls off along the branch and comes back, and hops right over you when you are in its way. E makes yours do something.

Jump off with Space and hold it: arms and legs go wide and the toy sails down like a flying squirrel. W dives, S floats slowly, A and D steer. Glide against a trunk and it holds on; glide onto a branch and it sits down. Letting go of Space lets it drop. Just jumping against a wall again and again no longer gets anybody up there.

## Foraging

About 630 wild snacks grow where they would in Washington: chanterelles, king boletes, shrimp russulas, salmonberries and red huckleberries in the forest, beach strawberries, sea lettuce and sea beans by the shore. Bu likes strawberries and chanterelles best, Pum sea lettuce and salmonberries. The friend often helps itself when it stands close.

## How it is made

**[CODE.md](CODE.md) explains the code**: which file does what, what happens in one frame, and where to change things.

- `Game/` is a native Swift and Metal program with its own renderer. `Game/build.sh` builds it, `Game/build.sh app` also makes the app.
- The toys are the soft-body models from `../squish-mouse/playground`, running their own physics in JavaScript beside the renderer. Their code in `Game/Assets/toys` has gone its own way since, and is the original now.
- `Windows/` is the Windows version: the same world, toys and shaders, with the game itself written again in JavaScript for Microsoft Edge. `Windows/build.sh` makes the folder to copy.
- `Workshop/` holds the scripts that turn the scans into the game's files and lay out the coast. All sound is made in code (`Sound.swift`).

- After changing the scans or the layout, rebuild the world in this order: `python3 Workshop/tools/plants.py`, `python3 -I Workshop/tools/pack.py`, `python3 -I Workshop/tools/world.py`, `python3 -I Workshop/tools/limbs.py` (hangs the branches on the trees), then lay out the food with `Game/.build/release/PumAndBu --assets Game/Assets --place Game/Assets/food/spots.json`, and start the game once with `--bake 1` to work out the light again.
  - `mend.py` closes open edges of scans and bends the cliffs into the bluff, `roots.py` models the tree roots, `settle.py` drops the driftwood until it lies still and sets everything on the ground (it can also be run alone after `pack.py`).
  - New object types go at the end of the list in `pack.py`: the saved layout knows them by number.
- `food.py` models the food. `--test toys`, `--test forage` and `--test climb` play the game without drawing it and report anything that gets stuck or breaks; `--keys 1` presses the real keys in a window; `--report 15 --auto 1` measures the frame rate.

## Starting from a fresh copy

You need a Mac with an Apple chip and Apple's command line tools (`xcode-select --install`). Everything the game needs to run is in here.

- `Game/build.sh app` makes `Pum and Bu.app`.
- `Windows/build.sh` makes the folder `Windows/Pum and Bu` for a Windows PC. It needs Python with numpy.
- The original scans are not in here, because they are large. You only need them to rebuild the world itself: `python3 Workshop/tools/fetch.py` downloads them again from Poly Haven (about 1.2 GB).

## Still models

`Models/Bu.obj` and `Models/Pum.obj` are the two toys as ordinary 3D files, at real size: metres, y up, facing +z. Keep the `.mtl` and picture files next to them, they hold the colours. `python3 -I Workshop/tools/obj.py` writes them again.

## Credits

Plants, bark, rock, sand and sky are scans from [Poly Haven](https://polyhaven.com), released under CC0.
