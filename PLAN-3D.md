# Desserted 3D: the truck diorama

Status: milestone 1 spike built 2026-11-19 (`public/spike-3d.html` + `public/truck3d/spike.js`, three r187 from jsDelivr). It works on desktop Chrome with WebGPU and with the WebGL2 fallback (`?webgl`), with no errors. **Waiting on the real-phone results.**
Built with the `threejs-bruno-simon` skill, using patterns from Bruno Simon's folio-2025 (MIT).

## Decisions (made 2026-11-19)
| Question | Choice |
|---|---|
| Scope | **3D truck diorama** (~1–2 weeks). The driving version may come later as a phase 2 on the same code. |
| Models | **Built in code** from simple shapes with toon/flat materials. No Blender, no downloaded models. Fully original. |
| 2D vs 3D | **Opt-in toggle.** The 2D illustrated truck stays the default and the fallback. |

## What the user sees
- A header switch, **2D ⇄ 3D**, next to the day/night pill. The choice is remembered (`localStorage` key `desserted-view`).
- In 3D: the dessert truck parked on a small round street island floating in the dark, like Bruno's landing diorama. Drag (or swipe) to orbit within limits, and pinch or scroll to zoom a little.
- The same things live on the truck as today: roof sign (no-sugar special), paper calendar, chalkboard leaderboard, vendor (chat), bell, lives and streak stickers. Tapping them opens **the same close-ups** as in 2D.
- Night: string lights and the serving-window glow bloom, with a cool moonlight. Day: warm sun, soft shadows, shutter down with the "NO SPOILERS!" graffiti. Both follow the existing day/night switch.
- Life: grass around the island sways in the wind, the string lights swing slightly, and tapping the truck makes it rock on its springs (with the same haptic tick as 2D). Only the truck and things on it move, matching the 2D rule.

## How it fits the current app (no build step, no data changes)
- Still plain static files in `public/`. three.js loads from a CDN through an **import map**, pinned to an exact version (three r187 or newer, checked at build time) and using `three/webgpu` + `three/tsl`. WebGPU is used where available, with an automatic WebGL2 fallback.
- **Lazy-loaded**: `truck3d/` and three.js are only `import()`ed when 3D is switched on, so 2D users download nothing extra.
- **Presentational only**, like `truck.js`. It drives the app through existing controls and moves the existing `.spot` buttons. `app.js`, `chat.js`, Supabase and the mock backend don't change.
- **HTML pinned to 3D**: each spot gets a 3D anchor point on the truck. Every frame the anchor is projected to the screen and the `.spot` button is moved there with `transform`. The button fades out when its side of the truck faces away. Real buttons stay clickable, focusable and screen-reader friendly.
- `data-mode` (set by `mode.js`) is watched with a `MutationObserver` to switch the lighting presets.

## Code layout (a slimmed-down folio-2025)
```
public/truck3d/
  index.js        mount(container) / unmount(): creates the Game and disposes everything on unmount
  Game.js         singleton; two-phase init (renderer + loader UI first, then scene)
  Ticker.js       one loop from renderer.setAnimationLoop; delta capped at 1/30 s; time as TSL uniforms
  Events.js       ordered callbacks: inputs 1 → truck spring 3 → world 10 → anchors 20 → view 30 → render 998
  Rendering.js    WebGPURenderer, RenderPipeline: scene pass + bloom; quality 0 (high) / 1 (low); pixel ratio ≤ 2
  View.js         orbit camera with clamped angles and zoom, gentle idle drift
  Lighting.js     day/night presets (sun or moon colour and intensity, shadow colour, fog), tweened on change
  Truck.js        procedural low-poly truck: body, rounded roof, serving window, striped awning, wheels,
                  roof sign, counter, stool, string lights; a spring "rock" on tap
  Vendor.js       simple character from capsules and spheres (reading a paper by day, in the window at night)
  Island.js       round street slab + kerb + lamp post; soft glowing rim like Bruno's ring
  Grass.js        TSL grass ring (folio Grass.js pattern, much smaller: one mesh, blades built in the vertex shader, wind)
  Anchors.js      3D points → screen positions for the existing .spot buttons; facing/occlusion fade
  Debug.js        Tweakpane behind #debug (lights, bloom, grass, spring) for tuning without code edits
  THIRD_PARTY_LICENSES.md   MIT notice for any code adapted from folio-2025
```

## Milestones (each one ends with something visible)
1. **Spike (½–1 day)**: a standalone test page, `/spike-3d` (no sign-in needed, so it can't affect the app). It runs a placeholder truck, shadows, bloom, 5,000 grass blades and tap-to-rock. On screen it shows the graphics mode (WebGPU or WebGL2), the GPU, the frame rate and a verdict, plus a "Copy results" button. Add `?webgl` to force the fallback. WebGPU only works on HTTPS, so phones must test the deployed URL, not a LAN IP. Check it on all three friends' phones. *Go/no-go for the rest.*
2. **Truck & island (2–3 days)**: procedural truck, vendor and island; orbit camera; Ticker/Events loop; bloom; quality levels. Tune the shapes and colours against the 2D art until it reads as "our truck".
3. **Life (2 days)**: grass with wind, swinging string lights, day/night lighting from `data-mode`, tap-to-rock + haptic.
4. **Data on the truck (2 days)**: anchors for sign, calendar, board, vendor/chat, bell and stickers; existing close-ups open from 3D; the bell rings on new messages.
5. **Toggle, fallback, polish (1–2 days)**: header 2D/3D switch; lazy load + loader; capability check (no WebGPU/WebGL2 → stay 2D and hide the switch); `prefers-reduced-motion` → no idle drift or sway; full dispose on switching back to 2D; low-quality mode on slow FPS.
6. **QA & ship (1 day)**: run against `?mock` locally (`npm run serve` → http://localhost:5173/?mock), test on real phones, `npm test`, push, then **Manual Deploy** on Render.

## Budgets
- Extra download when 3D is on: three.js core + app code only (no models or textures), with a target under ~1 MB compressed.
- Draw calls under ~100: merge static truck parts, and draw grass and lights as single meshes.
- Steady 60 fps on a mid-range phone at quality 1; drop to quality 1 automatically if the average frame time stays above ~25 ms.

## Risks
- **Older phones without WebGPU**: the WebGL2 fallback covers them. Below that, the toggle hides and 2D stays.
- **Look**: code-built shapes read blockier than the painted truck. Mitigated with toon shading, a strong palette, bloom and soft outlines; milestone 2 is where we judge it.
- **Leaks when toggling**: `unmount()` must dispose the renderer, geometries, materials, render targets and listeners. Test by toggling 20× while watching memory.

## Later (phase 2, not in scope)
Drive the truck around a tiny town (Rapier raycast vehicle, touch ring), with stops for calendar, leaderboard, chat and Sudoku. Hearts could become lanterns, and a lost life could knock over a crate.
