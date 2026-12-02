import { useEffect, useRef, useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import gsap from "gsap";

const CHARSET = " .:-=+*#%@";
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

function getGridSize(width: number, height: number): { cols: number; rows: number } {
  const narrow = width < 768;
  const cellW = narrow ? 7 : 8;
  const cellH = narrow ? 12 : 14;
  return {
    cols: Math.max(1, Math.ceil(width / cellW)),
    rows: Math.max(1, Math.ceil(height / cellH)),
  };
}

function createGlyphAtlasCanvas(): HTMLCanvasElement {
  const slotW = 40;
  const slotH = 70;
  const canvas = document.createElement("canvas");
  canvas.width = slotW * CHARSET.length;
  canvas.height = slotH;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 56px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < CHARSET.length; i++) {
      ctx.fillText(CHARSET[i], (i + 0.5) * slotW, slotH * 0.52);
    }
  }
  return canvas;
}

const ASCII_VERT = /* glsl */ `
  void main() {
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const ASCII_FRAG = /* glsl */ `
  uniform sampler2D tScene;
  uniform sampler2D tGlyphs;
  uniform vec2 uGrid;
  uniform float uCount;
  uniform vec2 uResolution;
  uniform float uOpacity;

  void main() {
    vec2 uv = gl_FragCoord.xy / uResolution;
    vec2 g = uv * uGrid;
    vec2 cell = floor(g);
    vec2 cuv = fract(g);

    vec3 c = texture(tScene, (cell + 0.5) / uGrid).rgb;
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
    float l = pow(max(lum, 0.0), 1.0 / 2.2);

    // Slight gain so lit slopes reach dense glyphs while black sky stays blank space (idx 0).
    float idx = floor(clamp(l * 1.15, 0.0, 0.9999) * uCount);
    if (l < 0.02) idx = 0.0;

    // Inset horizontal cell UV slightly so linear filtering never bleeds into neighboring slots.
    // CanvasTexture uses default flipY = true, matching gl_FragCoord's bottom-up cuv.y.
    float gx = (idx + mix(0.02, 0.98, cuv.x)) / uCount;
    float mask = texture(tGlyphs, vec2(gx, cuv.y)).a;

    vec3 hue = c / max(max(c.r, c.g), max(c.b, 1e-4));
    vec3 col = hue * mix(0.45, 1.0, clamp(l, 0.0, 1.0));
    vec3 srgb = sRGBTransferOETF(vec4(col, 1.0)).rgb;

    float alpha = mask * uOpacity;
    gl_FragColor = vec4(srgb * alpha, alpha);
  }
`;

function AsciiSceneryStage() {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let teardown: (() => void) | undefined;

    (async () => {
      const THREE = await import("three");
      if (cancelled) return;

      let renderer: InstanceType<typeof THREE.WebGLRenderer>;
      try {
        renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, powerPreference: "low-power" });
      } catch {
        return;
      }

      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setClearColor(0x000000, 0);
      renderer.domElement.style.display = "block";
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = "100%";
      container.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      // Keep background black so sky maps to blank cells; haze teal fog
      // shifts distant ridges toward cool atmospheric blue-teal while keeping them readable.
      scene.background = new THREE.Color(0x000000);
      scene.fog = new THREE.Fog(0x3d7f86, 48, 155);

      const initW = Math.max(1, window.innerWidth);
      const initH = Math.max(1, window.innerHeight);
      const initGrid = getGridSize(initW, initH);

      const camera = new THREE.PerspectiveCamera(48, initW / initH, 0.5, 220);
      const lookTarget = new THREE.Vector3(0, 5.5, -25);

      const rt = new THREE.WebGLRenderTarget(initGrid.cols, initGrid.rows, {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: true,
      });

      const atlasTex = new THREE.CanvasTexture(createGlyphAtlasCanvas());
      atlasTex.minFilter = THREE.LinearFilter;
      atlasTex.magFilter = THREE.LinearFilter;
      atlasTex.generateMipmaps = false;
      atlasTex.colorSpace = THREE.NoColorSpace;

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

      const asciiScene = new THREE.Scene();
      const asciiCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const asciiMat = trackMat(
        new THREE.ShaderMaterial({
          vertexShader: ASCII_VERT,
          fragmentShader: ASCII_FRAG,
          depthTest: false,
          depthWrite: false,
          uniforms: {
            tScene: { value: rt.texture },
            tGlyphs: { value: atlasTex },
            uGrid: { value: new THREE.Vector2(initGrid.cols, initGrid.rows) },
            uCount: { value: CHARSET.length },
            uResolution: { value: new THREE.Vector2(initW, initH) },
            uOpacity: { value: 0.85 },
          },
        })
      );
      const asciiQuad = new THREE.Mesh(trackGeo(new THREE.PlaneGeometry(2, 2)), asciiMat);
      asciiQuad.frustumCulled = false;
      asciiScene.add(asciiQuad);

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

      // Soft white drifting clouds with gentle vertical bob and subtle scale breathing.
      const cloudGeo = trackGeo(new THREE.SphereGeometry(1, 7, 5));
      const cloudMat = trackMat(new THREE.MeshLambertMaterial({ color: 0xf4f7ff, flatShading: true, fog: false }));
      const cloudSpecs = [
        { x: -78, y: 26, z: -72, scale: 3.7, speed: 0.75 },
        { x: -46, y: 21, z: -50, scale: 2.6, speed: 1.35 },
        { x: -20, y: 28, z: -60, scale: 3.2, speed: 0.95 },
        { x: 4, y: 18, z: -32, scale: 2.0, speed: 1.75 },
        { x: 28, y: 22, z: -42, scale: 2.5, speed: 1.25 },
        { x: 54, y: 29, z: -68, scale: 3.6, speed: 0.85 },
        { x: 80, y: 24, z: -54, scale: 2.9, speed: 1.15 },
        { x: -64, y: 17, z: -30, scale: 1.9, speed: 1.65 },
        { x: -2, y: 31, z: -76, scale: 3.9, speed: 0.65 },
      ];
      const clouds: {
        group: InstanceType<typeof THREE.Group>;
        baseY: number;
        speed: number;
        bobAmp: number;
        bobSpeed: number;
        breatheAmp: number;
        breatheSpeed: number;
        phase: number;
      }[] = [];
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
        clouds.push({
          group,
          baseY: spec.y,
          speed: spec.speed,
          bobAmp: 0.35 + hash2(i, 1, 83) * 0.4,
          bobSpeed: 0.35 + hash2(i, 2, 83) * 0.3,
          breatheAmp: 0.03 + hash2(i, 3, 83) * 0.025,
          breatheSpeed: 0.25 + hash2(i, 4, 83) * 0.2,
          phase: hash2(i, 5, 83) * Math.PI * 2,
        });
      }

      // Two bright flocks of low-poly flapping birds crossing the sky in loose V formations.
      const birdMat = trackMat(new THREE.MeshBasicMaterial({ color: 0xf2f7ff, fog: false, side: THREE.DoubleSide }));
      const birdBodyGeo = trackGeo(new THREE.SphereGeometry(0.24, 6, 4));
      const makeWingGeo = (sign: number) => {
        const g = trackGeo(new THREE.BufferGeometry());
        g.setAttribute(
          "position",
          new THREE.BufferAttribute(
            new Float32Array([
              0, 0.24, 0.35,
              0, -0.2, -0.45,
              sign * 1.6, 0.06, -0.1,
            ]),
            3
          )
        );
        g.computeBoundingSphere();
        return g;
      };
      const leftWingGeo = makeWingGeo(-1);
      const rightWingGeo = makeWingGeo(1);

      const flockSpecs = [
        { count: 6, x: -24, y: 20.5, z: -19, dir: 1, speed: 5.6, wrapX: 72, scale: 1.9, minY: 18.5, maxY: 23.0 },
        { count: 5, x: 34, y: 26.5, z: -38, dir: -1, speed: 4.3, wrapX: 92, scale: 2.3, minY: 23.5, maxY: 29.5 },
      ];
      const flocks: {
        group: InstanceType<typeof THREE.Group>;
        dir: number;
        speed: number;
        wrapX: number;
        minY: number;
        maxY: number;
        wraps: number;
        birds: {
          group: InstanceType<typeof THREE.Group>;
          leftWing: InstanceType<typeof THREE.Mesh>;
          rightWing: InstanceType<typeof THREE.Mesh>;
          baseY: number;
          phase: number;
          flapSpeed: number;
        }[];
      }[] = [];

      for (let f = 0; f < flockSpecs.length; f++) {
        const spec = flockSpecs[f];
        const flockGroup = new THREE.Group();
        flockGroup.position.set(spec.x, spec.y, spec.z);
        scene.add(flockGroup);

        const birds: (typeof flocks)[number]["birds"] = [];
        for (let i = 0; i < spec.count; i++) {
          const birdGroup = new THREE.Group();
          const body = new THREE.Mesh(birdBodyGeo, birdMat);
          body.scale.set(0.8, 0.55, 1.2);
          const leftWing = new THREE.Mesh(leftWingGeo, birdMat);
          const rightWing = new THREE.Mesh(rightWingGeo, birdMat);
          birdGroup.add(body, leftWing, rightWing);

          const rank = Math.ceil(i / 2);
          const side = i % 2 === 1 ? 1 : -1;
          const ox = (-spec.dir * rank * 3.1 + (hash2(i, f, 97) - 0.5) * 0.9) * spec.scale;
          const oy = (side * rank * 0.85 + (hash2(i, f + 10, 97) - 0.5) * 0.7) * spec.scale;
          const oz = side * rank * 1.4 * spec.scale;
          const s = spec.scale * (0.9 + hash2(i, f + 20, 97) * 0.22);
          const phase = hash2(i, f + 30, 97) * Math.PI * 2;

          birdGroup.position.set(ox, oy, oz);
          birdGroup.scale.setScalar(s);
          // Slight yaw toward travel direction so wings read clearly as a flapping V silhouette.
          birdGroup.rotation.y = spec.dir * 0.25;
          const initialFlap = Math.sin(phase) * 0.6;
          leftWing.rotation.z = -initialFlap;
          rightWing.rotation.z = initialFlap;

          flockGroup.add(birdGroup);
          birds.push({
            group: birdGroup,
            leftWing,
            rightWing,
            baseY: oy,
            phase,
            flapSpeed: 7.4 + hash2(i, f + 40, 97) * 1.8,
          });
        }

        flocks.push({
          group: flockGroup,
          dir: spec.dir,
          speed: spec.speed,
          wrapX: spec.wrapX,
          minY: spec.minY,
          maxY: spec.maxY,
          wraps: 0,
          birds,
        });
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

      const renderFrame = () => {
        renderer.setRenderTarget(rt);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
        renderer.render(asciiScene, asciiCam);
      };

      const sizeToViewport = () => {
        const w = Math.max(1, window.innerWidth);
        const h = Math.max(1, window.innerHeight);
        const { cols, rows } = getGridSize(w, h);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(w, h, false);
        rt.setSize(cols, rows);
        asciiMat.uniforms.uGrid.value.set(cols, rows);
        renderer.getDrawingBufferSize(asciiMat.uniforms.uResolution.value);
      };
      sizeToViewport();
      updateCamera(0, false);

      const onResize = () => {
        sizeToViewport();
        renderFrame();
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
            sun.scale.setScalar(1);
            updateCamera(0, false);
            renderFrame();
            return;
          }

          gsap.fromTo(container, { autoAlpha: 0 }, { autoAlpha: 1, duration: 1.2, ease: "power2.out" });

          intro.y = 5.2;
          intro.z = 24;
          gsap.to(intro, { y: BASE_CAM_Y, z: BASE_CAM_Z, duration: 2.5, ease: "expo.out" });

          gsap.to(sun.scale, {
            x: 1.07,
            y: 1.07,
            z: 1.07,
            duration: 3.6,
            ease: "sine.inOut",
            repeat: -1,
            yoyo: true,
          });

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

          renderer.setAnimationLoop(() => {
            timer.update();
            const delta = Math.max(0, Math.min(timer.getDelta(), 0.1));
            const elapsed = timer.getElapsed();

            for (const cloud of clouds) {
              cloud.group.position.x += cloud.speed * delta;
              if (cloud.group.position.x > CLOUD_WRAP_X) {
                cloud.group.position.x = -CLOUD_WRAP_X;
              }
              cloud.group.position.y = cloud.baseY + Math.sin(elapsed * cloud.bobSpeed + cloud.phase) * cloud.bobAmp;
              const s = 1 + Math.sin(elapsed * cloud.breatheSpeed + cloud.phase) * cloud.breatheAmp;
              cloud.group.scale.setScalar(s);
            }

            for (let f = 0; f < flocks.length; f++) {
              const flock = flocks[f];
              flock.group.position.x += flock.dir * flock.speed * delta;
              if (flock.dir > 0 ? flock.group.position.x > flock.wrapX : flock.group.position.x < -flock.wrapX) {
                flock.wraps++;
                flock.group.position.x = -flock.dir * flock.wrapX;
                flock.group.position.y =
                  flock.minY + hash2(f, flock.wraps, 107) * (flock.maxY - flock.minY);
              }
              for (const bird of flock.birds) {
                const flap = Math.sin(elapsed * bird.flapSpeed + bird.phase) * 0.8;
                bird.leftWing.rotation.z = -flap;
                bird.rightWing.rotation.z = flap;
                bird.group.position.y = bird.baseY + Math.sin(elapsed * 1.6 + bird.phase) * 0.55;
              }
            }

            updateCamera(elapsed, true);
            renderFrame();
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
        rt.dispose();
        atlasTex.dispose();
        timer.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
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
