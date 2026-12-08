// Milestone 1 phone test for the Desserted 3D view (see PLAN-3D.md).
// Questions it answers on each friend's phone: does WebGPU work or do we fall back to WebGL2,
// and how smooth is a scene with roughly the planned cost (lit truck block, shadows,
// glowing string lights + bloom, a few thousand wind-blown grass blades)?
// Throwaway code: the real view will be split into Game/Ticker/Rendering/... modules.

import * as THREE from "three/webgpu";
import { pass, uniform, positionLocal, attribute, vec3, sin, cos, mix, color } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const $ = (id) => document.getElementById(id);
const canvas = $("c");
const state = { quality: "high", backend: "?", gpu: "?" };

main().catch((err) => {
  console.error(err);
  $("backend").innerHTML = `<span class="err">Couldn't start 3D: ${String(err.message || err).slice(0, 160)}</span>`;
  $("verdict").textContent = "❌ 3D doesn't run on this device. The 2D truck would stay.";
  state.backend = "failed: " + (err.message || err);
});

async function main() {
  // ---------- Renderer ----------
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const forceWebGL = new URLSearchParams(location.search).has("webgl"); // ?webgl tests the fallback path
  const renderer = new THREE.WebGPURenderer({ canvas, antialias: dpr < 2, powerPreference: "high-performance", forceWebGL });
  renderer.setPixelRatio(dpr);
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  await renderer.init();

  state.backend = renderer.backend.isWebGPUBackend ? "WebGPU ✨" : "WebGL2 (fallback)";
  state.gpu = await gpuName(renderer);
  $("backend").textContent = state.backend;
  $("gpu").textContent = state.gpu;
  updateScreen(renderer);

  // ---------- Scene ----------
  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#120a24");
  scene.fog = new THREE.Fog("#120a24", 14, 30);

  const camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 0.1, 100);
  camera.position.set(7, 5.5, 9);

  scene.add(new THREE.HemisphereLight("#8a7dff", "#2a1440", 1.2));
  const moon = new THREE.DirectionalLight("#b9c4ff", 2.2);
  moon.position.set(-4, 8, 5);
  moon.castShadow = true;
  moon.shadow.mapSize.set(1024, 1024);
  Object.assign(moon.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 1, far: 25 });
  scene.add(moon);

  // Island: round street slab + glowing rim (bloom test)
  const island = new THREE.Mesh(
    new THREE.CylinderGeometry(5, 5.2, 0.5, 64),
    new THREE.MeshLambertNodeMaterial({ color: "#6b4f7a" })
  );
  island.position.y = -0.25;
  island.receiveShadow = true;
  scene.add(island);

  const rim = new THREE.Mesh(
    new THREE.TorusGeometry(5.05, 0.04, 8, 128),
    new THREE.MeshBasicNodeMaterial({ colorNode: color("#d9a6ff").mul(4) }) // > 1 so only this blooms
  );
  rim.rotation.x = Math.PI / 2;
  rim.position.y = 0.01;
  scene.add(rim);

  // Placeholder "truck": body, roof, glowing serving window, wheels — on a pivot so it can rock
  const truck = new THREE.Group();
  const pivot = new THREE.Group();
  pivot.add(truck);
  scene.add(pivot);
  const paint = new THREE.MeshLambertNodeMaterial({ color: "#ff7aa8" });
  const body = new THREE.Mesh(new THREE.BoxGeometry(3.2, 1.6, 1.7), paint);
  body.position.y = 1.15;
  const roof = new THREE.Mesh(new THREE.BoxGeometry(3.3, 0.18, 1.85), new THREE.MeshLambertNodeMaterial({ color: "#fff1d6" }));
  roof.position.y = 2.03;
  const windowGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(1.8, 0.7),
    new THREE.MeshBasicNodeMaterial({ colorNode: color("#ffd27a").mul(2.2) })
  );
  windowGlow.position.set(0.2, 1.3, 0.86);
  truck.add(body, roof, windowGlow);
  const wheelGeo = new THREE.CylinderGeometry(0.32, 0.32, 0.25, 20);
  const wheelMat = new THREE.MeshLambertNodeMaterial({ color: "#2b2233" });
  for (const [x, z] of [[-1, 0.8], [1, 0.8], [-1, -0.8], [1, -0.8]]) {
    const w = new THREE.Mesh(wheelGeo, wheelMat);
    w.rotation.x = Math.PI / 2;
    w.position.set(x, 0.32, z);
    truck.add(w);
  }
  truck.traverse((o) => { if (o.isMesh) o.castShadow = o.receiveShadow = true; });

  // String lights: one instanced mesh of glowing bulbs (one draw call)
  const bulbs = new THREE.InstancedMesh(
    new THREE.SphereGeometry(0.06, 10, 8),
    new THREE.MeshBasicNodeMaterial({ colorNode: color("#ffcf6e").mul(5) }),
    16
  );
  const m = new THREE.Matrix4();
  for (let i = 0; i < 16; i++) {
    const t = i / 15;
    m.makeTranslation(-1.6 + t * 3.2, 2.25 - Math.sin(t * Math.PI) * 0.25, 0.95);
    bulbs.setMatrixAt(i, m);
  }
  truck.add(bulbs);

  // Grass: thousands of blades in ONE mesh, swayed by wind in the vertex shader (TSL)
  const time = uniform(0);
  scene.add(makeGrass(time));

  // ---------- Post-processing ----------
  const pipeline = new THREE.RenderPipeline(renderer);
  const scenePass = pass(scene, camera);
  const sceneColor = scenePass.getTextureNode("output");
  const bloomPass = bloom(sceneColor, 0.6, 0.4, 1); // strength, radius, threshold
  const setQuality = (q) => {
    state.quality = q;
    const high = q === "high";
    renderer.setPixelRatio(high ? dpr : 1);
    renderer.setSize(innerWidth, innerHeight);
    moon.castShadow = high;
    pipeline.outputNode = high ? sceneColor.add(bloomPass) : sceneColor;
    pipeline.needsUpdate = true;
    $("quality").textContent = high ? "high (bloom, shadows, sharp)" : "low (no bloom/shadows, 1× pixels)";
    $("q-high").setAttribute("aria-pressed", String(high));
    $("q-low").setAttribute("aria-pressed", String(!high));
    updateScreen(renderer);
    meter.reset();
  };

  // ---------- Controls & tap-to-rock ----------
  const controls = new OrbitControls(camera, canvas);
  Object.assign(controls, { enableDamping: true, enablePan: false, minDistance: 7, maxDistance: 16, maxPolarAngle: 1.25 });
  controls.target.set(0, 1, 0);

  const rock = { angle: 0, velocity: 0 };
  const ray = new THREE.Raycaster();
  let down = null;
  canvas.addEventListener("pointerdown", (e) => (down = { x: e.clientX, y: e.clientY }));
  canvas.addEventListener("pointerup", (e) => {
    if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return; // was a drag
    ray.setFromCamera(new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1), camera);
    if (ray.intersectObject(truck, true).length) {
      rock.velocity += 2.2;
      navigator.vibrate?.(10);
    }
  });

  addEventListener("resize", () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
    updateScreen(renderer);
  });

  // ---------- Loop ----------
  const meter = makeMeter();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) meter.reset(); }); // restart after app switches
  setQuality("high");
  $("q-high").onclick = () => setQuality("high");
  $("q-low").onclick = () => setQuality("low");
  $("copy").onclick = copyResults;

  let last = performance.now();
  renderer.setAnimationLoop((now) => {
    const dt = Math.min((now - last) / 1000, 1 / 30);
    meter.add(now - last);
    last = now;
    time.value += dt;

    // Spring: rocks around the wheels' contact line and settles
    rock.velocity += (-40 * rock.angle - 4 * rock.velocity) * dt;
    rock.angle += rock.velocity * dt;
    pivot.rotation.x = rock.angle * 0.08;

    controls.update();
    pipeline.render();
  });
}

function makeGrass(time) {
  const blades = 5000, radius = 4.8;
  const pos = new Float32Array(blades * 9);
  const tip = new Float32Array(blades * 3);
  for (let i = 0; i < blades; i++) {
    let x, z;
    do { const r = radius * Math.sqrt(Math.random()), a = Math.random() * Math.PI * 2; x = Math.cos(a) * r; z = Math.sin(a) * r; }
    while (Math.abs(x) < 2 && Math.abs(z) < 1.3); // keep the truck's parking spot clear
    const h = 0.25 + Math.random() * 0.3, w = 0.05, a = Math.random() * Math.PI;
    const dx = Math.cos(a) * w, dz = Math.sin(a) * w;
    pos.set([x - dx, 0, z - dz, x + dx, 0, z + dz, x, h, z], i * 9);
    tip.set([0, 0, 1], i * 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("tip", new THREE.BufferAttribute(tip, 1));
  geo.computeVertexNormals();

  const tipness = attribute("tip");
  const mat = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide });
  // Wind: only the tip vertex moves; phase depends on position so the field ripples
  const p = positionLocal;
  const wave = sin(time.mul(2).add(p.x.mul(0.8)).add(p.z.mul(0.5)));
  mat.positionNode = p.add(vec3(wave.mul(0.12), 0, cos(time.mul(1.6).add(p.x.mul(0.6))).mul(0.06)).mul(tipness));
  mat.colorNode = mix(color("#2e5a3a"), color("#9be08a"), tipness);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  return mesh;
}

async function gpuName(renderer) {
  try {
    if (renderer.backend.isWebGPUBackend) {
      const info = (await navigator.gpu.requestAdapter())?.info;
      return [info?.vendor, info?.architecture, info?.description].filter(Boolean).join(" · ") || "unknown";
    }
    const gl = renderer.backend.gl;
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    return (ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) || gl?.getParameter(gl.RENDERER) || "unknown";
  } catch { return "unknown"; }
}

function updateScreen(renderer) {
  const pr = renderer.getPixelRatio();
  $("screen").textContent = `${innerWidth}×${innerHeight} @${pr}× = ${Math.round(innerWidth * pr)}×${Math.round(innerHeight * pr)} px`;
}

// Average FPS + slowest 5% of frames over a rolling 10 s window (after a 1 s warm-up)
function makeMeter() {
  let frames = [], start = performance.now(), shown = 0;
  const meter = {
    reset() { frames = []; start = performance.now(); shown = 0; $("fps").textContent = "measuring…"; $("verdict").textContent = "Hold still for 10 seconds…"; },
    add(ms) {
      const now = performance.now();
      if (now - start < 1000) return;
      frames.push([now, ms]);
      while (frames.length && now - frames[0][0] > 10000) frames.shift();
      if (now - start < 11000 || now - shown < 500) return; // full window first, then refresh the HUD 2×/s
      shown = now;
      const times = frames.map((f) => f[1]).sort((a, b) => a - b);
      const avg = 1000 / (times.reduce((s, t) => s + t, 0) / times.length);
      const p95 = times[Math.floor(times.length * 0.95)];
      // ~1 s frames = the browser has paused us (tab in background / window covered), not a slow GPU
      if (times[times.length >> 1] > 500) {
        $("fps").textContent = "paused by the browser";
        $("verdict").textContent = "⏸️ Keep this page open in front (not in the background) for 10 s";
        return;
      }
      state.fps = `${avg.toFixed(0)} fps avg · slowest 5%: ${p95.toFixed(0)} ms`;
      $("fps").textContent = state.fps;
      $("verdict").textContent = avg >= 55 ? "✅ Smooth — 3D is a go on this phone"
        : avg >= 40 ? "🟡 OK — playable; Low quality will be smoother"
        : "🔴 Slow — try Low; if still slow, this phone stays 2D";
      state.verdict = $("verdict").textContent;
    },
  };
  return meter;
}

async function copyResults() {
  const text = [
    "Desserted 3D test",
    `Graphics: ${state.backend}`,
    `GPU: ${state.gpu}`,
    `Screen: ${$("screen").textContent}`,
    `Quality: ${state.quality}`,
    `Speed: ${state.fps || "not measured yet"}`,
    `Verdict: ${state.verdict || "-"}`,
    `Browser: ${navigator.userAgent}`,
  ].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    $("copy").textContent = "Copied ✓";
  } catch {
    $("verdict").textContent = text; // clipboard blocked: show it so they can screenshot
  }
  setTimeout(() => ($("copy").textContent = "Copy results"), 2000);
}
