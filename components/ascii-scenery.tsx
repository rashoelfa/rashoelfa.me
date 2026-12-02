import { useEffect, useRef, useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import gsap from "gsap";

const CHARSET = " .:-=+*#%@";
// ponytail: color mode rebuilds ~15k inline-styled spans/frame on the main thread; drop resolution or fps if low-end devices jank.
const FRAME_INTERVAL = 1 / 15;
const BASE_CAM_Y = 9.5;
const BASE_CAM_Z = 34;
const CLOUD_WRAP_X = 95;
const MOTION_OK = "(prefers-reduced-motion: no-preference)";

const subscribe = () => () => {};

function hash2(x: number, z: number, seed: number): number {
  const n = Math.sin(x * 127.1 + z * 311.7 + seed * 74.7) * 43758.5453123;
  return n - Math.floor(n);
}

function noise2(x: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed);
  const b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed);
  const d = hash2(ix + 1, iz + 1, seed);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number, seed: number, octaves: number, ridged: boolean): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    let v = noise2(x * freq, z * freq, seed + i * 17);
    if (ridged) v = 1 - Math.abs(v * 2 - 1);
    sum += v * amp;
    norm += amp;
    freq *= 2.05;
    amp *= 0.5;
  }
  return sum / norm;
}

function nearHillHeight(localX: number, localZ: number, depth: number): number {
  const tZ = (localZ + depth / 2) / depth;
  const envelope = Math.sin(tZ * Math.PI);
  // Dip gently in the center to open a valley view toward the distant peaks and sun.
  const valley = 0.42 + 0.58 * Math.min(1, Math.abs(localX) / 28);
  const h = fbm(localX * 0.055, (localZ + 2) * 0.055, 41, 4, false);
  return -3.5 + envelope * (1.2 + h * 9.5 * valley);
}

function AsciiSceneryStage() {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let teardown: (() => void) | undefined;

    (async () => {
      const [THREE, { AsciiEffect }] = await Promise.all([
        import("three"),
        import("three/addons/effects/AsciiEffect.js"),
      ]);
      if (cancelled) return;

      let renderer: InstanceType<typeof THREE.WebGLRenderer>;
      try {
        renderer = new THREE.WebGLRenderer();
      } catch {
        return;
      }

      const scene = new THREE.Scene();
      // Keep background black so sky maps to spaces with invert:true; haze teal fog
      // shifts distant ridges toward cool atmospheric blue-teal while keeping them readable.
      scene.background = new THREE.Color(0x000000);
      scene.fog = new THREE.Fog(0x3d7f86, 48, 155);

      const camera = new THREE.PerspectiveCamera(
        48,
        Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight),
        0.5,
        220
      );
      const lookTarget = new THREE.Vector3(0, 5.5, -25);

      const resolution = window.innerWidth < 768 ? 0.13 : 0.17;
      const effect = new AsciiEffect(renderer, CHARSET, { color: true, invert: true, resolution });
      effect.domElement.style.backgroundColor = "transparent";
      effect.domElement.style.userSelect = "none";
      effect.domElement.style.pointerEvents = "none";
      container.appendChild(effect.domElement);

      const geometries = new Set<InstanceType<typeof THREE.BufferGeometry>>();
      const materials = new Set<InstanceType<typeof THREE.Material>>();
      const trackGeo = <T extends InstanceType<typeof THREE.BufferGeometry>>(g: T): T => {
        geometries.add(g);
        return g;
      };
      const trackMat = <T extends InstanceType<typeof THREE.Material>>(m: T): T => {
        materials.add(m);
        return m;
      };

      // Warm sun-side key light angled slightly forward for clear slope relief + cool ambient fill.
      const sunLight = new THREE.DirectionalLight(0xfff2d6, 3.2);
      sunLight.position.set(42, 28, 16);
      scene.add(sunLight);
      scene.add(new THREE.AmbientLight(0xd8ecff, 0.45));

      // Layered mountain ridges: snow-capped blue-teal alpine peaks far away, fresh green hills near.
      const snowColor = new THREE.Color(0xeef6ff);
      const vertexColor = new THREE.Color();
      const ridgeSpecs = [
        { z: -66, w: 260, d: 30, sx: 72, sz: 10, base: -4, amp: 27, freq: 0.028, seed: 11, ridged: true, color: 0x5f9ea0, snow: [12.0, 17.5, 1.0] as const },
        { z: -42, w: 210, d: 26, sx: 64, sz: 10, base: -4, amp: 20, freq: 0.036, seed: 23, ridged: true, color: 0x4f9a8e, snow: [12.0, 16.5, 0.7] as const },
        { z: -18, w: 160, d: 22, sx: 54, sz: 10, base: -4, amp: 13, freq: 0.044, seed: 31, ridged: false, color: 0x5fbf6a, snow: null },
      ];

      for (const spec of ridgeSpecs) {
        const geo = trackGeo(new THREE.PlaneGeometry(spec.w, spec.d, spec.sx, spec.sz));
        geo.rotateX(-Math.PI / 2);
        const pos = geo.attributes.position;
        const colors = spec.snow ? new Float32Array(pos.count * 3) : null;
        const rockColor = spec.snow ? new THREE.Color(spec.color) : null;

        for (let i = 0; i < pos.count; i++) {
          const lx = pos.getX(i);
          const lz = pos.getZ(i);
          const tZ = (lz + spec.d / 2) / spec.d;
          const envelope = Math.sin(tZ * Math.PI);
          const n = fbm(lx * spec.freq, (lz + spec.z) * spec.freq, spec.seed, 4, spec.ridged);
          const y = spec.base + envelope * (2.0 + n * spec.amp);
          pos.setY(i, y);

          if (colors && rockColor && spec.snow) {
            const [start, end, cap] = spec.snow;
            const t = THREE.MathUtils.smoothstep(y, start, end) * cap;
            vertexColor.copy(rockColor).lerp(snowColor, t);
            colors[i * 3] = vertexColor.r;
            colors[i * 3 + 1] = vertexColor.g;
            colors[i * 3 + 2] = vertexColor.b;
          }
        }
        if (colors) geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        geo.computeVertexNormals();
        geo.computeBoundingSphere();

        const mat = trackMat(
          new THREE.MeshLambertMaterial({
            color: colors ? 0xffffff : spec.color,
            vertexColors: Boolean(colors),
            flatShading: true,
          })
        );
        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.z = spec.z;
        scene.add(mesh);
      }

      // Near valley hills (shared height function with the pine trees below).
      const nearDepth = 20;
      const nearGeo = trackGeo(new THREE.PlaneGeometry(124, nearDepth, 48, 10));
      nearGeo.rotateX(-Math.PI / 2);
      const nearPos = nearGeo.attributes.position;
      for (let i = 0; i < nearPos.count; i++) {
        nearPos.setY(i, nearHillHeight(nearPos.getX(i), nearPos.getZ(i), nearDepth));
      }
      nearGeo.computeVertexNormals();
      nearGeo.computeBoundingSphere();
      const nearMesh = new THREE.Mesh(
        nearGeo,
        trackMat(new THREE.MeshLambertMaterial({ color: 0x7ed957, flatShading: true }))
      );
      nearMesh.position.z = 2;
      scene.add(nearMesh);

      // Gentle meadow foreground.
      const meadowGeo = trackGeo(new THREE.PlaneGeometry(110, 30, 36, 12));
      meadowGeo.rotateX(-Math.PI / 2);
      const meadowPos = meadowGeo.attributes.position;
      for (let i = 0; i < meadowPos.count; i++) {
        const lx = meadowPos.getX(i);
        const lz = meadowPos.getZ(i);
        const undulation = (fbm(lx * 0.08, lz * 0.08, 59, 3, false) - 0.5) * 1.8;
        meadowPos.setY(i, -1.8 + undulation);
      }
      meadowGeo.computeVertexNormals();
      meadowGeo.computeBoundingSphere();
      const meadow = new THREE.Mesh(
        meadowGeo,
        trackMat(new THREE.MeshLambertMaterial({ color: 0x3fa34d, flatShading: true }))
      );
      meadow.position.z = 17;
      scene.add(meadow);

      // Low-poly pine trees seated deterministically on the near valley hillsides.
      const treeCount = 22;
      const coneHeight = 3.1;
      const treeGeo = trackGeo(new THREE.ConeGeometry(0.85, coneHeight, 5));
      const treeMat = trackMat(new THREE.MeshLambertMaterial({ color: 0x238752, flatShading: true }));
      const trees = new THREE.InstancedMesh(treeGeo, treeMat, treeCount);
      const dummy = new THREE.Object3D();
      for (let i = 0; i < treeCount; i++) {
        const side = i % 2 === 0 ? -1 : 1;
        const spread = 7 + hash2(i, 1, 73) * 38;
        const x = side * spread;
        const localZ = (hash2(i, 2, 73) - 0.5) * 9;
        const scale = 0.72 + hash2(i, 3, 73) * 0.65;
        const groundY = nearHillHeight(x, localZ, nearDepth);
        dummy.position.set(x, groundY + coneHeight * 0.42 * scale, 2 + localZ);
        dummy.rotation.y = hash2(i, 4, 73) * Math.PI * 2;
        dummy.scale.set(scale, scale * (0.9 + hash2(i, 5, 73) * 0.35), scale);
        dummy.updateMatrix();
        trees.setMatrixAt(i, dummy.matrix);
      }
      trees.instanceMatrix.needsUpdate = true;
      trees.computeBoundingSphere();
      scene.add(trees);

      // Warm golden sun disc low behind the far peaks (fog:false keeps it bright and crisp).
      const sun = new THREE.Mesh(
        trackGeo(new THREE.SphereGeometry(5.2, 18, 14)),
        trackMat(new THREE.MeshBasicMaterial({ color: 0xffd166, fog: false }))
      );
      sun.position.set(15, 22, -90);
      scene.add(sun);

      // Soft white drifting clouds built from a single shared low-poly sphere geometry.
      const cloudGeo = trackGeo(new THREE.SphereGeometry(1, 7, 5));
      const cloudMat = trackMat(new THREE.MeshLambertMaterial({ color: 0xf4f7ff, flatShading: true, fog: false }));
      const cloudSpecs = [
        { x: -62, y: 24, z: -64, scale: 3.4, speed: 0.75 },
        { x: -18, y: 27, z: -52, scale: 2.8, speed: 0.95 },
        { x: 26, y: 20, z: -40, scale: 2.4, speed: 1.15 },
        { x: 64, y: 26, z: -70, scale: 3.8, speed: 0.65 },
        { x: -38, y: 18, z: -34, scale: 2.1, speed: 1.25 },
      ];
      const clouds: { group: InstanceType<typeof THREE.Group>; speed: number }[] = [];
      for (let i = 0; i < cloudSpecs.length; i++) {
        const spec = cloudSpecs[i];
        const group = new THREE.Group();
        const puffs: [number, number, number, number, number, number][] = [
          [0, 0.25, 0, 1.5, 0.72, 1.0],
          [-1.25, -0.05, 0.2, 1.1, 0.56, 0.85],
          [1.3, -0.08, -0.15, 1.15, 0.54, 0.85],
          [0.35, 0.5, 0.25, 0.9, 0.5, 0.75],
        ];
        for (const [px, py, pz, sx, sy, sz] of puffs) {
          const puff = new THREE.Mesh(cloudGeo, cloudMat);
          puff.position.set(px * spec.scale, py * spec.scale, pz * spec.scale);
          puff.scale.set(sx * spec.scale, sy * spec.scale, sz * spec.scale);
          group.add(puff);
        }
        group.position.set(spec.x, spec.y, spec.z);
        scene.add(group);
        clouds.push({ group, speed: spec.speed });
      }

      const timer = new THREE.Timer();
      const intro = { y: BASE_CAM_Y, z: BASE_CAM_Z };
      const parallax = { x: 0, y: 0 };

      const updateCamera = (elapsed: number, animated: boolean) => {
        const swayX = animated ? Math.sin(elapsed * 0.18) * 1.1 : 0;
        const swayY = animated ? Math.sin(elapsed * 0.13) * 0.35 : 0;
        camera.position.set(swayX + parallax.x, intro.y + swayY + parallax.y, intro.z);
        camera.lookAt(lookTarget);
      };

      const sizeToViewport = () => {
        const w = Math.max(1, window.innerWidth);
        const h = Math.max(1, window.innerHeight);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        effect.setSize(w, h);
      };
      sizeToViewport();
      updateCamera(0, false);

      const onResize = () => {
        sizeToViewport();
        effect.render(scene, camera);
      };
      window.addEventListener("resize", onResize);

      const mm = gsap.matchMedia();
      mm.add(
        { motionOk: MOTION_OK, canHover: "(hover: hover)" },
        (context) => {
          const { motionOk, canHover } = context.conditions ?? {};

          if (!motionOk) {
            intro.y = BASE_CAM_Y;
            intro.z = BASE_CAM_Z;
            parallax.x = 0;
            parallax.y = 0;
            updateCamera(0, false);
            effect.render(scene, camera);
            return;
          }

          gsap.fromTo(container, { autoAlpha: 0 }, { autoAlpha: 1, duration: 1.2, ease: "power2.out" });

          intro.y = 5.2;
          intro.z = 24;
          gsap.to(intro, { y: BASE_CAM_Y, z: BASE_CAM_Z, duration: 2.5, ease: "expo.out" });

          let onPointerMove: ((e: PointerEvent) => void) | undefined;
          if (canHover) {
            const toX = gsap.quickTo(parallax, "x", { duration: 1.1, ease: "power3.out" });
            const toY = gsap.quickTo(parallax, "y", { duration: 1.1, ease: "power3.out" });
            onPointerMove = (e: PointerEvent) => {
              const nx = (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1;
              const ny = (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1;
              toX(nx * 2.4);
              toY(-ny * 1.1);
            };
            window.addEventListener("pointermove", onPointerMove, { passive: true });
          }

          timer.connect(document);
          timer.reset();
          let sinceRender = FRAME_INTERVAL;

          renderer.setAnimationLoop(() => {
            timer.update();
            const delta = Math.max(0, Math.min(timer.getDelta(), 0.1));
            sinceRender += delta;

            for (const cloud of clouds) {
              cloud.group.position.x += cloud.speed * delta;
              if (cloud.group.position.x > CLOUD_WRAP_X) {
                cloud.group.position.x = -CLOUD_WRAP_X;
              }
            }

            if (sinceRender < FRAME_INTERVAL) return;
            sinceRender %= FRAME_INTERVAL;

            updateCamera(timer.getElapsed(), true);
            effect.render(scene, camera);
          });

          return () => {
            renderer.setAnimationLoop(null);
            timer.disconnect();
            if (onPointerMove) window.removeEventListener("pointermove", onPointerMove);
          };
        }
      );

      teardown = () => {
        renderer.setAnimationLoop(null);
        window.removeEventListener("resize", onResize);
        mm.revert();
        trees.dispose();
        geometries.forEach((g) => g.dispose());
        materials.forEach((m) => m.dispose());
        timer.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
        effect.domElement.remove();
      };
    })();

    return () => {
      cancelled = true;
      teardown?.();
    };
  }, []);

  return <div ref={containerRef} aria-hidden className="pointer-events-none fixed inset-0 -z-10 overflow-hidden" />;
}

export default function AsciiScenery() {
  const { resolvedTheme } = useTheme();
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);

  if (!hydrated || resolvedTheme !== "ascii") return null;
  return <AsciiSceneryStage />;
}
