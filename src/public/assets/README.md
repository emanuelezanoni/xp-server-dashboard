# UI assets

`clippy.svg` is a locally drawn fallback paperclip helper.

If you have a licensed/original Clippy image you want to use, save it here as:

```text
clippy.png
```

or point `theme.clippyImage` in the YAML config to another served image path.


## Local Clippy asset

A local `clippy.png` may be generated from the classic Clippy sprite sheet for private nostalgia use.
Those Microsoft character assets are not treated as redistributable project assets here, so `clippy.png`,
`clippy-map.png`, and `clippy-agent.js` are gitignored. Keep the SVG fallback for distributable builds.
