#!/bin/zsh
# Makes the Windows version out of the Mac version's shaders and pictures. Runs on the Mac.
#
#   Windows/build.sh            ->  Windows/Pum and Bu/   copy this folder to a Windows PC
#
# The code in source/ is used as it is. What has to be converted:
#   shaders    from Apple's language to the one of the browser's graphics interface (tools/metal2wgsl.py)
#   pictures   from Apple's compressed format to the one of Windows graphics cards (tools/astc2bc7.swift)
#   sky        gets its smaller versions (tools/sky.py)
set -e
cd "${0:a:h}"
mac=../Game/Assets
out="Pum and Bu"
mkdir -p "$out/Assets/tex" "$out/source"

# Python without the settings of whoever runs this, but with its own numpy
python() { python3 -W ignore -c "import sys, runpy; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')" "$@" }

echo "shaders"
python tools/metal2wgsl.py $mac/shaders "$out/Assets/shaders.json"

# the pictures take a few seconds, so only if there is something new
if [[ ! -f "$out/Assets/tex/.done" || -n "$(find $mac/tex tools/astc2bc7.swift -newer "$out/Assets/tex/.done" | head -1)" ]]; then
  echo "pictures"
  converter=$(mktemp -d)/astc2bc7
  swiftc -O tools/astc2bc7.swift -o $converter
  $converter $mac/tex "$out/Assets/tex"
  touch "$out/Assets/tex/.done"
fi
if [[ ! -f "$out/Assets/sky.bin" || $mac/sky.bin -nt "$out/Assets/sky.bin" || tools/sky.py -nt "$out/Assets/sky.bin" ]]; then
  echo "sky"
  python tools/sky.py $mac/sky.bin "$out/Assets/sky.bin"
fi

echo "everything else"
for file in climb.json creek.bin height.bin index.bin instances.bin light.bin meshes.json splat0.bin splat1.bin verts.bin world.json; do
  cp $mac/$file "$out/Assets/"
done
rsync -a --delete $mac/toys $mac/food "$out/Assets/"
rsync -a --delete source/ "$out/source/"
cp index.html "$out/"
sips -s format png -Z 256 ../Game/icon.icns --out "$out/icon.png" > /dev/null
# Windows wants its own kind of line ends in these two
for file in "Play Pum and Bu.bat" "How to play.txt"; do
  sed $'s/$/\r/' "$file" > "$out/$file"
done
du -sh "$out"
